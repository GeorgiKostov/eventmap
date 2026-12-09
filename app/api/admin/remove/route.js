import { NextResponse } from 'next/server';
import { setEventStatus } from '../../../../lib/db.js';
import { adminActionValid } from '../../../../lib/admin-auth.js';
import { invalidateEventLanding } from '../../../../lib/event-landing-cache.js';

export const dynamic = 'force-dynamic';

// One-click moderation from the notification email: sets status='removed'
// (reversible in the DB, row is kept). GET so it works as a mail link.
//
// A link in an email cannot present a login form, and the whole point is that
// you can kill a bad event from your phone in one tap. So the link carries a
// per-action signature bound to this event id and an expiry (adminActionUrl in
// lib/admin-auth.js) — never ADMIN_TOKEN, and never the session cookie (this is
// a state-mutating GET; SameSite=Lax would send the cookie on a crafted link).
export async function GET(req) {
  const { searchParams } = new URL(req.url);
  const idRaw = searchParams.get('id') || '';
  if (!adminActionValid('remove', idRaw, searchParams.get('exp'), searchParams.get('sig'))) {
    return new NextResponse('Nicht erlaubt oder Link abgelaufen.', { status: 403 });
  }
  // The signature check above already required idRaw to be bigint digits (a
  // string in JS) — passed through as-is, never Number()-coerced.

  const row = await setEventStatus(idRaw, 'removed');
  if (!row) return new NextResponse(`Eintrag ${idRaw} nicht gefunden.`, { status: 404 });
  invalidateEventLanding(idRaw);
  return new NextResponse(`Entfernt: „${row.title}" (ID ${row.id}). Der Eintrag ist nicht mehr auf der Karte.`, {
    status: 200,
    headers: { 'Content-Type': 'text/plain; charset=utf-8' },
  });
}
