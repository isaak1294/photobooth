import { ConvexError, v } from 'convex/values';
import { mutation, query, internalMutation } from './_generated/server';
import { captureStatus } from './captureStatus';
import { printStatus } from './printStatus';
import { shootUsed } from './shootLimit';
import { isSessionPaid, paymentConfig, prepaidAllowed } from './paymentConfig';

// Create a new booth run. The `token` is a random string carried in the QR link
// — never a sequential id, so a stale QR from a test run can't surface someone
// else's photos mid-demo (demo-plan §2.1). `shortCode` is the human-readable
// code printed under the QR.
export const createSession = mutation({
  args: {
    // /prepaid-kiosk: the event is paid up front, so the session shoots with no
    // Square payment. Gated by KIOSK_PREPAID_KEY when that is set (paymentConfig.ts).
    prepaid: v.optional(v.boolean()),
    key: v.optional(v.string()),
    // Default strip frame for the session (a key in photobooth_print.py THEMES).
    theme: v.optional(v.string()),
  },
  returns: v.object({
    sessionId: v.id('sessions'),
    token: v.string(),
    shortCode: v.string(),
  }),
  handler: async (ctx, { prepaid, key, theme }) => {
    if (prepaid === true && !prepaidAllowed(key)) throw new ConvexError('Prepaid sessions need the kiosk key');
    if (theme !== undefined && !/^[a-z0-9-]{1,32}$/.test(theme)) throw new ConvexError('Invalid theme');
    const token = crypto.randomUUID();
    // e.g. "PB-4821" — enough to disambiguate the handful of sessions in a demo.
    const shortCode = `PB-${Math.floor(1000 + Math.random() * 9000)}`;
    const sessionId = await ctx.db.insert('sessions', {
      token,
      shortCode,
      ...(prepaid === true ? { prepaid: true } : {}),
      ...(theme !== undefined ? { theme } : {}),
    });
    return { sessionId, token, shortCode };
  },
});

// PHONE -> called when /s/<token> opens. The first phone to open a session owns
// it; `owner` tells every later visitor whether they are that phone. Kiosk
// sessions get claimed by the phone the kiosk hands off to, which is harmless:
// the kiosk shoots through its own server route, which passes no deviceId.
export const claimSession = mutation({
  args: { token: v.string(), deviceId: v.string() },
  returns: v.union(v.null(), v.object({ owner: v.boolean() })),
  handler: async (ctx, { token, deviceId }) => {
    if (!/^[\w-]{8,64}$/.test(deviceId)) throw new ConvexError('Invalid device id');
    const session = await ctx.db
      .query('sessions')
      .withIndex('by_token', (q) => q.eq('token', token))
      .unique();
    if (session === null) return null;
    if (session.claimedBy === undefined) {
      await ctx.db.patch('sessions', session._id, { claimedBy: deviceId, claimedAt: Date.now() });
      return { owner: true };
    }
    return { owner: session.claimedBy === deviceId };
  },
});

// BOOTH SCREEN -> whether the QR it is showing has been scanned yet. Flips to
// true the moment a phone claims it, and the booth mints the next session.
export const sessionClaimed = query({
  args: { token: v.string() },
  returns: v.boolean(),
  handler: async (ctx, { token }) => {
    const session = await ctx.db
      .query('sessions')
      .withIndex('by_token', (q) => q.eq('token', token))
      .unique();
    return session?.claimedAt !== undefined;
  },
});

