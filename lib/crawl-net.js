// Shared polite-fetch + robots.txt layer for every crawler-side script
// (scripts/crawl.mjs, scripts/enrich-locations.mjs). Legal hygiene lives here:
// identifying UA, per-host ≥1s delay (raised to a parsed Crawl-delay), and
// RFC-9309 robots checking. Extracted from scripts/crawl.mjs 2026-07-14 so the
// location-enrichment second hop reuses the exact same politeness machinery.
import { guardedFetch, assertAllowedScheme } from './net-guard.js';

// Identifying UA for the whole crawl path (legal hygiene — polite citizen).
// lib/geocode.js keeps its own Nominatim UA per that service's usage policy.
export const UA = 'OkoloBot/1.0 (+https://okolo.events; event facts indexing with linkback; contact: hello@okolo.events)';
const BOT_TOKEN = 'okolobot';

// --- per-host politeness + robots.txt ---
const HOST_DELAY_MS = 1000;
const lastFetchByHost = new Map();
const robotsCache = new Map(); // origin -> parsed rule groups
const robotsDelayByHost = new Map();

export async function politeFetch(url, opts = {}) {
  const u = new URL(url);
  const { robotsRequest = false, redirectCount = 0, ...initialOpts } = opts;
  let fetchOpts = initialOpts;
  // Every hop (robots file, page, each redirect) goes through guardedFetch,
  // which validates the address at socket connect time (lib/net-guard.js).
  assertAllowedScheme(u);
  const delay = Math.max(HOST_DELAY_MS, robotsDelayByHost.get(u.host) || 0);
  const wait = delay - (Date.now() - (lastFetchByHost.get(u.host) || 0));
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  lastFetchByHost.set(u.host, Date.now());
  const res = await guardedFetch(url, {
    ...fetchOpts,
    redirect: 'manual',
    headers: { 'User-Agent': UA, ...(fetchOpts.headers || {}) },
    signal: fetchOpts.signal || AbortSignal.timeout(20000),
  });
  if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
    if (redirectCount >= 5) throw new Error(`Too many redirects fetching ${url}`);
    const nextUrl = new URL(res.headers.get('location'), u);
    const next = nextUrl.toString();
    await res.body?.cancel().catch(() => {});
    assertAllowedScheme(nextUrl);
    // A form POST (GEM2GO, Landestheater pagination) is never replayed to
    // another origin: its Location comes from the remote server. 301/302/303
    // become a body-less GET (fetch spec); 307/308 keep the POST same-origin.
    const method = String(fetchOpts.method || 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
      if (nextUrl.origin !== u.origin) {
        throw new Error(`Refusing cross-origin redirect of ${method} ${url} to ${next}`);
      }
      if (res.status !== 307 && res.status !== 308) {
        const { body: _body, method: _method, ...rest } = fetchOpts;
        const headers = { ...(rest.headers || {}) };
        delete headers['Content-Type']; delete headers['content-type'];
        fetchOpts = { ...rest, headers };
      }
    }
    // Permission for the original URL does not authorize a redirected host or
    // path. Robots-file redirects are the exception: their response IS the
    // policy being retrieved and cannot recursively require itself first.
    if (!robotsRequest && !await robotsAllowed(next)) {
      throw new Error(`Redirect target disallowed by robots.txt: ${next}`);
    }
    return politeFetch(next, { ...fetchOpts, robotsRequest, redirectCount: redirectCount + 1 });
  }
  return res;
}

