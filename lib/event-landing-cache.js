import { brotliCompressSync, brotliDecompressSync, constants } from 'node:zlib';
import { cache } from 'react';
import { revalidateTag } from 'next/cache';
import {
  getEventLandings, maxEventId, upcomingEventsForNearby, activeHighlightTiers, viennaNow,
} from './db.js';
import { persist, DAY } from './persistent-cache.js';
import { hasEnded, eventWallNow } from './event-ended.js';
import { rankNearby } from './nearby-rank.js';
import { isEventId } from './event-aliases.js';

// /event/[id] must stay dynamic (language comes from a cookie/country header),
// but its data is the same for every visitor. Crawlers cycling ~200k event pages
// kept the Neon compute awake around the clock and used up its free monthly
// hours (2026-12), so event pages read Next's data cache and reach Postgres only
// for rows that changed. Kept out of lib/db.js because scripts import db.js
// outside the Next runtime.
//
// One cache entry holds BUCKET consecutive ids, compressed. Vercel's runtime cache
// has an undocumented size limit and drops what was read least recently: as plain
// JSON the catalog (~180 MB) did not fit, and the dropped 40% kept waking Postgres.
// Packed it is ~25 MB, at ~4 KB per entry (one 8 KB billing unit). One miss loads
// a CHUNK of ids with a single query and fills every bucket in it, so even a cold
// cache costs a few hundred queries for the whole catalog. An id without a public row is simply absent from its
// bucket, which makes a 404 as cheap as a hit.
//
// The crawl flushes and refills changed buckets through /api/admin/revalidate.
// Parts that depend on the current time (ended or not, highlight tier) are
// derived per request, so a long-lived row never shows them stale.
const BUCKET = 50;
const CHUNK = 500;
const LONG = 30 * DAY;
const MAX_TAGS = 2000;

export const bucketOf = (id) => Math.floor(Number(id) / BUCKET);
const bucketTag = (bucket) => `event-bucket-${bucket}`;
const bucketIds = (bucket) => Array.from({ length: BUCKET }, (_, i) => bucket * BUCKET + i);

const pack = (rows) => brotliCompressSync(JSON.stringify(rows), {
  params: { [constants.BROTLI_PARAM_QUALITY]: 5 },
}).toString('base64');
const unpack = (packed) => JSON.parse(brotliDecompressSync(Buffer.from(packed, 'base64')));

function chunkBuckets(bucket) {
  const perChunk = CHUNK / BUCKET;
  const first = Math.floor(bucket / perChunk) * perChunk;
  return Array.from({ length: perChunk }, (_, i) => first + i);
}

// Reads `wanted`; if any of them is missing, one query loads `fill` as well and
// the neighbours are stored along the way.
async function readBuckets(wanted, fill = wanted) {
  let rows = null;
  const load = () => {
    rows ||= getEventLandings(fill.flatMap(bucketIds));
    return rows;
  };
  const read = (bucket) => persist(
    ['event-bucket-v2', bucket],
    { revalidate: LONG, tags: ['event-landing', bucketTag(bucket)] },
    async () => pack((await load()).filter((row) => bucketOf(row.id) === bucket)),
  );
  const result = await Promise.all(wanted.map(read));
  if (rows) await Promise.all(fill.filter((bucket) => !wanted.includes(bucket)).map(read));
  return result.map(unpack);
}

// Ids past the newest event must not create cache entries or queries: anyone can
// request /event/<any number>. Only an id above the last known maximum looks again.
let knownMax = 0;
async function withinCatalog(id) {
  if (id <= knownMax) return true;
  knownMax = await catalogMax();
  return id <= knownMax;
}
const catalogMax = async () => Number(
  await persist(['event-max-id'], { revalidate: 2 * DAY, tags: ['event-max-id'] }, maxEventId),
);

// React's cache() shares one read between generateMetadata and the page.
const highlightTiers = (day) => persist(
  ['event-highlights', day],
  { revalidate: 2 * DAY, tags: ['event-highlights'] },
  () => activeHighlightTiers(day),
);

