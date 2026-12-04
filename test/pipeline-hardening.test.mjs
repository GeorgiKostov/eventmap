// Pipeline hardening 2026-11-14: cancelled titles, address towns, GEM2GO va_list.
// Run: node --test test/pipeline-hardening.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isCancelledTitle, uncancelledTitle, isCancelledStatus } from '../lib/cancellation.js';
import { addressTown, sameTown } from '../lib/address-town.js';
import { parseJsonLdEvents } from '../lib/jsonld-events.js';
import { parseGem2goEvents } from '../scripts/crawl.mjs';

test('cancelled titles are recognised, ordinary ones are not', () => {
  for (const t of ['abgesagt: Adventmarkt FF Finklham', 'Silvesterlauf ABGESAGT', 'Kinderturnen fällt aus',
    '*** ENTFÄLLT *** Lesung', 'Konzert - verschoben', 'Theaterabend findet nicht statt']) {
    assert.ok(isCancelledTitle(t), t);
  }
  for (const t of ['Zirkus Fällt aus dem Rahmen', 'Die Abgesagten – Theater', 'Adventmarkt', '']) {
    assert.ok(!isCancelledTitle(t), t);
  }
});

test('the unmarked title is recovered so the earlier row can be unpublished', () => {
  assert.equal(uncancelledTitle('abgesagt: Adventmarkt FF Finklham'), 'Adventmarkt FF Finklham');
  assert.equal(uncancelledTitle('Silvesterlauf ABGESAGT'), 'Silvesterlauf');
  assert.equal(uncancelledTitle('Adventmarkt'), null);
  assert.equal(uncancelledTitle('ABGESAGT'), null);
});

test('schema.org EventCancelled is flagged, not dropped', () => {
  assert.ok(isCancelledStatus('https://schema.org/EventCancelled'));
  assert.ok(!isCancelledStatus('https://schema.org/EventScheduled'));
  const html = `<script type="application/ld+json">${JSON.stringify([
    { '@type': 'Event', name: 'Laternenfest', startDate: '2026-11-20T17:00', eventStatus: 'https://schema.org/EventCancelled' },
    { '@type': 'Event', name: 'Adventsingen', startDate: '2026-11-21T17:00' },
  ])}</script>`;
  const events = parseJsonLdEvents(html, { town: 'Linz' });
  assert.equal(events.find((e) => e.title === 'Laternenfest')?.cancelled, true);
  assert.equal(events.find((e) => e.title === 'Adventsingen')?.cancelled, undefined);
});

test('address town comes from the postcode, country suffix ignored', () => {
  assert.equal(addressTown('Florianstraße 5, 5323 Ebenau'), 'Ebenau');
  assert.equal(addressTown('5090 Lofer'), 'Lofer');
  assert.equal(addressTown('Hauptplatz 1, A-4020 Linz, Österreich'), 'Linz');
  assert.equal(addressTown('Straße 12, D-83022 Rosenheim'), 'Rosenheim');
  assert.equal(addressTown('Hauptplatz 1'), null);
  assert.equal(addressTown('Am Bach 3, 4020'), null);
});

test('same town however it is spelled, different towns stay apart', () => {
  assert.ok(sameTown('Hennersdorf (Niederösterreich)', 'Hennersdorf'));
  assert.ok(sameTown('Sankt Georgen bei Salzburg', 'St. Georgen'));
  assert.ok(sameTown('Sankt Georgen bei Salzburg', 'St.Georgen b.Sbg.'));
  assert.ok(sameTown('Linz-Urfahr', 'Linz'));
  assert.ok(!sameTown('Steyr', 'Steyregg'));
  assert.ok(!sameTown('Bad Hall', 'Bad Ischl'));
  assert.ok(!sameTown('Untertauern', 'Obertauern'));
  assert.ok(!sameTown('Kematen an der Krems', 'Kirchdorf an der Krems'));
});

test('GEM2GO va_list rows: long-form date spans and the venue in the title cell', () => {
  const html = `<table class="vazusatzinfo_tabelle ris_table">
    <tr class="odd"><td class="td_va" data-label=""><span><span class="va_list_dayofweek" ><abbr title='Sonntag'>So</abbr>,</span>
      <span class="va_list_day" >15</span>. <span class="va_list_month" >November</span> <span class="va_list_year" >2026</span>
      <span class="va_list_time" >16:00 - 20:00 Uhr</span></span></td>
    <td class="td_va" data-label=""><span class="va_list_bez"><a href="/Martinsfest">Martinsfest - Laternenrundgang der Kinder</a></span><br />
      <span class="va_list_veranstaltungsort">Veranstaltungsort<br />Kultursaal</span></td>
    <td class="td_va" data-label=""><a href="/img"><img alt="Kinder" src="/x.jpg" class="va_list_foto" /></a></td></tr>
    <tr class="even"><td class="td_va" data-label="">ohne Datum</td><td class="td_va"><a href="/x">Kein Datum</a></td></tr>
  </table>`;
  const [ev, ...rest] = parseGem2goEvents(html, { url: 'https://www.alkoven.at/Veranstaltungen', town: 'Alkoven' });
  assert.equal(rest.length, 0, 'a row without a date is skipped');
  assert.equal(ev.title, 'Martinsfest - Laternenrundgang der Kinder');
  assert.equal(ev.date_start, '2026-11-15');
  assert.equal(ev.time_start, '16:00');
  assert.equal(ev.time_end, '20:00');
  assert.equal(ev.venue, 'Kultursaal');
  assert.equal(ev.source_url, 'https://www.alkoven.at/Martinsfest');
});

