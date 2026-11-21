# Brief: review every English text in the Okolo web app (Gemini 4 Neon, 2026-11-21)

**This is a read-only review. Do not create, edit or delete any file. Answer in your reply only.**

## The product
Okolo (okolo.events) is a mobile-first web map of events around you, starting in the Linz region of
Austria, families first. A visitor opens it, sees pins and a list of events near them, filters by date,
category, "free", kids' ages and seasons, opens an event card (facts + our own short description + a
link to the official source), can mark "Interested", report a problem with a closed list
(cancelled / wrong time / wrong info / not free), search for a town, and sign up for a weekend
newsletter. There are no accounts. There is also a partner page for festivals that want a branded map.

## Audience and tone
- English is shown to visitors whose browser is not German or Bulgarian: expats and international
  families in Upper Austria, tourists, and English-speaking parents. Many are not native speakers.
- Tone: warm, plain, short, concrete. No marketing fluff, no jargon ("geocoded", "source crawl",
  "venue centroid"), no exclamation marks except where clearly earned.
- Screens are phones first (375 px wide). Buttons and chips must stay short; a line that is too long
  gets rewritten, not shrunk.
- Keep the brand name "Okolo" unchanged. Never use the word "Umkreis".
- Keep the closed report options as closed choices; do not suggest free-text fields.

## Files to read
1. `lib/i18n.js` — the `en:` block (about lines 321–618) holds the UI strings. Read the `de:` block
   (lines 21–320) only to understand intent where the English is unclear.
2. `app/page.js` — the main map app (large). See where each key is used, and find English text that is
   hard-coded instead of going through `STRINGS` (labels, aria-labels, placeholders, empty states,
   toasts, error messages, tooltips).
3. Also scan for hard-coded English: `app/newsletter-signup.js`, `app/newsletter/preferences/*.js`,
   `app/event/[id]/page.js`, `app/events/seo-page.js`, `app/events/weekend-highlights.js`,
   `app/events/methodology/page.js`, `app/weekend/[city]/**/page.js`, `app/partners/partner-showcase.js`,
   `app/partners/demo/partner-demo.js`, `app/layout.js`, `app/manifest.js`.

## What I want
A. **Unclear or weak texts.** Every English string that is unclear, ambiguous, too long for a phone,
   inconsistent with another string, grammatically off, awkward for a non-native reader, or that
   leaks internal/technical wording. Table columns:
   `key or file:line | where it appears | current text | problem | option 1 | option 2 | option 3 (optional)`.
   Give a severity per row: **High** (a user could misunderstand or get stuck), **Medium** (clumsy or
   inconsistent), **Low** (polish). Sort High first.
B. **Terminology.** One term per concept across the whole set (e.g. event / listing / tip / pick;
   interested / saved / bookmarked; filter / chip; venue / place / location; source / official page).
   List each concept, the variants you found with their keys, and the one term you recommend.
C. **Onboarding and first-run.** Judge what a first-time visitor sees in their first 10 seconds:
   does the app explain what it is, what the pins/colours/badges mean, what "Interested" does without
   an account, where the data comes from, and how to find another town? Say whether a light first-run
   hint, an empty-state line or a one-screen "how it works" is needed, and draft the exact text for
   each you recommend (max 3 short hints; each under 90 characters; give 2 options each). Point to the
   empty states and zero-result states that need better guidance.
D. **Hard-coded English** that should move into `lib/i18n.js` (file:line + the text), so German and
   Bulgarian users do not see English.
E. **Top 10** changes you would ship first, in one short list.

Be specific and quote the current text exactly. Do not rewrite strings that are already fine.
