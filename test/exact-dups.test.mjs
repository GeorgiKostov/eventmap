// scripts/unpublish-exact-dups.mjs clustering. Run: node --test test/exact-dups.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { exactDupDrops, exactDupClusters } from '../lib/exact-dups.js';

const row = (id, source_name, town, lat, lng, extra = {}) => ({
  id, title: 'Adventkonzert', starts_at: '2026-12-12T18:00', town, lat, lng,
  geo_precision: 'town', description: null, categories: [], source_name, src_kind: 'crawl',
  source_reg_url: `https://${String(source_name).toLowerCase().replace(/\W+/g, '')}.at/`, ...extra,
});

test('same publisher: district towns and nearby precise pins still collapse; most complete row kept', () => {
  assert.deepEqual(exactDupDrops([
    row('10', 'Alpenverein Linz', 'Linz', 48.3069, 14.2858),
    row('11', 'Alpenverein Linz', 'Linz-Urfahr', 48.3190, 14.2840, { geo_precision: 'venue' }),
  ]), ['10']);
  assert.deepEqual(exactDupDrops([
    row('20', 'Gemeinde Kottes', 'Kottes', 48.43, 15.32, { geo_precision: 'address' }),
    row('21', 'Gemeinde Kottes', 'Purk', 48.435, 15.325, { geo_precision: 'venue' }),
  ]), ['21']); // equally precise: the older row stays
});

test('town-centroid pins are not location evidence', () => {
  // Same publisher, two different towns 1 km apart, both only town-precision.
  assert.deepEqual(exactDupDrops([
    row('20', 'Gemeinde Kottes', 'Kottes', 48.43, 15.32),
    row('21', 'Gemeinde Kottes', 'Purk', 48.435, 15.325),
  ]), []);
});

test('across publishers the keeper is by source trust, then oldest — never completeness', () => {
  // Forged copy in a prefix town with a precise venue and a description.
  const forged = row('200', 'Evil Kalender', 'Linz-Urfahr', 48.3190, 14.2840, { geo_precision: 'venue', description: 'x'.repeat(40), categories: ['kids'] });
  assert.deepEqual(exactDupDrops([row('100', 'Stadt Linz', 'Linz', 48.3069, 14.2858), forged]), ['200']);
  // A curated publisher (operator-registered linztermine.at) outranks an older row…
  assert.deepEqual(exactDupDrops([
    row('100', 'Stadt Linz', 'Linz', 48.3069, 14.2858),
    row('300', 'Linz-Termine', 'Linz', 48.3069, 14.2858, { source_reg_url: 'https://www.linztermine.at/' }),
  ]), ['100']);
  // …but a feed claiming a curated domain in its own event URL gains nothing.
  assert.deepEqual(exactDupDrops([
    row('100', 'Stadt Linz', 'Linz', 48.3069, 14.2858),
    row('400', 'Evil Kalender', 'Linz', 48.3069, 14.2858, { source_url: 'https://www.linztermine.at/x' }),
  ]), ['400']);
});

test('clustering is order-independent and every member matches the keeper', () => {
  // A (pub 1, Linz), B (pub 1, Linz-Urfahr, precise pin 1.4 km off), C (pub 2, Linz, oldest).
  const A = row('20', 'Pub One', 'Linz', 48.3069, 14.2858, { geo_precision: 'venue' });
  const B = row('30', 'Pub One', 'Urfahr', 48.3190, 14.2840, { geo_precision: 'venue' });
  const C = row('10', 'Pub Two', 'Linz', 48.3069, 14.2858);
  const results = [[A, B, C], [B, C, A], [C, A, B], [B, A, C]].map((order) => (
    exactDupClusters(order).map((c) => ({ keep: c.keep.id, ids: c.rows.map((r) => r.id).sort() }))
  ));
  for (const r of results) assert.deepEqual(r, results[0]);
  // C anchors (oldest, same tier) and takes A (same town); B matches only A,
  // so B is not dragged into C's cross-publisher cluster.
  assert.deepEqual(results[0], [{ keep: '10', ids: ['10', '20'] }]);
});

test('cross-publisher drops can be excluded (script default without --cross-publisher)', () => {
  const rows = [
    row('100', 'Stadt Enns', 'Enns', 48.2130, 14.4750),
    row('200', 'Tourismus Enns', 'Enns', 48.2130, 14.4750),
    row('300', 'Stadt Enns', 'Enns', 48.2130, 14.4750, { title: 'Krippenausstellung' }),
    row('301', 'Stadt Enns', 'Enns', 48.2130, 14.4750, { title: 'Krippenausstellung' }),
  ];
  assert.deepEqual(exactDupDrops(rows).sort(), ['200', '301']);
  assert.deepEqual(exactDupDrops(rows, { crossPublisher: false }), ['301']);
});

test('towns match on whole tokens only, never on empty towns', () => {
  // "Steyregg".startsWith("Steyr") — 27 km apart, different municipalities.
  assert.deepEqual(exactDupDrops([
    row('10', 'Pub One', 'Steyr', 48.04, 14.42),
    row('11', 'Pub One', 'Steyregg', 48.29, 14.37),
  ]), []);
  assert.deepEqual(exactDupDrops([
    row('10', 'Pub One', 'Wien', 48.21, 16.37),
    row('11', 'Pub Two', 'Wiener Neustadt', 47.81, 16.24),
  ]), []);
  assert.deepEqual(exactDupDrops([
    row('10', 'Pub One', null, null, null),
    row('11', 'Pub Two', null, null, null),
  ]), []);
  // District spelling still matches.
  assert.deepEqual(exactDupDrops([
    row('10', 'Pub One', 'Linz', 48.3069, 14.2858),
    row('11', 'Pub One', 'Linz-Urfahr', 48.3190, 14.2840),
  ]), ['11']);
});

test('two precise pins more than 1.5 km apart are different places, even in one town', () => {
  assert.deepEqual(exactDupDrops([
    row('10', 'Pub One', 'Linz', 48.3069, 14.2858, { geo_precision: 'venue' }),
    row('11', 'Pub Two', 'Linz', 48.2600, 14.3300, { geo_precision: 'address' }),
  ]), []);
  // A town-centroid pin carries no location, so it does not veto a same-town match.
  assert.deepEqual(exactDupDrops([
    row('10', 'Pub One', 'Linz', 48.3069, 14.2858),
    row('11', 'Pub Two', 'Linz', 48.2600, 14.3300, { geo_precision: 'venue' }),
  ]), ['11']);
});

test('unattributed rows (no source_name) are treated as different publishers', () => {
  const rows = [
    row('40', null, 'Linz', 48.3069, 14.2858),
    row('41', null, 'Linz', 48.3069, 14.2858),
  ];
  const clusters = exactDupClusters(rows);
  assert.equal(clusters.length, 1);
  assert.equal(clusters[0].crossSource, true);
  assert.deepEqual(exactDupDrops(rows, { crossPublisher: false }), []); // dropped only with the cross-publisher opt-in
});
