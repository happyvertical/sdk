import { createHash } from 'node:crypto';
import { join } from 'node:path';

/**
 * Default location of a cached download below `directory`.
 *
 * The hash covers everything the server sees (scheme, credentials, host, port,
 * path and query), so two different URLs never share a file. The directory
 * name differs from the `downloads/<host>/...` layout of earlier releases,
 * whose files may belong to another URL and must not be reused.
 */
export function urlCachePath(directory: string, url: URL): string {
  const requested = new URL(url.href);
  requested.hash = '';
  const key = createHash('sha256').update(requested.href).digest('hex');
  return join(directory, 'downloads-by-url', key, url.hostname + url.pathname);
}
