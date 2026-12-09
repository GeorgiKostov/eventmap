// Recrawl registered sources every few days: fetch page → structured-data-first
// extraction (JSON-LD / iCal / CMS-specific feeds / RSS) with provider-routed LLM fallback →
// geocode → upsert (dedup by title+day+town) → expire finished events.
// Sources are grouped by host and crawled with a bounded worker pool so different
// hosts run in parallel — the per-host ≥1s politeness delay (politeFetch) is what
// makes a single host slow, never concurrency across hosts.
// Usage: npm run crawl                    (due sources: works=1, tier cadence elapsed;
//                                          dead sources get a forced recovery crawl every 28 days)
//        npm run crawl -- --url https://... (single source, ignores tier/cadence)
//        npm run crawl -- --force          (ignore conditional HTTP + page-hash skips)
//        npm run crawl -- --all            (ignore tier/cadence gating — periodic deep sweep)
//        npm run crawl -- --recover-zeros  (force-recrawl sources frozen at events_last=0, incl. tier=dead)
//        npm run crawl -- --scope stuttgart-40km (only that registered scope)
//        npm run crawl -- --country AT --mode structured (known $0 routes only)
//        npm run crawl -- --country AT --mode llm        (known/unknown LLM lane)
import { createHash } from 'node:crypto';
import {
  upsertEvent, upsertCrawledPlace, expireFinished, pruneRateHits, getSourceByUrl, getSourcesForCrawl, getZeroYieldSources,
  markSourceCrawled, updateSourceMeta, updateSourceStats, setSourceBlockedReason,
  dedupCandidates, updateEventFields, deleteEventsByIds, listingTwins, unpublishEvents, closeDb,
} from '../lib/db.js';
import { gem2goObjectId, sameListingTitle, twinCollapsePlan } from '../lib/listing-twins.js';
import { geocodeEvent } from '../lib/geocode.js';
import { addressTown, sameTown } from '../lib/address-town.js';
import { isCancelledTitle } from '../lib/cancellation.js';
import { findDuplicate, mergePlan, titleSubstitution } from '../lib/dedup.js';
import { decodeEntities, stripTags, cleanText } from '../lib/entities.js';
import { makeStartsAt, makeEndsAt, splitLocalDateTime } from '../lib/event-time.js';
import { extractWienDetailLinks, parseWienErlebenDetailHtml } from '../lib/wien-erleben-events.js';
import {
  extractFromPage, isExtractionBudgetError, isProviderQuotaExhausted, isAutomatedAiDisabled, sanitizeExtractedEvents,
} from '../lib/extract.js';
import { parseDvvEvents } from '../lib/dvv-events.js';
import { parseMicrodataEvents } from '../lib/microdata-events.js';
import { fetchFamilienportalEvents } from '../lib/familienportal-events.js';
import { parseJsonLdEvents } from '../lib/jsonld-events.js';
import { fetchTwoHopEvents, TWOHOP_SOURCES } from '../lib/twohop-events.js';
import { parseSiteparkRssItems, siteparkIcalUrl } from '../lib/sitepark-events.js';
import { parseSindelfingenEvents, sindelfingenPageCount } from '../lib/sindelfingen-events.js';
import { decodeWpTitle, parseKreativregionIcs } from '../lib/kreativregion-events.js';
import { parseKinderfreundeEvents, kinderfreundePageCount } from '../lib/kinderfreunde-events.js';
import { parseNaturfreundeItem } from '../lib/naturfreunde-events.js';
import { walkGem2goFilter, hasGem2goFilterForm } from '../lib/gem2go-filter.js';
import { fetchSalzburgarenaEvents } from '../lib/salzburgarena-events.js';
import { fetchGrazerSpielstaettenEvents } from '../lib/grazer-spielstaetten-events.js';
import { fetchBregenzerFestspieleEvents } from '../lib/bregenzer-festspiele-events.js';
import { fetchPosthofEvents } from '../lib/posthof-events.js';
import { fetchRockhouseEvents } from '../lib/rockhouse-events.js';
import { fetchBrucknerhausEvents } from '../lib/brucknerhaus-events.js';
import { fetchKapuEvents } from '../lib/kapu-events.js';
import { fetchLandestheaterEvents } from '../lib/landestheater-linz-events.js';
import { fetchZooLinzEvents } from '../lib/zoo-linz-events.js';
import { fetchLandesbibliothekEvents } from '../lib/landesbibliothek-events.js';
import { fetchAlpenvereinLinzEvents } from '../lib/alpenverein-linz-events.js';
import { fetchTabakfabrikEvents } from '../lib/tabakfabrik-events.js';
import { fetchLastSpaceEvents } from '../lib/last-space-events.js';
import { parseFlorentineEvents } from '../lib/florentine-events.js';
import { parseWissensturmEvents } from '../lib/wissensturm-events.js';
import { parseViennaPlaygrounds } from '../lib/vienna-playgrounds.js';
import { fetchNiedermairEvents } from '../lib/niedermair-events.js';
import { fetchTreibhausEvents } from '../lib/treibhaus-events.js';
import { fetchTheaterDesKindesEvents } from '../lib/linz-theatre-events.js';
import { fetchFamilienverbandEvents } from '../lib/familienverband-events.js';
import { parseSchlachthofWelsPage } from '../lib/schlachthof-wels-events.js';
import {
  isPflasterFixedSourceUrl, parsePflasterEvents, PFLASTER_HOME_URL,
} from '../lib/pflaster-events.js';
import { parseSiteswiftEvents } from '../lib/siteswift-events.js';
import { parseContaoEvents } from '../lib/contao-events.js';
import { parseTypo3Events } from '../lib/typo3-events.js';
import { kalkalpenDetailUrls, parseKalkalpenDetail } from '../lib/kalkalpen-events.js';
import { fetchJeventsEvents } from '../lib/jevents-events.js';
import { ENNS_SOURCE_URL, fetchEnnsEvents } from '../lib/enns-events.js';
import { fetchLinztermineEvents } from '../lib/linztermine-events.js';
import { fetchFamilienkarteEvents } from '../lib/familienkarte-events.js';
import {
  CRAWL_SCOPES, crawlScope, isWithinCrawlScope, scopeForSource,
} from '../lib/crawl-scopes.js';
import {
  normalizeCountry, normalizeCrawlMode, sourceMatchesCrawlPolicy,
} from '../lib/crawl-policy.js';
import { politeFetch, robotsAllowed } from '../lib/crawl-net.js';
import { pathToFileURL } from 'node:url';

// One end-time builder for every adapter. Keeps a known end DATE even when the
// end TIME is unknown (date-only ends_at), and drops an end that isn't strictly
// after the start (overnight/garbled times, or a same-day range that carries no
// extra info). See lib/event-time.js makeEndsAt + expireFinished.
function endsAtOf(raw, starts_at) {
  const ends = makeEndsAt(raw.date_end, raw.time_end, raw.date_start);
  return ends && ends > starts_at ? ends : null;
}

export function eventSourceUrl(value, sourceUrl) {
  try {
    const url = new URL(value || sourceUrl, sourceUrl);
    return /^https?:$/.test(url.protocol) ? url.toString() : sourceUrl;
  } catch {
    return sourceUrl;
  }
}

const CAT_EMOJI = {
  family: '🎈', festival: '🎪', market: '🧺', music: '🎶',
  party: '🪩', culture: '🎭', food: '🥨', sport: '⚽', workshop: '🎨',
};

const DYNAMIC_CALENDAR_CMS = new Set([
  'jevents', 'familienportal', 'twohop', 'salzburgarena', 'grazer-spielstaetten',
  'bregenzer-festspiele', 'posthof', 'rockhouse', 'brucknerhaus', 'kapu',
  'tabakfabrik', 'schlachthof-wels',
  'last-space', 'florentine',
  'niedermair', 'theater-des-kindes', 'familienverband',
  'enns',
  'linztermine',
  'landestheater-linz', 'zoo-linz', 'landesbibliothek', 'alpenverein-linz',
]);

// Cheap HTML → text: strip tags/scripts, collapse whitespace. Feeds both the
// page-hash change detection and the LLM fallback. (Restored 2026-07-14: the
// crawl-net.js extraction accidentally removed it along with the politeness
// block — every generic-shell source silently extracted zero until then.)
export function htmlToText(html) {
  const jsonLd = [...String(html).matchAll(
    /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi,
  )].map((match) => match[1].trim()).filter(Boolean).join('\n');
  const visible = decodeEntities(
    String(html)
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(p|div|li|tr|h[1-6])>/gi, '\n')
      .replace(/<[^>]+>/g, ' '),
  )
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n')
    .trim();
  // JSON-LD-only event pages are common. Its exact factual payload belongs in
  // both the thin-page gate and page hash even though scripts are not LLM text.
  return [visible, jsonLd].filter(Boolean).join('\n').trim();
}

// --- structured-data-first extraction; LLM fallback stays in crawlSource ---

// parseJsonLdEvents lives in lib/jsonld-events.js (imported at the top) so the
// two-hop adapter (lib/twohop-events.js) reuses the exact same @graph-recursing
// parser on each detail page — one definition, like lib/microdata-events.js.

function findIcsLink(html) {
  const m = html.match(/href=["']([^"']*\.ics(?:\?[^"']*)?)["']/i) || html.match(/href=["'](webcal:[^"']+)["']/i);
  return m ? m[1] : null;
}

function findFeedLink(html, types) {
  const re = /<link\b[^>]*>/gi;
  let m;
  while ((m = re.exec(html))) {
    const tag = m[0];
    if (!/rel=["']alternate["']/i.test(tag)) continue;
    if (!types.some((t) => new RegExp(`type=["']${t.replace('/', '\\/')}["']`, 'i').test(tag))) continue;
    const hrefM = tag.match(/href=["']([^"']+)["']/i);
    if (hrefM) return hrefM[1];
  }
  return null;
}

function unescapeIcsText(s) {
  return (s || '').replace(/\\n/gi, ' ').replace(/\\,/g, ',').replace(/\\;/g, ';').replace(/\\\\/g, '\\');
}

function icsLineValue(block, name) {
  const m = block.match(new RegExp(`^${name}(?:;[^:]*)?:(.*)$`, 'im'));
  return m ? unescapeIcsText(m[1].trim()) : null;
}

// ICS date/date-time → source-local wall-clock. Floating/TZID values are taken
// literally; a trailing "Z" (true UTC instant) is the one
// case that legitimately needs a timezone conversion — done once via Intl,
// not the "now"-in-host-tz bug the hard rule warns about.
const COUNTRY_TZ = { AT: 'Europe/Vienna', BG: 'Europe/Sofia', DE: 'Europe/Berlin' };

export function icsDateToZone(value, timeZone = 'Europe/Vienna') {
  const m = value.match(/^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/);
  if (!m) return { date: null, time: null };
  const [, y, mo, d, h, mi, s, z] = m;
  if (!h) return { date: `${y}-${mo}-${d}`, time: null };
  if (z) {
    const utcDate = new Date(Date.UTC(+y, +mo - 1, +d, +h, +mi, +s));
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone, hourCycle: 'h23',
      year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
    }).formatToParts(utcDate);
    const g = (t) => parts.find((p) => p.type === t).value;
    return { date: `${g('year')}-${g('month')}-${g('day')}`, time: `${g('hour')}:${g('minute')}` };
  }
  return { date: `${y}-${mo}-${d}`, time: `${h}:${mi}` };
}

