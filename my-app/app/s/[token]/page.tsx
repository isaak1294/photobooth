'use client';

import { useParams } from 'next/navigation';
import { useConvexConnectionState, useMutation, useQuery } from 'convex/react';
import { ConvexError } from 'convex/values';
import { useCallback, useEffect, useRef, useState } from 'react';
import { PopBackdrop } from '@/components/PopBackdrop';
import { CapturePanel, STRIP_SHOTS, type CapturePhase } from '@/components/phone/CapturePanel';
import { PrintTicket } from '@/components/phone/PrintTicket';
import { GenerationBanner, type BannerState } from '@/components/phone/GenerationBanner';
import { MockPhone } from '@/components/phone/MockPhone';
import { PhotoGallery, type PhotoVariant } from '@/components/phone/PhotoGallery';
import { StylePicker, type ThemeJob } from '@/components/phone/StylePicker';
import { WelcomeSplash } from '@/components/phone/WelcomeSplash';
import { NOBOOTH } from '@/lib/nobooth';
import { api } from '../../../convex/_generated/api';
import { holdsBooth } from '../../../convex/boothLock';
import type { Id } from '../../../convex/_generated/dataModel';

// Matches the Pi's default COUNTDOWN_MS. Only cosmetic: the numerals tick on a
// local clock, and the Pi's real `capturing` status overrides the display, so a
// mismatch can't desync anything worse than the last digit's timing.
const COUNTDOWN_SECONDS = 3;
// How long "Saved ✓" lingers before the next burst shot / back to idle.
const SAVED_FLASH_MS = 1200;
// How long the welcome splash holds before fading (skipped on reloads).
const WELCOME_MS = 2200;
// How long "Your turn!" stays up after someone else's run frees the booth.
const YOUR_TURN_MS = 6000;

// A random id this browser keeps, so the session knows which phone scanned it
// (sessions.claimSession). Not a secret and not an identity — just "same phone".
function getDeviceId(): string {
  const key = 'pb-device';
  try {
    const existing = window.localStorage.getItem(key);
    if (existing && /^[\w-]{8,64}$/.test(existing)) return existing;
    const fresh = crypto.randomUUID();
    window.localStorage.setItem(key, fresh);
    return fresh;
  } catch {
    // Private mode with storage blocked: a per-tab id still claims the session.
    return crypto.randomUUID();
  }
}

// The phone surface, opened from the QR at /s/<token>. Everything here is a live
// Convex subscription — photos, theme derivation, and render results appear with
// no refresh.
//
// The capture UI is DERIVED from the subscription on every render rather than
// mirrored into state: local state only records user intent (a press, a
// selection) and timer outcomes (flash dismissed), which keeps the booth's
// lifecycle and the screen from ever disagreeing.
export default function PhonePage() {
  // nobooth mode: the whole surface runs against a simulated booth, so hooks
  // that need a Convex provider never mount.
  if (NOBOOTH) return <MockPhone />;
  return <LivePhone />;
}

