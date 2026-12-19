import { SEO_CITIES } from './seo-pages.js';

// Tell the deployed site that a script wrote to Postgres: flush what changed,
// then refill it while the database is awake. The token is sent as a header,
// never placed in the URL. `ids` names events beyond what the route finds on its
// own; `all` refills every event bucket (after a deploy that changed the cache
// format, or a purge).
export async function revalidateRemote(ids = [], { all = false } = {}) {
  const base = (process.env.NEXT_PUBLIC_BASE_URL || 'https://www.okolo.events').replace(/\/$/, '');
  const token = process.env.ADMIN_TOKEN || '';
  if (token.length < 16) throw new Error('ADMIN_TOKEN is required (at least 16 characters).');
  const post = async (body) => {
    const response = await fetch(`${base}/api/admin/revalidate`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error(`Revalidation failed (${response.status}): ${await response.text()}`);
    return response.json();
  };

  const flushed = await post({ ids: ids.map(String) });

  // The flush takes a moment to reach every cache region.
  await new Promise((resolve) => setTimeout(resolve, 3000));

  // Best effort from here: anything not refilled is loaded on first use.
  const buckets = all || !flushed.buckets // null: too many changes, all flushed
    ? Array.from({ length: flushed.lastBucket + 1 }, (_, i) => i)
    : flushed.buckets;
  const jobs = [{ nearby: true }, ...SEO_CITIES.map((city) => ({ city: city.slug }))];
  for (let i = 0; i < buckets.length; i += 500) jobs.push({ buckets: buckets.slice(i, i + 500) });
  let failed = 0;
  for (const job of jobs) {
    try { await post(job); } catch (error) {
      failed += 1;
      console.warn(`Cache refill step failed: ${error.message}`);
    }
  }
  return { base, events: flushed.events, buckets: buckets.length, failed };
}