test('GEM2GO object id: one event however many municipal sites list it', async () => {
  const { gem2goObjectId, sameListingTitle } = await import('../lib/listing-twins.js');
  assert.equal(gem2goObjectId('https://www.eugendorf.at/system/web/veranstaltung.aspx?detailonr=225285055-2361&menuonr=1'), '225285055-2361');
  assert.equal(gem2goObjectId('https://www.x.at/Veranstaltung?detailonr=225285055-2361'), '225285055-2361');
  assert.equal(gem2goObjectId('https://www.x.at/Martinsfest'), null);
  assert.ok(sameListingTitle('Blutspende-Aktion', '  blutspende-aktion '));
  assert.ok(!sameListingTitle('Blutspende-Aktion', 'Blutspendeaktion Mattsee'));
});

test('Linz-Termine: a removed event page does not sink the whole source', async () => {
  const { fetchLinztermineEvents } = await import('../lib/linztermine-events.js');
  const html = '<a href="/event/1">a</a><a href="/event/2">b</a>';
  const fetchImpl = async (url) => (url.endsWith('/event/1')
    ? { ok: false, status: 404, text: async () => '' }
    : { ok: false, status: 503, text: async () => '' });
  await assert.rejects(
    fetchLinztermineEvents(html, { url: 'https://www.linztermine.at/suche?query=Kinder' }, { fetchImpl, robotsFn: async () => true }),
    /HTTP 503/,
  );
  // Every linked page gone still reads as a broken source, not as an HTTP crash.
  const only404 = async () => ({ ok: false, status: 404, text: async () => '' });
  await assert.rejects(
    fetchLinztermineEvents(html, { url: 'https://www.linztermine.at/' }, { fetchImpl: only404, robotsFn: async () => true }),
    /no dated occurrences/,
  );
});

test('a cancellation only unpublishes rows of the same publisher', async () => {
  const { cancellationMayUnpublish } = await import('../lib/cancellation.js');
  const ours = { source_name: 'Gemeinde Finklham' };
  // Same publisher marks its own occurrence "abgesagt": the earlier row goes.
  assert.equal(cancellationMayUnpublish(ours, { source_name: 'Gemeinde Finklham' }), true);
  assert.equal(cancellationMayUnpublish(ours, { source_name: ' gemeinde finklham ' }), true);
  // Another calendar copying the facts cannot unpublish the publisher's row.
  assert.equal(cancellationMayUnpublish({ source_name: 'Evil Kalender' }, { source_name: 'Gemeinde Finklham' }), false);
  // Unknown provenance on either side never authorizes removal.
  assert.equal(cancellationMayUnpublish({ source_name: null }, { source_name: 'Gemeinde Finklham' }), false);
  assert.equal(cancellationMayUnpublish(ours, { source_name: null }), false);
});

test('GEM2GO listing twins: keeper by provenance, never by feed-supplied fields', async () => {
  const { twinCollapsePlan } = await import('../lib/listing-twins.js');
  const link = (host) => `https://${host}/system/web/veranstaltung.aspx?detailonr=225285055-2361`;
  // row(id, link host, own GEM2GO source host or null for a non-GEM2GO source)
  const row = (id, linkHost, srcHost, extra = {}) => ({
    id, title: 'Blutspende-Aktion', town: srcHost || 'x', address: null, geo_precision: 'town',
    source_url: link(linkHost), source_urls: srcHost ? [`https://${srcHost}/veranstaltungen`] : [], ...extra,
  });
  const ids = (plan) => plan.map(({ keep, drop }) => [keep.id, drop.map((r) => r.id)]);
  // Normal re-listing: hallein's source lists Puch's event (link on Puch's
  // host); null addresses and a more precise neighbour copy do not matter.
  assert.deepEqual(ids(twinCollapsePlan([
    row('50', 'www.puchbeihallein.gv.at', 'www.hallein.gv.at', { geo_precision: 'venue', address: 'Hauptplatz 1, 5400 Hallein' }),
    row('60', 'www.puchbeihallein.gv.at', 'www.puchbeihallein.gv.at'),
    row('70', 'www.puchbeihallein.gv.at', 'www.kuchl.at'),
  ])), [['60', ['50', '70']]]);
  // No own copy among the rows: the oldest survives, not the most precise.
  assert.deepEqual(ids(twinCollapsePlan([
    row('120', 'www.obertrum.at', 'www.mattsee.at', { geo_precision: 'venue' }),
    row('110', 'www.obertrum.at', 'www.seekirchen.at'),
  ])), [['110', ['120']]]);
  // A compromised GEM2GO site posing the victim's object on its own host:
  // two own copies from different hosts are contested — nothing collapses.
  assert.deepEqual(twinCollapsePlan([
    row('60', 'www.puchbeihallein.gv.at', 'www.puchbeihallein.gv.at'),
    row('99', 'www.evil-gemeinde.at', 'www.evil-gemeinde.at', { geo_precision: 'venue', address: 'Hauptplatz 1, 4020 Linz' }),
  ]), []);
  // A non-GEM2GO calendar forging the detailonr link takes no part at all.
  assert.deepEqual(twinCollapsePlan([
    row('60', 'www.puchbeihallein.gv.at', 'www.puchbeihallein.gv.at'),
    row('1', 'www.puchbeihallein.gv.at', null, { geo_precision: 'venue' }),
  ]), []);
  // A different title is never assumed to be the same event.
  assert.deepEqual(twinCollapsePlan([
    row('60', 'www.puchbeihallein.gv.at', 'www.puchbeihallein.gv.at'),
    row('70', 'www.puchbeihallein.gv.at', 'www.kuchl.at', { title: 'Blutspende Kuchl' }),
  ]), []);
});
