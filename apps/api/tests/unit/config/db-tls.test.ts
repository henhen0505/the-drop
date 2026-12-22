import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Keep a local apps/api/.env from filling in values behind the test's back.
vi.mock('dotenv/config', () => ({}));

let savedEnv: NodeJS.ProcessEnv;

const URL_OK = 'postgresql://u:secret-pw@db.example:5432/thedrop';

beforeEach(() => {
  savedEnv = { ...process.env };
  vi.resetModules();
  process.env.DATABASE_URL = URL_OK;
  process.env.LOGIN_THROTTLE_SECRET = 'fixture-throttle-secret-32-characters!';
  process.env.SUPPORT_CONTACT = 'support@fixture.example';
  process.env.TRUST_PROXY_HOPS = '1';
  process.env.FRONTEND_URL = 'https://app.example';
  delete process.env.SSM_PARAM_PREFIX;
  delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
});

afterEach(() => {
  process.env = savedEnv;
});

const load = () => import('../../../src/config/index');

describe('config.deployed', () => {
  it.each([
    ['test', undefined, false],
    ['development', undefined, false],
    ['production', undefined, true],
    ['production', '/the-drop/prod', true],
  ])('NODE_ENV=%s with SSM prefix %s is deployed=%s', async (nodeEnv, prefix, expected) => {
    process.env.NODE_ENV = nodeEnv;
    if (prefix) process.env.SSM_PARAM_PREFIX = prefix;
    const { config } = await load();
    expect(config.deployed).toBe(expected);
  });
});

describe('DATABASE_URL TLS settings when deployed', () => {
  beforeEach(() => {
    process.env.NODE_ENV = 'production';
  });

  it.each([
    ['sslmode', '?sslmode=disable'],
    ['sslmode', '?sslmode=require'],
    ['ssl', '?ssl=true'],
    ['sslrootcert', '?sslrootcert=/tmp/x.pem'],
    ['sslcert', '?sslcert=/tmp/x.pem'],
    ['sslkey', '?sslkey=/tmp/x.pem'],
    ['uselibpqcompat', '?uselibpqcompat=true&sslmode=require'],
    ['an unrelated parameter', '?connect_timeout=5'],
  ])('refuses a query string with %s', async (_name, query) => {
    process.env.DATABASE_URL = `${URL_OK}${query}`;
    await expect(load()).rejects.toThrow('DATABASE_URL must not have a query string');
  });

  it('accepts a URL with no query string', async () => {
    await expect(load()).resolves.toBeDefined();
  });

  it('throws a ConfigError that names the failing variables and nothing else', async () => {
    process.env.DATABASE_URL = `${URL_OK}?sslmode=disable`;
    const err = await load().then(
      () => undefined,
      (e: unknown) => e,
    );
    expect((err as { name: string }).name).toBe('ConfigError');
    expect((err as { paths: string[] }).paths).toEqual(['DATABASE_URL']);
  });

  it('does not echo the URL or its password', async () => {
    process.env.DATABASE_URL = `${URL_OK}?sslmode=disable`;
    await expect(load()).rejects.not.toThrow(/secret-pw/);
  });

  it('refuses NODE_TLS_REJECT_UNAUTHORIZED=0', async () => {
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
    await expect(load()).rejects.toThrow('NODE_TLS_REJECT_UNAUTHORIZED');
  });

  it('accepts NODE_TLS_REJECT_UNAUTHORIZED=1', async () => {
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '1';
    await expect(load()).resolves.toBeDefined();
  });
});

describe('DATABASE_URL query string outside a deployed environment', () => {
  it('is still allowed (local tools), apart from the pool settings', async () => {
    process.env.NODE_ENV = 'development';
    process.env.DATABASE_URL = `${URL_OK}?sslmode=disable`;
    await expect(load()).resolves.toBeDefined();
  });

  it('accepts NODE_TLS_REJECT_UNAUTHORIZED=0', async () => {
    process.env.NODE_ENV = 'development';
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
    await expect(load()).resolves.toBeDefined();
  });
});