function icsDateValue(block, name, timeZone) {
  const m = block.match(new RegExp(`^${name}(?:;[^:]*)?:(.*)$`, 'im'));
  return m ? icsDateToZone(m[1].trim(), timeZone) : { date: null, time: null };
}

function parseIcsEvents(icsText, town, timeZone = 'Europe/Vienna') {
  const unfolded = icsText.replace(/\r\n/g, '\n').replace(/\n[ \t]/g, '');
  const blocks = [...unfolded.matchAll(/BEGIN:VEVENT([\s\S]*?)END:VEVENT/gi)].map((m) => m[1]);
  const events = [];
  for (const block of blocks) {
    const title = icsLineValue(block, 'SUMMARY');
    const { date: date_start, time: time_start } = icsDateValue(block, 'DTSTART', timeZone);
    if (!title || !date_start) continue; // no date → skip
    const { date: date_end, time: time_end } = icsDateValue(block, 'DTEND', timeZone);
    events.push({
      title, date_start, time_start, date_end: date_end || null, time_end: time_end || null,
      venue: icsLineValue(block, 'LOCATION'), address: null, town: town || null,
      categories: [], is_free: null, age_min: null, age_max: null, indoor: null,
      description: null,
      source_url: icsLineValue(block, 'URL') || null,
    });
  }
  return events;
}

// RSS/Atom is only an event source if entries carry an explicit event-date
// tag beyond the ordinary publish date — otherwise it's a news feed, not a
// calendar, and we skip it (falls through to the LLM route).
function parseRssEvents(xml, town) {
  const items = [
    ...[...xml.matchAll(/<item\b[\s\S]*?<\/item>/gi)].map((m) => m[0]),
    ...[...xml.matchAll(/<entry\b[\s\S]*?<\/entry>/gi)].map((m) => m[0]),
  ];
  if (!items.length) return [];
  const dateTagRe = /<(?:[\w-]+:)?(?:startdate|start-date|dtstart|eventdate|event-date)>/i;
  if (!items.some((it) => dateTagRe.test(it))) return [];

  const tag = (block, name) => {
    const m = block.match(new RegExp(`<(?:[\\w-]+:)?${name}[^>]*>([\\s\\S]*?)<\\/(?:[\\w-]+:)?${name}>`, 'i'));
    return m ? unescapeIcsText(m[1].replace(/<!\[CDATA\[|\]\]>/g, '').trim()) : null;
  };
  const events = [];
  for (const it of items) {
    const title = tag(it, 'title');
    const dateRaw = tag(it, 'startdate') || tag(it, 'start-date') || tag(it, 'dtstart') || tag(it, 'eventdate') || tag(it, 'event-date');
    const { date: date_start, time: time_start } = splitLocalDateTime(dateRaw);
    if (!title || !date_start) continue; // no date → skip
    events.push({
      title, date_start, time_start, date_end: null, time_end: null,
      venue: null, address: null, town: town || null,
      categories: [], is_free: null, age_min: null, age_max: null, indoor: null,
      description: null,
      source_url: tag(it, 'link') || null,
    });
  }
  return events;
}

// --- GEM2GO deterministic parser ---
// GEM2GO is one CMS template (container class "veranstaltungcmsliste") powering
// 64+ OÖ municipal sites, but its list markup has drifted across at least four
// live variants we found probing real sources: a classic RIS-style table, a
// "raster" card grid, a newer Bootstrap "bem" card list, and a collapsible
// list. Facts only — description is always null (never copy their prose);
// no photos. Categories are best-effort German keyword matching, null if
// unsure. No parseable date → skip (never fabricate). Each sub-parser is
// tried in turn; the first to yield ≥1 event wins (mirrors the JSON-LD/
// iCal/RSS waterfall above). If none match, the caller falls through to the
// LLM — this is a coverage floor, not a requirement to handle every variant.

const DE_MONTHS = {
  januar: '01', februar: '02', märz: '03', maerz: '03', april: '04', mai: '05', juni: '06',
  juli: '07', august: '08', september: '09', oktober: '10', november: '11', dezember: '12',
};

// title/venue → category, small and best-effort (hard rule: null beats a guess).
const GEM2GO_CATEGORY_RULES = [
  [/Fest\b|Brauchtum/i, 'festival'],
  [/Konzert|Musik/i, 'music'],
  [/Markt|Flohmarkt/i, 'market'],
  [/Kinder|Familie/i, 'family'],
  [/Ausstellung|Theater/i, 'culture'],
  [/\bLauf\b|Turnier|\bSport/i, 'sport'],
  [/Workshop|\bKurs\b|Seminar/i, 'workshop'],
  [/Kulinarik|Kulinarisch/i, 'food'],
];
function categorizeGem2go(text) {
  for (const [re, cat] of GEM2GO_CATEGORY_RULES) if (re.test(text)) return [cat];
  return [];
}
function freeFromText(text) {
  return /kostenlos|gratis|eintritt frei/i.test(text || '') ? true : null;
}

function absUrl(href, base) {
  if (!href) return null;
  try { return new URL(href, base).toString(); } catch { return null; }
}
function timeRangeFrom(text) {
  const m = (text || '').match(/(\d{2}:\d{2})(?:\s*-\s*(\d{2}:\d{2}))?/);
  return { time_start: m ? m[1] : null, time_end: m && m[2] ? m[2] : null };
}

