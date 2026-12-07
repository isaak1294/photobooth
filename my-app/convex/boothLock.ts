import { ACTIVE_CAPTURE_STATUSES, LANDED_CAPTURE_STATUSES } from './captureStatus';

// One camera, many phones: while one guest's run is in progress, every other
// session's shutter is refused. The lock is DERIVED from the most recent
// capture request in the whole deployment — there is no lock row to leak.
//
// Pure, no Convex server imports: requestCapture enforces it (with the server
// clock), and the booth screen and phones evaluate the same rules against the
// boothActivity subscription with their own clock, since a query can't read
// the time.

// An in-flight request that hasn't moved in this long is a dead Pi or a
// listener that crashed mid-shot, not a guest. Without this a Pi that went
// offline with a request pending would lock the booth forever. (The listener
// expires its own pending requests at 45s; this covers it not running.)
export const ACTIVE_STALE_MS = 60_000;

// A strip is fired one shot at a time with a "Got it!" beat in between, so for
// a moment between shots NOTHING is in flight. The run still owns the booth
// until its last frame lands, or until it has gone quiet this long (the guest
// closed the tab mid-run).
export const BURST_GAP_MS = 20_000;

export type CaptureActivity = {
  sessionId: string;
  status: string;
  seq: number | null;
  framesTotal: number | null;
  updatedAt: number;
};

/** True while `latest` (the newest capture request anywhere) holds the booth. */
export function holdsBooth(latest: CaptureActivity | null, now: number): boolean {
  if (latest === null) return false;
  const age = now - latest.updatedAt;
  if (ACTIVE_CAPTURE_STATUSES.includes(latest.status)) return age < ACTIVE_STALE_MS;
  return LANDED_CAPTURE_STATUSES.includes(latest.status) && isMidBurst(latest) && age < BURST_GAP_MS;
}

/** A landed frame that isn't the last of its run. */
export function isMidBurst(latest: CaptureActivity): boolean {
  return latest.seq !== null && latest.framesTotal !== null && latest.seq + 1 < latest.framesTotal;
}

export const BOOTH_BUSY_MESSAGE = "Someone else is using the booth right now — you're next!";
