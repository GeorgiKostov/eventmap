import { unstable_cache, revalidateTag } from 'next/cache';
import { getEventLanding, nearbyUpcomingEvents, activeHighlightTiers, viennaNow } from './db.js';

// /event/[id] must stay dynamic (language comes from a cookie/country header),
// but its data is the same for every visitor. Crawlers cycling ~200k event pages
// kept the Neon compute awake (2026-11-28), so the Postgres reads go through
// Next's data cache. Event rows are kept for 30 days and invalidated per event:
// removals/reports/reactions here, crawl removals and new descriptions through
// /api/admin/revalidate. The day-scoped parts (ended or not, highlight tier) are
// derived per request so a long-lived row never shows them stale. Kept out of
// lib/db.js because scripts import db.js outside the Next runtime.
const DAY = 86400;
const LONG = 30 * DAY;
const landingTag = (id) => `event-landing-${id}`;

const MISSING = 'event-landing-missing';

export async function cachedEventLanding(id) {
  const today = viennaNow().slice(0, 10);
  let row;
  try {
    // Throwing keeps a miss out of the 30-day entry: an id that 404s today
    // (not created yet, removed) must not stay a 404 for a month once it exists.
    row = await unstable_cache(
      async () => {
        const found = await getEventLanding(id);
        if (!found) throw new Error(MISSING);
        return found;
      },
      ['event-landing-v2', String(id)],
      { revalidate: LONG, tags: ['event-landing', landingTag(id)] },
    )();
  } catch (error) {
    if (error?.message !== MISSING) throw error;
    row = await unstable_cache(
      () => getEventLanding(id),
      ['event-landing-miss', String(id), today],
      { revalidate: DAY, tags: ['event-landing', landingTag(id)] },
    )();
  }
  if (!row) return null;
  const tiers = await unstable_cache(
    () => activeHighlightTiers(today),
    ['event-highlights', today],
    { revalidate: DAY, tags: ['event-highlights'] },
  )();
  const status = row.status === 'published' && row.kind === 'event' && hasEnded(row) ? 'expired' : row.status;
  return { ...row, status, highlight: tiers[String(row.id)] || null };
}

// Removals, reports and reactions must not wait for the cache to age out.
export function invalidateEventLanding(id) {
  revalidateTag(landingTag(id));
}

export function invalidateEventLandings(ids) {
  for (const id of ids) revalidateTag(landingTag(id));
}

// Same rule as expireFinished() in lib/db.js, evaluated in the event's own
// timezone: a date-only end lives to the end of that day, a timed start without
// an end lives 6 hours. Wall-clock strings compare lexically as YYYY-MM-DDTHH:mm.
const COUNTRY_TZ = { AT: 'Europe/Vienna', BG: 'Europe/Sofia', DE: 'Europe/Berlin' };
const WALL = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2})?/;

function shiftWall(wall, hours) {
  const ms = Date.parse(`${wall.slice(0, 10)}T${wall.slice(11, 16) || '00:00'}:00Z`) + hours * 3600000;
  return new Date(ms).toISOString().slice(0, 16);
}

function wallNow(tz) {
  return new Intl.DateTimeFormat('sv-SE', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).format(new Date()).replace(' ', 'T');
}

export function hasEnded(ev) {
  const end = String(ev.ends_at || '');
  const start = String(ev.starts_at || '');
  let until = null;
  if (WALL.test(end)) until = end.length === 10 ? shiftWall(end, 24) : end.slice(0, 16);
  else if (WALL.test(start)) {
    until = ev.all_day || start.length === 10 ? shiftWall(start.slice(0, 10), 24) : shiftWall(start, 6);
  }
  if (!until) return false;
  return until < wallNow(ev.tz || COUNTRY_TZ[ev.country] || 'UTC');
}

// Nearby suggestions are shared by every event in the same ~1 km cell with the
// same categories, so one query serves a whole venue or village. Distances are
// recomputed from the event's own point; one extra row covers excluding itself.
const CELL = 0.01;

function distanceKm(lat1, lng1, lat2, lng2) {
  const rad = Math.PI / 180;
  const a = Math.sin(((lat2 - lat1) * rad) / 2) ** 2
    + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(((lng2 - lng1) * rad) / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(a));
}

export async function cachedNearbyUpcomingEvents({ lat, lng, excludeId, categories = [], limit = 3 }) {
  const eventLat = Number(lat);
  const eventLng = Number(lng);
  if (!Number.isFinite(eventLat) || !Number.isFinite(eventLng)) return [];
  const cellLat = Math.round(eventLat / CELL) * CELL;
  const cellLng = Math.round(eventLng / CELL) * CELL;
  const cats = [...new Set(Array.isArray(categories) ? categories : [])].sort();
  const today = viennaNow().slice(0, 10);
  const rows = await unstable_cache(
    () => nearbyUpcomingEvents({ lat: cellLat, lng: cellLng, categories: cats, limit: limit + 1 }),
    ['event-nearby', cellLat.toFixed(2), cellLng.toFixed(2), cats.join(','), String(limit), today],
    { revalidate: DAY, tags: ['event-nearby'] },
  )();
  return rows
    .filter((row) => String(row.id) !== String(excludeId))
    .slice(0, limit)
    .map((row) => ({
      ...row,
      distance_km: Math.round(distanceKm(eventLat, eventLng, row.lat, row.lng) * 10) / 10,
    }));
}
