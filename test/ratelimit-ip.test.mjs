import test from 'node:test';
import assert from 'node:assert/strict';
import { rateIpKey, hashIp } from '../lib/ratelimit.js';

const req = (ip) => ({ headers: new Headers({ 'x-vercel-forwarded-for': ip }) });

test('IPv4 addresses are keyed individually', () => {
  assert.equal(rateIpKey('203.0.113.7'), '203.0.113.7');
  assert.notEqual(hashIp(req('203.0.113.7')), hashIp(req('203.0.113.8')));
});

test('IPv6 addresses are keyed by their /64 prefix', () => {
  assert.equal(rateIpKey('2001:db8:abcd:12:1:2:3:4'), '2001:db8:abcd:12::/64');
  assert.equal(rateIpKey('2001:0DB8:ABCD:0012:ffff::1'), '2001:db8:abcd:12::/64');
  assert.equal(rateIpKey('2001:db8::1'), '2001:db8:0:0::/64');
  assert.equal(rateIpKey('fe80::1%eth0'), 'fe80:0:0:0::/64');
  assert.equal(rateIpKey('[2001:db8:abcd:12::9]:443'), '2001:db8:abcd:12::/64');
  assert.equal(rateIpKey('64:ff9b::192.0.2.1'), '64:ff9b:0:0::/64');
  // Rotating the interface id inside one /64 buys no fresh budget...
  assert.equal(hashIp(req('2001:db8:abcd:12::1')), hashIp(req('2001:db8:abcd:12:dead:beef:0:7')));
  // ...but a different /64 is a different principal.
  assert.notEqual(hashIp(req('2001:db8:abcd:12::1')), hashIp(req('2001:db8:abcd:13::1')));
});

test('IPv4-mapped IPv6 collapses to the IPv4 address, not a shared /64', () => {
  assert.equal(rateIpKey('::ffff:198.51.100.4'), '198.51.100.4');
  assert.equal(rateIpKey('::FFFF:c633:6404'), '198.51.100.4');
  assert.equal(hashIp(req('::ffff:198.51.100.4')), hashIp(req('198.51.100.4')));
  assert.notEqual(hashIp(req('::ffff:198.51.100.4')), hashIp(req('::ffff:198.51.100.5')));
});

test('unparseable values are keyed as given', () => {
  assert.equal(rateIpKey('local'), 'local');
  assert.equal(rateIpKey(''), '');
});
