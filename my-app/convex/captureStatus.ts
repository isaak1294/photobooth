import { v } from 'convex/values';

// The capture lifecycle the phone observes in real time. Shared by the schema,
// the capture functions, and getSession so they can never drift apart.
export const captureStatus = v.union(
  v.literal('pending'), // written by the phone; Pi hasn't picked it up yet
  v.literal('counting_down'), // Pi claimed it, 3-2-1 on the booth
  v.literal('capturing'), // shutter
  // Shutter done, frame durable on the Pi's disk, upload running in the
  // background. Surfaces treat this as "got it" and move on to the next shot;
  // they don't wait for the upload.
  v.literal('uploading'),
  v.literal('complete'), // frame uploaded successfully
  v.literal('failed'), // capture or upload failed (see error)
);

// Statuses during which the CAMERA is busy with a request. A second request is
// refused while one of these is in flight. `uploading` is deliberately absent:
// by then the shutter has fired, and the next shot may start while the last
// frame is still going up.
export const ACTIVE_CAPTURE_STATUSES: string[] = ['pending', 'counting_down', 'capturing'];

// The shutter fired and the frame is safe on the Pi: what surfaces show as
// "Got it!", whether or not the upload has finished.
export const LANDED_CAPTURE_STATUSES: string[] = ['uploading', 'complete'];
