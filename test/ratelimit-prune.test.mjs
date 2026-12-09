import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { RATE_HITS_RETENTION_DAYS } from '../lib/db.js';

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

test('rate-limit rows are kept longer than the longest limiter window', () => {
  const db = read('lib/db.js');
  const windows = [...db.matchAll(/interval '(\d+) minutes'/g)].map((m) => Number(m[1]));
  assert.ok(windows.length > 0);
  assert.ok(RATE_HITS_RETENTION_DAYS * 1440 > Math.max(...windows), 'retention must exceed every window');
  assert.match(db, /DELETE FROM rate_hits WHERE at < now\(\) - \(\$\{RATE_HITS_RETENTION_DAYS\} \* interval '1 day'\)/);
});

test('the scheduled daily crawl prunes rate-limit rows without failing the crawl', () => {
  const crawl = read('scripts/crawl.mjs');
  const workflow = read('.github/workflows/crawl.yml');
  assert.match(workflow, /cron: '[^']+'/);
  assert.match(workflow, /node scripts\/crawl\.mjs/);
  assert.match(crawl, /expireFinished, pruneRateHits,/);
  assert.match(crawl, /try \{\s*console\.log\(`Rate-limit rows pruned: \$\{await pruneRateHits\(\)\}\.`\);\s*\} catch/);
});
