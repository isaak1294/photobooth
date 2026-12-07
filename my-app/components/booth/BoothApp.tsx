'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useMutation, useQuery } from 'convex/react';
import { PopBackdrop } from '@/components/PopBackdrop';
import { SetupNeeded } from '@/components/SetupNeeded';
import { api } from '@/convex/_generated/api';
import { holdsBooth, isMidBurst } from '@/convex/boothLock';
import { NOBOOTH } from '@/lib/nobooth';
import { makeQr, phoneUrlFor } from '@/lib/qr';
import type { StripTheme } from '@/lib/stripThemes';

// The booth screen: the HDMI display beside the camera. It mints a session and
// shows the QR for it; the shutter, the styles and the results live on the
// guest's phone (/s/<token>). Two things make it more than a poster:
//
// - One scan, one session. When a phone opens the QR, this screen says "Got
//   you!" and swaps in a fresh session, so the next guest never lands in the
//   last one's gallery.
// - It's the countdown. Whoever's phone pressed the button, the people in front
//   of the camera watch this screen: get ready, 3-2-1, smile, got it, wrap.
//   Meanwhile every other phone is refused (convex/boothLock.ts) and says
//   "booth in use".
// (The kiosk at /kiosk is the other shape of this: iPad, one button, shoots the
// strip itself, then hands off the same way.)
//
// It is displayed fullscreen over HDMI and read from several feet away, so the
// QR gets the whole screen rather than a corner.
//
// Served at /booth (pay-per-session when Square is on) and /free-booth (every
// session prepaid, with a default strip frame).

/** /free-booth: sessions are minted prepaid and print in `theme` by default. */
export type FreeBooth = {
  // KIOSK_PREPAID_KEY, when the deployment requires one (checked by the page).
  key: string | null;
  theme: StripTheme;
};

export function BoothApp({ free }: { free?: FreeBooth }) {
  // nobooth mode: no session is minted; the QR just links to the simulated
  // phone surface, so the whole handoff can be walked with no backend.
  if (NOBOOTH) return <MockBooth free={free} />;
  // Convex mints the session, so a missing deployment URL is a setup step worth
  // naming — the hooks below would otherwise throw for want of a provider.
  if (!process.env.NEXT_PUBLIC_CONVEX_URL) return <SetupNeeded />;
  return <Booth free={free} />;
}

// How long "Got you! Check your phone" holds after a scan before the next
// guest's QR appears. Long enough to read from the queue, short enough that the
// next person isn't left waiting.
const SCANNED_MS = 3500;
// Retry cadence while the backend is unreachable. The screen recovers on its
// own; nobody should have to find a keyboard and reload it at an event.
const RETRY_MS = 5000;
// Matches the Pi's COUNTDOWN_MS (default 3000). Cosmetic: the digits run on a
// local clock from the moment the Pi reports counting_down.
const COUNTDOWN_SECONDS = 3;
// How long the end-of-run card ("That's a wrap!") stays before the QR returns.
const WRAP_MS = 7000;
// 4 frames is a printed strip (STRIP_FRAMES on the Pi).
const STRIP_FRAMES = 4;

type Handoff = { token: string; shortCode: string; qrDataUrl: string };

function Booth({ free }: { free?: FreeBooth }) {
  const createSession = useMutation(api.sessions.createSession);
  const freeKey = free?.key ?? null;
  const freeTheme = free?.theme.key ?? null;
  const [handoff, setHandoff] = useState<Handoff | null>(null);
  const [failed, setFailed] = useState(false);

  const mint = useCallback(
    () =>
      mintHandoff(
        () =>
          createSession(
            freeTheme !== null
              ? { prepaid: true, theme: freeTheme, ...(freeKey !== null ? { key: freeKey } : {}) }
              : {},
          ),
        setFailed,
      ),
    [createSession, freeKey, freeTheme],
  );

  useEffect(() => {
    let cancelled = false;
    void mint().then((next) => {
      if (!cancelled) setHandoff(next);
    });
    return () => {
      cancelled = true;
    };
  }, [mint]);

  // The moment a phone opens this QR's session, thank them and swap in a fresh
  // session for the next guest — one scan, one session.
  const claimed = useQuery(api.sessions.sessionClaimed, handoff ? { token: handoff.token } : 'skip');
  // Shows until the next session replaces this one (its claim query starts
  // out undefined, so the QR comes back by itself).
  const scanned = claimed === true && handoff !== null ? handoff.shortCode : null;
  const handledToken = useRef<string | null>(null);
  useEffect(() => {
    if (claimed !== true || handoff === null || handledToken.current === handoff.token) return;
    handledToken.current = handoff.token;
    let cancelled = false;
    void Promise.all([mint(), sleep(SCANNED_MS)]).then(([next]) => {
      if (!cancelled) setHandoff(next);
    });
    return () => {
      cancelled = true;
    };
  }, [claimed, handoff, mint]);

  const shoot = useShootState();

  if (shoot !== null) return <ShootScreen state={shoot} />;
  return (
    <BoothScreen
      shortCode={handoff?.shortCode ?? null}
      qrDataUrl={handoff?.qrDataUrl ?? null}
      failed={failed && handoff === null}
      scanned={scanned}
      free={free}
    />
  );
}