export const cachedEventLanding = cache(async (id) => {
  if (!isEventId(id) || !Number.isSafeInteger(Number(id)) || !(await withinCatalog(Number(id)))) return null;
  const bucket = bucketOf(id);
  const [rows] = await readBuckets([bucket], chunkBuckets(bucket));
  const row = rows.find((r) => Number(r.id) === Number(id));
  if (!row) return null;
  const tiers = await highlightTiers(viennaNow().slice(0, 10));
  const status = row.status === 'published' && row.kind === 'event' && hasEnded(row) ? 'expired' : row.status;
  return { ...row, status, highlight: tiers[String(row.id)] || null };
});

// Removals, reports and reactions must not wait for the cache to age out.
// Returns the flushed buckets, or null when a bulk edit made it flush them all:
// one tag for everything beats thousands of single ones.
export function invalidateEventLandings(ids) {
  const buckets = [...new Set(ids.map(bucketOf))];
  if (buckets.length > MAX_TAGS) {
    revalidateTag('event-landing');
    return null;
  }
  for (const bucket of buckets) revalidateTag(bucketTag(bucket));
  return buckets;
}

export function warmEventBuckets(buckets) {
  return readBuckets(buckets);
}

// Nearby suggestions are shared by every event in the same ~10 km cell. A cell
// keeps more candidates than a page shows: each page re-ranks them from its own
// position and categories, and drops what has started since they were stored.
const CELL = 0.1;
const CANDIDATES = 40; // ~11 KB; reproduces ~94% of an exact per-event ranking
const cellOf = (lat, lng) => [Math.round(lat / CELL), Math.round(lng / CELL)];

// Coarse 1 degree areas, so one reported event does not flush the whole country.
const areaTag = (lat, lng) => `event-nearby-${lat}-${lng}`;
export function invalidateNearby({ lat, lng }) {
  const areas = new Set([-0.5, 0.5].flatMap((dy) => [-0.8, 0, 0.8]
    .map((dx) => areaTag(Math.floor(lat + dy), Math.floor(lng + dx)))));
  for (const area of areas) revalidateTag(area);
}

function readNearbyCell([y, x], loadPool) {
  const lat = y * CELL;
  const lng = x * CELL;
  return persist(
    ['event-nearby-v2', y, x],
    { revalidate: 2 * DAY, tags: ['event-nearby', areaTag(Math.floor(lat), Math.floor(lng))] },
    async () => rankNearby(await loadPool({ lat, lng }), { lat, lng, limit: CANDIDATES }),
  );
}

export async function cachedNearbyUpcomingEvents({ lat, lng, excludeId, categories = [], limit = 3 }) {
  const eventLat = Number(lat);
  const eventLng = Number(lng);
  if (lat == null || lng == null || !Number.isFinite(eventLat) || !Number.isFinite(eventLng)) return [];
  const rows = await readNearbyCell(cellOf(eventLat, eventLng), upcomingEventsForNearby);
  const upcoming = rows.filter((row) => String(row.id) !== String(excludeId)
    && row.starts_at.slice(0, 10) >= eventWallNow(row).slice(0, 10) && !hasEnded(row));
  return rankNearby(upcoming, { lat: eventLat, lng: eventLng, categories: categories || [], limit });
}

// Fills every given cell from one catalog read, plus the small shared entries
// every event page reads (tomorrow's highlights too, for the hours after midnight).
export async function warmNearbyCells(cells) {
  let pool = null;
  const loadPool = () => (pool ||= upcomingEventsForNearby());
  for (let i = 0; i < cells.length; i += 50) {
    await Promise.all(cells.slice(i, i + 50).map((cell) => readNearbyCell(cell, loadPool)));
  }
  const today = viennaNow().slice(0, 10);
  const tomorrow = new Date(Date.parse(`${today}T00:00:00Z`) + DAY * 1000).toISOString().slice(0, 10);
  await Promise.all([catalogMax(), highlightTiers(today), highlightTiers(tomorrow)]);
}

export function nearbyCells(points) {
  return [...new Map(points.map(({ lat, lng }) => [cellOf(lat, lng).join(), cellOf(lat, lng)])).values()];
}
