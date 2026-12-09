# Weekly Automation Pipeline (The Thursday Flow)

**AI policy, 2026-10-27:** George requires no metered AI calls. Summaries, extraction,
and copywriting happen only interactively in Codex under his existing subscription while
he is online. Automated refresh uses deterministic parsers and newsletters use templates.
All API and background CLI entrypoints in `lib/extract.js`, plus embeddings, are blocked.
Earlier provider/cost descriptions below are historical and do not authorize re-enabling AI.
See [the decision](../decisions/2026-10-27-no-paid-ai.md).


> Status: **SHIPPED 2026-07-14** · Owner: Architect agent
> This spec defines the automation pipeline for the weekly Okolo growth engine. We automate each
> live Austrian edition after fail-closed checks; social distribution stays manual.
>
> **What exists now** (the strategy around it: `internal/docs/strategy/growth-system.md`):
> | Piece | Where |
> |---|---|
> | City/area channel registry (10 cities, DE + BG) | `lib/city-channels.js` |
> | Top-5 weekend selection query | `lib/db.js` → `weekendPicks()` |
> | Deterministic template copy — AI writer disabled | `lib/extract.js` → `writeDigestCopy()` |
> | Digest assembly + frozen weekly snapshot + caption + email HTML | `lib/digest.js` |
> | Carousel cards, 1080×1350, Latin + Cyrillic | `GET /api/social/card?channel=&slide=` |
> | The desk (review, drop a pick, download cards, copy caption, send) | `/admin/thursday` (password login, session cookie) |
> | CLI (`npm run digest -- --all --cards ./out --send`) | `scripts/weekly-digest.mjs` |
> | Thursday cron — fresh live-edition prepare at 09:11 UTC, guarded sends at 14:11 UTC (off the hour; on-the-hour slots ran ~7h late) | `.github/workflows/weekly-digest.yml` |
>
> Deviations from the plan below, and why: the "Top 5" is a **frozen snapshot** per city per weekend
> (so the cards, the caption and the email can never disagree, and a card request can't re-trigger a
> paid AI call); the ZIP download became per-card links (a ZIP needs a bundler dep for six files you
> right-click anyway); and the send button refuses with a 503 when no mail provider is set (Resend or
> SMTP) rather than reporting a success that never left the building.

## 1. Goal & Philosophy

**Pick policy (2026-11-12):** selection rules, the pre-publish check and the editorial checklist
for any human or AI editor are in [`editorial-picks.md`](editorial-picks.md). §2A below is the
original spec. The live rank order is in that doc and `lib/pick-policy.js`.

**Wednesday routine (Claude Code since 2026-11-18, procedure in [`weekly-issue-routine.md`](weekly-issue-routine.md)):**
the Wednesday 16:00 Europe/Vienna task `okolo-weekend-issue` prepares the issues, publishes carousel + reel, and reviews upcoming Austrian seasons, source-backed coverage,
promotion/retirement and matching newsletter visuals before issue preparation. Follow
[`seasonal-discovery.md`](seasonal-discovery.md). Its separately authorized social publishing
is limited to configured city targets; it does not send subscriber email. The Thursday GitHub
prepare/send cadence and delivery guards below remain unchanged.

The growth strategy relies on a weekly rhythm: every Thursday afternoon, each live city receives its
best local family and general event picks for the upcoming weekend.

**The Rule:** We automate asset generation and the confirmed live-edition email lists, but we **do not
automate social posting**. Auto-posting bots get banned from local Facebook/WhatsApp groups. The
email job sends only a fresh issue with at least five still-eligible, unchanged events. Recurring
delivery is edition-based: only subscribers who explicitly selected a live city edition can be
sent through the desk, API, or CLI. Other visitors may join a city launch waitlist, which is never a
digest audience.

## 2. Core Components to Build

### A. The "Top 5" Selection Query
A backend utility that queries Supabase for the best events this weekend.
- **Filters:** `kind = 'event'`, `starts_at` between Friday 12:00 and Sunday 23:59 (Vienna time).
- **Location:** Within the selected channel's radius.
- **Tags:** Must be family-friendly.
- **Ranking:** Prioritize `is_free=true`, high-quality venues, and community-submitted events.
- **Output:** An array of 5 event objects.

### B. Social Asset Generator (`next/og`)
We will reuse Next.js's built-in ImageResponse (`next/og`) to generate beautiful 1080x1350 (Instagram Portrait) PNG cards dynamically from our data. No Photoshop needed.
- **Endpoint:** `GET /api/admin/social-cards?events=[id1,id2,id3,id4,id5]`
- **Design:** A carousel. 
  - Slide 1 (Cover): "Familien-Wochenende in Linz [Dates]" with Okolo branding.
  - Slides 2-6: One card per event featuring the category icon, title, day/time, venue, and a "gratis" badge if applicable.
- **Caption Generator:** A function that outputs a copy-pasteable caption summarizing the 5 events with relevant local hashtags (`#linzmitkindern`, `#wochenende`).

### C. Newsletter Generator
A script that takes the same "Top 5" array and injects it into a clean, branded HTML email template.
- **Integration:** Connects to an email provider (Resend, Mailgun, or Nodemailer).
- **Delivery:** The system rebuilds the issue Thursday morning and automatically sends it five hours
  later if every unattended-send guard passes. Right after the prepare, the live app mails each
  issue to the operator only (Vercel `NOTIFY_TO`, subject `[Vorschau] …`;
  `trigger-weekly-newsletter.mjs --preview`), so George reviews the real email and fixes picks on
  the desk before the 14:11 UTC send. The desk still supports preview, edits, test mail and a
  manual retry.

### D. The Admin Dashboard (`/admin/thursday`)
A hidden, password-protected route in the Next.js app where you manage this workflow.
- **View:** Shows the 5 selected events (with options to swap one out if the algorithm picked a bad one).
- **Action 1 (Social):** A "Download Social Assets" button that gives you a ZIP file of the 6 PNG cards and copies the caption to your clipboard.
- **Action 2 (Newsletter):** Preview and test the HTML email; optionally send immediately instead of
  waiting for the guarded scheduled delivery.

## 3. The Thursday Workflow (George's Job)

Once built, your Thursday afternoon will look like this:

1. **15:00:** Open `okolo.events/admin/thursday`.
2. **15:01:** Review the 5 auto-selected events. Swap any if needed.
3. **15:02:** Click "Download Social Assets". The 6 PNGs and caption are on your phone/laptop.
4. **15:03:** Open Instagram, select the 6 images, paste the caption, and post to `okolo.linz`. Share to the Facebook Page.
5. **15:05:** Open WhatsApp/Facebook Groups, write a human message ("Hey everyone, here are the 5 best things for the kids this weekend..."), and drop the link.
6. **16:00 Vienna (summer):** Each confirmed live-edition list is sent automatically. A city with no
   audience is a clean no-op; if you already sent one manually, its delivery ledger skips that city.

**Total time:** 10 minutes.
**Impact:** Reaches the newsletter list, Instagram followers, and local community groups simultaneously with zero manual design work.

## 4. Next Steps for Implementation
When we are ready to build this, we will execute in this order:
1. Build the Top 5 Supabase query.
2. Build the `/admin/thursday` UI (behind a basic auth guard).
3. Build the `next/og` carousel generator endpoint.
4. Wire up the email drafting step.
