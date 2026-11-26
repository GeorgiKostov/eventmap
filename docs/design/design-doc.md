# Okolo / eventmap — Design Doc

**AI policy, 2026-10-27:** George requires no metered AI calls. Summaries, extraction,
and copywriting happen only interactively in Codex under his existing subscription while
he is online. Automated refresh uses deterministic parsers and newsletters use templates.
All API and background CLI entrypoints in `lib/extract.js`, plus embeddings, are blocked.
Earlier provider/cost descriptions below are historical and do not authorize re-enabling AI.
See [the decision](../decisions/2026-10-27-no-paid-ai.md).


> Status: living document · Owner: Architect agent · Last updated: 2026-08-16
> This is the "what we're building and why" bible. Read it before significant work.
> Product name: **Okolo** (okolo.events). The working name was *Umkreis* — retired
> (see `docs/decisions/2026-07-10-naming.md`); don't use it in prose.
> Repo: `eventmap`.

---

## 1. What this is

A **location-based event discovery app for the Linz region** (Upper Austria), families-first.
Open a map, see what's happening around you — festivals, kids' events, markets, concerts,
community happenings — pulled from official municipal sources and enriched by AI. Users can
also **scan a physical poster** and the AI turns it into a structured event on the map.

Two audiences, in order:
1. **Consumers (families first):** "never miss something good nearby." High-frequency
   weekly query ("what do we do this Saturday with the kids?"), which is what gives this app
   retention that generic event apps lack.
2. **Organizers / municipalities (B2B2C, later):** "publish once, be found everywhere" —
   we distribute their events to families, to Google (schema.org), and to AI assistants (MCP/API).

## 2. The thesis (why this, why now)

Event discovery is a startup graveyard (IRL, YPlan, Sosh, Google Schemer all died). They died
on **retention** (low frequency) and **supply completeness** (chicken-and-egg), not features.
Full catalog of who tried, who died, who survived, and the DACH/scan-a-poster direct analogs:
`docs/research/competitive-landscape.md`.

Our wedge is the part everyone else skipped: **the events that aren't properly online** —
kindergarten posters, Feuerwehrfeste, municipal PDFs, parish newsletters, small-town Gemeinde
calendars. That data was always too fragmented to aggregate profitably. **An LLM agent that
reads a small-town Austrian Gemeinde site (or a photographed poster) is new** — it didn't exist
when the last generation of event apps died. That's the unlock.

**Families first** because the "what do we do this weekend?" query repeats every week (fixes
retention) and has hard constraints (age, indoor/outdoor, weather, stroller) that Google Maps
answers badly.

**One region at a time.** Win Linz completely (near-total coverage) before expanding. Density
in a bounded area is the whole game; being mediocre-everywhere is how this category kills founders.

**The go/no-go gate is still the four-weekend Linz test:** does ≥30% of good events come from
sources the big aggregators miss, and do people come back weekly? Everything else is downstream.

## 3. Current status (2026-08-16)

