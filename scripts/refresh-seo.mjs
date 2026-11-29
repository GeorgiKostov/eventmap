// Purge Vercel's caches for the server-rendered acquisition pages after a crawl,
// including the landing pages of events the crawl removed.
import { revalidateRemote } from '../lib/revalidate-remote.js';

const result = await revalidateRemote();
console.log(`SEO pages revalidated: ${result.base}/events (${result.events} event pages flushed)`);
