// Unpublish exact duplicate occurrences among UPCOMING published events: same
// normalised title, same starts_at, and the same place (lib/exact-dups.js: one
// publisher's district spellings or pins within 1.5 km; across publishers only
// the same town with pins within 300 m).
// The 2026-11-16 audit found ~480 (FRida & freD twice per slot, Alpenverein
// Linz rows under both Linz and Linz-Urfahr, Enns exhibitions twice a day).
// merge-dups.mjs is the fuzzy O(n²) pass; this is the cheap exact one.
//
// Keeps the best row per cluster (the oldest across publishers) and sets the
// rest to status='removed' — reversible, and a recrawl's content_hash match
// keeps them removed.
// Dry run unless --write.
//
// Usage: node --env-file=.env.local scripts/unpublish-exact-dups.mjs [--write]
import postgres from 'postgres';
import { exactDupClusters } from '../lib/exact-dups.js';

const write = process.argv.includes('--write');
const show = process.argv.includes('--show'); // print cross-publisher clusters and clusters whose rows name different towns
let shown = 0;
const sql = postgres(process.env.DATABASE_URL, { prepare: false, max: 2 });
const today = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Vienna' }).format(new Date());
try {
  const rows = await sql`SELECT id, title, starts_at, town, lat, lng, geo_precision, description, categories, source_name
    FROM events WHERE status='published' AND kind='event' AND coalesce(ends_at, starts_at) >= ${today}`;
  const drop = [];
  const bySource = {};
  let crossSourceDrops = 0;
  for (const { keep, rows: cluster, crossSource } of exactDupClusters(rows)) {
    if (show && shown < 40 && (crossSource || new Set(cluster.map((x) => x.town)).size > 1)) {
      shown++;
      console.log(cluster.map((x) => `${x === keep ? 'KEEP' : 'drop'} #${x.id} ${x.title.slice(0, 45)} | ${x.starts_at} | ${x.town} | ${x.geo_precision} | ${x.source_name}`).join('\n') + '\n');
    }
    for (const x of cluster) {
      if (x === keep) continue;
      drop.push(x.id);
      bySource[x.source_name] = (bySource[x.source_name] || 0) + 1;
      if (crossSource) crossSourceDrops++;
    }
  }
  for (const [s, n] of Object.entries(bySource).sort((a, b) => b[1] - a[1]).slice(0, 25)) console.log(`${String(n).padStart(4)}  ${s}`);
  console.log(`\n${drop.length} duplicate row(s) among ${rows.length} upcoming (${crossSourceDrops} across publishers; review with --show).`);
  if (write && drop.length) {
    const res = await sql`UPDATE events SET status='removed', updated_at=now() WHERE id = ANY(${drop}::bigint[]) AND status='published'`;
    console.log(`Unpublished ${res.count}.`);
  } else if (!write) console.log('Dry run — pass --write to unpublish.');
} finally { await sql.end(); }
