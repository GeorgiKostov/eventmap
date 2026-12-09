import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { bearerTokenValid, isAdmin } from '../lib/admin-auth.js';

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

test('the one-click removal route and its link signing are retired', () => {
  assert.equal(existsSync(new URL('../app/api/admin/remove/route.js', import.meta.url)), false);
  assert.doesNotMatch(read('lib/admin-auth.js'), /adminAction|signAdminAction/);
  assert.match(read('docs/ops/admin-auth.md'), /confirmation page.*single-use POST/);
});

test('no route or lib reads ADMIN_TOKEN from a query string', () => {
  for (const path of ['lib/admin-auth.js', 'app/api/admin/revalidate/route.js', 'app/api/admin/digest/route.js']) {
    assert.doesNotMatch(read(path), /searchParams\.get\(['"]token['"]\)/, path);
  }
});
