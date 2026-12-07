import { BoothApp } from '@/components/booth/BoothApp';
import { findStripTheme } from '@/lib/stripThemes';

// GET /free-booth[?key=…][&theme=…] — the booth screen for events paid up front.
// Same screen as /booth, but every session it mints is `prepaid`, so guests
// shoot with no Square payment even while SQUARE_PRICE_CENTS is set, and each
// session carries a default strip frame (Inspire unless ?theme= names another),
// which phone-started strips print in.
//
// Gate it with KIOSK_PREPAID_KEY (Vercel + Convex), exactly like
// /prepaid-kiosk, at any event that also charges, and bookmark
// /free-booth?key=… on the booth machine.
export const dynamic = 'force-dynamic';

const DEFAULT_FREE_THEME = 'inspire';

export default async function FreeBoothPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const key = typeof params.key === 'string' ? params.key : null;
  const requiredKey = process.env.KIOSK_PREPAID_KEY;
  if (requiredKey && key !== requiredKey) {
    return (
      <main className="flex min-h-dvh items-center justify-center px-8 text-center font-bold uppercase">
        This booth needs ?key=… (KIOSK_PREPAID_KEY).
      </main>
    );
  }
  const theme =
    findStripTheme(typeof params.theme === 'string' ? params.theme : null) ?? findStripTheme(DEFAULT_FREE_THEME)!;
  return <BoothApp free={{ key: requiredKey ? key : null, theme }} />;
}
