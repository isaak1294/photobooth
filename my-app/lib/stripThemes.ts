// Strip frames (print themes) the screens can offer or default to. `key` must
// exist in THEMES in photobooth_print.py — that's what the Pi's print agent
// looks up; an unknown key there falls back to the event default, so add the
// Python side first. The colours here only paint chips and badges; the strip's
// real look is defined in Python.
//
// The prepaid kiosk's "Preview frames" overlay shows public/frames/previews/
// <key>.jpg, rendered by the print code itself. After adding or changing a
// theme, regenerate them from the repo root:
//   python3 photobooth_print.py --previews my-app/public/frames/previews
export const STRIP_THEMES = [
  { key: 'thunderfest', label: 'Thunderfest', bg: '#003a70', fg: '#ffb81c' },
  { key: 'vikes', label: 'Go Vikes', bg: '#ffb81c', fg: '#003a70' },
  { key: 'popflash', label: 'Popflash', bg: '#ffde03', fg: '#000000' },
  { key: 'midnight', label: 'Midnight', bg: '#000000', fg: '#ffffff' },
  { key: 'inspire', label: 'Inspire', bg: '#3b536d', fg: '#7ebec5' },
  { key: 'classic', label: 'Classic', bg: '#ffffff', fg: '#191919' },
] as const;

export type StripTheme = (typeof STRIP_THEMES)[number];

export function findStripTheme(key: string | null | undefined): StripTheme | undefined {
  return STRIP_THEMES.find((t) => t.key === key);
}
