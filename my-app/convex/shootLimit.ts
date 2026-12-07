import type { Doc } from './_generated/dataModel';
import { LANDED_CAPTURE_STATUSES } from './captureStatus';

// One shoot per session: a session gets ONE finished run (one press of "Take
// photos" — a strip, or however many shots were picked). Want another? Scan the
// booth screen for a fresh session. The booth swaps in a new QR after every
// scan, so this costs a guest a few seconds, and it keeps one phone from
// monopolising the camera (and the printer) all night.
//
// "Finished" means every frame of the run landed (uploading/complete: the
// shutter fired and the frame is safe on the Pi). A run that died partway — a
// failed shot, Wi-Fi gone mid-strip — doesn't count, so the guest can try again
// rather than walk away with one photo. An unfinished run never prints either:
// the Pi only prints when the last frame of a full strip lands.

type Request = Pick<Doc<'captureRequests'>, 'burstId' | 'seq' | 'framesTotal' | 'status'>;

/** Distinct landed seqs per run. A request without a burstId is a run of one. */
function landedByRun(requests: Request[]) {
  const runs = new Map<string, { total: number; landed: Set<number> }>();
  requests.forEach((r, i) => {
    const key = r.burstId ?? `single-${i}`;
    const run = runs.get(key) ?? { total: r.framesTotal ?? 1, landed: new Set<number>() };
    if (LANDED_CAPTURE_STATUSES.includes(r.status)) run.landed.add(r.seq ?? 0);
    runs.set(key, run);
  });
  return runs;
}

/** True once this session has a finished run: its one shoot is used up. */
export function shootUsed(requests: Request[]): boolean {
  for (const run of landedByRun(requests).values()) {
    if (run.landed.size >= run.total) return true;
  }
  return false;
}

export const SHOOT_USED_MESSAGE =
  "You've already taken your photos in this session. Scan the booth screen to start a new one.";

/**
 * Why `next` may not be sent for a session with these `requests`, or null if it
 * may. Allowed: the first request of a run; the next shots of the run in
 * progress; a retry of a shot that failed. Refused: anything once a run has
 * finished, a shot that already landed, a shot past the end of its run, or a
 * run that changes its own length midway.
 */
export function shootRefusal(requests: Request[], next: Request): string | null {
  if (shootUsed(requests)) return SHOOT_USED_MESSAGE;
  if (next.burstId === undefined) return null; // a lone shot; a landed one would have finished its run above
  const total = next.framesTotal ?? 1;
  const seq = next.seq ?? 0;
  if (!Number.isInteger(seq) || seq < 0 || seq >= total) return 'That shot is past the end of this run';
  const sameRun = requests.filter((r) => r.burstId === next.burstId);
  if (sameRun.some((r) => (r.framesTotal ?? 1) !== total)) return 'That run already has a different length';
  if (sameRun.some((r) => (r.seq ?? 0) === seq && LANDED_CAPTURE_STATUSES.includes(r.status))) {
    return 'That shot was already taken';
  }
  return null;
}
