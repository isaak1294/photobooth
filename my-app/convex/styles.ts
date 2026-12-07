import { v } from 'convex/values';
import { mutation, query } from './_generated/server';
import { IDENTITY_SUFFIX } from './identity';

// The style buttons the phone shows. Ordered, and `active` lets you hide one
// that stops looking good on your team's faces without deleting the row.
// Pass the session token to also get that session's custom themes — presets
// (no sessionId) are global, derived themes are visible only to their session.
export const listStyles = query({
  args: { token: v.optional(v.string()) },
  returns: v.array(
    v.object({
      _id: v.id('styles'),
      name: v.string(),
      order: v.number(),
      custom: v.boolean(),
    }),
  ),
  handler: async (ctx, args) => {
    const session = args.token
      ? await ctx.db
          .query('sessions')
          .withIndex('by_token', (q) => q.eq('token', args.token!))
          .unique()
      : null;

    const styles = await ctx.db.query('styles').collect();
    return styles
      .filter((s) => s.active)
      .filter((s) => s.sessionId === undefined || (session !== null && s.sessionId === session._id))
      .sort((a, b) => a.order - b.order)
      .map((s) => ({ _id: s._id, name: s.name, order: s.order, custom: s.sessionId !== undefined }));
  },
});

// Convenience seeder — run from the dashboard or `npx convex run styles:seedStyles`
// (add --prod for production). Idempotent and safe to re-run while tuning
// prompts: presets are matched BY NAME and updated in place, so their ids — and
// every past render that points at them — survive. A preset dropped from this
// list is deactivated, not deleted, for the same reason.
export const seedStyles = mutation({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    // Presets only — session-scoped custom themes belong to guests.
    const presets = (await ctx.db.query('styles').collect()).filter((s) => s.sessionId === undefined);

    // Each prompt describes only the LOOK; the shared IDENTITY_SUFFIX
    // (identity.ts) carries the people-preservation rules, so the presets and
    // derived custom themes always enforce the same ones.
    const seeds = [
      {
        name: 'Professional',
        prompt:
          'Retouch this photo into a polished professional studio portrait: clean flattering soft lighting, subtle business attire, crisp editorial color, LinkedIn-quality.' +
          IDENTITY_SUFFIX,
        order: 0,
      },
      {
        // A LinkedIn-style headshot that has to work for a group too. Wardrobe
        // swaps tend to fire only on a single subject once the identity suffix
        // locks the composition (see Vintage), so this names EVERY person
        // explicitly and asks for a team photo when there are several.
        name: 'Formal',
        prompt:
          'Turn this into a formal professional headshot, the kind used for a LinkedIn profile picture, applied to every single person in the frame. ' +
          'Dress each person in tailored business formal attire — a dark suit jacket over a crisp collared shirt or blouse, or a sharp blazer — neat and well-fitted. ' +
          'Replace the background with a clean seamless studio backdrop in soft neutral grey with a subtle gradient. ' +
          'Use soft, even studio lighting that lights every face equally, crisp focus on every face, natural skin tones, and a polished corporate color grade. ' +
          'If there are several people, present them together as a professional team photo, each person formally dressed and evenly lit.' +
          IDENTITY_SUFFIX,
        order: 1,
      },
      {
        name: 'Ghibli',
        prompt:
          'Transform this photo into a hand-painted Studio Ghibli style anime illustration: soft watercolor shading, warm cinematic light, gentle painterly background.' +
          IDENTITY_SUFFIX,
        order: 2,
      },
      {
        name: 'Vintage',
        prompt:
          'Transform this into a heavily stylized 1970s vintage photograph: strong warm amber-orange color cast, heavily faded low-contrast film look, coarse visible film grain, light leaks and a pronounced soft vignette, period wardrobe in earthy 70s tones. Nostalgic, unmistakably retro and exaggerated.' +
          IDENTITY_SUFFIX,
        order: 3,
      },
      {
        name: 'Valentine',
        prompt:
          'Transform this into a romantic Valentine’s Day themed photo: soft warm pink-and-red color palette, dreamy glowing light, floating heart-shaped bokeh, delicate rose petals and subtle hearts in the background, tender romantic mood.' +
          IDENTITY_SUFFIX,
        order: 4,
      },
    ];
    for (const seed of seeds) {
      const match = presets.find((s) => s.name === seed.name);
      if (match) await ctx.db.patch('styles', match._id, { prompt: seed.prompt, order: seed.order, active: true });
      else await ctx.db.insert('styles', { ...seed, active: true });
    }
    for (const preset of presets) {
      if (!seeds.some((seed) => seed.name === preset.name)) {
        await ctx.db.patch('styles', preset._id, { active: false });
      }
    }
    return null;
  },
});
