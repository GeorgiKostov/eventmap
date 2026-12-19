# Scheduled crawl — no paid AI

As of 2026-10-27, `.github/workflows/crawl.yml` refreshes **Austria only**, using
`node scripts/crawl.mjs --country AT --mode structured` at **03:17 UTC daily** (off the hour: GitHub delayed the old 04:00 slot by 7–8h)
(05:00 Vienna in winter, 06:00 in summer). Manual dispatch uses the same fixed mode.
The weekly paid lane, model budget and model credentials are removed.

## Behavior

- Only known deterministic sources enter the scheduled lane. JSON-LD, iCal, RSS and
  CMS adapters continue to work; source cadence, caching, geocoding, expiry and SEO
  refresh are unchanged. Germany and Bulgaria remain paused.
- AI-only and unknown-route sources stay registered but are deliberately deferred.
  Review them in Codex while George is online or add an authorized deterministic
  adapter. Do not silently mark them broken or delete their existing events.
- All automated model entrypoints in `lib/extract.js` and embeddings reject with
  `AUTOMATED_AI_DISABLED`, even with old credentials or provider overrides. Digest
  copy returns null so existing deterministic newsletter templates remain available.
- A crawl requesting an AI fallback leaves the source due, without changing its
  statistics. The process defers subsequent AI attempts; structured work continues.
- One workflow run at a time respects geocoding limits. Never run overlapping local
  crawls against the same geocoder/IP.

## Page cache and database hours

Neon Free stops the database once 100 compute hours are used in a month (about 3.3 a day), and it
only sleeps after five minutes without a query. Crawlers request thousands of event pages a day, so
**a page a crawler can reach must not query Postgres per view.**

- Event pages read compressed cache entries of 50 ids (`lib/event-landing-cache.js`). One miss loads 500
  ids with one query and fills all of them. Vercel's runtime cache silently drops the least recently read
  entries when full (~100 MB measured 2026-12-19; plain JSON needed ~180 MB, packed ~25 MB), so keep them packed. "Coming up nearby" is one entry per ~10 km square.
- City lists and weekend pages read `lib/public-page-cache.js`. The key holds the date range, so
  midnight moves to a new entry without a rebuild. Ended events are filtered per request.
- `scripts/refresh-seo.mjs` runs after each crawl: it flushes what changed since the last flush
  (`updated_at`), then refills it, plus today's and tomorrow's lists, while the database is awake.
  `upsertEvent` leaves unchanged rows untouched, so `updated_at` means a real change. Keep it that way.
- Any script that edits events or a frozen weekend issue directly should end with
  `npm run refresh:seo`. Without it a weekend page can lag twelve hours, an event page until the next crawl.
- After a deploy that changes a cache key or the stored columns, run `npm run refresh:seo -- --all` once.
- New crawler-facing page? Read through `persist()` (`lib/persistent-cache.js`), never `lib/db.js`
  (`test/page-cache.test.mjs` checks the existing ones).

## Required workflow secrets

Only `DATABASE_URL` (Neon) and `ADMIN_TOKEN` (SEO invalidation). No Gemini,
Anthropic, OpenAI or xAI credential belongs in a workflow. The newsletter workflow
also has no AI credentials and uses template copy.

## Interactive summaries

Ask Codex to review approved source facts and write summaries within the active chat,
using the existing subscription. Existing seed-compatible JSON remains the import
format; preserve source URLs, reliable dates, original descriptions and source authorization.
No API billing or unattended model/CLI fallback is authorized. This does not create a
new background automation or promise that AI-only sources refresh while George is offline.

## Verification and costs

Run the workflow guard tests and the no-AI regression tests before publishing changes.
No paid model calls are needed for testing. Existing hosting, database, mail and Actions
compute are separate services; this policy guarantees no model calls from guarded code,
not zero infrastructure billing. API usage already incurred cannot be undone.

## Troubleshooting

An empty result is not automatically success: confirm the expected parser ran and compare
against a known source. The existing systemic zero-yield alarm, recovery-probe accounting,
and per-source logs still apply. A source requiring AI is intentionally left due, not an
error to fix by adding a model key. Do not restore paid behavior without George's approval.