// Groups consecutive "User-agent:" lines (no rule seen yet) into one rule
// set, per RFC 9309's common-case grouping. Good enough for our two agents
// (our UA and "*") — not a full robots.txt implementation.
// "Allow:" MUST count as a rule here: Cloudflare's managed robots layout is
// `User-agent: * / Allow: /` immediately followed by named AI-bot blocks
// (`User-agent: GPTBot / Disallow: /`, ...). Ignoring Allow left the `*`
// group "empty", merged the first named bot into it, and made the entire
// site look disallowed for everyone — the false block that zeroed Stuttgart.
export function parseRobots(text) {
  const groups = [];
  let current = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.split('#')[0].trim();
    if (!line) continue;
    const idx = line.indexOf(':');
    if (idx === -1) continue;
    const key = line.slice(0, idx).trim().toLowerCase();
    const value = line.slice(idx + 1).trim();
    if (key === 'user-agent') {
      if (current && !current.sawRule) {
        current.agents.push(value.toLowerCase());
      } else {
        current = {
          agents: [value.toLowerCase()], disallow: [], allow: [],
          crawlDelayMs: null, requestRateDelayMs: null, sawRule: false,
        };
        groups.push(current);
      }
    } else if (key === 'disallow' && current) {
      current.sawRule = true;
      if (value) current.disallow.push(value);
    } else if (key === 'allow' && current) {
      current.sawRule = true;
      if (value) current.allow.push(value);
    } else if (key === 'crawl-delay' && current) {
      current.sawRule = true;
      const seconds = Number(value);
      if (Number.isFinite(seconds) && seconds > 0) current.crawlDelayMs = Math.min(seconds * 1000, 60000);
    } else if (key === 'request-rate' && current) {
      // "Request-rate: N/S" (Austrian diocese sites: "1/30") -> S/N seconds
      // between requests, same 60s cap as crawl-delay. Malformed/zero N -> ignored.
      current.sawRule = true;
      const m = value.match(/^(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)\s*([smh]?)$/i);
      if (m) {
        const n = Number(m[1]);
        let s = Number(m[2]);
        const unit = m[3].toLowerCase();
        if (unit === 'm') s *= 60; else if (unit === 'h') s *= 3600;
        if (n > 0 && s > 0) current.requestRateDelayMs = Math.min((s / n) * 1000, 60000);
      }
    }
  }
  return groups;
}

// A robots.txt may contain several groups for the same agent token (Stuttgart
// has two `User-agent: *` blocks — Cloudflare's and the site's own). Per
// RFC 9309 their rules apply as a union, so merge every matching group rather
// than taking the first.
export function matchingRobotsGroup(groups) {
  // When several groups name our bot, the strictest published delay wins — same
  // policy robotsAllowed applies across the two directive KINDS. First-wins here
  // would let a lax group override a stricter one that also names us.
  const maxOrNull = (vals) => {
    const f = vals.filter((v) => v != null);
    return f.length ? Math.max(...f) : null;
  };
  const merge = (pred) => {
    const matched = groups.filter(pred);
    if (!matched.length) return null;
    return {
      disallow: matched.flatMap((g) => g.disallow),
      allow: matched.flatMap((g) => g.allow),
      crawlDelayMs: maxOrNull(matched.map((g) => g.crawlDelayMs)),
      requestRateDelayMs: maxOrNull(matched.map((g) => g.requestRateDelayMs)),
    };
  };
  return merge((g) => g.agents.some((a) => a.includes(BOT_TOKEN)))
    || merge((g) => g.agents.includes('*'))
    || null;
}

