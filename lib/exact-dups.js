// Exact-duplicate clustering for scripts/unpublish-exact-dups.mjs: same
// normalised title, same starts_at, and the same place.
//
// Matching stays close to the original rule (same town or a district spelling
// such as "Linz" / "Linz-Urfahr", on whole tokens and never on empty towns;
// or, for one publisher, pins within 1.5 km). A town-precision pin is only the
// town centroid, so it is never location evidence; two precise pins more than
// 1.5 km apart always mean different places.
//
// Which row survives must not be feed-controlled. Rows are ordered by the
// operator-assigned trust tier of their source (lib/source-quality.js, read
// from the source's REGISTERED url, name and kind, never the event's own
// source_url), then the oldest id. Each cluster forms around the first
// unassigned row in that order and every member must match that keeper, so
// the result does not depend on query order. Only a single-publisher cluster
// may prefer its most complete row (precision, description, categories).
import { sourceTier } from './source-quality.js';
import { sameTown } from './address-town.js';

const PREC = { venue: 3, address: 3, street: 2, town: 1 };
export const norm = (s) => String(s || '').normalize('NFKD').replace(/\p{Diacritic}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
const km = (a, b) => {
  const r = Math.PI / 180;
  const x = (b.lng - a.lng) * r * Math.cos(((a.lat + b.lat) / 2) * r);
  const y = (b.lat - a.lat) * r;
  return Math.sqrt(x * x + y * y) * 6371;
};
const hasPin = (e) => e.lat != null && e.lng != null && Number.isFinite(Number(e.lat)) && Number.isFinite(Number(e.lng));
const pinEvidence = (a, b) => (
  hasPin(a) && hasPin(b) && a.geo_precision !== 'town' && b.geo_precision !== 'town' && km(a, b) <= 1.5
);
const samePublisher = (a, b) => !!a.source_name && a.source_name === b.source_name;

const precise = (e) => hasPin(e) && e.geo_precision && e.geo_precision !== 'town';

export const samePlace = (a, b) => {
  // Two real (non-centroid) pins more than 1.5 km apart are different places,
  // whatever the town strings say.
  if (precise(a) && precise(b) && km(a, b) > 1.5) return false;
  // Whole-token towns ("Linz" = "Linz-Urfahr", "Steyr" ≠ "Steyregg"); an
  // empty town never matches (lib/address-town.js sameTown).
  if (sameTown(a.town, b.town)) return true;
  // Distance alone only merges rows from the SAME publisher ("Kottes" vs "Kottes-Purk");
  // two municipalities' "Adventkonzert" at the same hour 1 km apart may be two concerts.
  return samePublisher(a, b) && pinEvidence(a, b);
};

// Operator-assigned trust: the source's registered url (`source_reg_url`),
// its name and kind. The event's own source_url is feed-supplied and ignored.
export const trustTier = (e) => sourceTier({ source_url: e.source_reg_url, source_name: e.source_name, src_kind: e.src_kind });
const byTrust = (a, b) => (trustTier(b) - trustTier(a)) || (BigInt(a.id) < BigInt(b.id) ? -1 : BigInt(a.id) > BigInt(b.id) ? 1 : 0);

const score = (e) => [PREC[e.geo_precision] || 0, (e.description || '').length >= 30 ? 1 : 0, e.categories?.length ? 1 : 0, -Number(e.id)];
const better = (a, b) => { const x = score(a), y = score(b); for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return x[i] > y[i]; return false; };

// rows → [{ keep, rows, crossSource }]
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
    const left = [...g].sort(byTrust);
    while (left.length) {
      const anchor = left.shift();
      const cluster = [anchor, ...left.filter((x) => samePlace(anchor, x))];
      for (const x of cluster.slice(1)) left.splice(left.indexOf(x), 1);
      if (cluster.length < 2) continue;
      // Unattributed rows (no source_name) are never assumed to share a publisher.
      const crossSource = cluster.some((x) => !samePublisher(anchor, x));
      let keep = anchor;
      if (!crossSource) {
        // One publisher: its most complete row, provided it matches every member.
        const fits = cluster.filter((c) => cluster.every((x) => x === c || samePlace(c, x)));
        keep = fits.reduce((a, b) => (better(b, a) ? b : a), anchor);
      }
      clusters.push({ keep, rows: cluster, crossSource });
    }
  }
  return clusters;
}

export function exactDupDrops(rows, { crossPublisher = true } = {}) {
  return exactDupClusters(rows)
    .filter((c) => crossPublisher || !c.crossSource)
    .flatMap((c) => c.rows.filter((x) => x !== c.keep).map((x) => x.id));
}
