// What keeps public pages from waking Postgres (lib/event-landing-cache.js,
// lib/public-page-cache.js). Run: node --test test/page-cache.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { hasEnded } from '../lib/event-ended.js';
import { rankNearby } from '../lib/nearby-rank.js';

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const at = (iso) => new Date(iso);

test('a cached event ends by the clock of its own timezone', () => {
  const vienna = { country: 'AT' };
  assert.equal(hasEnded({ ...vienna, starts_at: '2026-12-19' }, at('2026-12-19T22:59:00Z')), false);
  assert.equal(hasEnded({ ...vienna, starts_at: '2026-12-19' }, at('2026-12-19T23:01:00Z')), true);
  assert.equal(hasEnded({ ...vienna, starts_at: '2026-12-19T10:00' }, at('2026-12-19T14:59:00Z')), false);
  assert.equal(hasEnded({ ...vienna, starts_at: '2026-12-19T10:00' }, at('2026-12-19T15:01:00Z')), true);
  assert.equal(hasEnded({ tz: 'Europe/Sofia', starts_at: '2026-12-19T08:00', ends_at: '2026-12-19T12:00' }, at('2026-12-19T10:01:00Z')), true);
  assert.equal(hasEnded({ kind: 'place' }), false);
});

test('nearby ranking: family, then shared category, then distance; series count once, far events drop out', () => {
  const base = { town: 'Linz', starts_at: '2026-12-20', lat: 48.3, lng: 14.3, categories: [] };
  const pool = [
    { ...base, id: 'near', title: 'A' },
    { ...base, id: 'music', title: 'B', categories: ['music'], lat: 48.35 },
    { ...base, id: 'family', title: 'C', categories: ['family'], lat: 48.4 },
    { ...base, id: 'copy', title: 'c!', categories: ['family'], lat: 48.41 },
    { ...base, id: 'later', title: 'C', categories: ['family'], lat: 48.4, starts_at: '2026-12-27' },
    { ...base, id: 'vienna', title: 'D', categories: ['family'], lat: 48.2, lng: 16.4 },
  ];
  const ranked = rankNearby(pool, { lat: 48.3, lng: 14.3, categories: ['music'], limit: 5 });
  assert.deepEqual(ranked.map((ev) => ev.id), ['family', 'music', 'near']);
  assert.equal(ranked[2].distance_km, 0);
  assert.equal(rankNearby(pool, { lat: 48.3, lng: 14.3, limit: 1 }).length, 1);
});

test('crawler-facing pages read cached data, never lib/db.js directly', () => {
  for (const path of [
    'app/event/[id]/page.js', 'app/event/[id]/opengraph-image.js',
    'app/events/[city]/page.js', 'app/events/[city]/[segment]/page.js', 'app/events/[city]/[segment]/[month]/page.js',
    'app/weekend/[city]/page.js', 'app/weekend/[city]/[weekend]/page.js',
  ]) assert.doesNotMatch(read(path), /lib\/db\.js|loadDigestFor\(/, path);
});

test('cache keys do not depend on minified source text', () => {
  const load = async () => 1;
  assert.equal(load.bind(null).toString(), (async (x) => x).bind(null).toString());
  assert.match(read('lib/persistent-cache.js'), /load\.bind\(null\)/);
});

test('an unchanged recrawl writes nothing but still reports an existing row', () => {
  const upsert = read('lib/db.js').match(/export async function upsertEvent[\s\S]*?\n}\n/)[0];
  assert.match(upsert, /title IS DISTINCT FROM/);
  // scripts/crawl.mjs deletes rows it believes it has just inserted.
  assert.match(upsert, /return \{ id, updated: true,/);
  const [, set, where] = upsert.match(/UPDATE events SET\s+title=([\s\S]*?)WHERE \(([\s\S]*?)\) AND id=/);
  const assigned = [...`title=${set}`.matchAll(/(?:^|[\s,])([a-z_]+)=(?:\$\{|COALESCE)/g)].map((m) => m[1]);
  assert.ok(assigned.length >= 20);
  for (const column of assigned.filter((c) => !['source_name', 'src_kind'].includes(c))) {
    assert.match(where, new RegExp(`\\b${column} IS DISTINCT FROM`), `${column} is written but not compared`);
  }
});
