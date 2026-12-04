// Exact-duplicate clustering for scripts/unpublish-exact-dups.mjs: same
// normalised title, same starts_at, and the same place. Keeps the best row per
// single-publisher cluster (venue/address precision, then a description, then
// categories, then the oldest id) and the oldest row across publishers.
const PREC = { venue: 3, address: 3, street: 2, town: 1 };
export const norm = (s) => String(s || '').normalize('NFKD').replace(/\p{Diacritic}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
const km = (a, b) => {
  const r = Math.PI / 180;
  const x = (b.lng - a.lng) * r * Math.cos(((a.lat + b.lat) / 2) * r);
  const y = (b.lat - a.lat) * r;
  return Math.sqrt(x * x + y * y) * 6371;
};
// Within 300 m: the same venue, allowing for geocoder jitter.
export const CROSS_SOURCE_KM = 0.3;
const hasPin = (e) => Number.isFinite(Number(e.lat)) && Number.isFinite(Number(e.lng)) && e.lat != null && e.lng != null;
export const samePlace = (a, b) => {
  const ta = norm(a.town), tb = norm(b.town);
  if (a.source_name && a.source_name === b.source_name) {
    // One publisher: its own district spellings ("Linz" / "Linz-Urfahr") or
    // pins within 1.5 km ("Kottes" vs "Kottes-Purk") are the same place.
    return ta === tb || (ta && tb && (ta.startsWith(tb) || tb.startsWith(ta))) || km(a, b) <= 1.5;
  }
  // Different (or unknown) publishers: title/start and a town prefix are all
  // feed-supplied, so a copied title in "Linz-Urfahr" must not remove the
  // Linz publisher's row. Require the same town AND pins at the same spot.
  return !!ta && ta === tb && hasPin(a) && hasPin(b) && km(a, b) <= CROSS_SOURCE_KM;
};
const score = (e) => [PREC[e.geo_precision] || 0, (e.description || '').length >= 30 ? 1 : 0, e.categories?.length ? 1 : 0, -Number(e.id)];
const better = (a, b) => { const x = score(a), y = score(b); for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return x[i] > y[i]; return false; };

// rows → { drop: ids, clusters: [{ keep, rows }] }
export function exactDupClusters(rows) {
  const groups = new Map();
  for (const r of rows) {
    const k = `${norm(r.title)}|${r.starts_at}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(r);
  }
  const clusters = [];
  for (const g of groups.values()) {
    if (g.length < 2) continue;
    const left = [...g];
    while (left.length) {
      const seed = left.shift();
      const cluster = [seed, ...left.filter((x) => samePlace(seed, x))];
      for (const x of cluster.slice(1)) left.splice(left.indexOf(x), 1);
      if (cluster.length < 2) continue;
      // Across publishers, completeness is feed-supplied and must not decide
      // whose row survives: keep the first-seen (oldest) row instead.
      const crossSource = new Set(cluster.map((x) => x.source_name || '')).size > 1;
      const keep = crossSource
        ? cluster.reduce((a, b) => (BigInt(b.id) < BigInt(a.id) ? b : a))
        : cluster.reduce((a, b) => (better(b, a) ? b : a));
      clusters.push({ keep, rows: cluster, crossSource });
    }
  }
  return clusters;
}

export function exactDupDrops(rows) {
  return exactDupClusters(rows).flatMap((c) => c.rows.filter((x) => x !== c.keep).map((x) => x.id));
}
