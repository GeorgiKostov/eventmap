// Network-destination guard for every crawler-side request (lib/crawl-net.js).
// Event URLs, form actions and redirect targets come from third-party pages, so
// a compromised or malicious calendar could otherwise point the crawler (or the
// operator's desktop, for scripts/descriptions.mjs) at loopback, LAN or cloud
// metadata services. Robots permission is a separate question and never
// authorizes a destination.
//
// guardedFetch() is a small fetch-compatible client on node:http/https whose
// socket `lookup` resolves the host and rejects any non-public answer, so the
// address that is checked is the address that is connected: no second,
// unchecked resolution a DNS-rebinding host could swap (the built-in fetch
// re-resolves on connect). IP-literal hosts never reach `lookup`, so they are
// checked before connecting.
import http from 'node:http';
import https from 'node:https';
import zlib from 'node:zlib';
import { Readable, pipeline } from 'node:stream';
import { lookup as dnsLookup } from 'node:dns';
import { BlockList, isIP } from 'node:net';

// Separate lists: a BlockList checks IPv4 against IPv6 rules via the mapped
// form, so ::ffff:0:0/96 in one shared list would block every IPv4 address.
const blocked4 = new BlockList();
const blocked6 = new BlockList();
for (const [net, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
]) blocked4.addSubnet(net, bits, 'ipv4');
// Whole IPv6 prefixes that embed or tunnel IPv4 (IPv4-compatible ::/96,
// mapped ::ffff:0:0/96, translated ::ffff:0:0:0/96, NAT64, Teredo, 6to4) are
// refused outright: DNS never needs them for a public calendar, and judging
// the embedded IPv4 is where parsers get compressed forms wrong.
for (const [net, bits] of [
  ['::', 96], ['::ffff:0:0', 96], ['::ffff:0:0:0', 96], ['64:ff9b::', 96], ['64:ff9b:1::', 48],
  ['100::', 64], ['2001::', 32], ['2001:db8::', 32], ['2002::', 16],
  ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8],
]) blocked6.addSubnet(net, bits, 'ipv6');

export function isPublicAddress(ip) {
  const family = isIP(ip);
  if (family === 4) return !blocked4.check(ip, 'ipv4');
  if (family === 6) return !blocked6.check(ip, 'ipv6');
  return false;
}

// Test seam: fixture servers live on 127.0.0.1, so tests swap the resolver and
// the address policy. Production code never calls this.
let policy = { resolve: dnsLookup, isAllowed: isPublicAddress };
export function setNetworkPolicyForTests(next = {}) {
  policy = { resolve: next.resolve || dnsLookup, isAllowed: next.isAllowed || isPublicAddress };
}

function refuse(host, ip) {
  const err = new Error(`Blocked non-public destination ${host} (${ip})`);
  err.code = 'ERR_NON_PUBLIC_DESTINATION';
  return err;
}

// dns.lookup-compatible: resolves ALL addresses, refuses if any is non-public,
// and hands the socket exactly the address(es) it validated.
export function guardedLookup(hostname, options, callback) {
  if (typeof options === 'function') { callback = options; options = {}; }
  const opts = typeof options === 'number' ? { family: options } : (options || {});
  policy.resolve(hostname, { ...opts, all: true, verbatim: true }, (err, addresses) => {
    if (err) return callback(err);
    const list = Array.isArray(addresses) ? addresses : [{ address: addresses, family: isIP(addresses) }];
    if (!list.length) return callback(new Error(`No address for ${hostname}`));
    const bad = list.find((a) => !policy.isAllowed(a.address));
    if (bad) return callback(refuse(hostname, bad.address));
    if (opts.all) return callback(null, list);
    return callback(null, list[0].address, list[0].family);
  });
}

export function assertAllowedScheme(u) {
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error(`Blocked non-http(s) URL: ${u.protocol}`);
  }
}

function encodeBody(body, headers) {
  if (body == null) return null;
  if (body instanceof URLSearchParams) {
    if (!Object.keys(headers).some((h) => h.toLowerCase() === 'content-type')) {
      headers['Content-Type'] = 'application/x-www-form-urlencoded;charset=UTF-8';
    }
    return Buffer.from(body.toString());
  }
  if (typeof body === 'string') return Buffer.from(body);
  if (body instanceof Uint8Array || Buffer.isBuffer(body)) return Buffer.from(body);
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  throw new Error('guardedFetch: unsupported body type');
}

const NULL_BODY = new Set([101, 103, 204, 205, 304]);

// fetch-compatible subset used by the crawl path: method, headers, body,
// signal; always redirect: 'manual' (politeFetch walks redirects itself).
export function guardedFetch(url, init = {}) {
  const u = new URL(url);
  assertAllowedScheme(u);
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (isIP(host) && !policy.isAllowed(host)) return Promise.reject(refuse(host, host));
  const method = String(init.method || 'GET').toUpperCase();
  const headers = { 'Accept-Encoding': 'gzip, deflate, br', ...(init.headers || {}) };
  const payload = encodeBody(init.body, headers);
  if (payload) headers['Content-Length'] = String(payload.length);
  const lib = u.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    const req = lib.request(u, {
      method, headers, lookup: guardedLookup, agent: false, signal: init.signal,
    }, (res) => {
      const out = new Headers();
      for (const [k, v] of Object.entries(res.headers)) {
        for (const value of Array.isArray(v) ? v : [v]) if (value != null) out.append(k, String(value));
      }
      // No-body responses (HEAD, 204, 304...) may still carry Content-Encoding;
      // never build a decompressor for them, or its EOF error goes unhandled.
      const noBody = method === 'HEAD' || NULL_BODY.has(res.statusCode);
      let stream = res;
      if (noBody) {
        res.resume();
      } else {
        const enc = String(res.headers['content-encoding'] || '').trim().toLowerCase();
        const decoder = enc === 'gzip' || enc === 'x-gzip' ? zlib.createGunzip()
          : enc === 'deflate' ? zlib.createInflate()
            : enc === 'br' ? zlib.createBrotliDecompress() : null;
        // pipeline() wires errors both ways; the decoder's own error reaches
        // the body via Readable.toWeb, so a corrupt body rejects text()/json().
        if (decoder) stream = pipeline(res, decoder, () => {});
      }
      resolve(new Response(noBody ? null : Readable.toWeb(stream), {
        status: res.statusCode, statusText: res.statusMessage || '', headers: out,
      }));
    });
    req.on('error', reject);
    req.end(payload || undefined);
  });
}
