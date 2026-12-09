import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

test('event text search is rate-limited through lib/ratelimit.js before the query runs', () => {
  const src = read('app/api/events/route.js');
  assert.match(src, /import \{ limit \} from '\.\.\/\.\.\/\.\.\/lib\/ratelimit\.js';/);
  assert.match(src, /const SEARCH_LIMIT = \{ perHour: \d+, perDay: \d+ \};/);
  const qBranch = src.slice(src.indexOf("const q = sp.get('q');"), src.indexOf("const view = sp.get('view');"));
  const limitAt = qBranch.indexOf("await limit(req, 'event_search', SEARCH_LIMIT)");
  const searchAt = qBranch.indexOf('searchEvents(trimmed)');
  assert.ok(limitAt > 0 && searchAt > limitAt, 'limit must run before searchEvents');
  assert.match(qBranch, /status: 429, headers: \{ 'Retry-After': String\(rl\.retryAfter\), 'Cache-Control': 'no-store' \}/);
});

test('social card rendering is rate-limited before any digest read or render', () => {
  const src = read('app/api/social/card/route.js');
  assert.match(src, /import \{ limit \} from '\.\.\/\.\.\/\.\.\/\.\.\/lib\/ratelimit\.js';/);
  assert.match(src, /const CARD_LIMIT = \{ perHour: \d+, perDay: \d+ \};/);
  const handler = src.slice(src.indexOf('export async function GET(req)'));
  const limitAt = handler.indexOf("await limit(req, 'social_card', CARD_LIMIT)");
  assert.ok(limitAt > 0, 'card route must call limit');
  assert.ok(limitAt < handler.indexOf('loadDigest'), 'limit must run before the digest read');
  assert.ok(limitAt < handler.indexOf('new ImageResponse'), 'limit must run before rendering');
  assert.match(handler, /status: 429, headers: \{ 'Retry-After': String\(rl\.retryAfter\), 'Cache-Control': 'no-store' \}/);
  // A global daily cap would let one client block the cards for everyone.
  assert.doesNotMatch(src, /CARD_LIMIT = \{[^}]*globalPerDay/);
});
