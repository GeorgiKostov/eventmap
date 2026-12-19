import { revalidatePath, revalidateTag } from 'next/cache';
import { NextResponse } from 'next/server';
import { bearerTokenValid } from '../../../../lib/admin-auth.js';
import { changedEventIds, maxEventId, metaGet, metaSet, publicEventSquares } from '../../../../lib/db.js';
import {
  bucketOf, invalidateEventLandings, nearbyCells, warmEventBuckets, warmNearbyCells,
} from '../../../../lib/event-landing-cache.js';
import { warmSeoCity } from '../../../../lib/public-page-cache.js';

export const dynamic = 'force-dynamic';
export const maxDuration = 300;

const MAX_IDS = 5000;
const MAX_BUCKETS = 100; // 5,000 events per request
const FLUSHED_AT = 'page-cache-flushed-at';
// Next applies a flush after the response, so a failed one goes unnoticed. Going
// back a day flushes every change again with the next crawl.
const OVERLAP_MS = 26 * 3600 * 1000;

const numbers = (value, max) => (Array.isArray(value) ? value : [])
  .map(Number).filter((n) => Number.isSafeInteger(n) && n >= 0).slice(0, max);

// Crawls write to Postgres (Neon) outside Vercel, so the deployed caches have to
// be told. lib/revalidate-remote.js drives this in order: one flush, then the
// warm-ups in separate requests (a request cannot read back entries whose tag it
// flushed itself). Warming while the crawl has the database awake anyway keeps
// the first crawler of the day from waking it again for every page.
//   {}                 flush what changed since the last flush (+ optional `ids`)
//   { buckets: [n] }   refill event buckets
//   { nearby: true }   refill the nearby suggestions
//   { city: slug }     refill one city's list pages
export async function POST(req) {
  if (!bearerTokenValid(req)) {
    return NextResponse.json({ error: 'forbidden' }, { status: 403 });
  }

  let body = {};
  try { body = await req.json() || {}; } catch { /* no body means flush */ }

  if (body.buckets) {
    const buckets = numbers(body.buckets, MAX_BUCKETS);
    await warmEventBuckets(buckets);
    return NextResponse.json({ warmed: buckets.length });
  }
  if (body.nearby) {
    const cells = nearbyCells(await publicEventSquares());
    await warmNearbyCells(cells);
    return NextResponse.json({ warmed: cells.length });
  }
  if (body.city) {
    await warmSeoCity(String(body.city));
    return NextResponse.json({ warmed: 1 });
  }

  const startedAt = Date.now();
  const since = Number(await metaGet(FLUSHED_AT)) || startedAt - 24 * 3600 * 1000;
  const changed = await changedEventIds(since - OVERLAP_MS);
  const ids = [...new Set([...numbers(body.ids, MAX_IDS), ...changed.map(Number)])];

  revalidatePath('/events', 'layout');
  const buckets = invalidateEventLandings(ids);
  for (const tag of ['event-max-id', 'event-nearby', 'event-highlights', 'seo-events', 'digest']) revalidateTag(tag);
  const lastBucket = bucketOf(await maxEventId());
  await metaSet(FLUSHED_AT, String(startedAt));
  return NextResponse.json({ revalidated: true, path: '/events', events: ids.length, buckets, lastBucket });
}
