import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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
  delete process.env.SSM_PARAM_PREFIX;
  process.env.FRONTEND_URL = 'https://app.example';
});

afterEach(() => {
  process.env = savedEnv;
});

const load = () => import('../../../src/config/index');

describe('NODE_ENV on an SSM-backed host', () => {
  it('refuses NODE_ENV=development when SSM_PARAM_PREFIX is set', async () => {
    process.env.NODE_ENV = 'development';
    process.env.SSM_PARAM_PREFIX = '/the-drop/dev';
    await expect(load()).rejects.toThrow('SSM_PARAM_PREFIX requires NODE_ENV=production');
  });

  it('accepts NODE_ENV=production with SSM_PARAM_PREFIX', async () => {
    process.env.NODE_ENV = 'production';
    process.env.SSM_PARAM_PREFIX = '/the-drop/dev';
    await expect(load()).resolves.toBeDefined();
  });

  it('treats an empty SSM_PARAM_PREFIX as unset', async () => {
    process.env.NODE_ENV = 'development';
    process.env.SSM_PARAM_PREFIX = '';
    await expect(load()).resolves.toBeDefined();
  });
});

// The fixture secret is set after savedEnv is taken, so afterEach removes it again. Compared as a
// boolean, so a secret set in the shell is never printed.
afterAll(() => {
  expect(process.env.LOGIN_THROTTLE_SECRET === shellSecret).toBe(true);
});
