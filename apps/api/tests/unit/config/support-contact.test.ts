import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Keep a local apps/api/.env from filling in values behind the test's back.
vi.mock('dotenv/config', () => ({}));

let savedEnv: NodeJS.ProcessEnv;

const JWT = 'test-secret-at-least-32-characters!';
const THROTTLE = 'throttle-secret-at-least-32-chars!!';
const CONTACT = 'help@the-drop.example';

beforeEach(() => {
  savedEnv = { ...process.env };
  // Deployed configs also require a proxy hop count (1 is valid without ORIGIN_SECRET).
  process.env.TRUST_PROXY_HOPS = '1';
  vi.resetModules();
  delete process.env.SSM_PARAM_PREFIX;
  delete process.env.SUPPORT_CONTACT;
  process.env.JWT_SECRET = JWT;
  process.env.LOGIN_THROTTLE_SECRET = THROTTLE;
  process.env.FRONTEND_URL = 'https://app.example';
});

afterEach(() => {
  process.env = savedEnv;
});

const load = () => import('../../../src/config/index');

/** The message of the boot error, so a test can also check it never carries a value. */
async function bootError(): Promise<string> {
  try {
    await load();
  } catch (err) {
    return (err as Error).message;
  }
  return 'BOOT SUCCEEDED';
}

describe('EC1: SUPPORT_CONTACT is required when deployed and must be an email', () => {
  it('refuses NODE_ENV=production without it', async () => {
    process.env.NODE_ENV = 'production';
    expect(await bootError()).toContain(
      'SUPPORT_CONTACT is required when NODE_ENV=production or SSM_PARAM_PREFIX is set',
    );
  });

  it('refuses an SSM host without it', async () => {
    process.env.NODE_ENV = 'production';
    process.env.SSM_PARAM_PREFIX = '/the-drop/dev';
    expect(await bootError()).toContain('SUPPORT_CONTACT is required');
  });

  it('refuses a value that is not an email, and the message never carries the value', async () => {
    process.env.NODE_ENV = 'production';
    process.env.SUPPORT_CONTACT = 'not-an-email-sentinel';
    const message = await bootError();
    expect(message).toContain('SUPPORT_CONTACT must be an email address');
    expect(message).not.toContain('not-an-email-sentinel');
  });

  it('boots under production with an email, and exposes it', async () => {
    process.env.NODE_ENV = 'production';
    process.env.SUPPORT_CONTACT = CONTACT;
    const { config } = await load();
    expect(config.supportContact).toBe(CONTACT);
  });
});

describe('EC2: outside deployed environments it is optional', () => {
  for (const nodeEnv of ['development', 'test'] as const) {
    it(`${nodeEnv}: boots without it, and config.supportContact is undefined`, async () => {
      process.env.NODE_ENV = nodeEnv;
      const { config } = await load();
      expect(config.supportContact).toBeUndefined();
    });
  }

  it('an empty SSM_PARAM_PREFIX counts as unset', async () => {
    process.env.NODE_ENV = 'development';
    process.env.SSM_PARAM_PREFIX = '';
    await expect(load()).resolves.toBeDefined();
  });

  it('development: a configured value is still validated and exposed', async () => {
    process.env.NODE_ENV = 'development';
    process.env.SUPPORT_CONTACT = CONTACT;
    expect((await load()).config.supportContact).toBe(CONTACT);

    vi.resetModules();
    process.env.SUPPORT_CONTACT = 'nope';
    expect(await bootError()).toContain('SUPPORT_CONTACT must be an email address');
  });
});
