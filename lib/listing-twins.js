// GEM2GO sites share one event database: a neighbour's event re-listed on a
// "Kiosk" page keeps its object id in the URL (`detailonr=226114487-274`) on
// every host. Same object id + same start + same title is one event, however
// many municipal sites list it. Before 2026-11-14 each listing was its own row
// (a blood drive in Obertrum showed in six towns). Address towns fix most of
// these (lib/address-town.js); this collapses the rest, where the address was
// too vague to geocode. Only verified GEM2GO copies at the same address are
// collapsed (collapsibleTwinGroups below): the object id alone is a URL any
// calendar can forge. Used by scripts/crawl.mjs and scripts/migrate-listing-twins.mjs.
import { addressTown, sameTown } from './address-town.js';

export function gem2goObjectId(url) {
  return String(url || '').match(/[?&]detailonr=(\d+-\d+)(?:$|[&#])/)?.[1] || null;
}

const titleKey = (title) => String(title || '').toLowerCase().replace(/\s+/g, ' ').trim();
export function sameListingTitle(a, b) {
  return titleKey(a) === titleKey(b);
}

const PRECISION = { venue: 3, address: 2, town: 1 };
// The row worth keeping: listed by the town its address names (the publisher's
// own copy), then the most precise pin, then the oldest row.
export function pickKeeper(rows) {
  const rank = (r) => [
    sameTown(addressTown(r.address), r.town) ? 1 : 0,
    PRECISION[r.geo_precision] || 0,
  ];
  return [...rows].sort((a, b) => {
    const [ha, pa] = rank(a);
    const [hb, pb] = rank(b);
    if (ha !== hb) return hb - ha;
    if (pa !== pb) return pb - pa;
    return BigInt(a.id) < BigInt(b.id) ? -1 : 1;
  })[0];
}

// The object id is read from a URL a calendar supplies, so it is only
// evidence of GEM2GO identity when the row really came from a GEM2GO source
// on the host that URL names. `source_urls` are the registered URLs of the
// row's source with cms='gem2go' (lib/db.js listingTwins). Without that,
// any indexed calendar could copy a victim's detailonr link and title and
// collapse the victim's row into its own.
const bareHost = (url) => {
  try { return new URL(url).hostname.toLowerCase().replace(/^www\./, ''); } catch { return null; }
};
export function verifiedGem2goListing(row) {
  const host = bareHost(row?.source_url);
  return !!host && (row.source_urls || []).some((u) => bareHost(u) === host);
}

// Copies of one GEM2GO record carry the record's own address string, so the
// same object at a different address is not proven to be the same event.
const placeKey = (address) => String(address || '').toLowerCase().replace(/[\s,.;]+/g, ' ').trim();

// Groups (2+ rows) that may be collapsed to one keeper: verified GEM2GO
// listings with the same title and the same address. Everything else stays
// independent (left for review rather than unpublished).
export function collapsibleTwinGroups(rows) {
  const groups = new Map();
  for (const r of rows) {
    if (!verifiedGem2goListing(r)) continue;
    const key = `${titleKey(r.title)}|${placeKey(r.address)}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  }
  return [...groups.values()].filter((g) => g.length >= 2);
}
