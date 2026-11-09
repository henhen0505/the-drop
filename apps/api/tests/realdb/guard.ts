/**
 * Safety checks for the real-Postgres test lane (vitest.realdb.config.ts). The lane writes and
 * deletes rows, so it must never point at a database that holds data someone cares about.
 *
 * Locally, 5432 and 5434 are native PostgreSQL installs and 5433 is the dev database. CI's
 * postgres service listens on 5432, so those ports are allowed only when CI=true.
 */
const BLOCKED_PORTS = new Set(['5432', '5433', '5434']);

export function resolveRealDbUrl(env: Record<string, string | undefined>): string {
  const raw = env.REALDB_DATABASE_URL;
  if (!raw) {
    throw new Error(
      'REALDB_DATABASE_URL is not set. The real-DB lane needs a throwaway Postgres database ' +
        '(for example a container on a free port, with a name containing "test").',
    );
  }

  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    // Never echo the value: it carries a password.
    throw new Error('REALDB_DATABASE_URL is not a valid URL.');
  }
  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') {
    throw new Error('REALDB_DATABASE_URL must use the postgres:// or postgresql:// scheme.');
  }

  const port = url.port || '5432';
  const dbName = decodeURIComponent(url.pathname.replace(/^\//, ''));
  const target = `${url.hostname}:${port}/${dbName}`;

  if (BLOCKED_PORTS.has(port) && env.CI !== 'true') {
    throw new Error(
      `Refusing REALDB_DATABASE_URL ${target}: port ${port} is reserved for local Postgres installs ` +
        'and the dev database. Use a throwaway container on another port, or set CI=true in CI.',
    );
  }
  if (!dbName.toLowerCase().includes('test')) {
    throw new Error(
      `Refusing REALDB_DATABASE_URL ${target}: the database name must contain "test".`,
    );
  }

  return raw;
}
