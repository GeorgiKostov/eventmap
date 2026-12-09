import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  bearerTokenValid, isAdmin, signAdminAction, adminActionUrl, adminActionValid, ADMIN_ACTION_TTL_S,
} from '../lib/admin-auth.js';

const TOKEN = '0123456789abcdef';
const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

const request = (authorization) => ({
  headers: { get: (name) => name === 'authorization' ? authorization : null },
});

function withToken(value, fn) {
  const previous = process.env.ADMIN_TOKEN;
  if (value === undefined) delete process.env.ADMIN_TOKEN;
  else process.env.ADMIN_TOKEN = value;
  try {
    fn();
  } finally {
    if (previous === undefined) delete process.env.ADMIN_TOKEN;
    else process.env.ADMIN_TOKEN = previous;
  }
}

test('bearerTokenValid accepts the configured service token only in Authorization', () => {
  withToken(TOKEN, () => {
    assert.equal(bearerTokenValid(request(`Bearer ${TOKEN}`)), true);
    assert.equal(bearerTokenValid(request('Bearer wrong-token')), false);
    assert.equal(bearerTokenValid(request(null)), false);
  });
});

test('isAdmin never accepts ADMIN_TOKEN from the query string', () => {
  withToken(TOKEN, () => {
    const req = { url: `https://okolo.events/api/admin/remove?id=1&token=${TOKEN}`, cookies: { get: () => undefined } };
    assert.equal(isAdmin(req), false);
    assert.equal(isAdmin(req, { allowToken: true, tokenOnly: true }), false);
  });
  const src = read('lib/admin-auth.js');
  assert.doesNotMatch(src, /searchParams\.get\(['"]token['"]\)/);
  assert.doesNotMatch(src, /allowToken/);
});

test('signed action link round-trips and is bound to action, id and expiry', () => {
  withToken(TOKEN, () => {
    const now = Date.UTC(2026, 11, 9, 12);
    const { exp, sig } = signAdminAction('remove', '42', { now });
    assert.equal(Number(exp), Math.floor(now / 1000) + ADMIN_ACTION_TTL_S);
    assert.equal(adminActionValid('remove', '42', exp, sig, { now }), true);
    assert.equal(adminActionValid('remove', '43', exp, sig, { now }), false, 'other id');
    assert.equal(adminActionValid('publish', '42', exp, sig, { now }), false, 'other action');
    assert.equal(adminActionValid('remove', '42', String(Number(exp) + 1), sig, { now }), false, 'edited expiry');
    const flipped = `${sig.slice(0, -1)}${sig.endsWith('A') ? 'B' : 'A'}`;
    assert.equal(adminActionValid('remove', '42', exp, flipped, { now }), false, 'tampered sig');
    assert.equal(adminActionValid('remove', '42', exp, sig.slice(1), { now }), false, 'short sig');
    assert.equal(adminActionValid('remove', '42', exp, '', { now }), false);
    assert.equal(adminActionValid('remove', '42', exp, null, { now }), false);
    // The signature is not, and does not contain, the bearer secret.
    assert.ok(!sig.includes(TOKEN));
  });
});

test('signed action links expire after the 7-day window', () => {
  withToken(TOKEN, () => {
    const now = Date.UTC(2026, 11, 9, 12);
    const { exp, sig } = signAdminAction('remove', '42', { now });
    assert.equal(ADMIN_ACTION_TTL_S, 7 * 24 * 3600);
    assert.equal(adminActionValid('remove', '42', exp, sig, { now: now + (ADMIN_ACTION_TTL_S - 60) * 1000 }), true);
    assert.equal(adminActionValid('remove', '42', exp, sig, { now: now + ADMIN_ACTION_TTL_S * 1000 }), false);
    // A far-future exp is rejected even before the signature is checked.
    assert.equal(adminActionValid('remove', '42', String(Math.floor(now / 1000) + 30 * 86400), sig, { now }), false);
  });
});

test('signed action links fail closed without a usable ADMIN_TOKEN', () => {
  let signed;
  withToken(TOKEN, () => { signed = signAdminAction('remove', '42'); });
  for (const value of [undefined, '', 'too-short']) {
    withToken(value, () => {
      assert.equal(signAdminAction('remove', '42'), null);
      assert.equal(adminActionUrl('https://okolo.events', 'remove', '42'), null);
      assert.equal(adminActionValid('remove', '42', signed.exp, signed.sig), false);
    });
  }
  // Rotating the token revokes outstanding links.
  withToken('fedcba9876543210', () => {
    assert.equal(adminActionValid('remove', '42', signed.exp, signed.sig), false);
  });
});

test('adminActionUrl builds a link without the admin token and rejects bad input', () => {
  withToken(TOKEN, () => {
    const url = new URL(adminActionUrl('https://okolo.events', 'remove', '9007199254740993'));
    assert.equal(url.pathname, '/api/admin/remove');
    assert.equal(url.searchParams.get('id'), '9007199254740993');
    assert.equal(url.searchParams.has('token'), false);
    assert.ok(!url.href.includes(TOKEN));
    assert.equal(
      adminActionValid('remove', url.searchParams.get('id'), url.searchParams.get('exp'), url.searchParams.get('sig')),
      true,
    );
    assert.equal(signAdminAction('remove', '0'), null);
    assert.equal(signAdminAction('remove', '1|2'), null);
    assert.equal(signAdminAction('drop_table', '1'), null);
  });
});

test('remove route authorises only by signed link, never by token or cookie', () => {
  const src = read('app/api/admin/remove/route.js');
  assert.match(src, /adminActionValid\('remove', idRaw, searchParams\.get\('exp'\), searchParams\.get\('sig'\)\)/);
  assert.doesNotMatch(src, /isAdmin\(|process\.env\.ADMIN_TOKEN|get\('token'\)/);
});

test('no route or lib reads ADMIN_TOKEN from a query string', () => {
  for (const path of ['lib/admin-auth.js', 'app/api/admin/remove/route.js', 'app/api/admin/revalidate/route.js']) {
    assert.doesNotMatch(read(path), /searchParams\.get\(['"]token['"]\)/, path);
  }
});
