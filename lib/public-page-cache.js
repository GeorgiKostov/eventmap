import { seoEvents, listDigestKeys } from './db.js';
import { loadDigestFor } from './digest.js';
import { persist, HOUR, DAY } from './persistent-cache.js';
import { hasEnded } from './event-ended.js';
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
  const result = await persist(
    ['seo-events-v1', slug, from, to, kids, limit],
    { revalidate: 2 * DAY, tags: ['seo-events'] },
    () => seoEvents({ label, lat, lng, radiusKm, from, to, kids, limit }),
  );
  const events = result.events.filter((ev) => !hasEnded(ev));
  return { ...result, events, total: result.total - (result.events.length - events.length) };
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
// by a script become visible after three hours at the latest, or at once after
// `npm run refresh:seo`. A missing issue is remembered only until the hour ends,
// so the page works soon after the weekly job has prepared it.
const MISSING = 'digest-missing';

export async function cachedDigestFor(channel, friday) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(friday || '')) return null;
  const past = friday < weekendWindow(channel.tz).friday;
  const key = ['digest-v1', channel.slug, friday];
  let reading;
  const load = () => (reading ||= loadDigestFor(channel, friday).then((found) => {
    if (!found) return null;
    const { channel: _channel, ...rest } = found;
    return rest;
  }));
  let digest;
  try {
    digest = await persist(key, { revalidate: past ? 30 * DAY : 3 * HOUR, tags: ['digest'] }, async () => {
      const found = await load();
      if (!found) throw new Error(MISSING); // throwing stores nothing
      return found;
    });
  } catch (error) {
    if (error?.message !== MISSING) throw error;
    digest = await persist(
      [...key, 'miss', new Date().toISOString().slice(0, 13)],
      { revalidate: HOUR, tags: ['digest'] },
      load,
    );
  }
  return digest && { ...digest, channel };
}

export function cachedDigestKeys() {
  return persist(['digest-keys-v1'], { revalidate: 3 * HOUR, tags: ['digest'] }, listDigestKeys);
}