// RFC 9309 path matching: `*` matches any run of characters, a trailing `$`
// anchors the end of the path; everything else is literal. Precedence is the
// longest (most specific) matching rule; on an allow/disallow length tie, allow
// wins. A rule like `Disallow: /*.pdf$` used to be kept literally (containing a
// '*'/'$' that startsWith could never match) and silently treated as absent —
// fail-OPEN on a hard-rule-7 surface. Now it's honoured.
function robotsRuleMatch(pattern, pathname) {
  if (!pattern) return 0; // empty Disallow/Allow = matches nothing
  let body = pattern;
  let anchored = false;
  if (body.endsWith('$')) { anchored = true; body = body.slice(0, -1); }
  const re = new RegExp(
    '^' + body.split('*').map((seg) => seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*') + (anchored ? '$' : ''),
  );
  // Specificity = length of the rule pattern (RFC 9309 §2.2.2), so `/events/x`
  // outranks `/events`, and `*`/`$` count toward length like real octets.
  return re.test(pathname) ? pattern.length : 0;
}

export function isDisallowed(group, pathname) {
  if (!group) return false;
  const longest = (rules) => rules.reduce((max, p) => Math.max(max, robotsRuleMatch(p, pathname)), 0);
  const d = longest(group.disallow);
  return d > 0 && d > longest(group.allow); // allow wins on a length tie (RFC 9309)
}

// One fetch+parse per origin, shared by robotsAllowed and aiPolicyAllowed so
// asking both questions costs one robots.txt, not two.
async function robotsGroups(origin) {
  if (!robotsCache.has(origin)) {
    let groups = null;
    try {
      const res = await politeFetch(`${origin}/robots.txt`, { robotsRequest: true });
      if (res.ok) groups = parseRobots(await res.text());
      // RFC 9309 §2.3.1.1: 4xx means the robots file is unavailable and the
      // crawler MAY access resources. 5xx is an unreachable robots service and
      // must fail closed for this run (§2.3.1.2), as must a network failure.
      else if (res.status >= 400 && res.status < 500) groups = [];
    } catch { /* unreachable robots service → fail closed */ }
    robotsCache.set(origin, groups);
  }
  return robotsCache.get(origin);
}

// AI/LLM crawlers we treat as speaking for us when a site names them (George,
// 2026-07-16 — docs/decisions/2026-07-16-ai-bot-policy.md).
//
// DELIBERATELY ABSENT — do not "complete" this list without re-reading the doc:
//   petalbot (Huawei), amazonbot — SEARCH-engine crawlers, not AI agents.
//     Including them in the first measurement wrongly condemned Linz-Termine
//     (42 live events) and 9 others; a search crawler saying no says nothing
//     about AI indexing.
//   bytespider — berlin.de lists it beside AwarioSmartBot and cookiebot while
//     naming no AI bot at all: that is a nuisance-scraper list, not an AI
//     stance. George's explicit call; it costs us nothing, since bytespider
//     blocks no registered source.
export const AI_BOT_TOKENS = [
  'claudebot', 'anthropic-ai', 'claude-web',
  'gptbot', 'chatgpt-user', 'oai-searchbot',
  'ccbot', 'google-extended', 'perplexitybot', 'perplexity-user',
  'applebot-extended', 'cohere-ai', 'cohere-training-data-crawler',
  'meta-externalagent', 'meta-externalfetcher', 'ai2bot',
  'omgili', 'omgilibot', 'diffbot', 'imagesift', 'img2dataset',
  'youbot', 'timpibot', 'webzio-extended',
];

// Historical named-AI classifier retained for audits and old decision evidence.
// It no longer gates Okolo: from 2026-08-20, permission is determined by the
// rules that actually apply to OkoloBot (or `*`). A ban on another crawler,
// such as CCBot or GPTBot, does not ban our factual indexer.
//
// Groups naming AI bots are merged and evaluated as one rule set (same union
// semantics as matchingRobotsGroup), so a site that disallows GPTBot but
// explicitly allows ClaudeBot resolves to allowed (allow wins on a length tie,
// RFC 9309) rather than blocked. Pure — returns null when no AI bot is named.
export function aiBotGroup(groups) {
  const matched = groups.filter((g) => (
    g.agents.some((a) => AI_BOT_TOKENS.some((t) => a.includes(t)))
  ));
  if (!matched.length) return null;
  return {
    disallow: matched.flatMap((g) => g.disallow),
    allow: matched.flatMap((g) => g.allow),
    named: [...new Set(matched.flatMap((g) => g.agents)
      .filter((a) => AI_BOT_TOKENS.some((t) => a.includes(t))))],
  };
}

export async function aiPolicyAllowed(url) {
  return robotsAllowed(url);
}

export async function robotsAllowed(url) {
  const u = new URL(url);
  const groups = await robotsGroups(u.origin);
  if (groups === null) return false;
  const group = matchingRobotsGroup(groups);
  // Effective per-host delay is the strictest of the two directives a site may
  // publish together (Austrian dioceses: Crawl-delay 10 + Request-rate 1/30 ->
  // 30s wins), never below the baseline HOST_DELAY_MS floor applied in politeFetch.
  const effectiveDelay = Math.max(group?.crawlDelayMs || 0, group?.requestRateDelayMs || 0);
  if (effectiveDelay) robotsDelayByHost.set(u.host, effectiveDelay);
  // RFC 9309 matching includes the query component. Ignoring it made rules such
  // as `Disallow: /*?print=1` ineffective on exactly the generated second hops.
  return !isDisallowed(group, `${u.pathname}${u.search}`);
}