function LivePhone() {
  const token = useParams().token as string;
  const session = useQuery(api.sessions.getSession, { token });
  const stylesQuery = useQuery(api.styles.listStyles, { token });
  const themeRequest = useQuery(api.themes.latestThemeRequest, { token });
  const requestCapture = useMutation(api.captures.requestCapture);
  const claimSession = useMutation(api.sessions.claimSession);
  const boothActivity = useQuery(api.captures.boothActivity, {});
  const requestRender = useMutation(api.renders.requestRender);
  const generateUploadUrl = useMutation(api.themes.generateUploadUrl);
  const requestTheme = useMutation(api.themes.requestTheme);
  const connectionState = useConvexConnectionState();
  const isReconnecting = connectionState.hasEverConnected && !connectionState.isWebSocketConnected;

  // --- welcome splash ----------------------------------------------------------
  // Rendered on the server too (it covers initial load), so the first paint
  // matches SSR; the timers then fade it out — instantly on a repeat visit.
  const [splash, setSplash] = useState<'showing' | 'leaving' | 'gone'>('showing');
  useEffect(() => {
    const key = `pb-welcome-${token}`;
    const seen = window.sessionStorage.getItem(key) === '1';
    window.sessionStorage.setItem(key, '1');
    const showMs = seen ? 0 : WELCOME_MS;
    const t1 = window.setTimeout(() => setSplash('leaving'), showMs);
    const t2 = window.setTimeout(() => setSplash('gone'), showMs + 500);
    return () => {
      window.clearTimeout(t1);
      window.clearTimeout(t2);
    };
  }, [token]);
  const splashEl = splash !== 'gone' ? <WelcomeSplash stage={splash === 'leaving' ? 'leaving' : 'showing'} /> : null;

  // --- claim -------------------------------------------------------------------
  // Opening the page claims the session for this phone; that claim is also what
  // tells the booth screen to swap in a fresh QR for the next guest. `owner` is
  // null until the claim answers.
  const deviceIdRef = useRef<string | null>(null);
  const [owner, setOwner] = useState<boolean | null>(null);
  useEffect(() => {
    const id = getDeviceId();
    deviceIdRef.current = id;
    let cancelled = false;
    claimSession({ token, deviceId: id })
      .then((result) => {
        if (!cancelled) setOwner(result?.owner ?? null);
      })
      .catch((error: unknown) => {
        // Let the mutation decide at press time rather than locking a guest out.
        console.error('Claim failed', error);
        if (!cancelled) setOwner(true);
      });
    return () => {
      cancelled = true;
    };
  }, [claimSession, token]);

  // --- booth lock ----------------------------------------------------------------
  // Someone else's run holds the camera (convex/boothLock.ts). The query can't
  // see the clock, so a 1s tick lets a stale or finished run release here too.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const interval = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(interval);
  }, []);
  const boothBusy =
    session != null &&
    boothActivity != null &&
    boothActivity.sessionId !== session.sessionId &&
    holdsBooth(boothActivity, now);
  // "Your turn!" — the moment the booth frees up after we were waiting on it.
  const [yourTurnUntil, setYourTurnUntil] = useState(0);
  const wasBusy = useRef(false);
  useEffect(() => {
    if (wasBusy.current && !boothBusy) {
      setYourTurnUntil(Date.now() + YOUR_TURN_MS);
      if (typeof navigator.vibrate === 'function') navigator.vibrate([80, 60, 80]);
    }
    wasBusy.current = boothBusy;
  }, [boothBusy]);
  const yourTurn = !boothBusy && now < yourTurnUntil;

  // --- capture state ---------------------------------------------------------
  // Set on press: the capture request the session showed BEFORE this press, so
  // "starting" can be told apart from that stale request's terminal status.
  const [pressState, setPressState] = useState<{ sinceRequestId: string | null } | null>(null);
  // A completed capture whose "Saved ✓" flash already played.
  const [dismissedKey, setDismissedKey] = useState<string | null>(null);
  const [requestError, setRequestError] = useState<string | null>(null);
  const [countdown, setCountdown] = useState<{ requestId: string; left: number } | null>(null);
  // Default to a full strip: four cells is what the printer lays out, so this is
  // the setting that actually produces paper.
  const [shots, setShots] = useState(STRIP_SHOTS);
  const [burstInfo, setBurstInfo] = useState<{ index: number; total: number } | null>(null);
  // `id` groups the run for the Pi. Shots fire ONE AT A TIME, so the Pi can only
  // tell it has the last frame — and can only start the print — by comparing
  // seq against framesTotal. Minted here because the phone is the only
  // participant that knows the set exists.
  const burstRef = useRef({ id: '', remaining: 0, total: 1 });
  // A failed capture from BEFORE this page opened is history, not news; the
  // capture's server-side updatedAt is compared against this to tell them apart.
  const [loadedAt] = useState(() => Date.now());

  // --- selection state ---------------------------------------------------------
  // countAtSelection lets a NEW photo override an explicit pick: once more
  // photos exist than when the guest chose, the default (newest) wins again.
  const [photoChoice, setPhotoChoice] = useState<{ photoId: string; countAtSelection: number } | null>(null);
  const [styleChoice, setStyleChoice] = useState<string | null>(null);
  // Which face of the selected photo the hero shows (original vs a styled render).
  const [variantChoice, setVariantChoice] = useState<{ photoId: string; key: string } | null>(null);

  // --- render request state ----------------------------------------------------
  const [isRenderSubmitting, setIsRenderSubmitting] = useState(false);
  const [renderSubmissionError, setRenderSubmissionError] = useState<string | null>(null);
  const [lastRequestedRenderId, setLastRequestedRenderId] = useState<string | null>(null);
  const [bannerDismissed, setBannerDismissed] = useState(false);
  const renderSubmissionLock = useRef(false);

  // --- custom theme state --------------------------------------------------------
  const [themeUploading, setThemeUploading] = useState(false);
  const [pendingThemeId, setPendingThemeId] = useState<Id<'themeRequests'> | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);

  const capture = session?.capture ?? null;

  const fireCapture = useCallback(
    async (seq: number) => {
      try {
        await requestCapture({
          token,
          burstId: burstRef.current.id,
          seq,
          framesTotal: burstRef.current.total,
          // The phone and booth screen count down after the Pi claims the
          // request, so the Pi waits the same 3s before firing.
          countdownMs: COUNTDOWN_SECONDS * 1000,
          ...(deviceIdRef.current !== null ? { deviceId: deviceIdRef.current } : {}),
        });
      } catch (error) {
        console.error('Capture request failed', error);
        burstRef.current.remaining = 0;
        setBurstInfo(null);
        setPressState(null);
        // A ConvexError carries the mutation's real reason ("not paid for yet",
        // "capture already in progress"); anything else is the network.
        setRequestError(error instanceof ConvexError ? String(error.data) : "We couldn't reach the booth.");
      }
    },
    [requestCapture, token],
  );

  // Local 3-2-1 ticker while the Pi reports counting_down.
  const countingRequestId = capture?.status === 'counting_down' ? capture.requestId : null;
  useEffect(() => {
    if (countingRequestId === null) return;
    const started = Date.now();
    const interval = window.setInterval(() => {
      const left = COUNTDOWN_SECONDS - Math.floor((Date.now() - started) / 1000);
      setCountdown((prev) =>
        prev !== null && prev.requestId === countingRequestId && prev.left === left
          ? prev
          : { requestId: countingRequestId, left },
      );
    }, 100);
    return () => window.clearInterval(interval);
  }, [countingRequestId]);

  // After a shot lands, let "Got it!" breathe, then either fire the next burst
  // shot or settle back to idle. "Lands" is `uploading`: the shutter has fired
  // and the frame is safe on the Pi, which uploads it in the background — so
  // the next countdown never waits on venue Wi-Fi.
  useEffect(() => {
    if (capture === null || !isLanded(capture.status) || pressState === null) return;
    const key = `${capture.requestId}:landed`;
    if (dismissedKey === key) return;

    const timer = window.setTimeout(() => {
      setDismissedKey(key);
      if (burstRef.current.remaining > 0) {
        burstRef.current.remaining -= 1;
        setBurstInfo({
          index: burstRef.current.total - burstRef.current.remaining,
          total: burstRef.current.total,
        });
        // Keep deriving "starting" until the next request row shows up.
        setPressState({ sinceRequestId: capture.requestId });
        // seq counts up as `remaining` counts down, so the final shot of the run
        // carries seq === total - 1. That's the Pi's cue to compose and print.
        void fireCapture(burstRef.current.total - burstRef.current.remaining - 1);
      } else {
        setBurstInfo(null);
        setPressState(null);
      }
    }, SAVED_FLASH_MS);
    return () => window.clearTimeout(timer);
  }, [capture, pressState, dismissedKey, fireCapture]);

  if (session === undefined)
    return (
      <>
        {splashEl}
        <Centered>Loading…</Centered>
      </>
    );
  if (session === null)
    return (
      <>
        {splashEl}
        <Centered>Session not found. Scan the booth&apos;s QR again.</Centered>
      </>
    );

  // --- derived capture phase ---------------------------------------------------
  const phase: CapturePhase = (() => {
    if (requestError !== null) return { kind: 'failed', error: requestError };
    if (capture === null) return pressState !== null ? { kind: 'starting' } : { kind: 'idle' };
    const key = `${capture.requestId}:landed`;

    switch (capture.status) {
      case 'pending':
        return { kind: 'starting' };
      case 'counting_down':
        return {
          kind: 'counting_down',
          secondsLeft: countdown?.requestId === capture.requestId ? countdown.left : COUNTDOWN_SECONDS,
        };
      case 'capturing':
        return { kind: 'capturing' };
      case 'uploading':
      case 'complete':
        // A press is in flight and the flash hasn't played: show "Saved ✓".
        // Without a press this status is history (or a reload mid-capture).
        if (pressState !== null && dismissedKey !== key) return { kind: 'saved' };
        return pressState !== null ? { kind: 'starting' } : { kind: 'idle' };
      case 'failed':
        // Pressed again after seeing this failure — we're starting over.
        if (pressState !== null && pressState.sinceRequestId === capture.requestId) {
          return { kind: 'starting' };
        }
        // Only failures that happened since this page opened get the banner.
        if (capture.updatedAt >= loadedAt) return { kind: 'failed', error: capture.error };
        return pressState !== null ? { kind: 'starting' } : { kind: 'idle' };
    }
  })();
  const captureBusy = phase.kind !== 'idle' && phase.kind !== 'failed';

  // --- derived selections --------------------------------------------------------
  const photos = session.photos;
  const styles = stylesQuery ?? [];
  const styleNameOf = (id: string) => styles.find((s) => s._id === id)?.name ?? 'Style';

  const latestAvailablePhoto = photos
    .slice()
    .reverse()
    .find((photo) => photo.url !== null);
  const explicitPhoto =
    photoChoice !== null && photos.length <= photoChoice.countAtSelection
      ? photos.find((photo) => photo._id === photoChoice.photoId)
      : undefined;
  const selectedPhoto = explicitPhoto ?? latestAvailablePhoto ?? photos[photos.length - 1];

  // Per-photo render stats for the styled thumbnail badges.
  const renderStats = new Map<string, { done: number; busy: boolean }>();
  for (const render of session.renders) {
    const stats = renderStats.get(render.photoId) ?? { done: 0, busy: false };
    if (render.status === 'done' && render.outputUrl !== null) stats.done += 1;
    if (render.status === 'queued' || render.status === 'processing') stats.busy = true;
    renderStats.set(render.photoId, stats);
  }
  const galleryPhotos = photos.map((photo) => ({
    _id: photo._id,
    // Thumbnails: the Pi's small preview, which also lands seconds earlier.
    url: photo.previewUrl ?? photo.url,
    aiCount: renderStats.get(photo._id)?.done ?? 0,
    aiBusy: renderStats.get(photo._id)?.busy ?? false,
  }));

  const rendersForSelectedPhoto = selectedPhoto
    ? session.renders.filter((render) => render.photoId === selectedPhoto._id)
    : [];
  const doneRendersForSelected = rendersForSelectedPhoto.filter(
    (render) => render.status === 'done' && render.outputUrl !== null,
  );

  // Hero variants: the original frame plus every finished styled version.
  // Default to the newest one so styled photos are immediately visible.
  const variants: PhotoVariant[] = selectedPhoto?.url
    ? [
        { key: 'original', label: 'Original', url: selectedPhoto.url },
        ...doneRendersForSelected.map((render) => ({
          key: render._id as string,
          label: styleNameOf(render.styleId),
          url: render.outputUrl!,
        })),
      ]
    : [];
  const defaultVariantKey =
    doneRendersForSelected.length > 0
      ? (doneRendersForSelected[doneRendersForSelected.length - 1]._id as string)
      : 'original';
  const selectedVariantKey =
    variantChoice !== null &&
    selectedPhoto !== undefined &&
    variantChoice.photoId === selectedPhoto._id &&
    variants.some((v) => v.key === variantChoice.key)
      ? variantChoice.key
      : defaultVariantKey;

  const activeRenders = session.renders.filter(
    (render) => render.status === 'queued' || render.status === 'processing',
  );
  const lastRequestedRender =
    lastRequestedRenderId !== null
      ? (session.renders.find((render) => render._id === lastRequestedRenderId) ?? null)
      : null;
  const renderRequestAwaitingSubscription = lastRequestedRenderId !== null && lastRequestedRender === null;
  const isGenerating = isRenderSubmitting || renderRequestAwaitingSubscription || activeRenders.length > 0;

  const latestRenderForSelected = rendersForSelectedPhoto[rendersForSelectedPhoto.length - 1] ?? null;
  const failedRenderForSelected = latestRenderForSelected?.status === 'failed' ? latestRenderForSelected : null;

  // --- generation banner ---------------------------------------------------------
  const bannerState: BannerState =
    activeRenders.length > 0
      ? {
          kind: 'working',
          label:
            activeRenders.length === 1
              ? `Creating your ${styleNameOf(activeRenders[0].styleId)} photo…`
              : `Creating ${activeRenders.length} styled photos…`,
        }
      : !bannerDismissed && lastRequestedRender?.status === 'done'
        ? { kind: 'ready', label: `Your ${styleNameOf(lastRequestedRender.styleId)} photo is ready. Tap to view` }
        : !bannerDismissed && lastRequestedRender?.status === 'failed'
          ? {
              kind: 'failed',
              label: `The ${styleNameOf(lastRequestedRender.styleId)} edit didn't finish. Tap to retry`,
            }
          : null;

  function selectPhoto(photoId: string) {
    setPhotoChoice({ photoId, countAtSelection: photos.length });
    setRenderSubmissionError(null);
  }

  function onBannerTap() {
    if (bannerState === null) return;
    if (bannerState.kind === 'working') {
      selectPhoto(activeRenders[0].photoId);
      return;
    }
    if (lastRequestedRender !== null) {
      selectPhoto(lastRequestedRender.photoId);
      if (bannerState.kind === 'ready') {
        setVariantChoice({ photoId: lastRequestedRender.photoId, key: lastRequestedRender._id });
      }
    }
    setBannerDismissed(true);
  }

  const themeJob: ThemeJob = (() => {
    if (themeUploading) return { status: 'uploading' };
    const active = pendingThemeId !== null && themeRequest?.requestId === pendingThemeId ? themeRequest : null;
    if (active?.status === 'pending' || active?.status === 'processing') return { status: 'deriving' };
    if (active?.status === 'failed') return { status: 'failed', error: active.error };
    if (uploadError !== null) return { status: 'failed', error: uploadError };
    return null;
  })();
  const themeBusy = themeJob?.status === 'uploading' || themeJob?.status === 'deriving';

  const activeThemeRequest =
    pendingThemeId !== null && themeRequest?.requestId === pendingThemeId ? themeRequest : null;
  const themeStyleId = activeThemeRequest?.status === 'done' ? activeThemeRequest.styleId : null;
  const selectedStyleId = styleChoice ?? themeStyleId;
  const selectedStyle = styles.find((style) => style._id === selectedStyleId);

  // --- handlers --------------------------------------------------------------
  function onCapture() {
    if (captureBusy || isReconnecting || boothBusy) return;
    setYourTurnUntil(0);
    setRequestError(null);
    burstRef.current = { id: crypto.randomUUID(), remaining: shots - 1, total: shots };
    setBurstInfo(shots > 1 ? { index: 1, total: shots } : null);
    setPressState({ sinceRequestId: capture?.requestId ?? null });
    void fireCapture(0);
  }

  async function submitRender(styleId: (typeof styles)[number]['_id']) {
    if (!selectedPhoto || renderSubmissionLock.current || isGenerating || isReconnecting) return;

    renderSubmissionLock.current = true;
    setIsRenderSubmitting(true);
    setRenderSubmissionError(null);
    setBannerDismissed(false);
    // Let the hero flip to the new result when it lands.
    setVariantChoice(null);

    try {
      const renderId = await requestRender({ token, photoId: selectedPhoto._id, styleId });
      setLastRequestedRenderId(renderId);
    } catch (error) {
      console.error('Render request failed', error);
      setRenderSubmissionError("We couldn't start the styled edit. Please try again.");
    } finally {
      renderSubmissionLock.current = false;
      setIsRenderSubmitting(false);
    }
  }

  async function onCreateTheme(file: File) {
    if (themeBusy) return;
    setUploadError(null);
    // Let the derived theme chip win the selection once it lands.
    setStyleChoice(null);
    setThemeUploading(true);
    try {
      // Shrink on the phone: venue Wi-Fi is slow and the vision model doesn't
      // need more than ~1280px to read an invitation.
      const blob = await downscaleImage(file, 1280);
      const uploadUrl = await generateUploadUrl({ token });
      const res = await fetch(uploadUrl, {
        method: 'POST',
        headers: { 'Content-Type': blob.type || 'image/jpeg' },
        body: blob,
      });
      if (!res.ok) throw new Error(`Upload failed (${res.status})`);
      const { storageId } = (await res.json()) as { storageId: Id<'_storage'> };
      const requestId = await requestTheme({ token, storageId });
      setPendingThemeId(requestId);
    } catch (error) {
      console.error('Theme upload failed', error);
      setUploadError("We couldn't upload that photo.");
    } finally {
      setThemeUploading(false);
    }
  }

  return (
    <main className="relative mx-auto flex min-h-dvh w-full max-w-md flex-col gap-5 overflow-x-clip px-5 pb-[max(2.5rem,env(safe-area-inset-bottom))]">
      {splashEl}
      <GenerationBanner state={bannerState} onTap={onBannerTap} />

      <PopBackdrop />

      <header className="flex items-center justify-between pt-[max(1.25rem,env(safe-area-inset-top))]">
        <h1 className="inline-block -rotate-2 font-display text-xl uppercase">
          POP<span className="text-pop-pink">FLASH</span>
        </h1>
        <span className="border-2 border-pop-ink bg-pop-paper px-2.5 py-1 font-mono text-xs font-bold shadow-pop-sm">
          {session.shortCode}
        </span>
      </header>

      {isReconnecting && (
        <p
          className="border-2 border-pop-ink bg-pop-violet px-4 py-2 text-center text-sm font-bold uppercase"
          role="status"
        >
          Reconnecting…
        </p>
      )}

      <div className="flex flex-col gap-5">
        {owner === false ? (
          <ViewOnlyNotice />
        ) : session.shootUsed && !captureBusy ? (
          <ShootDoneNotice />
        ) : (
          <CapturePanel
            phase={phase}
            shots={shots}
            onShotsChange={setShots}
            burst={captureBusy ? burstInfo : null}
            disabled={isReconnecting || owner === null}
            boothBusy={boothBusy && !captureBusy}
            yourTurn={yourTurn && !captureBusy}
            onCapture={onCapture}
          />
        )}

        <PrintTicket state={session.print} />

        <PhotoGallery
          photos={galleryPhotos}
          selectedPhotoId={selectedPhoto?._id ?? null}
          onSelect={selectPhoto}
          variants={variants}
          selectedVariantKey={selectedVariantKey}
          onSelectVariant={(key) => {
            if (selectedPhoto) setVariantChoice({ photoId: selectedPhoto._id, key });
          }}
        />

        {failedRenderForSelected && (
          <div className="border-4 border-pop-ink bg-pop-pink px-4 py-3 shadow-pop" role="alert">
            <p className="text-sm font-bold text-pop-paper">
              The {styleNameOf(failedRenderForSelected.styleId)} edit didn&apos;t finish.
            </p>
            <button
              type="button"
              onClick={() => {
                setStyleChoice(failedRenderForSelected.styleId);
                void submitRender(failedRenderForSelected.styleId);
              }}
              disabled={isGenerating || isReconnecting}
              className="pop-press mt-2 border-2 border-pop-ink bg-pop-ink px-4 py-2 font-display text-sm text-pop-yellow uppercase disabled:opacity-40"
            >
              Try again
            </button>
          </div>
        )}

        {selectedPhoto?.url && (
          <StylePicker
            styles={styles}
            selectedStyleId={selectedStyleId}
            isLoading={stylesQuery === undefined}
            isGenerating={isGenerating}
            // The full frame follows its preview by a few seconds; styling
            // waits for it (renders.requestRender refuses a preview).
            isDisabled={isGenerating || isReconnecting || !selectedPhoto.ready}
            error={renderSubmissionError}
            themeJob={themeJob}
            onSelect={(styleId) => {
              setStyleChoice(styleId);
              setRenderSubmissionError(null);
            }}
            onGenerate={() => {
              if (selectedStyle) void submitRender(selectedStyle._id);
            }}
            onCreateTheme={(file) => void onCreateTheme(file)}
          />
        )}
      </div>
    </main>
  );
}

