// Ask the deployed site to purge its caches after a script wrote to Postgres.
// The token is sent as a header, never placed in the URL. `ids` names events
// whose landing pages changed beyond what the route finds on its own.
export async function revalidateRemote(ids = []) {
  const base = (process.env.NEXT_PUBLIC_BASE_URL || 'https://www.okolo.events').replace(/\/$/, '');
  const token = process.env.ADMIN_TOKEN || '';
  if (token.length < 16) throw new Error('ADMIN_TOKEN is required (at least 16 characters).');
  const response = await fetch(`${base}/api/admin/revalidate`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ ids: ids.map(String) }),
  });
  if (!response.ok) throw new Error(`Revalidation failed (${response.status}): ${await response.text()}`);
  return { base, ...(await response.json()) };
}