// The subscription both screens live on. Returns everything the phone/booth need
// for one session: its photos and renders, each with a resolved file URL. Convex
// re-runs this for every subscribed client whenever any of these rows change —
// that's the "no polling" centerpiece (demo-plan §5).
export const getSession = query({
  args: { token: v.string() },
  returns: v.union(
    v.null(),
    v.object({
      sessionId: v.id('sessions'),
      shortCode: v.string(),
      // Square: whether this session may shoot. Always true while payments are
      // off (no SQUARE_PRICE_CENTS), so surfaces need no special case for that.
      paid: v.boolean(),
      // This session's one shoot is used up (shootLimit.ts): the phone swaps
      // its shutter for "scan the booth screen for a new session".
      shootUsed: v.boolean(),
      // The latest capture request for this session, so the phone can watch the
      // Pi's real progress (counting down → capturing → uploading → complete).
      capture: v.union(
        v.null(),
        v.object({
          requestId: v.id('captureRequests'),
          status: captureStatus,
          error: v.union(v.string(), v.null()),
          // When the Pi last advanced this request. Lets the phone tell a live
          // failure apart from one that predates the page load.
          updatedAt: v.number(),
        }),
      ),
      photos: v.array(
        v.object({
          _id: v.id('photos'),
          _creationTime: v.number(),
          // The best available image: the full frame, or the preview while the
          // full one is still uploading.
          url: v.union(v.string(), v.null()),
          // Small copy for thumbnails and the kiosk; null if none was sent.
          previewUrl: v.union(v.string(), v.null()),
          // The full frame has landed (downloads and AI styles want it).
          ready: v.boolean(),
          burstId: v.union(v.string(), v.null()),
          seq: v.union(v.number(), v.null()),
        }),
      ),
      // The most recent sheet the Pi has told us about, so the phone can show
      // "printing…" / "come get your strips" / "the printer needs paper".
      // Absent until the agent's first status POST for that burst lands.
      print: v.union(
        v.null(),
        v.object({
          burstId: v.string(),
          status: printStatus,
          detail: v.union(v.string(), v.null()),
          error: v.union(v.string(), v.null()),
          sheets: v.number(),
          updatedAt: v.number(),
        }),
      ),
      renders: v.array(
        v.object({
          _id: v.id('renders'),
          _creationTime: v.number(),
          photoId: v.id('photos'),
          styleId: v.id('styles'),
          status: v.union(v.literal('queued'), v.literal('processing'), v.literal('done'), v.literal('failed')),
          error: v.union(v.string(), v.null()),
          outputUrl: v.union(v.string(), v.null()),
        }),
      ),
    }),
  ),
  handler: async (ctx, args) => {
    const session = await ctx.db
      .query('sessions')
      .withIndex('by_token', (q) => q.eq('token', args.token))
      .unique();
    if (session === null) return null;

    // All of this session's capture requests: the newest drives the live
    // capture status, all of them decide whether its one shoot is used.
    const captureDocs = await ctx.db
      .query('captureRequests')
      .withIndex('by_session', (q) => q.eq('sessionId', session._id))
      .order('desc')
      .collect();
    const latestCapture = captureDocs[0] ?? null;
    const capture = latestCapture
      ? {
          requestId: latestCapture._id,
          status: latestCapture.status,
          error: latestCapture.error ?? null,
          updatedAt: latestCapture.updatedAt,
        }
      : null;

    const photoDocs = await ctx.db
      .query('photos')
      .withIndex('by_session', (q) => q.eq('sessionId', session._id))
      .collect();
    const renderDocs = await ctx.db
      .query('renders')
      .withIndex('by_session', (q) => q.eq('sessionId', session._id))
      .collect();

    // Within one burst, order by `seq` — the Pi uploads a burst's frames
    // concurrently, so creation order is upload-completion order, which is not
    // the order the shutter fired. Across bursts, fall back to creation time.
    const orderedPhotoDocs = photoDocs.slice().sort((a, b) => {
      if (a.burstId !== undefined && a.burstId === b.burstId) {
        return (a.seq ?? 0) - (b.seq ?? 0);
      }
      return a._creationTime - b._creationTime;
    });

    const photos = await Promise.all(
      orderedPhotoDocs.map(async (p) => ({
        _id: p._id,
        _creationTime: p._creationTime,
        url: await ctx.storage.getUrl(p.storageId),
        previewUrl: p.previewStorageId ? await ctx.storage.getUrl(p.previewStorageId) : null,
        ready: p.fullPending !== true,
        burstId: p.burstId ?? null,
        seq: p.seq ?? null,
      })),
    );
    const renders = await Promise.all(
      renderDocs.map(async (r) => ({
        _id: r._id,
        _creationTime: r._creationTime,
        photoId: r.photoId,
        styleId: r.styleId,
        status: r.status,
        error: r.error ?? null,
        outputUrl: r.outputStorageId ? await ctx.storage.getUrl(r.outputStorageId) : null,
      })),
    );

    const latestPrint = await ctx.db
      .query('printJobs')
      .withIndex('by_session', (q) => q.eq('sessionId', session._id))
      .order('desc')
      .first();
    const print = latestPrint
      ? {
          burstId: latestPrint.burstId,
          status: latestPrint.status,
          detail: latestPrint.detail ?? null,
          error: latestPrint.error ?? null,
          sheets: latestPrint.sheets,
          updatedAt: latestPrint.updatedAt,
        }
      : null;

    const paid = paymentConfig().priceCents === 0 || (await isSessionPaid(ctx.db, session));

    return {
      sessionId: session._id,
      shortCode: session.shortCode,
      paid,
      shootUsed: shootUsed(captureDocs),
      capture,
      photos,
      renders,
      print,
    };
  },
});

