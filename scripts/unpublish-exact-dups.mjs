// Unpublish exact duplicate occurrences among UPCOMING published events: same
// normalised title, same starts_at, and the same place (lib/exact-dups.js:
// same town or a district spelling of it on whole tokens; pins only for one
// publisher and never a town-centroid pin; precise pins > 1.5 km apart never).
// The 2026-11-16 audit found ~480 (FRida & freD twice per slot, Alpenverein
// Linz rows under both Linz and Linz-Urfahr, Enns exhibitions twice a day).
// merge-dups.mjs is the fuzzy O(n²) pass; this is the cheap exact one.
//
// Keeper: the most complete row within one publisher; across publishers the
// operator-assigned source trust tier, then the oldest row. The rest become
// status='removed' — reversible, and a recrawl's content_hash match keeps
// them removed.
//
// Dry run unless --write. Rows of cross-publisher clusters are always listed,
// and --write unpublishes them only with --cross-publisher as well (review the
// dry-run list first); without it --write drops single-publisher rows only.
//
// Usage: node --env-file=.env.local scripts/unpublish-exact-dups.mjs [--write [--cross-publisher]] [--show]
import postgres from 'postgres';
import { exactDupClusters, trustTier } from '../lib/exact-dups.js';

const write = process.argv.includes('--write');
const crossPublisher = process.argv.includes('--cross-publisher');
const show = process.argv.includes('--show'); // also print single-publisher clusters whose rows name different towns
let shown = 0;
const sql = postgres(process.env.DATABASE_URL, { prepare: false, max: 2 });
const today = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Vienna' }).format(new Date());
const line = (x, keep) => `${x === keep ? 'KEEP' : 'drop'} #${x.id} ${x.title.slice(0, 45)} | ${x.starts_at} | ${x.town} | `
  + `${x.venue || '-'} | ${x.address || '-'} | ${x.geo_precision} ${x.lat ?? '-'},${x.lng ?? '-'} | ${x.source_name} (tier ${trustTier(x)})`;
try {
  // source_reg_url: the operator-registered URL of the row's source, for trust.
  const rows = await sql`SELECT e.id, e.title, e.starts_at, e.town, e.venue, e.address, e.lat, e.lng, e.geo_precision, e.description,
      e.categories, e.source_name, e.src_kind,
      (SELECT min(s.url) FROM sources s WHERE s.name = e.source_name) AS source_reg_url
    FROM events e WHERE e.status='published' AND e.kind='event' AND coalesce(e.ends_at, e.starts_at) >= ${today}
    ORDER BY e.id`;
  const drop = [];
  const bySource = {};
  let crossSourceDrops = 0;
  for (const { keep, rows: cluster, crossSource } of exactDupClusters(rows)) {
    if (crossSource) {
      console.log(`[cross-publisher]\n${cluster.map((x) => line(x, keep)).join('\n')}\n`);
    } else if (show && shown < 40 && new Set(cluster.map((x) => x.town)).size > 1) {
      shown++;
      console.log(`${cluster.map((x) => line(x, keep)).join('\n')}\n`);
    }
    for (const x of cluster) {
      if (x === keep) continue;
      if (crossSource) crossSourceDrops++;
      if (crossSource && !crossPublisher) continue;
      drop.push(x.id);
      bySource[x.source_name] = (bySource[x.source_name] || 0) + 1;
    }
  }
  for (const [s, n] of Object.entries(bySource).sort((a, b) => b[1] - a[1]).slice(0, 25)) console.log(`${String(n).padStart(4)}  ${s}`);
  console.log(`\n${drop.length + (crossPublisher ? 0 : crossSourceDrops)} duplicate row(s) among ${rows.length} upcoming: `
    + `${crossSourceDrops} across publishers (listed above; ${crossPublisher ? 'included' : 'excluded without --cross-publisher'}).`);
  if (write && drop.length) {
    const res = await sql`UPDATE events SET status='removed', updated_at=now() WHERE id = ANY(${drop}::bigint[]) AND status='published'`;
    console.log(`Unpublished ${res.count}.`);
  } else if (!write) console.log(`Dry run — pass --write to unpublish ${drop.length} row(s).`);
} finally { await sql.end(); }