// Someone opened a session another phone already scanned (a shared link, or a
// friend scanning over a shoulder). They can browse the photos; shooting belongs
// to the phone that scanned, and the booth is already showing a fresh code.
function ViewOnlyNotice() {
  return (
    <section className="pop-frame bg-pop-paper p-4" aria-label="Booth camera">
      <p className="font-display text-sm uppercase">Viewing someone&apos;s photos</p>
      <p className="mt-2 text-sm font-bold">
        This code was already scanned on another phone, so only that phone can take photos here.
      </p>
      <p className="mt-3 border-2 border-pop-ink bg-pop-yellow px-3 py-2 text-center text-sm font-bold uppercase">
        Want your own? Scan the QR on the booth screen.
      </p>
    </section>
  );
}

// This session's one shoot is used (convex/shootLimit.ts). The photos, AI styles
// and print status all stay below; only the shutter goes.
function ShootDoneNotice() {
  return (
    <section className="pop-frame bg-pop-paper p-4" aria-label="Booth camera">
      <p className="-rotate-1 inline-block border-2 border-pop-ink bg-pop-lime px-3 py-1 font-display text-base uppercase">
        That&apos;s your shoot!
      </p>
      <p className="mt-3 text-sm font-bold">Your photos are below. Try an AI style on any of them.</p>
      <p className="mt-3 border-2 border-pop-ink bg-pop-yellow px-3 py-2 text-center text-sm font-bold uppercase">
        Want another round? Scan the booth screen for a fresh session.
      </p>
    </section>
  );
}

function isLanded(status: string) {
  return status === 'uploading' || status === 'complete';
}

function Centered({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex min-h-dvh items-center justify-center px-8 text-center font-bold uppercase">{children}</div>
  );
}

// Downscale an image on the client before upload. Falls back to the original
// file if decode fails (e.g. an exotic format) — the server can still try it.
async function downscaleImage(file: File, maxDimension: number): Promise<Blob> {
  try {
    const bitmap = await createImageBitmap(file);
    const scale = Math.min(1, maxDimension / Math.max(bitmap.width, bitmap.height));
    if (scale >= 1) return file;

    const canvas = document.createElement('canvas');
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    const ctx = canvas.getContext('2d');
    if (!ctx) return file;
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close();

    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.85));
    return blob ?? file;
  } catch {
    return file;
  }
}
