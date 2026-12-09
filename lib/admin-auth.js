import crypto from 'crypto';

// Operator auth for the admin surfaces (the Thursday desk, one-click event
// removal). Still one operator, no accounts — but a PASSWORD you type once,
// not a secret you carry around in the URL bar.
//
// Why the URL-token approach was replaced: a `?token=` lands in browser history,
// in the Referer header of every outbound link, in screen-shares and in server
// logs. A cookie does not. So:
//
//   password (ADMIN_PASSWORD, never leaves the server)
//     → POST /api/admin/login, constant-time compared, rate-limited
//     → httpOnly + Secure + SameSite=Lax cookie holding a SIGNED session
//     → every admin route verifies the signature
//
// The session is stateless: `<expiry>.<HMAC(expiry)>`, keyed on the password
// itself. That means changing ADMIN_PASSWORD instantly invalidates every issued
// session — which is exactly what you want from a password change, and it costs
// us no session table.
//
// ADMIN_TOKEN is a service secret: it is accepted ONLY in an Authorization
// header (bearerTokenValid), never in a URL. One-click links in notification
// emails (/api/admin/remove) carry a per-action signature instead — see
// signAdminAction below — so a forwarded or logged link exposes one action on
// one event for a few days, not the admin secret.

export const ADMIN_COOKIE = 'okolo_admin';
const MAX_AGE_S = 30 * 24 * 3600; // 30 days — long enough to not re-login weekly

function key() {
  const pw = process.env.ADMIN_PASSWORD || '';
  // No password configured = admin is closed, not open. Never fall back to a
  // default: an empty key would make every signature verify.
  return pw.length >= 8 ? pw : null;
}

function sign(value) {
  const k = key();
  if (!k) return null;
  return crypto.createHmac('sha256', k).update(value).digest('hex');
}

// Constant-time compare that also tolerates length differences (timingSafeEqual
// throws when the buffers differ in size, which itself leaks length).
function safeEqual(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ba.length !== bb.length) {
    crypto.timingSafeEqual(ba, ba); // keep the work constant-ish
    return false;
  }
  return crypto.timingSafeEqual(ba, bb);
}

export function passwordOk(candidate) {
  const k = key();
  if (!k) return false;
  return safeEqual(candidate ?? '', k);
}

export function makeSession() {
  const exp = String(Date.now() + MAX_AGE_S * 1000);
  const sig = sign(exp);
  return sig ? `${exp}.${sig}` : null;
}

export function sessionValid(cookieValue) {
  if (!cookieValue || typeof cookieValue !== 'string') return false;
  const [exp, sig] = cookieValue.split('.');
  if (!exp || !sig) return false;
  const expected = sign(exp);
  if (!expected || !safeEqual(sig, expected)) return false;
  return Number(exp) > Date.now();
}

// Service callers (for example the scheduled crawl) can authenticate without
// putting ADMIN_TOKEN in a URL. The header form keeps the existing one-click
// email links working while avoiding token leakage through request logs and
// Referer headers.
export function bearerTokenValid(req) {
  const expected = process.env.ADMIN_TOKEN || '';
  const header = req.headers?.get?.('authorization') || '';
  const given = header.startsWith('Bearer ') ? header.slice(7) : '';
  return expected.length >= 16 && safeEqual(given, expected);
}

// The gate every admin UI route calls: a valid session cookie. No URL secret is
// accepted here or anywhere else.
export function isAdmin(req) {
  const cookie = req.cookies?.get?.(ADMIN_COOKIE)?.value;
  return sessionValid(cookie);
}

// --- Signed one-click action links (notification emails) ---
//
// Link = /api/admin/<action>?id=<id>&exp=<unix seconds>&sig=<HMAC-SHA256 over
// "action|id|exp">. The HMAC key is derived from ADMIN_TOKEN with HKDF under its
// own label, so no new env var, and a signature never reveals or equals the
// bearer token. No ADMIN_TOKEN (or one under 16 chars) = no links are signed and
// none verify: fail closed. Rotating ADMIN_TOKEN revokes every outstanding link.
//
// 7-day lifetime: a moderation email is acted on within a day or two, and a week
// covers a weekend away from the inbox; past that, a leaked or forwarded link
// should be dead. The action itself (status='removed') is reversible in the DB,
// so a replay inside the window can only repeat the same harmless removal.
//
// Only the signed link authorises these mutating GETs, never the session cookie:
// a SameSite=Lax cookie IS sent on cross-site top-level GET navigation, so
// accepting it here would let a crafted link fire with no secret (CSRF).
export const ADMIN_ACTION_TTL_S = 7 * 24 * 3600;
const ADMIN_ACTIONS = new Set(['remove']);
const ID_RE = /^[1-9]\d*$/;

function actionKey() {
  const token = process.env.ADMIN_TOKEN || '';
  if (token.length < 16) return null;
  return Buffer.from(crypto.hkdfSync('sha256', token, Buffer.alloc(0), 'okolo/admin-action-link/v1', 32));
}

function actionSignature(key, action, id, exp) {
  return crypto.createHmac('sha256', key).update(`${action}|${id}|${exp}`).digest('base64url');
}

// Returns { exp, sig } or null (unknown action, bad id, or no key configured).
export function signAdminAction(action, id, { now = Date.now() } = {}) {
  const key = actionKey();
  const idStr = String(id ?? '');
  if (!key || !ADMIN_ACTIONS.has(action) || !ID_RE.test(idStr)) return null;
  const exp = String(Math.floor(now / 1000) + ADMIN_ACTION_TTL_S);
  return { exp, sig: actionSignature(key, action, idStr, exp) };
}

// Full one-click URL for an email, or null when links cannot be signed — the
// caller then sends the notification without a link rather than an unsigned one.
export function adminActionUrl(base, action, id, opts) {
  const signed = signAdminAction(action, id, opts);
  if (!signed) return null;
  const qs = new URLSearchParams({ id: String(id), exp: signed.exp, sig: signed.sig });
  return `${base}/api/admin/${action}?${qs}`;
}

export function adminActionValid(action, id, exp, sig, { now = Date.now() } = {}) {
  const key = actionKey();
  if (!key || !ADMIN_ACTIONS.has(action)) return false;
  const idStr = String(id ?? '');
  const expStr = String(exp ?? '');
  if (!ID_RE.test(idStr) || !/^\d{1,12}$/.test(expStr) || typeof sig !== 'string' || !sig) return false;
  const nowS = Math.floor(now / 1000);
  const expN = Number(expStr);
  // Expired, or further out than we ever sign (a forged far-future exp).
  if (expN <= nowS || expN > nowS + ADMIN_ACTION_TTL_S + 300) return false;
  return safeEqual(sig, actionSignature(key, action, idStr, expStr));
}

export const cookieOptions = {
  httpOnly: true, // JS can't read it → an XSS can't steal the session
  secure: process.env.NODE_ENV === 'production', // https-only in prod, still works on localhost
  sameSite: 'lax',
  path: '/',
  maxAge: MAX_AGE_S,
};