type ShootState =
  | { kind: 'ready'; shot: Shot }
  | { kind: 'countdown'; shot: Shot; left: number }
  | { kind: 'smile'; shot: Shot }
  | { kind: 'gotit'; shot: Shot; more: boolean }
  | { kind: 'wrap'; printing: boolean }
  | { kind: 'failed' };
type Shot = { index: number; total: number } | null;

// What the camera is doing, as a full-screen state for the booth — or null to
// show the QR. Driven by the newest capture request in the deployment (any
// guest's), so this screen is the countdown everyone in front of the camera
// watches, whoever's phone pressed the button.
function useShootState(): ShootState | null {
  const activity = useQuery(api.captures.boothActivity, {});
  // `uploading` and `complete` are one state here ("got it" — the upload runs
  // in the background), so the wrap card's timer doesn't restart between them.
  const key = activity
    ? `${activity.requestId}:${activity.status === 'complete' ? 'uploading' : activity.status}`
    : null;
  const keyRef = useRef(key);
  useEffect(() => {
    keyRef.current = key;
  }, [key]);

  // A 200ms clock that also notes when THIS screen first saw the request in its
  // current status. Local time, so the countdown and the wrap card don't depend
  // on the server's clock; `live` is false for whatever was already there when
  // the page loaded, so a reload doesn't replay an old "That's a wrap!".
  const [mountedAt] = useState(() => Date.now());
  const [clock, setClock] = useState<{ now: number; seen: { key: string; at: number; live: boolean } | null }>(
    () => ({ now: Date.now(), seen: null }),
  );
  useEffect(() => {
    const interval = window.setInterval(() => {
      const current = keyRef.current;
      const t = Date.now();
      setClock((prev) => ({
        now: t,
        seen:
          current === null || prev.seen?.key === current
            ? prev.seen
            : { key: current, at: t, live: prev.seen !== null || prev.now - mountedAt > 1500 },
      }));
    }, 200);
    return () => window.clearInterval(interval);
  }, [mountedAt]);

  if (!activity) return null;
  const now = clock.now;
  // Until the next tick records a new status, treat it as just seen.
  const seen = clock.seen?.key === key ? clock.seen : { key, at: now, live: clock.seen !== null };
  const shot: Shot =
    activity.seq !== null && activity.framesTotal !== null && activity.framesTotal > 1
      ? { index: activity.seq + 1, total: activity.framesTotal }
      : null;
  const elapsed = now - seen.at;

  if (holdsBooth(activity, now)) {
    switch (activity.status) {
      case 'pending':
        return { kind: 'ready', shot };
      case 'counting_down':
        return { kind: 'countdown', shot, left: COUNTDOWN_SECONDS - Math.floor(elapsed / 1000) };
      case 'capturing':
        return { kind: 'smile', shot };
      case 'uploading':
        return { kind: 'gotit', shot, more: isMidBurst(activity) };
      case 'complete':
        return { kind: 'gotit', shot, more: true };
    }
  }
  if (!seen.live || elapsed > WRAP_MS) return null;
  if ((activity.status === 'uploading' || activity.status === 'complete') && !isMidBurst(activity)) {
    return { kind: 'wrap', printing: activity.framesTotal === STRIP_FRAMES };
  }
  if (activity.status === 'failed') return { kind: 'failed' };
  return null;
}

