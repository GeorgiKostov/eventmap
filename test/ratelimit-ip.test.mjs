import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import { rateIpKey, hashIp, hashRateIp } from '../lib/ratelimit.js';

const req = (ip) => ({ headers: new Headers({ 'x-vercel-forwarded-for': ip }) });

test('IPv4 addresses are keyed individually', () => {
  assert.equal(rateIpKey('203.0.113.7'), '203.0.113.7');
  assert.notEqual(hashRateIp(req('203.0.113.7')), hashRateIp(req('203.0.113.8')));
});

test('IPv6 addresses are keyed by their /64 prefix', () => {
  assert.equal(rateIpKey('2001:db8:abcd:12:1:2:3:4'), '2001:db8:abcd:12::/64');
  assert.equal(rateIpKey('2001:0DB8:ABCD:0012:ffff::1'), '2001:db8:abcd:12::/64');
  assert.equal(rateIpKey('2001:db8::1'), '2001:db8:0:0::/64');
  assert.equal(rateIpKey('fe80::1%eth0'), 'fe80:0:0:0::/64');
  assert.equal(rateIpKey('[2001:db8:abcd:12::9]:443'), '2001:db8:abcd:12::/64');
  assert.equal(rateIpKey('64:ff9b::192.0.2.1'), '64:ff9b:0:0::/64');
  // Rotating the interface id inside one /64 buys no fresh budget...
  assert.equal(hashRateIp(req('2001:db8:abcd:12::1')), hashRateIp(req('2001:db8:abcd:12:dead:beef:0:7')));
  // ...but a different /64 is a different principal.
  assert.notEqual(hashRateIp(req('2001:db8:abcd:12::1')), hashRateIp(req('2001:db8:abcd:13::1')));
});

test('IPv4-mapped IPv6 collapses to the IPv4 address, not a shared /64', () => {
  assert.equal(rateIpKey('::ffff:198.51.100.4'), '198.51.100.4');
  assert.equal(rateIpKey('::FFFF:c633:6404'), '198.51.100.4');
  assert.equal(hashRateIp(req('::ffff:198.51.100.4')), hashRateIp(req('198.51.100.4')));
  assert.notEqual(hashRateIp(req('::ffff:198.51.100.4')), hashRateIp(req('::ffff:198.51.100.5')));
});

test('unparseable values are keyed as given', () => {
  assert.equal(rateIpKey('local'), 'local');
  assert.equal(rateIpKey(''), '');
});

test('limit() keys rate limits by the /64-collapsed hash', () => {
  const src = readFileSync(new URL('../lib/ratelimit.js', import.meta.url), 'utf8');
  assert.match(src, /limitKey\(hashRateIp\(req\), action,/);
});

test('hashIp (reactions de-dup, consent proof) keeps the exact pre-/64 full-address hash', () => {
  const previous = process.env.RATELIMIT_SALT;
  process.env.RATELIMIT_SALT = 'pinned-test-salt';
  try {
    // origin/main format: HMAC-SHA256(salt, "ip|<full ip>") hex, first 32 chars.
    const old = (ip) => crypto.createHmac('sha256', 'pinned-test-salt').update(`ip|${ip}`).digest('hex').slice(0, 32);
    for (const ip of ['203.0.113.7', '2001:db8:abcd:12:dead:beef:0:7', '::ffff:198.51.100.4']) {
      assert.equal(hashIp(req(ip)), old(ip), ip);
    }
    assert.equal(hashIp(req('2001:db8:abcd:12::1')), old('2001:db8:abcd:12::1'));
    assert.notEqual(hashIp(req('2001:db8:abcd:12::1')), hashIp(req('2001:db8:abcd:12::2')));
    assert.equal(hashIp(req('2001:db8:abcd:12::1')).length, 32);
  } finally {
    if (previous === undefined) delete process.env.RATELIMIT_SALT;
    else process.env.RATELIMIT_SALT = previous;
  }
});

test('reactions and subscriber consent still use the full-address hashIp', () => {
  const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
  assert.match(read('app/api/react/route.js'), /react\(id, kind, hashIp\(req\)/);
  assert.match(read('app/api/subscribe/route.js'), /consentIpHash: hashIp\(req\)/);
  assert.match(read('app/api/subscribe/preferences/route.js'), /consentIpHash: hashIp\(req\)/);
});
