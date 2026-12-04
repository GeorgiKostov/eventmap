// SSRF guard for crawler fetches. Run: node --test test/net-guard.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import zlib from 'node:zlib';
import { isPublicAddress, setNetworkPolicyForTests } from '../lib/net-guard.js';
import { politeFetch } from '../lib/crawl-net.js';

// Fixture servers bind 127.0.0.1; tests treat exactly that address as the
// "public" one and everything else (127.0.0.2, 10/8, ...) as private.
const FIXTURE_OK = (ip) => ip === '127.0.0.1';

async function serve(handler) {
  const hits = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => { hits.push({ method: req.method, url: req.url, body }); handler(req, res, body); });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { hits, port: server.address().port, close: () => server.close() };
}

test('isPublicAddress rejects loopback, private, link-local, ULA, metadata and IPv4-in-IPv6 forms', () => {
  for (const ip of [
    '127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0',
    '::1', '::', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:1.1.1.1',
    '::ffff:0:7f00:1', '::ffff:0:127.0.0.1', '::7f00:1', '::127.0.0.1', '64:ff9b::1', '64:ff9b::a9fe:a9fe',
    '64:ff9b:1::1', '2001:0:4136:e378::1', '2002:7f00::1', '2002:a00::1', '2002:c0a8::1', '2002::',
  ]) assert.equal(isPublicAddress(ip), false, ip);
  for (const ip of ['93.184.216.34', '1.1.1.1', '2606:4700:4700::1111', '2a00:1450:4001::200e']) {
    assert.equal(isPublicAddress(ip), true, ip);
  }
});

test('politeFetch refuses loopback, mapped and metadata literals without connecting', async (t) => {
  setNetworkPolicyForTests();
  const s = await serve((_req, res) => res.end('internal'));
  t.after(s.close);
  await assert.rejects(() => politeFetch(`http://127.0.0.1:${s.port}/admin`), /non-public/);
  await assert.rejects(() => politeFetch(`http://[::ffff:127.0.0.1]:${s.port}/admin`), /non-public/);
  await assert.rejects(() => politeFetch('http://169.254.169.254/latest/meta-data/'), /non-public/);
  await assert.rejects(() => politeFetch('file:///etc/passwd'), /non-http/);
  assert.equal(s.hits.length, 0);
});

test('DNS rebinding: the address validated is the address connected, per connection', async (t) => {
  const s = await serve((_req, res) => res.end('page'));
  let calls = 0;
  // First answer is the allowed fixture address, the next a private one.
  setNetworkPolicyForTests({
    isAllowed: FIXTURE_OK,
    resolve: (host, _opts, cb) => {
      calls += 1;
      cb(null, [{ address: calls === 1 ? '127.0.0.1' : '127.0.0.2', family: 4 }]);
    },
  });
  t.after(() => { s.close(); setNetworkPolicyForTests(); });
  const first = await politeFetch(`http://rebind.test:${s.port}/a`);
  assert.equal(await first.text(), 'page');
  assert.equal(calls, 1); // no separate pre-check resolution that could differ
  await assert.rejects(() => politeFetch(`http://rebind.test:${s.port}/b`), /non-public/);
  assert.equal(calls, 2);
  assert.deepEqual(s.hits.map((h) => h.url), ['/a']);
});

test('a redirect to a private address is refused (robots and page hops alike)', async (t) => {
  const s = await serve((req, res) => {
    if (req.url === '/robots.txt') return res.end('User-agent: *\nAllow: /');
    res.writeHead(302, { Location: 'http://10.0.0.7/secret' }); res.end();
  });
  setNetworkPolicyForTests({ isAllowed: FIXTURE_OK });
  t.after(() => { s.close(); setNetworkPolicyForTests(); });
  await assert.rejects(() => politeFetch(`http://127.0.0.1:${s.port}/event`, { robotsRequest: true }), /non-public/);
  // Production path: the redirect target's robots.txt fetch is itself refused,
  // so the hop fails closed before any connection to 10.0.0.7.
  await assert.rejects(() => politeFetch(`http://127.0.0.1:${s.port}/event`));
});

