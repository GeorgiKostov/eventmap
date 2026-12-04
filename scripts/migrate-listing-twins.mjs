#!/usr/bin/env node
// One-off, idempotent: collapse upcoming GEM2GO events that several municipal
// sites list under one object id (lib/listing-twins.js). Keeps the best row
// (the publisher's own copy, then the most precise pin, then the oldest) among
// verified GEM2GO copies at the same address, and
// sets the others to status='removed'. Nothing is deleted. The crawl applies
// the same rule to new rows since 2026-11-14.
//
//   node --env-file=.env.local scripts/migrate-listing-twins.mjs [--dry-run]
import postgres from 'postgres';
import { gem2goObjectId, pickKeeper, collapsibleTwinGroups } from '../lib/listing-twins.js';

const dryRun = process.argv.includes('--dry-run');
const sql = postgres(process.env.DATABASE_URL, {
  ssl: 'require', prepare: false, connection: { search_path: 'umkreis, extensions' },
});

try {
  const rows = await sql`
    SELECT e.id, e.title, e.starts_at, e.town, e.address, e.geo_precision, e.source_url,
      ARRAY(SELECT s.url FROM sources s WHERE s.name = e.source_name AND s.cms = 'gem2go') AS source_urls
    FROM events e
    WHERE e.status='published' AND e.kind='event' AND e.source_url ~ '[?&]detailonr=\\d+-\\d+'
      AND left(e.starts_at, 10) >= to_char(now() AT TIME ZONE 'Europe/Vienna', 'YYYY-MM-DD')
  `;
  const groups = new Map();
  for (const r of rows) {
    const key = `${gem2goObjectId(r.source_url)}|${r.starts_at}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  }
  const remove = [];
  let collapsed = 0;
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    // Only verified GEM2GO copies with the same title and address collapse;
    // anything else stays independent (lib/listing-twins.js).
    for (const twins of collapsibleTwinGroups(group)) {
      const keeper = pickKeeper(twins);
      collapsed++;
      for (const r of twins) if (r.id !== keeper.id) remove.push(r.id);
      if (dryRun && collapsed <= 10) {
        console.log(`keep ${keeper.id} ${keeper.town} | drop ${twins.filter((r) => r.id !== keeper.id).map((r) => `${r.id} ${r.town}`).join(', ')} | ${keeper.title}`);
      }
    }
  }
  if (!dryRun && remove.length) {
    await sql`UPDATE events SET status='removed', updated_at=now()
      WHERE id = ANY(${remove}::bigint[]) AND status='published'`;
  }
  console.log(`${collapsed} event(s) listed by several sites; ${remove.length} copies ${dryRun ? 'would be' : ''} unpublished.`);
} finally {
  await sql.end();
}
