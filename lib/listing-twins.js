// GEM2GO sites share one event database: a neighbour's event re-listed on a
// "Kiosk" page keeps its object id in the URL (`detailonr=226114487-274`) on
// every host. Same object id + same start + same title is one event, however
// many municipal sites list it. Before 2026-11-14 each listing was its own row
// (a blood drive in Obertrum showed in six towns). Address towns fix most of
// these (lib/address-town.js); this collapses the rest, where the address was
// too vague to geocode. Used by scripts/crawl.mjs and scripts/migrate-listing-twins.mjs.
//
// The object id is a URL a feed supplies, so neither it nor any feed-supplied
// field (address, pin precision) may decide whose row survives
// (twinCollapsePlan below).

export function gem2goObjectId(url) {
  return String(url || '').match(/[?&]detailonr=(\d+-\d+)(?:$|[&#])/)?.[1] || null;
}

const titleKey = (title) => String(title || '').toLowerCase().replace(/\s+/g, ' ').trim();
export function sameListingTitle(a, b) {
  return titleKey(a) === titleKey(b);
}

const bareHost = (url) => {
  try { return new URL(url).hostname.toLowerCase().replace(/^www\./, ''); } catch { return null; }
};

// `source_urls`: the registered URLs of the row's own source when that source
// is cms='gem2go' (lib/db.js listingTwins); empty for any other source. Only
// GEM2GO sources take part: a JSON-LD calendar copying a detailonr link does not.
export const fromGem2goSource = (row) => (row?.source_urls || []).length > 0;

// The publisher's own copy: the link sits on its own source's registered host
// (a re-listing points at the neighbour's host instead).
export function isOwnCopy(row) {
  const host = bareHost(row?.source_url);
  return !!host && (row.source_urls || []).some((u) => bareHost(u) === host);
}

const oldest = (rows) => rows.reduce((a, b) => (BigInt(b.id) < BigInt(a.id) ? b : a));

// rows of one object id + start → [{ keep, drop: [rows] }] per title.
// Keeper: the publisher's own copy, else the oldest row. When own copies from
// different hosts claim the same object, identity is contested and that title
// group is left alone for review rather than collapsed.
//
// Accepted residual (security review 2026-12-04, George's call): a compromised
// registered GEM2GO site can post a copy of another object on its own host and
// win as "own copy" over a neighbour's re-listing that links a third host.
// Requiring rows to share the keeper's link host would close it, but real
// re-listings usually link a third host (Hallein's copy of an Oberalm event
// links puchbeihallein.gv.at): on production that cut collapses from 84 to 8.
// The dropped row is a duplicate of the same listing and the attack needs a
// compromised municipal site, so it is accepted as low risk.
export function twinCollapsePlan(rows) {
  const byTitle = new Map();
  for (const r of rows) {
    if (!fromGem2goSource(r)) continue;
    const k = titleKey(r.title);
    if (!byTitle.has(k)) byTitle.set(k, []);
    byTitle.get(k).push(r);
  }
  const plan = [];
  for (const group of byTitle.values()) {
    if (group.length < 2) continue;
    const own = group.filter(isOwnCopy);
    if (new Set(own.map((r) => bareHost(r.source_url))).size > 1) continue;
    const keep = oldest(own.length ? own : group);
    plan.push({ keep, drop: group.filter((r) => r !== keep) });
  }
  return plan;
}
