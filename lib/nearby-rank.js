// "Coming up nearby" candidates, ranked in memory from one catalog read instead
// of one PostGIS query per event page. Pure, so it is testable without Next.
const RADIUS_KM = 40;

export function distanceKm(lat1, lng1, lat2, lng2) {
  const rad = Math.PI / 180;
  const a = Math.sin(((lat2 - lat1) * rad) / 2) ** 2
    + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(((lng2 - lng1) * rad) / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(a));
}

// One series (or its syndicated copies) must not take several of the few cards:
// its nearest, then soonest, date stands for all of them.
function seriesKey(event) {
  const normalize = (value) => String(value || '')
    .normalize('NFKD')
    .replace(/\p{Diacritic}/gu, '')
    .toLocaleLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
  return `${normalize(event.title)}|${normalize(event.town)}`;
}

const isFamily = (ev) => ev.age_min != null || (ev.categories || []).includes('family');
const shares = (ev, wanted) => (ev.categories || []).some((category) => wanted.includes(category));

// Family fit first, then shared categories, then proximity and date.
export function rankNearby(pool, { lat, lng, categories = [], limit }) {
  const latSpan = RADIUS_KM / 111;
  const lngSpan = latSpan / Math.cos((lat * Math.PI) / 180);
  const near = [];
  for (const ev of pool) {
    if (Math.abs(ev.lat - lat) > latSpan || Math.abs(ev.lng - lng) > lngSpan) continue;
    const km = distanceKm(lat, lng, ev.lat, ev.lng);
    if (km <= RADIUS_KM) near.push({ ev, km, family: isFamily(ev), shared: shares(ev, categories) });
  }
  near.sort((a, b) => (b.family - a.family) || (b.shared - a.shared) || (a.km - b.km)
    || String(a.ev.starts_at).localeCompare(String(b.ev.starts_at)));
  const out = [];
  const seen = new Set();
  for (const { ev, km } of near) {
    const key = seriesKey(ev);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ ...ev, distance_km: Math.round(km * 10) / 10 });
    if (out.length >= limit) break;
  }
  return out;
}
