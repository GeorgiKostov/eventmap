// Idempotent: events.removed_reason — why a row is status='removed'
// ('cancelled' | 'moderation' | null). upsertEvent (lib/db.js) sets
// 'cancelled' when a publisher's cancellation removes its row, and a later
// live upsert from a DIFFERENT publisher of strictly higher trust tier
// restores only such rows; a calendar could otherwise post a live copy of
// someone else's occurrence, cancel it, and keep the real row removed. setEventStatus sets
// 'moderation', which is never revived. Existing removed rows keep null, so
// nothing already removed becomes revivable by this migration.
// Must run BEFORE deploying code that reads the column.
// Usage: node --env-file=.env.local scripts/migrate-removed-reason.mjs
import postgres from 'postgres';

const sql = postgres(process.env.DATABASE_URL, { prepare: false, max: 2, connection: { search_path: 'umkreis' } });

await sql`alter table events add column if not exists removed_reason text`;

const [{ n }] = await sql`select count(*)::int as n from events where removed_reason is not null`;
console.log(`events.removed_reason ready (${n} row(s) with a reason)`);
await sql.end();
