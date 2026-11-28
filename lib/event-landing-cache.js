import { unstable_cache, revalidateTag } from 'next/cache';
import { getEventLanding, nearbyUpcomingEvents, viennaNow } from './db.js';

// /event/[id] must stay dynamic (language comes from a cookie/country header),
// but its data is the same for every visitor. Crawlers fetching this page around
// the clock kept the Neon compute awake (2026-11-28), so the two Postgres reads go
// through Next's data cache. Keys carry the Vienna date: highlight tiers and
// "coming up" are day-scoped, so nothing is ever more than a day stale. Kept out
// of lib/db.js because scripts import db.js outside the Next runtime.
const DAY = 86400;
const landingTag = (id) => `event-landing-${id}`;

export function cachedEventLanding(id) {
  const today = viennaNow().slice(0, 10);
  return unstable_cache(
    () => getEventLanding(id),
    ['event-landing', String(id), today],
    { revalidate: DAY, tags: ['event-landing', landingTag(id)] },
  )();
}

// Removals and user reports must not wait for the daily refresh.
export function invalidateEventLanding(id) {
  revalidateTag(landingTag(id));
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
