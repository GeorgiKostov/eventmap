// upsertEvent cancellation authorization against a fake sql client (no DB).
// Run: node --test test/upsert-cancellation.test.mjs
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { upsertEvent, contentHash, setSqlForTests } from '../lib/db.js';

// Minimal tagged-template fake: understands exactly the statements upsertEvent
// issues, against an in-memory events table.
let table; let nextId; let writes;
// Registered sources (operator data): name → url.
const SOURCES = [
  { name: 'Gemeinde Finklham', url: 'https://www.finklham.at/veranstaltungen' },
  { name: 'Evil Kalender', url: 'https://evil.example/kalender' },
  { name: 'Linz-Termine', url: 'https://www.linztermine.at/' },
];
class Q {
  constructor(strings, values) { this.strings = strings; this.values = values; }
  render(offset = 0) {
    let text = ''; const vals = [];
    this.strings.forEach((s, i) => {
      text += s;
      if (i >= this.values.length) return;
      const v = this.values[i];
      if (v instanceof Q) {
        const r = v.render(offset + vals.length);
        text += r.text; vals.push(...r.vals);
      } else {
        vals.push(v); text += `$${offset + vals.length}`;
      }
    });
    return { text: text.replace(/\s+/g, ' ').trim(), vals };
  }
  then(resolve, reject) { try { resolve(run(this.render())); } catch (e) { reject(e); } }
}
const fake = (strings, ...values) => new Q(strings, values);
fake.json = (v) => v;
const val = (text, vals, col) => {
  const m = new RegExp(`\\b${col}=\\$(\\d+)`).exec(text);
  return m ? vals[Number(m[1]) - 1] : undefined;
};
// Literal assignment in the statement text: col='x' → 'x', col=NULL → null.
const lit = (text, col) => {
  const m = new RegExp(`\\b${col}=(?:'([^']*)'|(NULL))`).exec(text);
  if (!m) return undefined;
  return m[2] ? null : m[1];
};
function run({ text, vals }) {
  if (/^SELECT name, min\(url\) AS url FROM sources WHERE name = ANY/.test(text)) {
    return SOURCES.filter((r) => vals[0].includes(r.name));
  }
  if (/^SELECT .* FROM events WHERE content_hash=\$1 AND status='published'$/.test(text)) {
    return table.filter((r) => r.content_hash === vals[0] && r.status === 'published');
  }
  if (/^SELECT .* FROM events WHERE content_hash=\$1$/.test(text)) return table.filter((r) => r.content_hash === vals[0]);
  if (/^UPDATE events SET status='removed',.* WHERE id = ANY/.test(text)) {
    writes.push('unpublish');
    const ids = vals[0].map(String);
    for (const r of table) {
      if (ids.includes(String(r.id)) && r.status === 'published') { r.status = 'removed'; r.removed_reason = lit(text, 'removed_reason'); }
    }
    return [];
  }
  if (/^UPDATE events SET title=/.test(text)) {
    writes.push('update');
    const r = table.find((x) => String(x.id) === String(vals.at(-1)));
    for (const col of ['title', 'source_url', 'ends_at', 'content_hash']) r[col] = val(text, vals, col);
    for (const col of ['status', 'removed_reason']) if (lit(text, col) !== undefined) r[col] = lit(text, col);
    for (const col of ['source_name', 'src_kind']) if (val(text, vals, col) !== undefined) r[col] = val(text, vals, col);
    return [];
  }
  if (/^INSERT INTO events/.test(text)) {
    writes.push('insert');
    const cols = /INSERT INTO events \(([^)]*)\)/.exec(text)[1].split(',').map((c) => c.trim());
    const r = { id: String(nextId++) };
    cols.forEach((c, i) => { r[c] = vals[i]; });
    table.push(r);
    return [{ id: r.id }];
  }
  throw new Error(`fake sql: unexpected statement: ${text}`);
}

const base = {
  title: 'Adventmarkt', starts_at: '2026-12-12T14:00', town: 'Finklham', venue: 'Dorfplatz',
  lat: 48.2, lng: 13.9, geo_precision: 'venue', categories: [],
};
const owner = { ...base, source_name: 'Gemeinde Finklham', source_url: 'https://www.finklham.at/adventmarkt' };
const evil = { source_name: 'Evil Kalender', source_url: 'https://evil.example/x' };
const seed = (ev) => table.push({
  id: String(nextId++), status: 'published', ...ev, content_hash: contentHash({ ...ev, kind: 'event' }),
});

beforeEach(() => { table = []; nextId = 100; writes = []; setSqlForTests(fake); });

test("another calendar's flag-only cancellation leaves the owner's row untouched", async () => {
  seed(owner);
  const res = await upsertEvent({ ...base, ...evil, cancelled: true });
  assert.equal(res.protected, true);
  assert.deepEqual(writes, []);
  assert.equal(table[0].status, 'published');
  assert.equal(table[0].source_url, owner.source_url);
});

