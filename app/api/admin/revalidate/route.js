import { revalidatePath, revalidateTag } from 'next/cache';
import { NextResponse } from 'next/server';
import { bearerTokenValid } from '../../../../lib/admin-auth.js';
import { recentlyRemovedEventIds } from '../../../../lib/db.js';
import { invalidateEventLandings } from '../../../../lib/event-landing-cache.js';

export const dynamic = 'force-dynamic';

const MAX_IDS = 5000;

// Crawls write to Postgres (Neon) outside Vercel. Purge the static SEO subtree after
// a successful crawl so the next request renders against the new catalog. Event
// landing data is cached for 30 days, so only events that changed visibly are
// flushed: rows removed in the last 48 h, plus any ids the caller names (new
// editor descriptions). Next batches the tags into one purge per request.
export async function POST(req) {
  if (!bearerTokenValid(req)) {
    return NextResponse.json({ error: 'forbidden' }, { status: 403 });
  }

  let body = {};
  try { body = await req.json(); } catch { /* the crawl sends no body */ }
  const named = (Array.isArray(body?.ids) ? body.ids : [])
    .map(String).filter((id) => /^\d+$/.test(id)).slice(0, MAX_IDS);
  const removed = await recentlyRemovedEventIds(48);
  const ids = [...new Set([...named, ...removed])];

  revalidatePath('/events', 'layout');
  invalidateEventLandings(ids);
  revalidateTag('event-nearby');
  revalidateTag('event-highlights');
  return NextResponse.json({ revalidated: true, path: '/events', events: ids.length });
}
