// Network-destination guard for every crawler-side request (lib/crawl-net.js).
// Event URLs, form actions and redirect targets come from third-party pages, so
// a compromised or malicious calendar could otherwise point the crawler (or the
// operator's desktop, for scripts/descriptions.mjs) at loopback, LAN or cloud
// metadata services. Robots permission is a separate question and never
// authorizes a destination.
//
// Checked per request hop: http(s) only, and every address the host resolves
// to must be public unicast. Known limit: Node's built-in fetch resolves the
// host again when it connects, so a DNS-rebinding host with a near-zero TTL
// could still swap addresses between this check and the connection. Pinning
// the connected address needs an undici dispatcher (a new dependency).
import { lookup as dnsLookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';

const blocked = new BlockList();
for (const [net, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
]) blocked.addSubnet(net, bits, 'ipv4');
for (const [net, bits] of [
  ['::', 128], ['::1', 128], ['64:ff9b:1::', 48], ['100::', 64], ['2001:db8::', 32],
  ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8],
]) blocked.addSubnet(net, bits, 'ipv6');

// IPv4 embedded in IPv6 (mapped ::ffff:a.b.c.d, NAT64 64:ff9b::/96, 6to4
// 2002::/16) is judged by its IPv4 address.
function embeddedIpv4(ip) {
  const lower = ip.toLowerCase();
  const dotted = /^(?:::ffff:|64:ff9b::)(\d+\.\d+\.\d+\.\d+)$/.exec(lower)?.[1];
  if (dotted) return dotted;
  const hex = /^(?:::ffff:|64:ff9b::)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(lower);
  const sixToFour = /^2002:([0-9a-f]{1,4}):([0-9a-f]{1,4}):/.exec(lower);
  const m = hex || sixToFour;
  if (!m) return null;
  const a = parseInt(m[1], 16); const b = parseInt(m[2], 16);
  return `${a >> 8}.${a & 255}.${b >> 8}.${b & 255}`;
}

export function isPublicAddress(ip) {
  const family = isIP(ip);
  if (family === 4) return !blocked.check(ip, 'ipv4');
  if (family === 6) {
    const v4 = embeddedIpv4(ip);
    if (v4) return !blocked.check(v4, 'ipv4');
    return !blocked.check(ip, 'ipv6');
  }
  return false;
}

let privateAllowed = false;
// Tests only: the suite runs fixture servers on 127.0.0.1.
export function allowPrivateNetworkForTests(on = true) { privateAllowed = on; }

export async function assertPublicUrl(url, { lookup = dnsLookup } = {}) {
  const u = new URL(url);
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error(`Blocked non-http(s) URL: ${u.protocol}`);
  }
  if (privateAllowed) return;
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const addresses = isIP(host)
    ? [host]
    : (await lookup(host, { all: true, verbatim: true })).map((a) => a.address);
  if (!addresses.length) throw new Error(`No address for ${host}`);
  const bad = addresses.find((ip) => !isPublicAddress(ip));
  if (bad) throw new Error(`Blocked non-public destination ${host} (${bad})`);
}
