import { revalidateTag } from 'next/cache';
import { seoEvents, listDigestKeys } from './db.js';
import { loadDigestFor } from './digest.js';
import { persist, HOUR, DAY } from './persistent-cache.js';
import { currentSeries } from './event-ended.js';
import { distanceKm } from './nearby-rank.js';
import { getChannel, weekendWindow } from './city-channels.js';
import {
  SEO_CITIES, cityPageRange, monthRange, todayRange, tomorrowRange, upcomingMonthSlugs,
} from './seo-pages.js';

// Data behind /events/** and /weekend/**. The pages regenerate often (their
// dates move at midnight, their ended events drop out during the day) but the
// catalog only changes with the crawl, so regenerating must not wake Postgres.
// The key carries the date range, so a new day reads a new entry; the crawl's
// refresh fills today's and tomorrow's. Kept out of lib/db.js because scripts
// import that outside the Next runtime.
export async function cachedSeoEvents({ slug, label, lat, lng, radiusKm, from, to, kids = false, limit = 80 }) {
  const read = async (...slot) => {
    const result = await persist(
      ['seo-events-v1', slug, from, to, kids, limit, ...slot],
      { revalidate: 2 * DAY, tags: ['seo-events', cityTag(slug)] },
      () => seoEvents({ label, lat, lng, radiusKm, from, to, kids, limit: limit + SPARE }),
    );
    return { ...result, ...currentSeries(result, limit) };
  };
  const list = await read();
  // On a busy evening most stored rows have ended. Only then, and at most once an
  // hour per list, ask the database for the rest of the day.
  return list.exhausted ? read('from', new Date().toISOString().slice(0, 13)) : list;
}

// Rows beyond the page size that move up as earlier ones end during the day.
const SPARE = 40;
const cityTag = (slug) => `seo-events-${slug}`;

// A report took this event down: only the cities that could list it rebuild.
export function invalidateSeoEventsNear({ lat, lng }) {
  for (const city of SEO_CITIES) {
    if (distanceKm(city.lat, city.lng, lat, lng) <= city.radiusKm + 1) revalidateTag(cityTag(city.slug));
  }
}

// Everything the pre-generated pages of one city read, for the day of `now`.
// Must produce exactly the arguments the pages pass, or the warm-up misses.
export function seoCityQueries(city, now = new Date()) {
  const { from, to } = weekendWindow('Europe/Vienna', now);
  return [
    cityPageRange(now),
    { ...cityPageRange(now), kids: true },
    todayRange(now),
    tomorrowRange(now),
    { from, to },
    ...upcomingMonthSlugs(now).map((slug) => ({ ...monthRange(slug), limit: 100 })),
  ].map((query) => ({ ...query, ...city }));
}

export async function warmSeoCity(slug, now = new Date()) {
  const city = SEO_CITIES.find((c) => c.slug === slug);
  if (!city) return;
  const tomorrow = new Date(now.getTime() + DAY * 1000);
  const unique = new Map([...seoCityQueries(city, now), ...seoCityQueries(city, tomorrow)]
    .map((q) => [[q.from, q.to, q.kids, q.limit].join(), q]));
  for (const query of unique.values()) await cachedSeoEvents(query);
  const channel = getChannel(slug);
  if (channel) await cachedDigestFor(channel, weekendWindow('Europe/Vienna', now).friday);
}

// A frozen weekend issue. The desk flushes the tag on every edit; issues written
// by a script become visible after twelve hours at the latest, or at once after
// `npm run refresh:seo`. Only issues on the cached list are looked up, because
// anyone can request /weekend/linz/<any date>.
export async function cachedDigestFor(channel, friday) {
  const known = (await cachedDigestKeys()).some((k) => k.slug === channel.slug && k.friday === friday);
  if (!known) return null;
  const past = friday < weekendWindow(channel.tz).friday;
  const digest = await persist(
    ['digest-v1', channel.slug, friday],
    { revalidate: past ? 30 * DAY : 12 * HOUR, tags: ['digest'] },
    async () => {
      const found = await loadDigestFor(channel, friday);
      if (!found) return null;
      const { channel: _channel, ...rest } = found;
      return rest;
    },
  );
  return digest && { ...digest, channel };
}

export function cachedDigestKeys() {
  return persist(['digest-keys-v1'], { revalidate: 12 * HOUR, tags: ['digest'] }, listDigestKeys);
}