// Variant 1: classic RIS-style table (<table class="... ris_table">), rows
// class="odd"/"even" with three <td class="td_va"> cells: date[/time], title
// link, venue (plain text, address with <br>, or a venue link).
function parseGem2goTable(html, src) {
  const rows = [...html.matchAll(/<tr class="\s*(?:odd|even)">([\s\S]*?)<\/tr>/gi)];
  const events = [];
  for (const [, row] of rows) {
    const cells = [...row.matchAll(/<td class="td_va"[^>]*>([\s\S]*?)<\/td>/gi)].map((m) => m[1]);
    if (cells.length < 2) continue;
    const [dateCell, titleCell, venueCell] = cells;
    const dates = [...dateCell.matchAll(/(\d{2})\.(\d{2})\.(\d{4})/g)];
    let date_start = null;
    let date_end = null;
    if (dates.length) {
      const [, d1, m1, y1] = dates[0];
      date_start = `${y1}-${m1}-${d1}`;
      if (dates.length > 1) { const [, d2, m2, y2] = dates[1]; date_end = `${y2}-${m2}-${d2}`; }
    } else {
      // "va_list" variant of the same table: the date is long-form spans,
      // <span class="va_list_day">14</span>. <span class="va_list_month">November</span> …
      const day = dateCell.match(/va_list_day"\s*>\s*(\d{1,2})\s*</i);
      const month = dateCell.match(/va_list_month"\s*>\s*([A-Za-zÄÖÜäöüß]+)/i);
      const year = dateCell.match(/va_list_year"\s*>\s*(\d{4})/i);
      const mm = month && DE_MONTHS[month[1].toLowerCase()];
      if (day && mm && year) date_start = `${year[1]}-${mm}-${day[1].padStart(2, '0')}`;
    }
    if (!date_start) continue; // never fabricate: no date → skip
    const { time_start, time_end } = timeRangeFrom(dateCell);

    const linkMatch = titleCell && titleCell.match(/<a\s+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i);
    if (!linkMatch) continue;
    const title = stripTags(linkMatch[2]);
    if (!title) continue;

    let venue = null;
    const listVenue = titleCell.match(/va_list_veranstaltungsort"[^>]*>([\s\S]*?)<\/span>/i);
    if (listVenue) {
      venue = stripTags(listVenue[1].replace(/^\s*Veranstaltungsort\s*(?:<br\s*\/?>)?/i, '')) || null;
    } else if (venueCell) {
      const venueLink = venueCell.match(/<a[^>]*>([\s\S]*?)<\/a>/i);
      venue = stripTags(venueLink ? venueLink[1] : venueCell) || null;
    }

    events.push({
      title, date_start, time_start, date_end, time_end,
      venue, address: null, town: src.town || null,
      categories: categorizeGem2go(title), is_free: freeFromText(title), age_min: null, age_max: null, indoor: null,
      description: null, source_url: absUrl(linkMatch[1], src.url),
    });
  }
  return events;
}

// Variant 2: "raster" card grid, div.rasterListEntry siblings each closed by
// a literal "<div class=\"clear\"></div></div>". German long-form dates
// ("27. Juli 2026") — needs the month-name table above.
function parseGem2goRaster(html, src) {
  const entries = [...html.matchAll(/<div class="(?:odd|even) rasterListEntry(?:\s[^"]*)?">([\s\S]*?)<div class="clear"><\/div><\/div>/gi)];
  const events = [];
  for (const [, entry] of entries) {
    const linkMatch = entry.match(/rasterListInfoContainerTitel(?:\s[^"]*)?"><a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i);
    if (!linkMatch) continue;
    const title = stripTags(linkMatch[2]);
    if (!title) continue;

    const dateMatch = entry.match(/rasterListDateContainerDateTime">([^<]+)</i);
    // "bis 4. Dezember 2026" is the END of a running series, never its start.
    const dm = dateMatch && !/^\s*bis/i.test(dateMatch[1]) && dateMatch[1].match(/(\d{1,2})\.\s*([A-Za-zÄÖÜäöüß]+)\s*(\d{4})/);
    if (!dm) continue; // never fabricate: no date → skip
    const month = DE_MONTHS[dm[2].toLowerCase()];
    if (!month) continue;
    const date_start = `${dm[3]}-${month}-${dm[1].padStart(2, '0')}`;

    const timeMatch = entry.match(/rasterListDateContainerTime">([^<]+)</i);
    const { time_start, time_end } = timeRangeFrom(timeMatch ? timeMatch[1] : '');

    const venueMatch = entry.match(/rasterListOrtContainerVeranstaltungsort">([^<]+)</i)
      || entry.match(/rasterListOrtContainerStaette"><a[^>]*>([^<]+)<\/a>/i);
    const addrMatch = entry.match(/rasterListOrtContainerAdresse">([\s\S]*?)<\/p>/i);

    events.push({
      title, date_start, time_start, date_end: null, time_end,
      venue: venueMatch ? stripTags(venueMatch[1]) : null,
      address: addrMatch ? stripTags(addrMatch[1].replace(/<br\s*\/?>/gi, ', ')) : null,
      town: src.town || null,
      categories: categorizeGem2go(title), is_free: freeFromText(title), age_min: null, age_max: null, indoor: null,
      description: null, source_url: absUrl(decodeEntities(linkMatch[1]), src.url),
    });
  }
  return events;
}

// Variant 3: newer Bootstrap "bem" card list (div.bemCardContainer). No
// clean regex close marker (nested picture/img markup varies), so entries
// are split on the container's opening literal instead — safe here because
// every field we read appears near the top of each card.
function parseGem2goBem(html, src) {
  const chunks = html.split('<div class="bemCardContainer').slice(1);
  const events = [];
  for (const chunk of chunks) {
    const titleMatch = chunk.match(/bemHeader bemHeader--h5[^"]*">([^<]+)</i);
    if (!titleMatch) continue;
    const title = stripTags(titleMatch[1]);
    if (!title) continue;

    const linkMatch = chunk.match(/<a href="([^"]+)"/i);

    const dateMatch = chunk.match(/bemContainer--date[^"]*">[\s\S]*?<\/abbr>,\s*(\d{2})\.(\d{2})\.(\d{4})/i);
    if (!dateMatch) continue; // never fabricate: no date → skip
    const date_start = `${dateMatch[3]}-${dateMatch[2]}-${dateMatch[1]}`;

    const timeBlockMatch = chunk.match(/bemContainer--time[^"]*">([\s\S]*?)<\/div>/i);
    const { time_start, time_end } = timeRangeFrom(timeBlockMatch ? timeBlockMatch[1] : '');

    const venueMatch = chunk.match(/Veranstaltungsstätte"[\s\S]{0,80}?bemText__value">(?:<a[^>]*>)?([^<]+)/i);
    const addrMatch = chunk.match(/fa-map-marker-alt[\s\S]{0,120}?bemText__value">([^<]+)/i);

    events.push({
      title, date_start, time_start, date_end: null, time_end,
      venue: venueMatch ? stripTags(venueMatch[1]) : null,
      address: addrMatch ? stripTags(addrMatch[1]) : null,
      town: src.town || null,
      categories: categorizeGem2go(title), is_free: freeFromText(title), age_min: null, age_max: null, indoor: null,
      description: null, source_url: linkMatch ? absUrl(linkMatch[1], src.url) : null,
    });
  }
  return events;
}

// Variant 4: collapsible accordion list (div.vaCollapsibleListItem). Split
// on the opening literal, same rationale as the bem variant.
function parseGem2goCollapsible(html, src) {
  const chunks = html.split('<div class="vaCollapsibleListItem">').slice(1);
  const events = [];
  for (const chunk of chunks) {
    const titleMatch = chunk.match(/vaCollapsibleListItem-title"><a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i);
    if (!titleMatch) continue;
    const title = stripTags(titleMatch[2]);
    if (!title) continue;

    const dateMatch = chunk.match(/vaCollapsibleListItem-datumDatum">(\d{2})\.(\d{2})\.(\d{4})/i);
    if (!dateMatch) continue; // never fabricate: no date → skip
    const date_start = `${dateMatch[3]}-${dateMatch[2]}-${dateMatch[1]}`;

    const timeMatch = chunk.match(/vaCollapsibleListItem-datumUhrzeit">(\d{2}:\d{2})/i);
    const venueMatch = chunk.match(/vaCollapsibleListItem-adresseOrt">,?\s*([^<]+)</i);
    const gemeindeMatch = chunk.match(/vaCollapsibleListItem-adresseGemeinde">([^<]*)</i);

    events.push({
      title, date_start, time_start: timeMatch ? timeMatch[1] : null, date_end: null, time_end: null,
      venue: venueMatch ? stripTags(venueMatch[1]) : null, address: null,
      town: (gemeindeMatch && gemeindeMatch[1].trim()) || src.town || null,
      categories: categorizeGem2go(title), is_free: freeFromText(title), age_min: null, age_max: null, indoor: null,
      description: null, source_url: absUrl(titleMatch[1], src.url),
    });
  }
  return events;
}

// Variant 5: plain <ul class="veranstaltung_liste"> (Kirchham, Lasberg): date,
// title and link only. Ranges over a month are running series whose shown start
// is clamped to the filter date, so they are skipped rather than mis-dated.
function parseGem2goVeranstaltungListe(html, src) {
  const ul = /<ul class="veranstaltung_liste">([\s\S]*?)<\/ul>/i.exec(html)?.[1];
  if (!ul) return [];
  const events = [];
  for (const [, li] of ul.matchAll(/<li>([\s\S]*?)<\/li>/gi)) {
    const m = li.match(/<span>\s*(\d{2})\.(\d{2})\.(\d{4})(?:\s*-\s*(\d{2})\.(\d{2})\.(\d{4}))?\s*<\/span>\s*<a\s[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i);
    if (!m) continue;
    const title = stripTags(m[8]);
    if (!title) continue;
    const date_start = `${m[3]}-${m[2]}-${m[1]}`;
    const date_end = m[4] ? `${m[6]}-${m[5]}-${m[4]}` : null;
    if (date_end && (Date.parse(date_end) - Date.parse(date_start)) / 864e5 > 31) continue;
    events.push({
      title, date_start, time_start: null, date_end, time_end: null,
      venue: null, address: null, town: src.town || null,
      categories: categorizeGem2go(title), is_free: freeFromText(title), age_min: null, age_max: null, indoor: null,
      description: null, source_url: absUrl(decodeEntities(m[7]), src.url),
    });
  }
  return events;
}

export function parseGem2goEvents(html, src) {
  for (const parser of [parseGem2goTable, parseGem2goBem, parseGem2goRaster, parseGem2goCollapsible, parseGem2goVeranstaltungListe]) {
    const events = parser(html, src);
    if (events.length) return events;
  }
  return [];
}

// --- wien.gv.at "Wien erleben" (cms='wien-erleben') — the city's official
// events aggregator. Its listing/category pages (registered as sources) are
// teaser cards only — the actual schema.org/Event JSON-LD lives on each
// event's own detail page, in a non-standard dialect the generic parseJsonLdEvents
// doesn't match (no top-level startDate — recurring occurrences live in a
// `subEvent[]` array; address is `addresses[]` not `location`). So this is a
// genuine two-hop structured route: collect detail links from the given page,
// politeFetch each (same host, same politeness queue as everything else),
// pull the Event node(s) out. Capped so one source's crawl can't run away.
const WIEN_DETAIL_CAP = 100; // listings carry ~80-85 teaser links; 40 truncated them
async function parseWienErlebenEvents(html, src) {
  const uniq = extractWienDetailLinks(html, src.url).slice(0, WIEN_DETAIL_CAP);
  const events = [];
  for (const url of uniq) {
    try {
      if (!(await robotsAllowed(url))) continue;
      const res = await politeFetch(url);
      if (!res.ok) continue;
      events.push(...parseWienErlebenDetailHtml(await res.text(), url, src));
    } catch { /* one bad detail page must not break the rest */ }
  }
  return events;
}

// The Stuttgart adapters (lib/sindelfingen-events.js, lib/kreativregion-events.js)
// were written for the one-shot mine-*.mjs scripts and speak the seed-file shape.
// Map it onto the crawl shape rather than forking the parsers.
function fromMinedShape(ev) {
  return {
    ...ev,
    description: ev.description_short ?? null,
    address: ev.address_text ?? null,
  };
}

// TYPO3 "hwveranstaltung" result list (Stadt Sindelfingen): a paginated set of
// result cards at /seite-N/. Page 1 is the registered source URL, already fetched.
async function parseHwVeranstaltungEvents(html, src) {
  const events = parseSindelfingenEvents(html);
  if (!/\/seite-\d+\//.test(src.url)) return events; // no pager in the URL → single page
  const pages = Math.min(sindelfingenPageCount(html), 100);
  for (let page = 2; page <= pages; page++) {
    const url = src.url.replace(/\/seite-\d+\//, `/seite-${page}/`);
    try {
      if (!await robotsAllowed(url)) break;
      const res = await politeFetch(url);
      if (!res.ok) break;
      events.push(...parseSindelfingenEvents(await res.text()));
    } catch { break; } // a broken page N must not discard pages 1..N-1
  }
  return events;
}

// Kinderfreunde Österreich events listing (server-rendered HTML cards,
// paginated 10/page via "?partial=0&pe=N"). Page 1 is the registered source
// URL, already fetched; walk the rest politely.
async function parseKinderfreundeSource(html, src) {
  const events = parseKinderfreundeEvents(html, src.url);
  const pages = Math.min(kinderfreundePageCount(html), 50);
  for (let page = 2; page <= pages; page++) {
    const url = `${src.url}?partial=0&pe=${page}`;
    try {
      if (!await robotsAllowed(url)) break;
      const res = await politeFetch(url);
      if (!res.ok) break;
      events.push(...parseKinderfreundeEvents(await res.text(), src.url));
    } catch { break; } // a broken page N must not discard pages 1..N-1
  }
  return events;
}

// WordPress `dmwpevents` post type + per-event iCal export (Kreativregion
// Stuttgart). The registered source URL is the REST collection; each record's
// canonical link is the linkback and its iCal export carries the dated facts.
async function parseWordpressIcalEvents(src) {
  const origin = new URL(src.url).origin;
  const records = [];
  for (let page = 1; page <= 5; page++) {
    const listUrl = new URL(src.url);
    listUrl.searchParams.set('per_page', '100');
    listUrl.searchParams.set('page', String(page));
    listUrl.searchParams.set('_fields', 'id,link,title');
    if (!await robotsAllowed(listUrl.toString())) break;
    const res = await politeFetch(listUrl.toString(), { headers: { Accept: 'application/json' } });
    if (!res.ok) break;
    const batch = await res.json();
    if (!Array.isArray(batch) || !batch.length) break;
    records.push(...batch);
    if (batch.length < 100) break;
  }

  const events = [];
  for (const rec of records) {
    if (!Number.isInteger(rec?.id) || !rec?.link) continue;
    try {
      const icsUrl = `${origin}/feed/calendar/?id=${rec.id}`;
      if (!await robotsAllowed(icsUrl)) continue;
      const res = await politeFetch(icsUrl, { headers: { Accept: 'text/calendar' } });
      if (!res.ok) continue;
      const ev = parseKreativregionIcs(await res.text(), {
        title: decodeWpTitle(rec.title?.rendered), source_url: rec.link,
      });
      // This source covers a wider area than the 40 km scope (Brussels, Heilbronn,
      // online). An event whose facts name no town would inherit src.town below —
      // i.e. get pinned in Stuttgart on no evidence. Drop it instead.
      if (ev?.town) events.push(ev);
    } catch { /* one broken calendar record must not abort the source */ }
  }
  return events;
}

// Nationalpark Kalkalpen (cms='kalkalpen'): the registered source URL is the
// site's sitemap.xml (veranstaltungskalender itself is a JS-only Contao
// widget with no server-rendered events). Two-hop, like wien-erleben above:
// the "html" the generic shell already fetched IS the sitemap text; filter it
// to /veranstaltung/<slug> locs, then politeFetch each detail page (same
// host, same politeness queue). Capped well above the ~71 pages seen live so
// legitimate growth doesn't silently truncate.
const KALKALPEN_DETAIL_CAP = 80;
async function parseKalkalpenSource(sitemapXml, src) {
  const urls = kalkalpenDetailUrls(sitemapXml).slice(0, KALKALPEN_DETAIL_CAP);
  const events = [];
  for (const url of urls) {
    try {
      if (!(await robotsAllowed(url))) continue;
      const res = await politeFetch(url);
      if (!res.ok) continue;
      events.push(...parseKalkalpenDetail(await res.text(), url));
    } catch { /* one broken detail page must not break the rest */ }
  }
  return events.map((ev) => ({ ...ev, town: ev.town || src.town || null }));
}

// Waterfall: JSON-LD → iCal → wien-erleben (cms-gated, two-hop) → GEM2GO
// (cms-gated) → siteswift (cms-gated) → kalkalpen (cms-gated, two-hop) →
// jevents (cms-gated, two-hop: month.calendar listings → icalrepeat.detail
// pages) → venue-specific API adapters (cms-gated) → DVV hCalendar RSS
// (cms-gated) → sitepark/hwveranstaltung/
// wordpress-ical/kinderfreunde (cms-gated) → generic RSS/Atom. First route
// that yields ≥1 valid event wins and the LLM call is skipped entirely.
// (Naturfreunde is not in this waterfall — its registered source URL is a
// POST-only JSON API that returns nothing meaningful on a plain GET, so it's
// special-cased at the top of crawlSource() instead, see
// crawlNaturfreundeSource() below.)
async function tryStructuredExtraction(html, src) {
  if (src.cms === 'familienverband') {
    return { route: 'familienverband', events: await fetchFamilienverbandEvents(src, { shellHtml: html }), exclusive: true };
  }
  // These programmes need visible dates/venues: generic feed metadata can
  // contain artificial ends, homepage linkbacks or an incorrect offsite venue.
  if (src.cms === 'niedermair') {
    return { route: 'niedermair', events: await fetchNiedermairEvents(src, { shellHtml: html }), exclusive: true };
  }
  if (src.cms === 'treibhaus') {
    return { route: 'treibhaus', events: await fetchTreibhausEvents(src, { shellHtml: html }), exclusive: true };
  }
  if (src.cms === 'theater-des-kindes') {
    return { route: 'theater-des-kindes', events: await fetchTheaterDesKindesEvents(src, { initialHtml: html }), exclusive: true };
  }
  if (src.cms === 'vienna-playgrounds') {
    return { route: 'vienna-playgrounds', events: parseViennaPlaygrounds(JSON.parse(html)), exclusive: true };
  }
  if (src.cms === 'wissensturm') {
    return { route: 'wissensturm', events: parseWissensturmEvents(html, src), exclusive: true };
  }
  if (src.url === ENNS_SOURCE_URL) {
    return { route: 'enns', events: await fetchEnnsEvents(html), exclusive: true };
  }
  if (src.cms === 'linztermine') {
    return { route: 'linztermine', events: await fetchLinztermineEvents(html, src), exclusive: true };
  }
  if (src.cms === 'familienkarte') {
    return { route: 'familienkarte', events: await fetchFamilienkarteEvents(src), exclusive: true };
  }
  // Direct feed: when the registered `url` IS an iCal/RSS endpoint (rather than
  // an HTML page that LINKS to one), the fetched body is the feed itself, so no
  // href/`<link rel=alternate>` discovery can find it and htmlToText would just
  // mangle it. Many German municipal feeds are query-param URLs the discovery
  // rungs below can't recognise (`?ical=1` on WP tribe_events; Sitepark
  // `?sp:out=rss`), so a source registered at its feed URL lands here first.
  // Gated on the body actually being a feed — an HTML page never starts with
  // BEGIN:VCALENDAR, and parseRssEvents already declines a news feed with no
  // event-date tag, so this can't hijack a normal page.
  const head = html.slice(0, 4096).trimStart();
  if (/^BEGIN:VCALENDAR/i.test(head)) {
    const icsEvents = parseIcsEvents(html, src.town, COUNTRY_TZ[src.country] || 'UTC');
    if (icsEvents.length) return { route: 'ical', events: icsEvents };
  }
  if (/^<\?xml|^<(?:rss|feed)\b/i.test(head)) {
    const rssEvents = parseRssEvents(html, src.town);
    if (rssEvents.length) return { route: 'rss', events: rssEvents };
  }

  const jsonld = parseJsonLdEvents(html, src);
  if (jsonld.length) return { route: 'jsonld', events: jsonld };

  // Same schema.org facts, other serialization. Sits directly behind JSON-LD
  // because it is the same $0 quality of evidence — and ahead of everything
  // else because a site publishing Microdata must never reach the paid LLM
  // (muenchen.de: 100 Events, 0 ld+json).
  const microdata = parseMicrodataEvents(html, src);
  if (microdata.length) return { route: 'microdata', events: microdata };

  const icsHref = findIcsLink(html);
  if (icsHref) {
    try {
      const icsUrl = new URL(icsHref.replace(/^webcal:/i, 'https:'), src.url).toString();
      if (!await robotsAllowed(icsUrl)) throw new Error('linked iCal disallowed by robots.txt');
      const res = await politeFetch(icsUrl);
      if (res.ok) {
        const icsEvents = parseIcsEvents(await res.text(), src.town, COUNTRY_TZ[src.country] || 'UTC');
        if (icsEvents.length) return { route: 'ical', events: icsEvents };
      }
    } catch { /* fall through */ }
  }

  if (src.cms === 'wien-erleben') {
    const wienEvents = await parseWienErlebenEvents(html, src);
    if (wienEvents.length) return { route: 'jsonld', events: wienEvents };
  }

  if (src.cms === 'gem2go') {
    let gem2goEvents = parseGem2goEvents(html, src);
    // 2026 redesign pages default to today only; walk the filter form forward.
    if (hasGem2goFilterForm(html)) {
      gem2goEvents = await walkGem2goFilter(html, {
        pageUrl: src.url,
        today: new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Vienna' }).format(new Date()),
        events: gem2goEvents,
        parse: (page) => parseGem2goEvents(page, src),
        fetchPage: async (url, body) => {
          if (!await robotsAllowed(url)) return null;
          const res = await politeFetch(url, {
            method: 'POST', body,
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          });
          return res.ok ? res.text() : null;
        },
      });
    }
    if (gem2goEvents.length) return { route: 'gem2go', events: gem2goEvents };
  }

  if (src.cms === 'siteswift') {
    const siteswiftEvents = parseSiteswiftEvents(html, src);
    if (siteswiftEvents.length) return { route: 'siteswift', events: siteswiftEvents };
  }

  // Server-rendered Contao event lists and TYPO3 event/news lists. Cms-gated
  // only: their markup is loose enough that an ungated run would misread
  // unrelated pages (lib/contao-events.js, lib/typo3-events.js).
  if (src.cms === 'contao-events') {
    const contaoEvents = parseContaoEvents(html, src);
    if (contaoEvents.length) return { route: 'contao-events', events: contaoEvents };
  }
  if (src.cms === 'typo3-events') {
    const typo3Events = parseTypo3Events(html, src);
    if (typo3Events.length) return { route: 'typo3-events', events: typo3Events };
  }

  if (src.cms === 'kalkalpen') {
    const kalkalpenEvents = await parseKalkalpenSource(html, src);
    if (kalkalpenEvents.length) return { route: 'kalkalpen', events: kalkalpenEvents };
  }

  if (src.cms === 'jevents') {
    const jeventsEvents = await fetchJeventsEvents(src);
    if (jeventsEvents.length) return { route: 'jevents', events: jeventsEvents };
  }

  if (src.cms === 'familienportal') {
    const fpEvents = await fetchFamilienportalEvents(src);
    if (fpEvents.length) return { route: 'familienportal', events: fpEvents };
  }

  if (src.cms === 'twohop') {
    const twoHop = await fetchTwoHopEvents(src);
    if (twoHop.length) return { route: 'twohop', events: twoHop };
  }

  if (src.cms === 'salzburgarena') {
    const events = await fetchSalzburgarenaEvents(src, { shellHtml: html });
    if (events.length) return { route: 'salzburgarena', events };
  }

  if (src.cms === 'grazer-spielstaetten') {
    const events = await fetchGrazerSpielstaettenEvents(src);
    if (events.length) return { route: 'grazer-spielstaetten', events };
  }

  if (src.cms === 'bregenzer-festspiele') {
    const events = await fetchBregenzerFestspieleEvents(src, { shellHtml: html });
    if (events.length) return { route: 'bregenzer-festspiele', events };
  }

  if (src.cms === 'posthof') {
    const events = await fetchPosthofEvents(src, { shellHtml: html });
    if (events.length) return { route: 'posthof', events };
  }

  if (src.cms === 'rockhouse') {
    const events = await fetchRockhouseEvents(src, { shellHtml: html });
    if (events.length) return { route: 'rockhouse', events };
  }

  if (src.cms === 'brucknerhaus') {
    const events = await fetchBrucknerhausEvents(src, { shellHtml: html });
    if (events.length) return { route: 'brucknerhaus', events };
  }

  if (src.cms === 'kapu') {
    const events = await fetchKapuEvents(src, { shellHtml: html });
    if (events.length) return { route: 'kapu', events };
  }

  if (src.cms === 'landestheater-linz') {
    return { route: 'landestheater-linz', events: await fetchLandestheaterEvents(src, { shellHtml: html }), exclusive: true };
  }
  if (src.cms === 'zoo-linz') {
    return { route: 'zoo-linz', events: await fetchZooLinzEvents(src, { shellHtml: html }), exclusive: true };
  }
  if (src.cms === 'landesbibliothek') {
    return { route: 'landesbibliothek', events: await fetchLandesbibliothekEvents(src, { shellHtml: html }), exclusive: true };
  }
  if (src.cms === 'alpenverein-linz') {
    return { route: 'alpenverein-linz', events: await fetchAlpenvereinLinzEvents(src, { shellHtml: html }), exclusive: true };
  }

  if (src.cms === 'tabakfabrik') {
    const events = await fetchTabakfabrikEvents(src, { shellHtml: html });
    if (events.length) return { route: 'tabakfabrik', events };
  }

  if (src.cms === 'last-space') {
    const events = await fetchLastSpaceEvents(src, { shellHtml: html });
    if (events.length) return { route: 'last-space', events };
  }

  if (src.cms === 'florentine') {
    return { route: 'florentine', events: parseFlorentineEvents(html, src), exclusive: true };
  }

  if (src.cms === 'schlachthof-wels') {
    const events = parseSchlachthofWelsPage(html, src);
    if (events.length) return { route: 'schlachthof-wels', events };
  }

  if (src.cms === 'dvv') {
    const dvvEvents = parseDvvEvents(html, src);
    if (dvvEvents.length) return { route: 'dvv', events: dvvEvents };
  }

  // `exclusive`: this adapter OWNS the source, so an empty result means "nothing
  // today", not "try the LLM next". Pflasterspektakel publishes its grid on three
  // days a year; the other 362 the page still describes the festival (dates,
  // opening hours, artist list), so an LLM let loose on it would burn a paid call
  // per crawl to mint a duplicate of the festival row we already hold from
  // Linz-Termine. The grid is the only event DATA on that page, and this parser
  // is the only thing that can date it (lib/pflaster-events.js).
  if (src.cms === 'pflaster') {
    return { route: 'pflaster', events: parsePflasterEvents(html, src), exclusive: true };
  }

  if (src.cms === 'sitepark-ical') {
    const events = [];
    for (const item of parseSiteparkRssItems(html)) {
      try {
        const icsUrl = siteparkIcalUrl(item.detailUrl);
        if (!await robotsAllowed(icsUrl)) continue;
        const res = await politeFetch(icsUrl);
        if (!res.ok) continue;
        events.push(...parseIcsEvents(await res.text(), src.town, COUNTRY_TZ[src.country] || 'UTC'));
      } catch { /* one broken calendar item must not abort the source */ }
    }
    if (events.length) return { route: 'ical', events };
  }

  if (src.cms === 'typo3-hwveranstaltung') {
    const events = await parseHwVeranstaltungEvents(html, src);
    if (events.length) return { route: 'hwveranstaltung', events: events.map(fromMinedShape) };
  }

  if (src.cms === 'kinderfreunde') {
    const events = await parseKinderfreundeSource(html, src);
    if (events.length) return { route: 'kinderfreunde', events };
  }

  if (src.cms === 'wordpress-ical') {
    const events = await parseWordpressIcalEvents(src);
    if (events.length) return { route: 'wordpress-ical', events: events.map(fromMinedShape) };
  }

  const feedHref = findFeedLink(html, ['application/rss+xml', 'application/atom+xml']);
  if (feedHref) {
    try {
      const feedUrl = new URL(feedHref, src.url).toString();
      if (!await robotsAllowed(feedUrl)) throw new Error('linked feed disallowed by robots.txt');
      const res = await politeFetch(feedUrl);
      if (res.ok) {
        const rssEvents = parseRssEvents(await res.text(), src.town);
        if (rssEvents.length) return { route: 'rss', events: rssEvents };
      }
    } catch { /* fall through */ }
  }

  return { route: null, events: [] };
}

// --- source content-rating / tiering ---
// Tier thresholds (tunable — the only place they're defined):
//  - dead:    zero_streak >= 4 (fetch failures / thin pages count toward this too,
//             same as a real extraction round finding nothing)
//             → quarantine: force-recrawl every 28 days so false positives and
//             newly-repaired sources can recover automatically.
//  - active:  avg yield (events_sum / crawl_count) >= 1.5, OR the page changed in
//             the last 3 days → recrawl every 2 days.
//  - slow:    avg yield >= 0.3 → recrawl every 5 days.
//  - dormant: everything else that still works (low/no yield, rarely changes)
//             → recrawl every 7 days.
// New sources (crawl_count < 3) default to 'active' — not enough data yet to
// demote them, and we want a fair first look before judging yield.
// A hash-unchanged round only bumps crawl_count (an attempt happened) — it does
// NOT bump zero_streak, because "page didn't change" is a normal, healthy state
// for a slow municipal calendar and isn't the same signal as "found nothing".
// Exported so scripts/rot-report.mjs reads the SAME thresholds rather than a
// second hand-copied object that can silently drift from these numbers.
export const TIER_CADENCE_DAYS = { active: 2, slow: 5, dormant: 7, dead: 28 };
function deriveTier({ crawl_count, events_sum, zero_streak, last_changed }) {
  if (zero_streak >= 4) return 'dead';
  if (crawl_count < 3) return 'active';
  const avgYield = events_sum / crawl_count;
  const daysSinceChange = last_changed ? (Date.now() - new Date(last_changed).getTime()) / 86400000 : Infinity;
  if (avgYield >= 1.5 || daysSinceChange <= 3) return 'active';
  if (avgYield >= 0.3) return 'slow';
  return 'dormant';
}
export function isDue(src, now = Date.now()) {
  if (!src.last_crawled) return true;
  const cadence = TIER_CADENCE_DAYS[src.tier] ?? TIER_CADENCE_DAYS.active;
  const daysSince = (now - new Date(src.last_crawled).getTime()) / 86400000;
  return daysSince >= cadence;
}
export function shouldForceCrawl(src, forceRequested = false) {
  return forceRequested || src.tier === 'dead';
}
export function conditionalHeadersForSource(src, force = false) {
  if (force) return {};
  const headers = {};
  if (src.etag) headers['If-None-Match'] = src.etag;
  if (src.last_modified) headers['If-Modified-Since'] = src.last_modified;
  return headers;
}
// Folds this crawl's outcome into the source's running stats, re-derives its
// tier, and persists both. `outcome.type`: 'unchanged' (hash-skip — neutral),
// 'noContent' (fetch failed / robots-blocked / page too thin — counts as a
// zero_streak hit), or 'extracted' (real extraction round, with eventsFound).
async function recordStats(src, outcome) {
  const crawl_count = (src.crawl_count || 0) + 1;
  let events_last = src.events_last ?? 0;
  let events_sum = src.events_sum || 0;
  let zero_streak = src.zero_streak || 0;
  let last_changed = src.last_changed || null;

  if (outcome.type === 'extracted') {
    events_last = outcome.eventsFound;
    events_sum += outcome.eventsFound;
    zero_streak = outcome.eventsFound > 0 ? 0 : zero_streak + 1;
    last_changed = new Date();
  } else if (outcome.type === 'noContent') {
    events_last = 0;
    zero_streak += 1;
  } // 'unchanged': only crawl_count advances

  const stats = { crawl_count, events_last, events_sum, zero_streak, last_changed };
  const tier = deriveTier(stats);
  await updateSourceStats(src.id, { ...stats, tier });
  return tier;
}

// --- Naturfreunde Österreich (cms='naturfreunde') ---
// A hidden JSON API (POST /events/ng_items), not an HTML page: a plain GET on
// the registered source URL returns a content-free `{"status":"ok"}` stub, so
// this source can't flow through crawlSource()'s generic GET → thin-page →
// hash-compare → tryStructuredExtraction() shell like every other source —
// there is no meaningful "page" to hash there, and a hash of that stub would
// never change, permanently wedging change-detection on the wrong signal.
// Special-cased end-to-end instead: own fetch/pagination, own hash (over the
// fetched item set, not a page), own upsert loop. Filtered server-side to the
// two family-relevant target groups (ids discovered via POST /events/ng_basedata
// — "Angebote für Familien" / "Angebote für Kinder & Jugendliche"; the plain
// `ng_items` response ignores a leading underscore on these ids, e.g.
// targetgroupid must be "1956" not "_1956") rather than the full ~2,491-event,
// 312-page catalog across all Bundesländer.
const NF_TARGET_GROUPS = [
  { id: '1956', label: 'Familien' },
  { id: '9000', label: 'Kinder & Jugendliche' },
];
const NF_PAGE_CAP = 60; // safety cap per target group (well above the ~26 pages each currently yields)

async function fetchNaturfreundeEvents(src) {
  const seen = new Map(); // ev_id -> event; the two target-group queries can overlap
  const hashParts = [];
  for (const tg of NF_TARGET_GROUPS) {
    let page = 1, totalPages = 1;
    do {
      const res = await politeFetch(src.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ targetgroupid: tg.id, page }),
      });
      if (!res.ok) break;
      const data = await res.json();
      if (data.status !== 'ok') break;
      totalPages = Math.min(data.items_pagination?.total_pages || 1, NF_PAGE_CAP);
      for (const item of data.items || []) {
        hashParts.push(`${item.ev_id}|${item.date_str}|${item.lat ?? ''}|${item.lon ?? ''}`);
        if (seen.has(item.ev_id)) continue;
        const ev = parseNaturfreundeItem(item, src.url);
        if (ev) seen.set(item.ev_id, ev);
      }
      page += 1;
    } while (page <= totalPages);
  }
  return { events: [...seen.values()], hashParts };
}

// --- blocked_reason (docs/design/big-city-quality.md §2) ---
// A robots-disallow (or a hand/fingerprint-sweep-set js_spa/bot_block) is a
// STATE, not a failure streak: it must never feed
// zero_streak or nudge a source toward tier='dead' the way an ordinary
// zero-event round does (the Stuttgart lesson, tasks/lessons.md 2026-07-14 — a
// robots skip was silently counted the same as "found nothing").
//
// `ai_bot_policy` is retained here only to clear historical blocks under the
// superseding 2026-08-20 crawler-identity decision. `robots` is re-derived from
// the live file; js_spa/bot_block remain human/sweep judgements.
const AUTO_DERIVED_BLOCKS = new Set(['robots', 'ai_bot_policy']);

async function clearBlockedIfSet(src) {
  if (src.blocked_reason) await setSourceBlockedReason(src.id, null);
}

// Crawl-time fuzzy cross-source dedup (docs/design/data-pipeline.md §6): a
// FALLBACK for when upsertEvent()'s exact content_hash/legacy/placeholder
// match already MISSED — i.e. `ev` was just inserted as a brand-new row. Two
// sources describing the same real event in different words (a Grok-mined
// phrasing vs. a Gemini recrawl, an aggregator vs. the municipality itself)
// slip past the exact hash but should still collapse into one map pin rather
// than showing twice. Bounded to ONE query (same day + town, mirroring how
// app/api/events/route.js and app/api/scan/route.js already use findDuplicate)
// instead of loading every published event per candidate.
async function tryFuzzyMerge(ev) {
  // A cancelled row is stored as removed on purpose; merging it into its live
  // twin would delete the cancellation and leave the twin on the map.
  if (ev.cancelled === true || isCancelledTitle(ev.title)) return false;
  const day = (ev.starts_at || '').slice(0, 10);
  // cleanText mirrors the write boundary (lib/db.js upsertEvent) — the row we
  // are comparing against was stored post-cleanText, so an un-decoded "&#8211;"
  // in `ev.title` would fail titlesMatch against an already-clean stored title.
  const title = cleanText(ev.title);
  const town = cleanText(ev.town);
  if (!day || !town) return false; // nothing to bound the query on — skip
  const candidates = await dedupCandidates(day, town, ev.id);
  if (!candidates.length) return false;
  const match = findDuplicate({ ...ev, title, town }, candidates);
  if (!match) return false;
  // Stricter bar than the scan/API paths: THIS merge is automatic and
  // destructive (deletes the just-inserted row, no review UI, no dry run), so
  // a template-title near-match that substitutes one content word for another
  // ("Josefstadt spielt" ↔ "Meidling spielt" — different districts, same
  // boilerplate, both at town precision) must bail rather than delete a real
  // event. Hard rule 5's corollary: destroying a true event is as bad as
  // inventing one.
  if (titleSubstitution(match.title, title)) return false;
  // Enrich-only (fill nulls, never overwrite a fact — see lib/dedup.js
  // mergePlan), and source_url/source_name are excluded from the patch, so the
  // surviving row keeps the FIRST-SEEN source's attribution, never fabricated.
  const patch = mergePlan(match, { ...ev, title, town });
  if (Object.keys(patch).length) await updateEventFields(match.id, patch);
  await deleteEventsByIds([ev.id]); // the row we just inserted was the duplicate
  return true;
}

// One GEM2GO object listed by several municipal sites is one event: keep the
// publisher's own copy (else the oldest), unpublish the others (lib/listing-twins.js).
async function collapseListingTwins(ev) {
  const objectId = gem2goObjectId(ev.source_url);
  if (!objectId || !ev.starts_at) return false;
  const title = cleanText(ev.title);
  const rows = (await listingTwins(objectId, ev.starts_at)).filter((r) => sameListingTitle(r.title, title));
  // Keeper chosen by provenance, never by feed-supplied fields (lib/listing-twins.js).
  const plan = twinCollapsePlan(rows);
  if (!plan.length) return false;
  for (const { drop } of plan) await unpublishEvents(drop.map((r) => r.id));
  return true;
}

async function crawlNaturfreundeSource(src, { force } = {}) {
  console.log(`\n→ ${src.name} (${src.url})`);

  // `robots` is re-derived by this crawl. Historical `ai_bot_policy` states are
  // also allowed through once so a successful fetch clears them.
  // Any OTHER reason (js_spa/bot_block) is set by hand or by the CMS fingerprint
  // sweep, never auto-detected here — respect it and skip without an attempt.
  if (src.blocked_reason && !AUTO_DERIVED_BLOCKS.has(src.blocked_reason)) {
    console.log(`  blocked (${src.blocked_reason}), skipping`);
    return { ok: 0, fail: 0 };
  }

  try {
    if (!(await robotsAllowed(src.url))) {
      console.log('  robots.txt disallows this path, skipping');
      await setSourceBlockedReason(src.id, 'robots');
      // Blocked is a STATE, not a failure streak (tasks/lessons.md 2026-07-14):
      // leave crawl stats untouched entirely, same treatment as a provider
      // error — no zero_streak bump, no tier nudge.
      return { ok: 0, fail: 0 };
    }
  } catch (e) {
    console.log(`  robots check failed closed: ${e.message}`);
    return { ok: 0, fail: 0 };
  }

  let events, hashParts;
  try {
    ({ events, hashParts } = await fetchNaturfreundeEvents(src));
  } catch (e) {
    console.log(`  fetch failed: ${e.message}`);
    // Transport failure says nothing about the source's content or health.
    // Leave stats and last_crawled untouched so it remains due for retry.
    return { ok: 0, fail: 0, fetchError: true };
  }
  await clearBlockedIfSet(src); // reachable → whatever blocked it before is gone

  const hash = createHash('sha256').update(hashParts.slice().sort().join('\n')).digest('hex');
  if (!force && src.page_hash && src.page_hash === hash) {
    console.log('  unchanged, skipped');
    const tier = await recordStats(src, { type: 'unchanged' });
    return { ok: 0, fail: 0, tier };
  }

  let ok = 0, fuzzyMerged = 0;
  for (const raw of events) {
    try {
      // Same source-level default categories as the generic path (see there).
      const cats = [...new Set([...raw.categories, ...(src.default_categories || [])])]
        .filter((c) => CAT_EMOJI[c]);
      const ev = {
        title: raw.title,
        description: null,
        // The Naturfreunde JSON carries no time-of-day at all. That is "unknown",
        // not "all day" — store the date alone and claim nothing (lib/event-time.js).
        starts_at: makeStartsAt(raw.date_start, null),
        // A multi-day Naturfreunde range (date_start..date_end, no times) keeps
        // its end DATE — dropping it would expire a multi-day tour after day one.
        ends_at: endsAtOf(raw, makeStartsAt(raw.date_start, null)),
        all_day: 0,
        venue: raw.venue, address: raw.address, town: raw.town,
        categories: cats,
        is_free: raw.is_free, age_min: raw.age_min, age_max: raw.age_max, indoor: raw.indoor,
        emoji: CAT_EMOJI[cats[0]] || '📌',
        src_kind: 'crawl',
        source_name: src.name,
        source_url: raw.source_url,
        country: 'AT',
      };
      // Coordinates come straight from the source (parser-supplied, verified
      // per-item in parseNaturfreundeItem) — skip geocoding entirely, mirroring
      // how scripts/seed.mjs honors mined lat/lng.
      const res = await upsertEvent({ ...ev, lat: raw.lat, lng: raw.lng, geo_precision: 'venue' });
      if (res.protected) continue; // not written (e.g. a cancellation for another publisher's row)
      ok++;
      // Fuzzy cross-source dedup is a FALLBACK for when the exact content_hash/
      // legacy match above already missed (res.updated === false means a brand
      // new row was just inserted) — see tryFuzzyMerge.
      if (!res.updated && await tryFuzzyMerge({ ...ev, id: res.id, lat: raw.lat, lng: raw.lng, geo_precision: 'venue' })) {
        fuzzyMerged++;
      }
    } catch (e) {
      console.log(`  ! skip event "${raw.title || '(untitled)'}" (${src.name}): ${e.code || e.message}`);
    }
  }
  console.log(`  ${src.name}: ${ok}/${events.length} events upserted (route: naturfreunde)`
    + (fuzzyMerged ? `, ${fuzzyMerged} fuzzy-merged` : ''));
  if (events.length > 0 && ok === 0) {
    console.log('  pipeline failure: candidates existed but none reached storage; freshness/stats untouched');
    return { ok: 0, fail: events.length, pipelineError: true, attempted: true };
  }
  await updateSourceMeta(src.id, { page_hash: hash, feed_kind: 'naturfreunde' });
  const tier = await recordStats(src, { type: 'extracted', eventsFound: ok });
  return { ok, fail: 0, tier, attempted: true, fuzzyMerged };
}

async function crawlSource(src, {
  force, scope: requestedScope, mode = 'all', llmCircuit = null,
} = {}) {
  if (src.cms === 'naturfreunde') return crawlNaturfreundeSource(src, { force });

  const scope = requestedScope || scopeForSource(src);
  console.log(`\n→ ${src.name} (${src.url})`);

  // `robots` is re-derived by this crawl. Historical `ai_bot_policy` states are
  // also allowed through once so a successful fetch clears them.
  // Any OTHER reason (js_spa/bot_block) is set by hand or by the CMS fingerprint
  // sweep, never auto-detected here — respect it and skip without an attempt.
  if (src.blocked_reason && !AUTO_DERIVED_BLOCKS.has(src.blocked_reason)) {
    console.log(`  blocked (${src.blocked_reason}), skipping`);
    return { ok: 0, fail: 0 };
  }

  try {
    if (!(await robotsAllowed(src.url))) {
      console.log('  robots.txt disallows this path, skipping');
      await setSourceBlockedReason(src.id, 'robots');
      // Blocked is a STATE, not a failure streak (tasks/lessons.md 2026-07-14):
      // leave crawl stats untouched entirely, same treatment as a provider
      // error — no zero_streak bump, no tier nudge.
      return { ok: 0, fail: 0 };
    }
  } catch { /* robots check itself failed → default allow, proceed */ }

  // Conditional GET: send back whatever caching headers the last 200 gave us,
  // except during a forced recovery crawl. A 304 would prevent re-extraction
  // and leave an unjustly-dead source permanently unable to revive.
  // A 304 means the server itself confirms nothing changed — cheaper than the
  // page_hash compare below (that still pays for the full download) and
  // handled identically: 'unchanged' stats, early return, page_hash/etag/
  // last_modified all left as they already are in the DB.
  let html, res;
  try {
    // A fixed Pflasterspektakel page says only "daily"; its dates live on the
    // homepage. Always fetch both so a homepage-only annual date change cannot
    // be hidden by a 304 from the otherwise-unchanged programme page.
    const pflasterFixed = src.cms === 'pflaster' && isPflasterFixedSourceUrl(src.url);
    // These sources publish a stable HTML shell while their official calendar
    // data changes behind an API/server action. The shell's 304/hash cannot be
    // used as freshness evidence for the underlying events.
    const dynamicCalendar = DYNAMIC_CALENDAR_CMS.has(src.cms) || ['ical', 'rss'].includes(src.feed_kind);
    const condHeaders = (pflasterFixed || dynamicCalendar) ? {} : conditionalHeadersForSource(src, force);
    res = await politeFetch(src.url, Object.keys(condHeaders).length ? { headers: condHeaders } : {});
    if (res.status === 304) {
      console.log('  304 not modified, skipped');
      await clearBlockedIfSet(src); // reachable → whatever blocked it before is gone
      const tier = await recordStats(src, { type: 'unchanged' });
      return { ok: 0, fail: 0, tier };
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    html = await res.text();
    if (pflasterFixed) {
      const homeRes = await politeFetch(PFLASTER_HOME_URL);
      if (!homeRes.ok) throw new Error(`festival homepage HTTP ${homeRes.status}`);
      // The composite text is also the page hash, so changing only the annual
      // festival range re-runs extraction and moves the recurring sessions.
      html += `\n<!-- okolo:pflaster-home -->\n${await homeRes.text()}`;
    }
  } catch (e) {
    console.log(`  fetch failed: ${e.message}`);
    const tier = await recordStats(src, { type: 'noContent' });
    return { ok: 0, fail: 0, fetchError: true, tier, attempted: true };
  }
  await clearBlockedIfSet(src); // reachable → whatever blocked it before is gone
  const text = htmlToText(html);
  const hash = createHash('sha256').update(text).digest('hex');
  const dynamicCalendar = DYNAMIC_CALENDAR_CMS.has(src.cms) || ['ical', 'rss'].includes(src.feed_kind);
  if (!force && !dynamicCalendar && src.page_hash && src.page_hash === hash) {
    console.log('  unchanged, skipped');
    const tier = await recordStats(src, { type: 'unchanged' });
    return { ok: 0, fail: 0, tier };
  }

  let events, route;
  const structured = await tryStructuredExtraction(html, src);
  if (text.length < 200 && !structured.events.length && !structured.exclusive) {
    console.log('  page too thin and has no structured events, skipping');
    const tier = await recordStats(src, { type: 'noContent' });
    return { ok: 0, fail: 0, tier, attempted: true };
  }
  if (structured.events.length || structured.exclusive) {
    ({ events, route } = structured);
    console.log(`  structured route: ${route} (${events.length} candidate event(s))`);
  } else {
    if (mode === 'structured') {
      console.log('  structured-only: no deterministic extraction route; leaving source due');
      return { ok: 0, fail: 0, deferred: true };
    }
    if (llmCircuit?.halted) {
      console.log(`  LLM deferred: ${llmCircuit.reason}; leaving source due`);
      return { ok: 0, fail: 0, deferred: true };
    }
    route = 'llm';
    try {
      events = await extractFromPage({
        text, sourceName: src.name, town: src.town, country: src.country || 'AT',
      });
      events = sanitizeExtractedEvents(events, text);
    } catch (e) {
      if (isAutomatedAiDisabled(e)) {
        if (llmCircuit) {
          llmCircuit.halted = true;
          llmCircuit.reason = 'automated AI disabled; use interactive Codex';
        }
        console.log('  AI disabled: no deterministic extraction route; leaving source due');
        return { ok: 0, fail: 0, deferred: true };
      }
      if (llmCircuit && (isExtractionBudgetError(e) || isProviderQuotaExhausted(e))) {
        llmCircuit.halted = true;
        llmCircuit.reason = isExtractionBudgetError(e)
          ? 'run call budget exhausted'
          : 'provider billing quota exhausted';
      }
      // A provider failure (429 storm, outage, missing key) says nothing about
      // the SOURCE. Recording it as noContent zeroed events_last and bumped
      // zero_streak, so one bad Gemini night froze hundreds of healthy sources
      // at 0 (and 4 rotted to tier=dead). Leave stats and page_hash untouched
      // and signal the caller to skip last_crawled, so the source stays due
      // and retries on the next run.
      console.log(`  extraction failed (provider, source stats untouched): ${e.message}`);
      return { ok: 0, fail: 1, extractError: true, attempted: true };
    }
  }

  let ok = 0, outsideScope = 0, fuzzyMerged = 0, preservedPlaces = 0, listingTwinsCollapsed = 0;
  let missingFacts = 0, missingGeo = 0;
  for (const raw of events) {
    try {
      const isPlace = src.cms === 'vienna-playgrounds' && raw.kind === 'place';
      if (!raw.title || (!isPlace && !raw.date_start)) {
        missingFacts++;
        continue;
      }
      const time = /^\d{2}:\d{2}$/.test(raw.time_start || '') ? raw.time_start : null;
      const starts_at = isPlace ? null : makeStartsAt(raw.date_start, time);
      // Keep a known end DATE even when the end time is unknown (date-only
      // ends_at) — dropping it expired multi-day ranges after their first day.
      const ends_at = isPlace ? null : endsAtOf(raw, starts_at);
      const categoryEmoji = isPlace ? { playground: '🛝' } : CAT_EMOJI;
      const ev = {
        kind: isPlace ? 'place' : 'event',
        title: raw.title,
        description: raw.description || null,
        starts_at,
        ends_at,
        // NOT `time ? 0 : 1`. A missing time means the source said nothing about
        // when this starts — it does not mean the event runs all day. Claiming
        // "ganztägig" tells a parent they can turn up whenever, which for a 16:00
        // screening is false. Unknown stays unknown (lib/event-time.js).
        all_day: 0,
        venue: raw.venue, address: raw.address, town: raw.town || src.town,
        // A source's default_categories are facts about the SOURCE, not guesses
        // about the text: everything a children's museum publishes is for
        // children, even when the event's own words never say so (a FRida & freD
        // listing reading "Stille Stunden — Inklusives Programm" extracted as
        // 'culture', leaving 144 kids-museum events invisible to the For-kids
        // filter). Appended, never substituted — the extractor's own categories
        // stand. Only set for unambiguously single-audience sources; see
        // scripts/migrate-source-categories.mjs.
        categories: [...new Set([
          ...(raw.categories || []),
          ...(src.default_categories || []),
        ])].filter((c) => categoryEmoji[c]),
        is_free: raw.is_free, age_min: raw.age_min, age_max: raw.age_max, indoor: raw.indoor,
        emoji: categoryEmoji[(raw.categories || [])[0]] || categoryEmoji[(src.default_categories || [])[0]] || '📌',
        src_kind: 'crawl',
        source_name: src.name,
        source_url: eventSourceUrl(raw.source_url, src.url),
        // Inherit the source's country so geocodeEvent uses the right Nominatim
        // countrycodes/suffix (BG addresses must not be geocoded as AT) and the
        // event is tagged for its country. Sources default to 'AT'.
        country: src.country || 'AT',
        ...(raw.cancelled === true ? { cancelled: true } : {}),
      };
      // Town-pin jitter is useful on the map but not while enforcing an exact
      // crawl boundary: use the real geocoder/centroid point for the decision.
      // Keep source-published Enns venue points and licensed municipal place points;
      // other routes continue through the established geocoder.
      const hasEnnsPoint = src.url === ENNS_SOURCE_URL
        && Number.isFinite(raw.lat) && Number.isFinite(raw.lng)
        && raw.lat >= 46 && raw.lat <= 49.1 && raw.lng >= 9 && raw.lng <= 17.2;
      let geo = null;
      // Neighbour listings carry the LISTING town while their address names the
      // real one ("…, 5323 Ebenau" on Eugendorf's site). Use the address town
      // when the parser only had the source's town, but only if it places the
      // event precisely; otherwise keep the source town (lib/address-town.js).
      const placeTown = !isPlace && !hasEnnsPoint && addressTown(ev.address);
      if (placeTown && !sameTown(placeTown, ev.town) && (!raw.town || sameTown(raw.town, src.town))) {
        const moved = await geocodeEvent({ ...ev, town: placeTown }, { jitterTown: !scope });
        if (moved && moved.geo_precision !== 'town') {
          ev.town = placeTown;
          geo = moved;
        }
      }
      if (!geo) {
        geo = isPlace || hasEnnsPoint
          ? { lat: raw.lat, lng: raw.lng, geo_precision: 'venue' }
          : await geocodeEvent(ev, { jitterTown: !scope });
      }
      // Single-venue publishers (a theatre, a museum) name the ROOM, not the
      // house: Dschungel Wien's kids-theatre listings say "Bühne 1"/"Bühne 2",
      // which no geocoder can place — 175 events sat on the Vienna centroid.
      // The venue isn't in the event text, it's the publisher's identity, so
      // fall back to the source's own address whenever the event's own location
      // resolves no better than town level. A fact about the house, not a guess
      // about the event (scripts/migrate-source-venue.mjs).
      if ((!geo || geo.geo_precision === 'town') && src.default_venue) {
        const houseGeo = await geocodeEvent(
          { venue: src.default_venue, address: src.default_address, town: ev.town || src.town, country: ev.country },
          { jitterTown: false },
        );
        if (houseGeo && houseGeo.geo_precision !== 'town') geo = houseGeo;
      }
      if (!geo) {
        missingGeo++;
        continue;
      }
      if (scope && !isWithinCrawlScope(geo, scope)) {
        outsideScope++;
        continue;
      }
      const upserted = { ...ev, lat: geo.lat, lng: geo.lng, geo_precision: geo.geo_precision };
      const upsertRes = isPlace ? await upsertCrawledPlace(upserted) : await upsertEvent(upserted);
      if (upsertRes.protected) {
        preservedPlaces++;
        continue;
      }
      ok++;
      // Fuzzy cross-source dedup is a FALLBACK for when the exact content_hash/
      // legacy match above already missed (upsertRes.updated === false means a
      // brand-new row was just inserted) — see tryFuzzyMerge.
      if (!upsertRes.updated && await tryFuzzyMerge({ ...upserted, id: upsertRes.id })) {
        fuzzyMerged++;
      } else if (!upsertRes.updated && await collapseListingTwins(upserted)) {
        listingTwinsCollapsed++;
      }
    } catch (e) {
      // One malformed event (bad types, unexpected DB constraint, etc.) must
      // never take down the whole national batch — log and move to the next.
      console.log(`  ! skip event "${raw.title || '(untitled)'}" (${src.name}): ${e.code || e.message}`);
    }
  }
  console.log(`  ${src.name}: ${ok}/${events.length} events upserted (route: ${route})`
    + (missingFacts ? `, ${missingFacts} missing title/date` : '')
    + (missingGeo ? `, ${missingGeo} missing geocode` : '')
    + (preservedPlaces ? `, ${preservedPlaces} existing places preserved` : '')
    + (listingTwinsCollapsed ? `, ${listingTwinsCollapsed} GEM2GO listing copies collapsed` : '')
    + (outsideScope ? `, ${outsideScope} outside ${scope.id} skipped` : '')
    + (fuzzyMerged ? `, ${fuzzyMerged} fuzzy-merged` : ''));
  if (events.length > 0 && ok === 0 && preservedPlaces === 0) {
    console.log('  pipeline failure: candidates existed but none reached storage; freshness/stats untouched');
    // Intentional scope exclusions must neither trigger nor dilute the alarm.
    return { ok: 0, fail: events.length, pipelineError: true, attempted: outsideScope < events.length };
  }
  // An LLM round with ZERO candidates is ambiguous: an empty calendar, or a
  // model that silently returned nothing (an overloaded Gemini answers 200
  // with an empty list). Stamping page_hash/etag here wedged the source: every
  // later crawl hash-skipped as "unchanged" until the page text changed — 333
  // of the 371 frozen sources were in exactly this state. Skip the stamp, so
  // the next due crawl re-extracts instead of trusting a possibly-bogus empty.
  // Structured routes ($0, deterministic) and any round with candidates stamp
  // as before. Costs one flash-lite call per genuinely-empty source per crawl.
  if (!((route === 'llm' && events.length === 0) || (events.length > 0 && ok + preservedPlaces === 0))) {
    await updateSourceMeta(src.id, {
      page_hash: hash, feed_kind: route,
      etag: res.headers.get('etag'), last_modified: res.headers.get('last-modified'),
    });
  }
  const tier = await recordStats(src, { type: 'extracted', eventsFound: ok + preservedPlaces });
  return { ok, fail: 0, tier, outsideScope, attempted: true, fuzzyMerged };
}

// --- sustainable speed: bounded worker pool across DIFFERENT hosts ---
// The bottleneck is the polite per-host delay (politeFetch), never extraction —
// so speed comes only from running multiple hosts in parallel, never from
// shrinking that delay. Grouping by host and giving each host lane a single
// sequential worker guarantees two requests never hit the same host at once
// (politeFetch's per-host timer isn't concurrency-safe across simultaneous
// callers, so this grouping is what actually enforces "one host, one at a time").
const HOST_CONCURRENCY = 6;
function groupByHost(sources) {
  const byHost = new Map();
  for (const src of sources) {
    let host;
    try { host = new URL(src.url).host; } catch { host = src.url; }
    if (!byHost.has(host)) byHost.set(host, []);
    byHost.get(host).push(src);
  }
  return [...byHost.values()];
}
async function runHostPool(groups, worker) {
  let next = 0;
  async function lane() {
    while (next < groups.length) {
      const group = groups[next++];
      for (const src of group) await worker(src); // one host, strictly sequential
    }
  }
  await Promise.all(Array.from({ length: Math.min(HOST_CONCURRENCY, groups.length) || 1 }, lane));
}

async function main() {
  const urlArg = process.argv.indexOf('--url');
  let force = process.argv.includes('--force');
  const all = process.argv.includes('--all');
  const recoverZeros = process.argv.includes('--recover-zeros');
  const scopeArg = process.argv.indexOf('--scope');
  const requestedScope = scopeArg > -1 ? crawlScope(process.argv[scopeArg + 1]) : null;
  if (scopeArg > -1 && !requestedScope) {
    throw new Error(`Unknown crawl scope "${process.argv[scopeArg + 1]}". Known scopes: ${Object.keys(CRAWL_SCOPES).join(', ')}`);
  }
  const countryArg = process.argv.indexOf('--country');
  const country = normalizeCountry(countryArg > -1 ? process.argv[countryArg + 1] : null);
  const modeArg = process.argv.indexOf('--mode');
  const mode = normalizeCrawlMode(modeArg > -1 ? process.argv[modeArg + 1] : 'all');
  if (requestedScope && country && requestedScope.country !== country) {
    throw new Error(`Crawl scope "${requestedScope.id}" is ${requestedScope.country}, not ${country}.`);
  }

  let sources, skippedCadence = 0;
  if (urlArg > -1) {
    sources = await getSourceByUrl(process.argv[urlArg + 1]); // single --url test: ignores tier/cadence
  } else if (recoverZeros) {
    // Recovery pass over sources frozen at zero yield (works=true,
    // events_last=0, tier=dead included): most were wedged by a page_hash
    // stamped during a failed-extraction window, so hash/cadence must both be
    // bypassed — force implies both. Successful rounds reset zero_streak and
    // re-derive tier, so unjustly-dead sources revive on their own.
    sources = await getZeroYieldSources();
    force = true;
  } else {
    const candidates = (await getSourcesForCrawl()).filter((s) => (
      sourceMatchesCrawlPolicy(s, { country, mode })
    ));
    sources = all ? candidates : candidates.filter((s) => {
      const due = isDue(s);
      if (!due) skippedCadence++;
      return due;
    });
  }
  if (urlArg > -1 || recoverZeros) {
    // An explicit structured URL is a safe adapter probe even when the source
    // still carries feed_kind='llm' from its last crawl. It never permits the
    // paid fallback because crawlSource() remains in mode='structured'.
    if (!(urlArg > -1 && mode === 'structured')) {
      sources = sources.filter((s) => sourceMatchesCrawlPolicy(s, { country, mode }));
    }
  }
  if (requestedScope) {
    sources = sources.filter((s) => (
      s.country === requestedScope.country && s.region === requestedScope.sourceRegion
    ));
  }

  const deadRecoveries = sources.filter((s) => s.tier === 'dead').length;
  const groups = groupByHost(sources);
  console.log(`Crawling ${sources.length} source(s) across ${groups.length} host(s) `
    + `(country: ${country || 'all'}, mode: ${mode}, up to ${HOST_CONCURRENCY} in parallel)`
    + (deadRecoveries ? `, ${deadRecoveries} dead-source recovery crawl(s)` : '')
    + (skippedCadence ? `, ${skippedCadence} skipped (tier cadence not due)` : '') + ' …');

  let total = 0, totalOutsideScope = 0, extractErrors = 0, deferred = 0, totalFuzzyMerged = 0;
  const llmCircuit = { halted: false, reason: null };
  // "Attempted" = an actual fetch/extraction round happened this run — NOT a
  // cadence skip, NOT a blocked_reason skip, NOT a hash/304-unchanged round
  // (those are healthy no-ops by design, not failures). Used only for the
  // systemic-failure guard below: the htmlToText lesson (tasks/lessons.md
  // 2026-07-14) is that N identical per-source zero-yield rounds must read as
  // ONE systemic failure, not N unrelated ones — and mixing in the sources
  // that were SUPPOSED to yield 0 (unchanged) would drown that signal.
  let attempted = 0, attemptedZero = 0, fetchErrors = 0, pipelineErrors = 0, sourceCrashes = 0;
  let recoveryAttempted = 0, recoveryZero = 0, quarantinedFetchErrors = 0;
  const tierCounts = { active: 0, slow: 0, dormant: 0, dead: 0 };
  await runHostPool(groups, async (src) => {
    if (mode === 'llm' && llmCircuit.halted) {
      deferred += 1;
      return;
    }
    // A crash anywhere in one source's processing (fetch, extraction, stats,
    // an upsert that slipped past the per-event guard) must not abort the
    // rest of the batch — log and move on to the next source.
    try {
      const {
        ok, tier, outsideScope = 0, extractError, fetchError, pipelineError, deferred: wasDeferred,
        attempted: wasAttempted, fuzzyMerged = 0,
      } = await crawlSource(src, {
        force: shouldForceCrawl(src, force),
        scope: requestedScope,
        mode,
        llmCircuit,
      });
      total += ok;
      totalOutsideScope += outsideScope;
      totalFuzzyMerged += fuzzyMerged;
      if (tier) tierCounts[tier] = (tierCounts[tier] || 0) + 1;
      if (wasAttempted) {
        // Known-dead sources are probes, not evidence of a new outage. Keep
        // real provider/storage failures in the alarm even during recovery.
        if (src.tier === 'dead' && !extractError && !pipelineError) {
          recoveryAttempted += 1;
          if (ok === 0) recoveryZero += 1;
        } else {
          attempted += 1;
          if (ok === 0) attemptedZero += 1;
        }
      }
      if (fetchError) {
        fetchErrors += 1;
        // A failed dead-source probe must restart its quarantine; otherwise
        // it remains due and retries every day instead of every 28 days.
        if (tier === 'dead') {
          await markSourceCrawled(src.id);
          quarantinedFetchErrors += 1;
        }
      } else if (pipelineError) {
        pipelineErrors += 1;
      } else if (extractError) {
        extractErrors += 1;
        // A provider-side extraction failure leaves last_crawled alone so the
        // source stays due and retries next run instead of waiting out its
        // tier cadence with events_last mislabeled 0.
      } else if (wasDeferred) {
        deferred += 1;
      } else {
        await markSourceCrawled(src.id);
      }
    } catch (e) {
      sourceCrashes += 1;
      console.log(`! skip source "${src.name}" (${src.url}): ${e.code || e.message}`);
    }
  });

  const expired = await expireFinished();
  console.log(`\nCrawl done: ${total} events upserted, ${expired} expired.`);
  // Housekeeping on the daily schedule: expired rate-limit rows. Never fails the crawl.
  try {
    console.log(`Rate-limit rows pruned: ${await pruneRateHits()}.`);
  } catch (e) {
    console.log(`! rate-limit prune failed: ${e.message}`);
  }
  if (extractErrors) console.log(`Provider errors: ${extractErrors} source(s) skipped without stats change — they stay due and retry next run.`);
  if (fetchErrors) console.log(`Fetch errors: ${fetchErrors} source(s) — ${quarantinedFetchErrors} returned to dead-source quarantine, ${fetchErrors - quarantinedFetchErrors} stay due for retry.`);
  if (pipelineErrors) console.log(`Pipeline errors: ${pipelineErrors} source(s) had candidates but stored none — they stay due and retry next run.`);
  if (sourceCrashes) console.log(`Source crashes: ${sourceCrashes} source(s) failed outside the per-event guard.`);
  if (deferred) console.log(`Policy deferrals: ${deferred} source(s) left due without extraction.`);
  if (llmCircuit.halted) console.log(`LLM circuit open: ${llmCircuit.reason}.`);
  if (totalOutsideScope) console.log(`Scope guard: ${totalOutsideScope} out-of-radius event(s) skipped.`);
  if (recoveryAttempted) console.log(`Dead-source recovery: ${recoveryZero}/${recoveryAttempted} probe(s) yielded 0 events; excluded from the systemic alarm.`);
  console.log(`fuzzy-merged: ${totalFuzzyMerged}`);
  console.log(`Tiers — active: ${tierCounts.active}, slow: ${tierCounts.slow}, dormant: ${tierCounts.dormant}, `
    + `dead: ${tierCounts.dead}, skipped (not due): ${skippedCadence}`);
  // One bad night (a provider outage, a shared-layer refactor bug) makes every
  // attempted source fail identically — that must read as ONE alarm, not a
  // wall of per-source skip lines (tasks/lessons.md 2026-07-14).
  if (attempted > 0 && attemptedZero / attempted > 0.5) {
    console.log(`\n⚠ SYSTEMIC: ${attemptedZero}/${attempted} attempted source(s) yielded 0 events this run — `
      + 'check the extraction pipeline before assuming this many unrelated source failures.');
    if (attempted >= 5) process.exitCode = 1;
  }
  if (sourceCrashes && (urlArg > -1 || (sources.length >= 5 && sourceCrashes / sources.length > 0.5))) {
    process.exitCode = 1;
  }
}

// Guarded so scripts/rot-report.mjs can `import { TIER_CADENCE_DAYS }` from
// this file without triggering a full crawl as an import side effect.
// pathToFileURL, not `file://${argv[1]}`: on Windows argv[1] is a backslashed
// drive path ("Z:\...\crawl.mjs") while import.meta.url is "file:///Z:/.../
// crawl.mjs", so the string compare NEVER matched and main() silently never
// ran — `npm run crawl` exited 0 with no output and crawled nothing. Found
// 2026-07-17 on the Windows crawl box (docs/ops/local-box-setup.md), which is
// the machine this cron is meant to move to.
if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => { console.error(e); process.exitCode = 1; }).finally(closeDb);
}
