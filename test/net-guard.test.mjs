// SSRF guard for crawler fetches. Run: node --test test/net-guard.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { isPublicAddress, assertPublicUrl, allowPrivateNetworkForTests } from '../lib/net-guard.js';
import { politeFetch } from '../lib/crawl-net.js';

test('isPublicAddress rejects loopback, private, link-local, ULA, metadata and mapped forms', () => {
  for (const ip of [
    '127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0',
    '::1', '::', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '64:ff9b::a9fe:a9fe', '2002:c0a8:0101::1',
  ]) assert.equal(isPublicAddress(ip), false, ip);
  for (const ip of ['93.184.216.34', '1.1.1.1', '2606:4700:4700::1111', '::ffff:1.1.1.1']) {
    assert.equal(isPublicAddress(ip), true, ip);
  }
});

test('assertPublicUrl checks every resolved address and the scheme', async () => {
  const lookup = async (host) => (host === 'evil.example'
    ? [{ address: '93.184.216.34' }, { address: '10.0.0.5' }]
    : [{ address: '93.184.216.34' }]);
  await assert.rejects(() => assertPublicUrl('http://evil.example/x', { lookup }), /non-public/);
  await assert.rejects(() => assertPublicUrl('file:///etc/passwd', { lookup }), /non-http/);
  await assertPublicUrl('https://good.example/x', { lookup });
});

test('politeFetch refuses loopback and private destinations (event URLs, robots, redirects)', async () => {
  let hits = 0;
  const server = http.createServer((_req, res) => { hits += 1; res.end('internal'); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const port = server.address().port;
    await assert.rejects(() => politeFetch(`http://127.0.0.1:${port}/admin`), /non-public/);
    await assert.rejects(() => politeFetch(`http://[::ffff:127.0.0.1]:${port}/admin`), /non-public/);
    await assert.rejects(() => politeFetch('http://169.254.169.254/latest/meta-data/'), /non-public/);
    assert.equal(hits, 0);
  } finally { server.close(); }
});

test('a public page redirecting to a private address is refused at the redirect hop', async () => {
  const realFetch = globalThis.fetch;
  const asked = [];
  globalThis.fetch = async (url) => {
    asked.push(String(url));
    return new Response(null, { status: 302, headers: { location: 'http://10.0.0.7/secret' } });
  };
  try {
    allowPrivateNetworkForTests(false);
    // 1.1.1.1 is a public literal: no DNS needed, so the test stays offline.
    await assert.rejects(() => politeFetch('http://1.1.1.1/event', { robotsRequest: true }), /non-public/);
    assert.deepEqual(asked, ['http://1.1.1.1/event']);
  } finally { globalThis.fetch = realFetch; }
});
