import { describe, expect, it } from 'vitest';
import { resolveRealDbUrl } from '../realdb/guard';

const url = (port: number | string, db = 'drop_test') =>
  `postgresql://u:secret-pw@127.0.0.1:${port}/${db}`;

describe('resolveRealDbUrl', () => {
  it('throws when REALDB_DATABASE_URL is unset or empty', () => {
    expect(() => resolveRealDbUrl({})).toThrow('REALDB_DATABASE_URL is not set');
    expect(() => resolveRealDbUrl({ REALDB_DATABASE_URL: '' })).toThrow('is not set');
  });

  it('accepts a test database on a free port', () => {
    expect(resolveRealDbUrl({ REALDB_DATABASE_URL: url(55432) })).toBe(url(55432));
  });

  it.each([5432, 5433, 5434])('refuses port %s outside CI', (port) => {
    expect(() => resolveRealDbUrl({ REALDB_DATABASE_URL: url(port) })).toThrow('Refusing');
    expect(() => resolveRealDbUrl({ REALDB_DATABASE_URL: url(port), CI: 'false' })).toThrow(
      'Refusing',
    );
  });

  it('treats a missing port as 5432', () => {
    const noPort = 'postgresql://u:pw@localhost/drop_test';
    expect(() => resolveRealDbUrl({ REALDB_DATABASE_URL: noPort })).toThrow('port 5432');
  });

  it('allows the reserved ports when CI=true', () => {
    expect(resolveRealDbUrl({ REALDB_DATABASE_URL: url(5432), CI: 'true' })).toBe(url(5432));
  });

  it('refuses a database name without "test", even in CI', () => {
    expect(() => resolveRealDbUrl({ REALDB_DATABASE_URL: url(55432, 'thedrop') })).toThrow(
      'must contain "test"',
    );
    expect(() =>
      resolveRealDbUrl({ REALDB_DATABASE_URL: url(5432, 'thedrop'), CI: 'true' }),
    ).toThrow('must contain "test"');
  });

  it('refuses a non-postgres or malformed URL without echoing it', () => {
    expect(() => resolveRealDbUrl({ REALDB_DATABASE_URL: 'mysql://u:pw@h:1/x_test' })).toThrow(
      'scheme',
    );
    try {
      resolveRealDbUrl({ REALDB_DATABASE_URL: 'not a url secret-pw' });
      expect.unreachable();
    } catch (err) {
      expect(String(err)).not.toContain('secret-pw');
    }
  });

  it('never puts the password in an error message', () => {
    try {
      resolveRealDbUrl({ REALDB_DATABASE_URL: url(5432) });
      expect.unreachable();
    } catch (err) {
      expect(String(err)).not.toContain('secret-pw');
    }
  });
});
