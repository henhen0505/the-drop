import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Keep a local apps/api/.env from filling in flags behind the test's back.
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
  delete process.env.LOG_PRETTY;
  delete process.env.DEV_LOG_RESET_LINKS;
  delete process.env.DEV_EXPOSE_ERROR_DETAILS;
  delete process.env.SSM_PARAM_PREFIX;
  delete process.env.FRONTEND_URL;
});

afterEach(() => {
  process.env = savedEnv;
});

const load = () => import('../../../src/config/index');

const FLAGS = ['LOG_PRETTY', 'DEV_LOG_RESET_LINKS', 'DEV_EXPOSE_ERROR_DETAILS'] as const;

describe('dev-only flags', () => {
  it('default to false', async () => {
    process.env.NODE_ENV = 'development';
    const { config } = await load();
    expect(config.logging.pretty).toBe(false);
    expect(config.devOnly.logResetLinks).toBe(false);
    expect(config.devOnly.exposeErrorDetails).toBe(false);
  });

  it('parse "true" under development with no SSM prefix', async () => {
    process.env.NODE_ENV = 'development';
    process.env.FRONTEND_URL = 'http://localhost:5173';
    process.env.LOG_PRETTY = 'true';
    process.env.DEV_LOG_RESET_LINKS = 'true';
    process.env.DEV_EXPOSE_ERROR_DETAILS = 'true';
    const { config } = await load();
    expect(config.logging.pretty).toBe(true);
    expect(config.devOnly.logResetLinks).toBe(true);
    expect(config.devOnly.exposeErrorDetails).toBe(true);
  });

  for (const flag of FLAGS) {
    it(`${flag}: a typo like "1" fails boot`, async () => {
      process.env.NODE_ENV = 'development';
      process.env.FRONTEND_URL = 'http://localhost:5173';
      process.env[flag] = '1';
      await expect(load()).rejects.toThrow(flag);
    });

    it(`${flag}: refused under production`, async () => {
      process.env.NODE_ENV = 'production';
      process.env.FRONTEND_URL = 'https://app.example';
      process.env[flag] = 'true';
      await expect(load()).rejects.toThrow(flag);
    });

    it(`${flag}: refused under development when SSM_PARAM_PREFIX is set`, async () => {
      process.env.NODE_ENV = 'development';
      process.env.FRONTEND_URL = 'http://localhost:5173';
      process.env.SSM_PARAM_PREFIX = '/the-drop/dev';
      process.env[flag] = 'true';
      await expect(load()).rejects.toThrow(flag);
    });

    it(`${flag}: explicit "false" is accepted in production`, async () => {
      process.env.NODE_ENV = 'production';
      process.env.FRONTEND_URL = 'https://app.example';
      process.env[flag] = 'false';
      await expect(load()).resolves.toBeDefined();
    });
  }

  it('an empty SSM_PARAM_PREFIX counts as unset', async () => {
    process.env.NODE_ENV = 'development';
    process.env.SSM_PARAM_PREFIX = '';
    process.env.LOG_PRETTY = 'true';
    await expect(load()).resolves.toBeDefined();
  });

  it('DEV_LOG_RESET_LINKS requires FRONTEND_URL', async () => {
    process.env.NODE_ENV = 'development';
    process.env.DEV_LOG_RESET_LINKS = 'true';
    await expect(load()).rejects.toThrow('DEV_LOG_RESET_LINKS requires FRONTEND_URL');
  });

  it('error messages never echo a flag value', async () => {
    process.env.NODE_ENV = 'production';
    process.env.FRONTEND_URL = 'https://app.example';
    process.env.DEV_EXPOSE_ERROR_DETAILS = 'true';
    await expect(load()).rejects.not.toThrow(/=\s*true/);
  });
});

// The fixture secret is set after savedEnv is taken, so afterEach removes it again. Compared as a
// boolean, so a secret set in the shell is never printed.
afterAll(() => {
  expect(process.env.LOGIN_THROTTLE_SECRET === shellSecret).toBe(true);
});
