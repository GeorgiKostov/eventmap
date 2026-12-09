import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { rateSalt } from '../lib/ratelimit.js';

test('rate-limit salt has no hard-coded fallback in the public source', () => {
  const src = fs.readFileSync(new URL('../lib/ratelimit.js', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /okolo-dev-salt/);
  assert.doesNotMatch(src, /RATELIMIT_SALT\s*\|\|\s*['"`]/);
});

test('rateSalt uses RATELIMIT_SALT when set', () => {
  assert.equal(rateSalt({ RATELIMIT_SALT: 'configured-salt', NODE_ENV: 'production' }), 'configured-salt');
});

test('rateSalt fails closed in production when RATELIMIT_SALT is unset', () => {
  assert.throws(() => rateSalt({ NODE_ENV: 'production' }), /RATELIMIT_SALT is not set/);
  assert.throws(() => rateSalt({ NODE_ENV: 'production', RATELIMIT_SALT: '' }), /RATELIMIT_SALT is not set/);
});

test('rateSalt uses a random, stable per-process salt outside production', () => {
  const a = rateSalt({ NODE_ENV: 'test' });
  const b = rateSalt({});
  assert.equal(a, b);
  assert.match(a, /^[0-9a-f]{64}$/);
});