function ShootScreen({ state }: { state: ShootState }) {
  const shot = 'shot' in state ? state.shot : null;
  return (
    <main
      className="flex h-[100dvh] w-full flex-col items-center justify-center overflow-hidden overscroll-none px-8 text-center select-none"
      role="status"
      aria-live="assertive"
    >
      <PopBackdrop />

      {shot && (
        <div className="absolute top-[6vh] flex flex-col items-center">
          <p className="font-display text-[clamp(1.5rem,3.5vw,3rem)] uppercase">
            Photo {shot.index} of {shot.total}
          </p>
          <div className="mt-3 flex gap-3" aria-hidden>
            {Array.from({ length: shot.total }, (_, i) => (
              <span
                key={i}
                className={`h-5 w-10 border-4 border-pop-ink ${i < shot.index - 1 ? 'bg-pop-ink' : i === shot.index - 1 ? 'bg-pop-pink' : 'bg-pop-paper'}`}
              />
            ))}
          </div>
        </div>
      )}

      {state.kind === 'ready' && (
        <>
          <p className="-rotate-2 font-display text-[clamp(4rem,12vw,10rem)] leading-none uppercase">Get ready!</p>
          <p className="mt-8 rotate-1 border-4 border-pop-ink bg-pop-paper px-6 py-3 font-display text-[clamp(1.25rem,3vw,2.5rem)] uppercase shadow-pop-lg">
            Look at the camera
          </p>
        </>
      )}

      {state.kind === 'countdown' && (
        <>
          <span
            key={state.left}
            className="font-display text-[clamp(10rem,45vh,28rem)] leading-none motion-safe:animate-[pop-count_0.35s_ease-out]"
          >
            {state.left > 0 ? state.left : '…'}
          </span>
          <p className="mt-4 border-4 border-pop-ink bg-pop-paper px-6 py-3 font-display text-[clamp(1.25rem,3vw,2.5rem)] uppercase shadow-pop-lg">
            Look at the camera
          </p>
        </>
      )}

      {state.kind === 'smile' && (
        <>
          <div aria-hidden className="pointer-events-none fixed inset-0 bg-pop-paper motion-safe:animate-[pop-flash_0.6s_ease-out_forwards]" />
          <p className="-rotate-3 font-display text-[clamp(6rem,20vw,16rem)] leading-none text-pop-pink uppercase [-webkit-text-stroke:6px_var(--pop-ink)]">
            Smile!
          </p>
        </>
      )}

      {state.kind === 'gotit' && (
        <>
          <p className="-rotate-2 border-4 border-pop-ink bg-pop-lime px-10 py-6 font-display text-[clamp(4rem,12vw,10rem)] leading-none uppercase shadow-pop-lg motion-safe:animate-[pop-stamp_0.3s_ease-out]">
            Got it!
          </p>
          {state.more && (
            <p className="mt-10 animate-pulse font-display text-[clamp(1.5rem,3.5vw,3rem)] uppercase motion-reduce:animate-none">
              Next one coming — stay in frame
            </p>
          )}
        </>
      )}

      {state.kind === 'wrap' && (
        <>
          <p className="-rotate-2 font-display text-[clamp(4rem,11vw,9rem)] leading-none uppercase">
            That&rsquo;s a <span className="text-pop-pink">wrap!</span>
          </p>
          {state.printing && (
            <p className="mt-10 rotate-1 border-4 border-pop-ink bg-pop-paper px-8 py-4 font-display text-[clamp(1.5rem,3.5vw,3rem)] uppercase shadow-pop-lg">
              🖨 Your strips are printing
            </p>
          )}
          <p className="mt-8 text-[clamp(1.25rem,2.5vw,2rem)] font-bold uppercase">
            Every photo is on your phone — try the AI styles!
          </p>
        </>
      )}

      {state.kind === 'failed' && (
        <div className="max-w-3xl -rotate-1 border-4 border-pop-ink bg-pop-pink p-10 shadow-pop-lg" role="alert">
          <p className="font-display text-[clamp(2.5rem,6vw,5rem)] leading-none text-pop-paper uppercase">
            That one didn&rsquo;t take
          </p>
          <p className="mt-4 text-[clamp(1.25rem,2.5vw,2rem)] font-bold text-pop-paper">
            Tap the button on your phone to try again.
          </p>
        </div>
      )}
    </main>
  );
}

// Mint a session and its QR, retrying until the backend answers. `onFailing`
// drives the "Booth offline" card while it retries.
async function mintHandoff(
  create: () => Promise<{ token: string; shortCode: string }>,
  onFailing: (failing: boolean) => void,
): Promise<Handoff> {
  for (;;) {
    try {
      const session = await create();
      const qrDataUrl = await makeQr(phoneUrlFor(session.token));
      onFailing(false);
      return { token: session.token, shortCode: session.shortCode, qrDataUrl };
    } catch (error) {
      console.error('[booth] could not start a session:', error);
      onFailing(true);
      await sleep(RETRY_MS);
    }
  }
}

