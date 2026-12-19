// After a crawl: flush the deployed site's cached pages for everything that
// changed and refill them while the database is awake. `--all` refills every
// event page (after a deploy that changed the cache format).
import { revalidateRemote } from '../lib/revalidate-remote.js';

const result = await revalidateRemote([], { all: process.argv.includes('--all') });
console.log(`Pages refreshed on ${result.base}: ${result.events} changed events, ${result.buckets} event buckets refilled`
  + (result.failed ? `, ${result.failed} refill step(s) failed (they load on first use)` : ''));
