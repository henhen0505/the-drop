import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Keep a local apps/api/.env from filling in FRONTEND_URL behind the test's back.
vi.mock('dotenv/config', () => ({}));

// Whatever the shell had when the file loaded (usually nothing).
const shellSecret = process.env.LOGIN_THROTTLE_SECRET;

let savedEnv: NodeJS.ProcessEnv;

beforeEach(() => {
  savedEnv = { ...process.env };
  // Deployed configs now require the login-throttle secret and SUPPORT_CONTACT; these cases are
  // about something else.
  process.env.LOGIN_THROTTLE_SECRET = 'fixture-throttle-secret-32-characters!';
  process.env.SUPPORT_CONTACT = 'support@fixture.example';
  // Deployed configs also require a proxy hop count (1 is valid without ORIGIN_SECRET).
  process.env.TRUST_PROXY_HOPS = '1';
  vi.resetModules();
});

afterEach(() => {
  process.env = savedEnv;
});

describe('FRONTEND_URL config check', () => {
  it('refuses to load in production without FRONTEND_URL', async () => {
    process.env.NODE_ENV = 'production';
    delete process.env.FRONTEND_URL;

    await expect(import('../../../src/config/index')).rejects.toThrow(
      'FRONTEND_URL is required in production',
    );
  });

  it('loads in production when FRONTEND_URL is set', async () => {
    process.env.NODE_ENV = 'production';
    process.env.FRONTEND_URL = 'https://d111111abcdef8.cloudfront.net';

    const { config } = await import('../../../src/config/index');
    expect(config.frontendUrl).toBe('https://d111111abcdef8.cloudfront.net');
  });

  it('loads outside production without FRONTEND_URL', async () => {
    process.env.NODE_ENV = 'development';
    delete process.env.FRONTEND_URL;

    const { config } = await import('../../../src/config/index');
    expect(config.frontendUrl).toBeUndefined();
  });
});

// The fixture secret is set after savedEnv is taken, so afterEach removes it again. Compared as a
// boolean, so a secret set in the shell is never printed.
afterAll(() => {
  expect(process.env.LOGIN_THROTTLE_SECRET === shellSecret).toBe(true);
});