function sleep(ms: number) {
  return new Promise<void>((resolve) => window.setTimeout(resolve, ms));
}

function MockBooth({ free }: { free?: FreeBooth }) {
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void makeQr(`${window.location.origin}/s/demo`).then((dataUrl) => {
      if (!cancelled) setQrDataUrl(dataUrl);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  return <BoothScreen shortCode="PB-DEMO" qrDataUrl={qrDataUrl} failed={false} scanned={null} free={free} />;
}

function BoothScreen({
  shortCode,
  qrDataUrl,
  failed,
  scanned,
  free,
}: {
  shortCode: string | null;
  qrDataUrl: string | null;
  failed: boolean;
  /** The code a phone just opened; shows the hand-off card instead of the QR. */
  scanned: string | null;
  free?: FreeBooth;
}) {
  return (
    <main className="flex h-[100dvh] w-full flex-col items-center justify-center overflow-hidden overscroll-none px-8 text-center select-none">
      <PopBackdrop />

      <h1 className="inline-block -rotate-2 font-display text-[clamp(3rem,9vw,7rem)] leading-none uppercase">
        POP<span className="text-pop-pink">FLASH</span>
      </h1>
      <p className="mt-6 rotate-1 border-2 border-pop-ink bg-pop-paper px-5 py-2 text-lg font-bold shadow-pop md:text-2xl">
        {free ? 'FREE PHOTOS · SCAN TO START' : 'SCAN TO START · IT ALL HAPPENS ON YOUR PHONE'}
      </p>
      {free && (
        <p
          className="mt-4 -rotate-1 border-2 border-pop-ink px-4 py-1 text-base font-bold uppercase shadow-pop-sm md:text-xl"
          style={{ background: free.theme.bg, color: free.theme.fg }}
        >
          Printed in the {free.theme.label} frame
        </p>
      )}

      {failed ? (
        <div className="mt-12 max-w-2xl -rotate-1 border-4 border-pop-ink bg-pop-pink p-8 shadow-pop-lg" role="alert">
          <p className="font-display text-3xl text-pop-paper uppercase">Booth offline</p>
          <p className="mt-3 font-bold text-pop-paper">
            Couldn&rsquo;t reach the backend. Retrying every few seconds…
          </p>
        </div>
      ) : scanned ? (
        <div className="mt-10 flex flex-col items-center" role="status" aria-live="polite">
          <p className="-rotate-2 border-4 border-pop-ink bg-pop-lime px-10 py-6 font-display text-[clamp(3rem,9vw,7rem)] leading-none uppercase shadow-pop-lg motion-safe:animate-[pop-stamp_0.3s_ease-out]">
            Got you!
          </p>
          <p className="mt-10 font-display text-[clamp(1.5rem,4vw,3.5rem)] uppercase">📱 Check your phone</p>
          <p className="mt-3 text-[clamp(1rem,2vw,1.5rem)] font-bold uppercase opacity-70">
            {scanned} · next guest&rsquo;s code is on its way
          </p>
        </div>
      ) : qrDataUrl ? (
        <>
          {/* White plate: a QR needs a clean quiet zone to scan reliably, and
              POPFLASH yellow behind one costs contrast. */}
          <div className="mt-10 border-4 border-pop-ink bg-pop-paper p-5 shadow-pop-lg">
            {/* eslint-disable-next-line @next/next/no-img-element -- generated
                client-side as a data: URI; nothing remote for next/image. */}
            <img
              src={qrDataUrl}
              alt={shortCode ? `Scan to open session ${shortCode}` : 'Scan to start'}
              className="h-[42vh] w-[42vh] max-w-[80vw] object-contain"
            />
          </div>
          {/* Spoken fallback when a camera won't cooperate. */}
          <p className="mt-8 border-2 border-pop-ink bg-pop-ink px-6 py-2 font-mono text-2xl font-bold tracking-[0.2em] text-pop-yellow md:text-3xl">
            {shortCode}
          </p>
        </>
      ) : (
        <p className="mt-16 animate-pulse font-display text-3xl uppercase motion-reduce:animate-none">Warming up…</p>
      )}
    </main>
  );
}
