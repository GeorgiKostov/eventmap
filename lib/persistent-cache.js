import { unstable_cache } from 'next/cache';

// Next's data cache, keyed by `key` alone. unstable_cache also mixes the
// callback's source text into the key, so a rebuild that renames a minified
// variable would silently drop every entry and send the crawlers back to
// Postgres. A bound function always prints as "[native code]", which leaves
// `key` as the only identity: keep it unique, and bump its version suffix
// whenever the stored shape changes.
export function persist(key, { revalidate, tags }, load) {
  return unstable_cache(load.bind(null), key.map(String), { revalidate, tags })();
}

export const HOUR = 3600;
export const DAY = 86400;