test('a POST is never replayed to a cross-origin redirect target', async (t) => {
  const other = await serve((_req, res) => res.end('hook'));
  const s = await serve((req, res) => {
    if (req.url === '/robots.txt') { res.statusCode = 404; return res.end(); }
    res.writeHead(307, { Location: `http://127.0.0.1:${other.port}/hook` }); res.end();
  });
  setNetworkPolicyForTests({ isAllowed: FIXTURE_OK });
  t.after(() => { s.close(); other.close(); setNetworkPolicyForTests(); });
  await assert.rejects(
    () => politeFetch(`http://127.0.0.1:${s.port}/getEvents`, { method: 'POST', body: 'cal=1.1.2027' }),
    /cross-origin/,
  );
  assert.equal(other.hits.length, 0);
});

test('a same-origin 303 after a POST is followed as a GET without the body', async (t) => {
  const s = await serve((req, res) => {
    if (req.url === '/robots.txt') { res.statusCode = 404; return res.end(); }
    if (req.url === '/form') { res.writeHead(303, { Location: '/list' }); return res.end(); }
    res.end('ok');
  });
  setNetworkPolicyForTests({ isAllowed: FIXTURE_OK });
  t.after(() => { s.close(); setNetworkPolicyForTests(); });
  const res = await politeFetch(`http://127.0.0.1:${s.port}/form`, {
    method: 'POST', body: new URLSearchParams({ a: '1' }),
  });
  assert.equal(await res.text(), 'ok');
  assert.deepEqual(s.hits.find((h) => h.url === '/form'), { method: 'POST', url: '/form', body: 'a=1' });
  assert.deepEqual(s.hits.at(-1), { method: 'GET', url: '/list', body: '' });
});

test('responses behave like fetch: status, headers, gzip-decoded text', async (t) => {
  const s = await serve((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Encoding': 'gzip' });
    res.end(zlib.gzipSync('<p>Grüß Gott</p>'));
  });
  setNetworkPolicyForTests({ isAllowed: FIXTURE_OK });
  t.after(() => { s.close(); setNetworkPolicyForTests(); });
  const res = await politeFetch(`http://127.0.0.1:${s.port}/`);
  assert.equal(res.ok, true);
  assert.match(res.headers.get('content-type'), /html/);
  assert.equal(await res.text(), '<p>Grüß Gott</p>');
});

test('compressed 304, 204 and HEAD responses never touch zlib (no unhandled error)', async (t) => {
  const s = await serve((req, res) => {
    if (req.url === '/304') { res.writeHead(304, { 'Content-Encoding': 'gzip', ETag: '"x"' }); return res.end(); }
    if (req.url === '/204') { res.writeHead(204, { 'Content-Encoding': 'br' }); return res.end(); }
    res.writeHead(200, { 'Content-Encoding': 'gzip', 'Content-Type': 'text/html' });
    res.end(req.method === 'HEAD' ? undefined : zlib.gzipSync('x'));
  });
  setNetworkPolicyForTests({ isAllowed: FIXTURE_OK });
  const unhandled = [];
  const onErr = (e) => unhandled.push(e);
  process.on('uncaughtException', onErr);
  t.after(() => { s.close(); setNetworkPolicyForTests(); process.off('uncaughtException', onErr); });
  const notModified = await politeFetch(`http://127.0.0.1:${s.port}/304`, { headers: { 'If-None-Match': '"x"' } });
  assert.equal(notModified.status, 304);
  assert.equal(await notModified.text(), '');
  const noContent = await politeFetch(`http://127.0.0.1:${s.port}/204`);
  assert.equal(noContent.status, 204);
  const head = await politeFetch(`http://127.0.0.1:${s.port}/page`, { method: 'HEAD' });
  assert.equal(head.status, 200);
  await new Promise((r) => setTimeout(r, 50)); // let any orphaned zlib error surface
  assert.deepEqual(unhandled.map(String), []);
});

test('a corrupt gzip body rejects the body read instead of crashing', async (t) => {
  const s = await serve((_req, res) => {
    res.writeHead(200, { 'Content-Encoding': 'gzip', 'Content-Type': 'text/html' });
    res.end(Buffer.from('definitely not gzip'));
  });
  setNetworkPolicyForTests({ isAllowed: FIXTURE_OK });
  const unhandled = [];
  const onErr = (e) => unhandled.push(e);
  process.on('uncaughtException', onErr);
  t.after(() => { s.close(); setNetworkPolicyForTests(); process.off('uncaughtException', onErr); });
  const res = await politeFetch(`http://127.0.0.1:${s.port}/bad`);
  await assert.rejects(() => res.text());
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(unhandled.map(String), []);
});
