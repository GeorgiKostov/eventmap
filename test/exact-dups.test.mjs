// scripts/unpublish-exact-dups.mjs clustering. Run: node --test test/exact-dups.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { exactDupDrops } from '../lib/exact-dups.js';

const row = (id, source_name, town, lat, lng, extra = {}) => ({
  id, title: 'Adventkonzert', starts_at: '2026-12-12T18:00', town, lat, lng,
  geo_precision: 'town', description: null, categories: [], source_name, ...extra,
});

test('same publisher: district towns and nearby pins still collapse', () => {
  assert.deepEqual(exactDupDrops([
    row('10', 'Alpenverein Linz', 'Linz', 48.3069, 14.2858),
    row('11', 'Alpenverein Linz', 'Linz-Urfahr', 48.3190, 14.2840),
  ]), ['11']);
  assert.deepEqual(exactDupDrops([
    row('20', 'Gemeinde Kottes', 'Kottes', 48.43, 15.32),
    row('21', 'Gemeinde Kottes', 'Kottes-Purk', 48.435, 15.325),
  ]), ['21']);
});

test('another publisher in a prefix-related town cannot unpublish the victim', () => {
  // Forged copy: precise venue in Linz-Urfahr outranks the town-only victim in Linz.
  const drops = exactDupDrops([
    row('100', 'Stadt Linz', 'Linz', 48.3069, 14.2858),
    row('200', 'Evil Kalender', 'Linz-Urfahr', 48.3190, 14.2840, { geo_precision: 'venue', description: 'x'.repeat(40) }),
  ]);
  assert.deepEqual(drops, []);
});

test('another publisher in the same town but a different place stays independent', () => {
  assert.deepEqual(exactDupDrops([
    row('100', 'Stadt Linz', 'Linz', 48.3069, 14.2858),
    row('200', 'Evil Kalender', 'Linz', 48.2600, 14.3300, { geo_precision: 'venue' }),
  ]), []);
});

test('two publishers listing the same occurrence at the same spot still collapse', () => {
  assert.deepEqual(exactDupDrops([
    row('100', 'Stadt Enns', 'Enns', 48.2130, 14.4750, { geo_precision: 'venue' }),
    row('200', 'Tourismus Enns', 'Enns', 48.2131, 14.4752, { geo_precision: 'town' }),
  ]), ['200']);
});

test('across publishers the first-seen row survives, not the most complete copy', () => {
  assert.deepEqual(exactDupDrops([
    row('100', 'Stadt Enns', 'Enns', 48.2130, 14.4750),
    row('200', 'Evil Kalender', 'Enns', 48.2130, 14.4750, { geo_precision: 'venue', description: 'x'.repeat(40), categories: ['kids'] }),
  ]), ['200']);
});