// Called by the /upload HTTP action after it stores a frame in file storage.
// Internal: actions have no ctx.db, so the write goes through a mutation, and we
// don't want this callable from the client. Looks the session up by token so the
// booth only ever passes the token it already has.
export const addPhoto = internalMutation({
  args: {
    token: v.string(),
    storageId: v.id('_storage'),
    burstId: v.optional(v.string()),
    seq: v.optional(v.number()),
    // 'preview' creates the row early with the small copy; 'full' (the default)
    // fills in the real frame — into that same row when a preview went first.
    variant: v.optional(v.union(v.literal('preview'), v.literal('full'))),
  },
  returns: v.union(v.id('photos'), v.null()),
  handler: async (ctx, args) => {
    const session = await ctx.db
      .query('sessions')
      .withIndex('by_token', (q) => q.eq('token', args.token))
      .unique();
    if (session === null) {
      await ctx.storage.delete(args.storageId);
      return null;
    }

    // One row per (burst, seq): the preview and the full frame of a shot, and
    // any retried upload of either, all land on it.
    const existing =
      args.burstId !== undefined && args.seq !== undefined
        ? (
            await ctx.db
              .query('photos')
              .withIndex('by_session', (q) => q.eq('sessionId', session._id))
              .collect()
          ).find((p) => p.burstId === args.burstId && p.seq === args.seq)
        : undefined;

    if (args.variant === 'preview') {
      if (existing === undefined) {
        return await ctx.db.insert('photos', {
          sessionId: session._id,
          storageId: args.storageId,
          previewStorageId: args.storageId,
          fullPending: true,
          burstId: args.burstId,
          seq: args.seq,
        });
      }
      // A retried preview, or one that lost the race to the full frame.
      if (existing.previewStorageId === undefined && existing.fullPending !== true) {
        await ctx.db.patch('photos', existing._id, { previewStorageId: args.storageId });
      } else {
        await ctx.storage.delete(args.storageId);
      }
      return existing._id;
    }

    if (existing !== undefined) {
      // Replace the stand-in (or a duplicate full from a retry). Keep the preview.
      const replaced = existing.storageId;
      await ctx.db.patch('photos', existing._id, { storageId: args.storageId, fullPending: undefined });
      if (replaced !== existing.previewStorageId) await ctx.storage.delete(replaced);
      return existing._id;
    }
    return await ctx.db.insert('photos', {
      sessionId: session._id,
      storageId: args.storageId,
      ...(args.burstId !== undefined ? { burstId: args.burstId } : {}),
      ...(args.seq !== undefined ? { seq: args.seq } : {}),
    });
  },
});