**Validation prototype live at [www.okolo.events](https://www.okolo.events), backed by Supabase
Postgres and manually deployed to Vercel from `main`.** The August production audit counted more
than 26,000 published events. Austria is the active refresh scope; existing Bulgarian and German
coverage remains published but paused while the four-weekend Linz test stays the go/no-go gate.
What's live:

- Map browser with viewport-bounded PostGIS queries, date/family/free/indoor/category filters,
  places, saved events, source provenance and structured data-quality reports.
- Google-Maps-style UI: desktop sidebar + map; mobile mini-card → full-screen detail.
- Filters: date (Today/Tomorrow/Weekend/7-days + **calendar range picker**), radius,
  category, indoor/outdoor, time-of-day, for-kids, free.
- Full **EN/DE/BG localization** (IP-country first visit, explicit language picker, persisted manual override; English fallback).
- **AI poster scan** (photo → Gemini-first extraction → factual confirmation → publish) and a
  repeatable registered-source crawl waterfall with deterministic adapters before model extraction.
- **AI-readiness:** valid live `/event/[id]` SSR pages with schema.org/Event JSON-LD; expired URLs
  remain readable noindexed archives without Event markup. Also `sitemap.xml`, `public/llms.txt`, and
  an **MCP server** (`npm run mcp`) exposing search_events/get_event/list_sources.
- Permanent weekend issue pages link every available event and preserve the issue return path;
  event pages show source-backed facts, exact map deep-links, nearby upcoming events and newsletter
  signup. Removed/rejected/unknown rows alone return 404.
- Double-opt-in newsletter, weekly digest/social assets, clearly labelled gold placements, and
  privacy-safe organic/sponsored conversion instrumentation are live. The measurement contract is
  [`docs/ops/advertiser-proof.md`](../ops/advertiser-proof.md).
- Production build and live browser flows pass. **Backend = Supabase Postgres** (`umkreis` schema;
  `lib/db.js` over the transaction pooler); request-time reads are bounded and PostGIS-indexed.

## 4. Architecture

```
data/mined/*.json  (agent mining runs)   ─┐
sources table      (npm run crawl)       ─┼─→ Supabase Postgres (umkreis schema: events, sources, geocache)
poster scan        (/api/scan → confirm) ─┘        │ expiry: ends_at (or start+6h / all-day EOD) < now (Vienna)
                                                   ▼
                    Next.js app — MapLibre + OSM map, filters, detail,
                    /event/[id] JSON-LD pages, sitemap, MCP server
```

**Stack:**
- Next.js 15 (app router, plain JS), MapLibre GL + OpenFreeMap tiles (no Google dependency).
- **Supabase Postgres** via the `postgres` client (transaction pooler), tables in the `umkreis`
  schema (`lib/db.js`, one file). starts_at/ends_at stay Vienna wall-clock TEXT (timezone rule).
- Nominatim geocoding (1 req/s, cached in `geocache`, town-centroid fallback).
- **Deterministic extraction only in app/cron.** AI entrypoints in `lib/extract.js` are
  disabled, regardless of configured keys. Daily Austria refresh uses structured parsers;
  AI-only sources wait for interactive Codex review. Germany and Bulgaria remain paused.


**Key files:**
- `lib/db.js` — the single Supabase/Postgres data-layer boundary: queries, upsert/dedup, expiry,
  nearby search and Vienna-time helpers.
- `lib/geocode.js` — Nominatim + cache + region sanity bounds + town fallback.
- `lib/extract.js` — Gemini-first poster/text extraction with structured outputs and centrally
  controlled provider fallbacks.
- `lib/i18n.js`, `lib/icons.js`, `lib/towns.js` — localization, category icons, town centroids.
- `app/page.js` — the whole client app (map, filters, mini-card, detail, scan flow).
- `app/event/[id]/page.js` — SSR event page + JSON-LD.
- `scripts/seed.mjs` (import mined JSON), `scripts/crawl.mjs` (recrawl sources), `scripts/mcp-server.mjs`.

## 5. Data model (Supabase Postgres)

`events` (core): id, **kind** (event|place, default event), title, description, starts_at, ends_at,
all_day, lat, lng, geo_precision (venue|address|town), venue, address, town, categories (JSON array),
is_free, age_min, age_max, indoor, emoji, photo_path, **opening_hours** (JSON, places only —
`{mon:[["09:00","18:00"]],…}`, `{"always":true}` = always open, null = unknown/not shown), **seasonal** (text, places only, e.g.
"Mai–September"), status (published|expired|rejected), src_kind (crawl|feed|user_photo|manual),
source_name, source_url, content_hash (dedup), created_at, updated_at.

A `place` is an evergreen location (playground, pool, park, trail, indoor play) — no starts_at/
ends_at, never expires, dedup by normalized-title + town (no day component). Category set for
places: playground, pool, park, trail, indoor_play — distinct icons/colors from the 8 event
categories; distinct (circle vs teardrop) map pin, same color/dashed-border precision convention.

`sources`: name, url, kind, town, works, notes, last_crawled.
`geocache`: query → lat/lng/label/hit.

**Rules baked in:** events expire once over (Europe/Vienna-pinned) — places never do; dedup by
normalized-title + day + town for events; facts-only with source linkback (never copy source
prose/images).

## 6. Data sources

> Full pipeline reality (waterfall, tiering, geocoding, dedup, runbook, costs, legal posture):
> [`docs/design/data-pipeline.md`](data-pipeline.md) is the source of truth for current routes,
> scheduled scope, operating limits and dated coverage snapshots. The original 18-source Linz set
> below explains the validation wedge; it is no longer the complete registry.

- **linztermine.at** (city calendar), **familienkarte.at** (Land OÖ — our exact audience),
  **erlebe.enns.at**, **tips.at**, and **14 Gemeinde sites**: Asten, Traun, Leonding, Ansfelden,
  Pucking, St. Marien, Luftenberg, Niederneukirchen, Hargelsberg, Wilhering, Ottensheim,
  Puchenau, Steyregg, Hörsching. (St. Florian = JS-only SPA, uncrawlable → tips.at fallback.)
- **Strategic finding:** most Gemeinde sites run on just two CMS products — **RiS-Kommunal**
  and **GEM2GO**. One integration with those vendors covers hundreds of Austrian municipalities.
- Per-source quirks (which URLs work, JS-only SPAs, familienkarte pagination) are in
  `briefs/mining-brief.md` and the `sources.notes` column.

**More data we can extract next:** ticket/registration links, numeric prices, organizer names,
recurring schedules, opening hours; new source *types* — Gemeinde PDF year-calendars (Claude reads
PDFs natively), parish newsletters, oeticket/Eventbrite APIs for the commercial layer.

## 7. Poster-scan pipeline & model choice

Flow: capture/upload → client downscale (≤1600px) → `/api/scan` → Gemini-first vision with a
structured-output schema (title, date/time resolved to nearest future Vienna date, venue,
categories, is_free, age, per-field confidence) → editable confirm screen (low-confidence fields
flagged) → `POST /api/events` → geocode → live pin.

**Model choice (answers the "Google vs OpenAI vs Anthropic, cheapest+best" question):**
see `docs/decisions/2026-07-10-scan-model-choice.md`. Short version: this is a **cheap,
high-volume vision-OCR + structured-JSON + strong-German** task. **Google Gemini Flash-Lite is the
price/performance leader** (lowest per-image cost, big free tier, strong multilingual OCR, native
JSON schema) — **now wired as the primary in `lib/extract.js`**; **Claude Haiku** is the
quality/instruction-following leader, kept as the fallback;
**OpenAI mini** is the middle. Recommendation: keep the provider abstraction in `lib/extract.js`,
run **Gemini Flash-Lite as primary for cost at scale, Claude Haiku as the fallback** for
low-confidence/hard posters. Do not hardcode a provider in feature code (see AGENTS.md hard rules).

## 8. AI-readiness & the "middleman" strategy

We prepare event data better than the municipalities can, for both search engines and LLMs:
- **schema.org/Event JSON-LD** on every valid live `/event/[id]` (Google event rich results + LLM
  crawlers). Expired pages keep factual archive content and internal discovery links, but remove the
  now-stale Event claim and opt out of indexing.
- **Server-rendered discovery pages** under `/events`: explicit Austrian city hubs, permanent
  today/weekend/kids intents, and rolling city-month pages. They expose real event facts and normal
  leaf links in HTML, no generated filler prose. Each page leads with its exact date window, catchment,
  distinct/family/free counts and data refresh; city-proper rows lead, unknown times stay unknown, and
  only bounded multi-day records may overlap a target date. Thin windows remain noindex; the sitemap
  publishes only inventory-backed canonicals. Event leaves in the sitemap must be dated, described,
  source-linked, undisputed events inside a supported city catchment; verified duplicate leaves use
  permanent redirects to one canonical event. Dated `/weekend/<city>/<friday>` pages remain editorial archives.
- **sitemap.xml**, **llms.txt**, open cursor-paginated **/api/events** JSON, and an **MCP server** so an AI
  assistant can answer "kids events this weekend near Linz" in one tool call, with source attribution
  and canonical Okolo leaf URLs. The public catalog is CDN-cached; Google needs no special AI markup.

**The pitch (B2B2C):** "Your events, entered once, found everywhere — by families on our map,
by Google through our structured pages, by AI assistants through our API." Municipalities can't do
JSON-LD or MCP themselves. Crawling is the bootstrap; the graduation is a **write API / MCP** that
the RiS-Kommunal / GEM2GO "publish event" button feeds directly (no double entry, no scraping).
Every record links back to them (traffic + goodwill). Selling structured/fresh event data to AI
companies becomes viable only *after* we own regional density — which loops back to the Linz test.
There is **no dominant open event-exchange protocol in the DACH region** — that gap is the opening.

**The organic proof loop:** a specific-event Google landing must lead into Okolo rather than end at
one fact. The page shows only source-backed facts, opens the exact event on the map, recommends other
future-starting events nearby, and offers the live newsletter where that city is served or a
one-time city-launch notification elsewhere in the served map countries. Anonymous
first-party events measure the landing, map/source/recommendation clicks, newsletter conversion, and
repeat visits by area/category. Those aggregate results—not personal data—become evidence for later
publisher partnerships and clearly disclosed paid placement. An ended event becomes an honest archive
and discovery handoff; it never keeps a stale scheduled-Event claim merely to preserve traffic.

**The middle layer — trade distribution for supply** (`docs/decisions/2026-07-11-middle-layer-strategy.md`):
the sharpened framing is that we sit *between* events and everyone searching for them, and we **pay for
supply with distribution**. We give organizers the SEO + AI discoverability they can't build themselves
(JSON-LD, sitemap, llms.txt, MCP) plus referral traffic; in exchange they let us index and enrich their
events. The consideration is a capability we have on day one, not audience size we don't — which is how
we offer real value before we're big. The `source_url` linkback we already owe (facts-only hard rule) *is*
the payment. Two guardrails are load-bearing: (1) the traffic is **back-loaded** — its value to suppliers
depends on us owning demand density first, so this does not replace the Linz test, it depends on it; and
(2) **doing the distribution job too well makes us skippable** (Google/AI answer straight from `source_url`),
so the middle layer is only defensible bolted onto an *owned, retained family audience* + aggregation/curation
the bare source can't replicate — never as pure pass-through pipes. The barter bites hardest on the
**commercial/semi-commercial** long tail (venues, festivals, paid workshops) who want reach; civic
micro-events we simply crawl. Nearest build expression is a **"claim your event"** flow — post-validation.

## 9. UI model

> **Source of truth for tokens, marker grammar, and control vocabulary:
> [`design-system.md`](./design-system.md).** This section is the product-level summary; the design
> system is the binding spec every new UI must conform to.

- **Desktop:** fixed left sidebar (list / filters / detail) + map fills the rest. Selecting an
  event flies the map to the pin and shows detail in the panel — never covers the map edge-to-edge.
- **Mobile:** tap a pin → compact **mini-card** (title, time, venue, distance, "Learn more") →
  full-screen detail (Google-Maps pattern). Bottom chip bar for date filters; sheet for filters/list.
- Clean **light theme**, teardrop pins in category colors with white SVG icons; same icons on
  chips, list rows, detail tags. Category set: family, festival, market, music, party, culture, food,
  sport, workshop.
- **Filter hierarchy:** result kind → date shortcuts/range (today is the default opening lens) → persistent family constraints
  (kids, indoor, free) → advanced distance, setting, time, and category controls. A selected
  calendar range uses a connected accent fill in the picker and a quiet accent rail on matching
  event rows; overlapping events that began before the range are grouped as ongoing and carry the
  same localized ongoing badge in quick preview/detail. Places remain date-neutral.
- **Seasonal discovery:** Christmas markets, Advent/Christmas, Halloween, New Year, Easter,
  Valentine's Day and Fasching use matching icons on filters, pins, rows and details. Filters
  combine with OR while preserving the map area, search, dates and other constraints. Promotion
  appears and retires automatically by Vienna-local season; factual event history is preserved.
  Conservative title rules run before server limits and aggregation. The weekly editorial pass
  reviews upcoming seasons, and newsletter visuals reflect actual picks and issue dates.
  See `docs/ops/seasonal-discovery.md` and `docs/decisions/2026-10-17-seasonal-lifecycle.md`.
- **Map density + marker grammar** (full spec: [`design-system.md`](./design-system.md)): resolve
  locations first; collapse conservative same-title+town occurrences into a series anchored at the
  strongest resolved venue; collapse safe same-venue groups next; then feed the remaining
  representatives into neutral, count-labelled geographic clusters at regional zoom. Neighborhood
  zooms reveal the full markers and series dates are navigable from detail. **The hard cap:** a pin
  encodes at most color = category · shape = kind (teardrop event / circle place — no third shape) ·
  one optional trust badge · optional dashed approx halo; selection is the only thing that adds a
  ring/scale. "Many" (venue group *or* series) is the ink count badge, not a distinct silhouette.
  User-submitted pins carry a small `--community` corner badge — the same token used in the list and
  legend. A compact collapsible legend explains every signal in use.
- **Places (kind='place'):** top-level **Events | Orte | Alle** toggle chip (default Alle) next to
  the date chips — filters both the list and the map pins. Date chips and time-of-day filters never
  hide places; radius/category/free/kids/indoor-outdoor filters apply to both kinds. Places render
  as a **circle pin** (vs the event teardrop) in their own category color, same white-icon/dashed-
  precision-border convention. List view groups events by day as usual, then places in an unheaded-
  by-date "Orte"/"Places" section sorted by distance. Detail view swaps the date row for an
  opening-hours block — "Jetzt geöffnet/geschlossen" (or "Immer geöffnet" if no hours set) with an
  expandable full-week table — and drops the calendar-export action (places have no date).
- **Add-a-place** (top-right menu, third entry): same confirm-screen shell as add-event/scan, minus
  date/time, plus opening-hours (per-day time inputs or an "always open" toggle) and a seasonal note.
  Location is set either by typing an address (server-side geocode, as events do) or by an
  **Address | Auf Karte setzen** tab that switches to a **pin-drop map** — drag the map under a
  fixed center pin, Google-Maps style, then "Position bestätigen". The same pin-drop component
  reactively appears after publishing any event/place whose geocode resolved to only town-level
  precision, letting the user drag-refine the pin (re-submits with explicit lat/lng, which updates
  the just-created row via its existing content-hash match rather than creating a duplicate).

### Account and contribution identity

- **Discovery stays open.** Browsing, signed-out local saves and closed-enum anonymous reactions do
  not require an account. Google OAuth or an email magic link is required only when a visitor starts
  an event contribution through the plus button, manual form, pasted link or poster scan.
- The same sign-in surface lives in the top-right actions menu. After sign-in, existing local saves
  migrate once to a private account favorites list and subsequent saves sync across devices.
- Every accepted event upsert records a private contribution row keyed by the Supabase user UUID;
  the account surface lists that user's submitted events. This is ownership/tracking, not public
  organizer verification, and duplicate submissions may point multiple contributors at one event.
- Authorization requires both a signed, unexpired JWT and its still-active Supabase session. All
  account mutations are same-origin, private tables are inaccessible through the Data API, and
  network/account/email/global quotas, honeypots and account-bound extraction proofs bound abuse.
- The validation slice deliberately has no password, profile, comments, public activity feed,
  gamification or reminder system. Account/favorite/contribution data is processed to provide the
  requested service (GDPR Art. 6(1)(b)); newsletter consent remains separate.

## 10. Deployment

- **GitHub Pages: won't work** (static only; we need a Node server for API/SSR/DB).
- **Vercel production is live** at `https://www.okolo.events`. Git auto-deploy is disabled;
  verified releases use `vercel deploy --prod --yes`, followed by live flow and error-log checks.
- **Backend = Supabase Postgres** (done): dedicated project `eventmap`, `umkreis` schema,
  transaction-pooler connection, PostGIS geometry/indexes. Writes persist across serverless instances.
- Env vars: `DATABASE_URL` (Supabase pooler, **required**);
  `NEXT_PUBLIC_SUPABASE_URL` + `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` (account auth);
  `GEMINI_API_KEY` (scan primary) /
  `ANTHROPIC_API_KEY` (fallback where enabled); `NEXT_PUBLIC_BASE_URL` for canonical/share links;
  mail/admin/social secrets for their respective server-only features.
- **Crawl automation is live in GitHub Actions:** deterministic Austria sources daily and a
  Gemini-only Austria LLM lane weekly, with prepaid-balance and request-count circuit breakers.
- Poster uploads are intentionally transient extraction inputs in `/tmp` and are deleted after use;
  source images are neither retained nor republished.

## 11. Open questions / risks

1. Retention — the category-killer. Account-synced favorites are built; reminders + private events
   (invites are a viral+retention loop) remain the larger levers and are not yet built.
2. Does Familienkarte / Land OÖ respond to a partnership ask? (Cheapest legal path to their data,
   and first B2B contact.) Not yet attempted.
3. Is "family-friendly" a filter or the *default lens*? If test users only touch family events,
   the whole product should default to it.
4. Scan is a donation-to-the-commons unless it delivers private value first (reminder for *you*).
   Watch that the scan flow isn't altruism-only.
5. We are the supply engine for the first 6–12 months (walking Linz photographing posters). Budget
   for that emotionally.
6. **Self-disintermediation.** The middle-layer/AI-readiness strategy (§8) is double-edged: perfect
   JSON-LD lets Google and AI assistants answer straight from the `source_url` and skip us entirely.
   The plumbing is not the moat — aggregation + family lens + retained audience is. Watch that we don't
   optimize ourselves out of the loop we're trying to own.

See `internal/tasks/todo.md` for the actionable queue and `docs/decisions/` for locked calls.
