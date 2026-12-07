import { api } from '@/convex/_generated/api';
import { convexClient, json } from '@/lib/kioskServer';

// GET /kiosk/api/state?token= → { paid, capture, photos, frames, print }
// Polled by the page on the idle screen until the session is paid, while a shot
// is in flight, and again on the handoff screen for the print status — it
// stands in for the live subscription the other surfaces use. Whether Square
// has been paid (always true with payments off), the latest capture's
// lifecycle, the photo URLs in capture order, and the Pi print agent's latest
// report for this session.
export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  const token = new URL(request.url).searchParams.get('token');
  if (!token) return json({ error: 'Missing token' }, 400);

  const convex = convexClient();
  if (convex === null) return json({ error: 'NEXT_PUBLIC_CONVEX_URL is not set' }, 500);

  try {
    const session = await convex.query(api.sessions.getSession, { token });
    if (session === null) return json({ error: 'Unknown session' }, 404);
    return json({
      paid: session.paid,
      capture: session.capture
        ? { requestId: session.capture.requestId, status: session.capture.status, error: session.capture.error }
        : null,
      photos: session.photos.map((photo) => photo.url).filter((url): url is string => url !== null),
      // Per shot, by burst and position, with the SMALL copy where there is one:
      // the kiosk fills each strip slot as its frame lands, and an iPad mini 3
      // on venue Wi-Fi shouldn't pull a 1080p JPEG to show a 72vmin thumbnail.
      frames: session.photos
        .filter((photo) => photo.burstId !== null && photo.seq !== null && (photo.previewUrl ?? photo.url) !== null)
        .map((photo) => ({ burstId: photo.burstId, seq: photo.seq, url: photo.previewUrl ?? photo.url })),
      print: session.print
        ? { status: session.print.status, detail: session.print.detail, error: session.print.error }
        : null,
    });
  } catch (error) {
    console.error('[kiosk] state poll failed:', error);
    return json({ error: 'Could not read the session' }, 502);
  }
}
