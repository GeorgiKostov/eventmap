import crypto from 'crypto';
import net from 'net';
import { takeRateSlot } from './db.js';

// IP is only ever stored hashed, keyed on RATELIMIT_SALT. There is deliberately
// no hard-coded fallback: a salt published in this public repo would make every
// stored hash brute-forceable back to its IP (the IPv4 space is tiny).
//
// - Production (NODE_ENV=production, which includes `next start` and Vercel
//   previews) with no salt FAILS CLOSED: hashing throws, so rate-limited routes
//   return 500 instead of writing guessable hashes. Thrown lazily, not at import,
//   so `next build` still works without the secret.
// - Dev/test with no salt use a random per-process salt (with one warning):
//   hashes are unguessable and limits still work within the process; they just
//   do not line up across restarts, which is irrelevant for local data.
let devSalt;
export function rateSalt(env = process.env) {
  if (env.RATELIMIT_SALT) return env.RATELIMIT_SALT;
  if (env.NODE_ENV === 'production') {
    throw new Error('RATELIMIT_SALT is not set; refusing to hash rate-limit keys with a guessable salt.');
  }
  if (!devSalt) {
    devSalt = crypto.randomBytes(32).toString('hex');
    console.warn('[ratelimit] RATELIMIT_SALT unset; using a random per-process salt (dev/test only).');
  }
  return devSalt;
}

function clientIp(req) {
  // Trust ONLY platform-set headers. `x-forwarded-for` is client-supplied and
  // its LEFTMOST entry is fully attacker-controlled — rotating it would hand a
  // brute-forcer a fresh rate-limit budget on every request. On Vercel,
  // `x-vercel-forwarded-for` / `x-real-ip` are set by the edge and cannot be
  // spoofed; the RIGHTMOST xff hop (appended by the edge) is the last-resort
  // fallback for other hosts. Never the leftmost.
  const vercel = req.headers.get('x-vercel-forwarded-for');
  if (vercel) return vercel.split(',')[0].trim();
  const real = req.headers.get('x-real-ip');
  if (real) return real.trim();
  const xff = req.headers.get('x-forwarded-for');
  if (xff) {
    const hops = xff.split(',');
    return hops[hops.length - 1].trim();
  }
  return 'local';
}

// One subscriber usually gets a whole IPv6 /64 and can rotate through it
// freely, so per-address limits on IPv6 would be no limit at all. Key IPv6 by
// its /64 prefix; IPv4 (including IPv4-mapped IPv6, ::ffff:a.b.c.d) stays a
// single address. Anything unparseable is keyed as-is.
export function rateIpKey(raw) {
  let ip = String(raw ?? '').trim();
  ip = ip.replace(/^\[([^\]]+)\].*$/, '$1'); // [v6]:port
  ip = ip.replace(/%.*$/, ''); // zone id (fe80::1%eth0)
  if (net.isIPv4(ip)) return ip;
  if (!net.isIPv6(ip)) return String(raw ?? '');
  const groups = expandIpv6(ip.toLowerCase());
  const mapped = groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff;
  if (mapped) return [groups[6] >> 8, groups[6] & 255, groups[7] >> 8, groups[7] & 255].join('.');
  return `${groups.slice(0, 4).map((g) => g.toString(16)).join(':')}::/64`;
}

// net.isIPv6 has already validated the address; return its 8 16-bit groups.
function expandIpv6(ip) {
  let addr = ip;
  const dotted = addr.match(/(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (dotted) {
    const [a, b, c, d] = dotted.slice(1).map(Number);
    addr = `${addr.slice(0, dotted.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head, tail] = addr.split('::');
  const parse = (part) => (part ? part.split(':').map((h) => parseInt(h, 16)) : []);
  const left = parse(head);
  const right = tail === undefined ? [] : parse(tail);
  return [...left, ...Array(8 - left.length - right.length).fill(0), ...right];
}

// Full-address hash, byte-for-byte the pre-/64 format. Reactions de-dup and
// subscriber consent proofs are STORED with it, so it must never change:
// changing it would orphan existing reactions (no undo, double counts) and
// break consent records.
export function hashIp(req) {
  return hashRateKey('ip', clientIp(req));
}

// Rate-limit principal only: IPv6 collapsed to its /64 (see rateIpKey).
export function hashRateIp(req) {
  return hashRateKey('ip', rateIpKey(clientIp(req)));
}

// The existing DB column is named ip_hash for historical reasons, but it can
// safely hold any opaque, salted principal. Namespacing prevents the same raw
// value from correlating an account, email target and network address.
export function hashRateKey(namespace, value) {
  return crypto.createHmac('sha256', rateSalt())
    .update(`${namespace}|${String(value)}`)
    .digest('hex')
    .slice(0, 32);
}

export async function limitKey(key, action, { perHour, perDay, globalPerDay } = {}) {
  return takeRateSlot(key, action, { perHour, perDay, globalPerDay });
}

export function limitSubject(namespace, value, action, options) {
  return limitKey(hashRateKey(namespace, value), action, options);
}

// Returns null when the request is allowed (and records the hit), or
// { retryAfter, scope } when a limit is exceeded. globalPerDay is a cost
// circuit-breaker across all users (mainly for the LLM-backed scan route).
export async function limit(req, action, { perHour, perDay, globalPerDay } = {}) {
  const result = await limitKey(hashRateIp(req), action, { perHour, perDay, globalPerDay });
  return result?.scope === 'principal' ? { ...result, scope: 'ip' } : result;
}
