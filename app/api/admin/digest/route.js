import { revalidateTag } from 'next/cache';
import { NextResponse } from 'next/server';
import { getChannel, CHANNELS } from '../../../../lib/city-channels.js';
import {
  loadOrBuildDigest,
  loadDigest,
  saveDigest,
  applyDrop,
  applyReplace,
  applyReorder,
  poolFor,
  sectionsOf,
  renderNewsletter,
  renderCaption,
  DIGEST_MIN,
} from '../../../../lib/digest.js';
import { confirmedSubscribers, metaGet, metaSet, weekendEventsByIds } from '../../../../lib/db.js';
import { sendNewsletter, mailConfigured } from '../../../../lib/mail.js';
import { isAdmin, bearerTokenValid } from '../../../../lib/admin-auth.js';
import { automaticDigestProblem, automaticDigestRequestAllowed } from '../../../../lib/digest-auto-send.js';
import { newsletterEdition } from '../../../../lib/newsletter-market.js';

// The Thursday flow's engine (docs/ops/weekly-automation.md). One route:
//   GET                → the frozen weekly snapshot + caption + email preview + audience size
//   POST regenerate    → rebuild the picks (new AI copy), overwrite the snapshot
//   POST drop          → remove a bad pick and re-freeze (George's editorial veto)
//   POST replace       → swap ONE pick for the next-best candidate in its strand
//   POST reorder       → move ONE pick up/down within its strand
//   POST send          → mail the digest to this city's confirmed subscribers
//
// drop/replace/reorder are the editorial layer: each edits the frozen snapshot
// in place and re-freezes it, with NO AI call — only `regenerate` rebuilds.
//
// Operator sends remain available, while the Thursday service caller may use
// only the guarded live-edition paths below. Unattended delivery fails closed
// on a stale snapshot, thin inventory, or any changed/ineligible event.
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const BASE = (process.env.NEXT_PUBLIC_BASE_URL || 'https://okolo.events').replace(/\/$/, '');
const unsubUrl = (sub) => `${BASE}/api/subscribe/unsubscribe?token=${sub.token}&lang=${sub.lang || 'de'}`;
const preferencesUrl = (sub) => `${BASE}/newsletter/preferences?token=${sub.token}&lang=${sub.lang || 'de'}`;
const sentKey = (slug, friday) => `sent:digest:${slug}:${friday}`;

// Delivery follows the subscriber's explicit edition choice, never a later
// inference from their coordinates. A digest for the wrong city is worse than
// no digest.
function audienceFor(channel, subs) {
  return subs.filter((subscriber) =>
    subscriber.subscription_kind === 'edition' && subscriber.channel_slug === channel.slug,
  );
}

async function snapshot(channel, { force = false } = {}) {
  const digest = await loadOrBuildDigest(channel, { force });
  const subs = await confirmedSubscribers();
  const newsletterSupported = Boolean(newsletterEdition(channel.slug));
  const audience = newsletterSupported ? audienceFor(channel, subs) : [];
  const sentAt = await metaGet(sentKey(channel.slug, digest.window.friday));
  const preview = renderNewsletter(digest, {
    unsubscribeUrl: `${BASE}/api/subscribe/unsubscribe?token=PREVIEW`,
    preferencesUrl: `${BASE}/newsletter/preferences?token=PREVIEW`,
  });
  return {
    digest,
    // The strands, grouped exactly as the mail/page/caption render them. Computed
    // here rather than in the desk because sectionsOf lives in lib/digest.js,
    // which imports the DB layer — a client component can't touch it. It also
    // keeps ONE definition of where a strand starts and ends, so the desk's
    // up/down buttons can't drift from applyReorder's swap-within-strand rule.
    sections: sectionsOf(digest.items, channel.lang).map((g) => ({
      key: g.key,
      title: g.title,
      ids: g.items.map((it) => it.id),
    })),
    caption: renderCaption(digest),
    subject: preview.subject,
    html: preview.html,
    cards: Array.from({ length: digest.items.length + 1 }, (_, i) => `/api/social/card?channel=${channel.slug}&slide=${i}`),
    audience: audience.length,
    newsletterSupported,
    sentAt,
  };
}