test("the owner's own cancellation still unpublishes its row", async () => {
  seed(owner);
  await upsertEvent({ ...owner, cancelled: true });
  assert.equal(table[0].status, 'removed');
});

test('a flag-only cancellation with no live row is not stored (no hash squatting)', async () => {
  const res = await upsertEvent({ ...base, ...evil, cancelled: true });
  assert.equal(res.protected, true);
  assert.deepEqual(writes, []);
  // The real publisher's event, crawled later, is inserted and published.
  await upsertEvent(owner);
  assert.equal(table.length, 1);
  assert.equal(table[0].status, 'published');
  assert.equal(table[0].source_name, 'Gemeinde Finklham');
});

test("a marked title unpublishes only the same publisher's unmarked row", async () => {
  seed(owner);
  await upsertEvent({ ...base, ...evil, title: 'abgesagt: Adventmarkt' });
  assert.equal(table.find((r) => r.title === 'Adventmarkt').status, 'published');
  await upsertEvent({ ...owner, title: 'abgesagt: Adventmarkt' });
  assert.equal(table.find((r) => r.title === 'Adventmarkt').status, 'removed');
  // Marked rows hash differently from the live one, so they are kept (removed).
  const marked = table.filter((r) => r.title === 'abgesagt: Adventmarkt');
  assert.ok(marked.length >= 1 && marked.every((r) => r.status === 'removed'));
});

const curated = { source_name: 'Linz-Termine', source_url: 'https://www.linztermine.at/e/1' };

test('two-entry squat: a higher-tier publisher restores the row a lower-tier calendar cancelled', async () => {
  // A tier-1 calendar posts a live copy of the occurrence, then cancels it.
  await upsertEvent({ ...base, ...evil });
  await upsertEvent({ ...base, ...evil, cancelled: true });
  assert.equal(table.length, 1);
  assert.equal(table[0].status, 'removed');
  assert.equal(table[0].removed_reason, 'cancelled');
  // A curated (tier-2) source lists it live: restored, ownership moves…
  const res = await upsertEvent({ ...base, ...curated });
  assert.equal(res.restored, true);
  assert.equal(table[0].status, 'published');
  assert.equal(table[0].source_name, 'Linz-Termine');
  // …so the calendar's next cancellation is a cross-source claim and ignored.
  await upsertEvent({ ...base, ...evil, cancelled: true });
  assert.equal(table[0].status, 'published');
});

test('an unvetted squatter (tier 0) is undone by an official crawl source (tier 1)', async () => {
  await upsertEvent({ ...base, ...evil, src_kind: 'user_manual' });
  await upsertEvent({ ...base, ...evil, src_kind: 'user_manual', cancelled: true });
  assert.equal(table[0].status, 'removed');
  await upsertEvent(owner);
  assert.equal(table[0].status, 'published');
});

test('an equal- or lower-tier live copy never revives a cancellation (hard rule 5)', async () => {
  // The curated owner cancels; a tier-1 copy still listing it live does not revive it.
  seed({ ...base, ...curated });
  await upsertEvent({ ...base, ...curated, cancelled: true });
  assert.equal(table[0].status, 'removed');
  await upsertEvent(owner);
  assert.equal(table[0].status, 'removed');
  assert.equal(table[0].source_name, 'Linz-Termine');
  // Same tier: the municipality cancels, another tier-1 calendar lags behind.
  table = []; seed(owner);
  await upsertEvent({ ...owner, cancelled: true });
  await upsertEvent({ ...base, ...evil });
  assert.equal(table[0].status, 'removed');
  // Feed data cannot raise a tier: a curated-looking event URL from a
  // tier-1 registered source changes nothing.
  await upsertEvent({ ...base, source_name: 'Evil Kalender', source_url: 'https://www.linztermine.at/fake' });
  assert.equal(table[0].status, 'removed');
});

test('moderation and other removals are never revived; the same publisher does not self-restore', async () => {
  // A higher-tier source (curated, tier 2) would restore a cancellation, so
  // these prove the removed_reason guard itself, not only the tier check.
  seed({ ...owner, status: 'removed', removed_reason: 'moderation' });
  await upsertEvent({ ...base, ...curated });
  assert.equal(table[0].status, 'removed');
  table[0].removed_reason = null; // dedup / non-event / legacy removal
  await upsertEvent({ ...base, ...curated });
  assert.equal(table[0].status, 'removed');
  // The owner cancelled its own event; its own stale live copy does not undo that.
  table[0].removed_reason = 'cancelled';
  await upsertEvent(owner);
  assert.equal(table[0].status, 'removed');
});