export async function GET(req) {
  const { searchParams } = new URL(req.url);
  if (!isAdmin(req)) return NextResponse.json({ error: 'forbidden' }, { status: 403 });
  const channel = getChannel(searchParams.get('channel') || 'linz');
  if (!channel) return NextResponse.json({ error: 'unknown channel' }, { status: 400 });
  revalidateTag('digest'); // opening the desk can freeze a new issue
  return NextResponse.json({
    channels: CHANNELS.map((c) => ({ slug: c.slug, label: c.label, handle: c.handle, lang: c.lang })),
    ...(await snapshot(channel)),
  });
}

export async function POST(req) {
  const body = await req.json().catch(() => ({}));
  const requestedChannel = body.channel || 'linz';
  const automatic = automaticDigestRequestAllowed(body, requestedChannel, bearerTokenValid(req));
  if (!isAdmin(req) && !automatic) return NextResponse.json({ error: 'forbidden' }, { status: 403 });
  const channel = getChannel(requestedChannel);
  if (!channel) return NextResponse.json({ error: 'unknown channel' }, { status: 400 });
  // Any action may rewrite the frozen issue, whose public page is cached. Next
  // applies the flush when this request finishes, so after the write below.
  revalidateTag('digest');
  // The service token is intentionally narrower than an operator session: it
  // may trigger only a scheduled live-edition send, never edit picks, target a
  // paused city, or force a duplicate mailing.

  if (body.action === 'regenerate') {
    return NextResponse.json(await snapshot(channel, { force: true }));
  }

  if (body.action === 'drop') {
    const digest = await loadOrBuildDigest(channel);
    await saveDigest(applyDrop(digest, body.id));
    return NextResponse.json(await snapshot(channel));
  }

  if (body.action === 'replace') {
    const digest = await loadOrBuildDigest(channel);
    // Unknown id vs. exhausted strand are different failures — applyReplace
    // returns null for both, so distinguish them here (a pick regenerated away
    // in another tab is a 404, not "nothing left to swap in").
    if (!digest.items.some((it) => it.id === String(body.id))) {
      return NextResponse.json({ error: 'item not in current digest — it may have been regenerated away' }, { status: 404 });
    }
    // The candidate pool for the SNAPSHOT's weekend, not for "now": editing a
    // frozen issue must draw from the same window it was built from.
    const next = applyReplace(digest, body.id, await poolFor(channel, digest.window));
    if (!next) {
      return NextResponse.json(
        { error: 'nothing left to swap in for this strand — drop the pick instead' },
        { status: 409 },
      );
    }
    await saveDigest(next);
    return NextResponse.json(await snapshot(channel));
  }

  if (body.action === 'reorder') {
    if (body.dir !== 'up' && body.dir !== 'down') {
      return NextResponse.json({ error: 'dir must be up or down' }, { status: 400 });
    }
    const digest = await loadOrBuildDigest(channel);
    const next = applyReorder(digest, body.id, body.dir);
    // Already at the edge of its strand — a no-op, not a failure. Return the
    // snapshot unchanged so the desk simply doesn't move.
    if (!next) return NextResponse.json(await snapshot(channel));
    await saveDigest(next);
    return NextResponse.json(await snapshot(channel));
  }

  if (body.action === 'send') {
    if (!newsletterEdition(channel.slug)) {
      return NextResponse.json({ error: 'newsletter delivery is not live for this edition' }, { status: 400 });
    }
    const audience = audienceFor(channel, await confirmedSubscribers());
    // A live edition may not have a subscriber yet. That is a clean scheduled
    // no-op; once an audience exists, every freshness/content guard below is
    // mandatory before the first message can leave.
    // A preview (`test`) still goes to the operator: that is how the first
    // issue of a new edition gets reviewed before anyone subscribes.
    if (automatic && !body.test && audience.length === 0) {
      return NextResponse.json({ sent: 0, skipped: 0, failed: 0, audience: 0, noAudience: true });
    }
    const digest = automatic ? await loadDigest(channel) : await loadOrBuildDigest(channel);
    if (automatic) {
      const currentEvents = digest
        ? await weekendEventsByIds({
            ids: digest.items.map((item) => item.id),
            lat: channel.lat,
            lng: channel.lng,
            radiusKm: channel.radiusKm,
            from: digest.window.from,
            to: digest.window.to,
          })
        : [];
      const problem = automaticDigestProblem(digest, currentEvents, { minimumItems: DIGEST_MIN });
      if (problem) return NextResponse.json({ error: `automatic send stopped: ${problem}` }, { status: 409 });
    }
    if (!digest.items.length) return NextResponse.json({ error: 'nothing to send' }, { status: 400 });

    // Idempotence ledger: a double-click, a retry or a re-deploy must never
    // mail the list twice for the same weekend. `force` is the deliberate override.
    const key = sentKey(channel.slug, digest.window.friday);
    const existingSentAt = !body.force ? await metaGet(key) : null;
    if (existingSentAt) {
      // A manual send during the review window makes the scheduled job a clean
      // no-op, not a failed workflow. The operator-facing button still gets a
      // 409 so an accidental second click remains visible.
      if (automatic) {
        return NextResponse.json({
          sent: 0,
          skipped: audience.length,
          failed: 0,
          audience: audience.length,
          alreadySent: true,
          sentAt: existingSentAt,
        });
      }
      return NextResponse.json({ error: 'already sent for this weekend', sentAt: existingSentAt }, { status: 409 });
    }

    // sendNewsletter() returns false when no provider is configured. Reporting
    // "sent to 40 subscribers" when nothing left the building is the worst
    // possible lie for this button — fail loudly instead.
    if (!mailConfigured()) {
      return NextResponse.json({ error: 'No mail provider — nothing was sent. Set RESEND_API_KEY or SMTP_USER/SMTP_PASS.' }, { status: 503 });
    }

    if (body.test) {
      const to = process.env.NOTIFY_TO || process.env.SMTP_USER || process.env.MAIL_FROM;
      const url = `${BASE}/api/subscribe/unsubscribe?token=TEST`;
      const mail = renderNewsletter(digest, { unsubscribeUrl: url, preferencesUrl: `${BASE}/newsletter/preferences?token=TEST` });
      const ok = await sendNewsletter({ to, ...mail, subject: `[Vorschau] ${mail.subject}`, unsubscribeUrl: url });
      return NextResponse.json({ test: true, to, sent: ok ? 1 : 0, audience: audience.length });
    }

    // Per-recipient ledger, persisted after EACH success. A 60s timeout or a
    // crash mid-loop must never let a retry re-mail someone who already got it,
    // and a partial failure (60/100 sent) must resend only the 40 that failed —
    // not the whole list. The set survives across requests in `meta`.
    const doneKey = `${key}:to`;
    // force = a deliberate full resend (e.g. a corrected pick): wipe the
    // per-recipient ledger so everyone is mailed again. Without force, the set is
    // honoured so retries only fill the gaps.
    if (body.force) await metaSet(doneKey, '[]');
    const done = new Set(JSON.parse((body.force ? '[]' : await metaGet(doneKey)) || '[]'));

    let sent = 0;
    let skipped = 0;
    const failed = [];
    for (const sub of audience) {
      if (done.has(String(sub.id))) { skipped++; continue; }
      const url = unsubUrl(sub);
      const mail = renderNewsletter(digest, { unsubscribeUrl: url, preferencesUrl: preferencesUrl(sub) });
      try {
        if (await sendNewsletter({
          to: sub.email,
          ...mail,
          unsubscribeUrl: url,
          // Resend closes the narrow crash window between provider acceptance
          // and our per-recipient ledger write. Deliberate forced re-sends omit
          // the key so they are not suppressed by the provider.
          idempotencyKey: body.force ? undefined : `digest-${channel.slug}-${digest.window.friday}-${sub.id}`,
        })) {
          sent++;
          done.add(String(sub.id));
          await metaSet(doneKey, JSON.stringify([...done])); // durable before the next send
        } else {
          failed.push(sub.email);
        }
      } catch (err) {
        failed.push(sub.email);
        console.error('[digest] send failed:', sub.email, err?.message);
      }
    }
    // Mark the weekend "done" only when everyone in the audience has been sent to
    // (nothing left to retry). A partial run leaves the 409 guard open so a plain
    // resend finishes the remainder without re-mailing the done recipients.
    if (failed.length === 0 && audience.length > 0) await metaSet(key, new Date().toISOString());
    return NextResponse.json({ sent, skipped, failed: failed.length, audience: audience.length });
  }

  return NextResponse.json({ error: 'unknown action' }, { status: 400 });
}
