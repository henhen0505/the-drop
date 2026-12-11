import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Keep a local apps/api/.env from filling in values behind the test's back.
vi.mock('dotenv/config', () => ({}));

let savedEnv: NodeJS.ProcessEnv;

const JWT = 'test-secret-at-least-32-characters!';
const THROTTLE = 'throttle-secret-at-least-32-chars!!';
const OTHER = 'another-throttle-secret-32-chars!!';

beforeEach(() => {
  savedEnv = { ...process.env };
  // Deployed configs also require a proxy hop count (1 is valid without ORIGIN_SECRET).
  process.env.TRUST_PROXY_HOPS = '1';
  vi.resetModules();
  delete process.env.SSM_PARAM_PREFIX;
  delete process.env.LOGIN_THROTTLE_SECRET;
  delete process.env.LOGIN_THROTTLE_SECRET_PREVIOUS;
  process.env.JWT_SECRET = JWT;
  process.env.FRONTEND_URL = 'https://app.example';
  process.env.SUPPORT_CONTACT = 'support@fixture.example';
});

afterEach(() => {
  process.env = savedEnv;
});

const load = () => import('../../../src/config/index');

/** The message of the boot error, so a test can also check it never carries a secret. */
async function bootError(): Promise<string> {
  try {
    await load();
  } catch (err) {
    return (err as Error).message;
  }
  return 'BOOT SUCCEEDED';
}

describe('C1: LOGIN_THROTTLE_SECRET is required when deployed', () => {
  it('refuses NODE_ENV=production without it', async () => {
    process.env.NODE_ENV = 'production';
    expect(await bootError()).toContain('LOGIN_THROTTLE_SECRET is required');
  });

  it('refuses an SSM host without it', async () => {
    process.env.NODE_ENV = 'production';
    process.env.SSM_PARAM_PREFIX = '/the-drop/dev';
    expect(await bootError()).toContain('LOGIN_THROTTLE_SECRET is required');
  });

  it('boots under production with it, and reports it as not ephemeral', async () => {
    process.env.NODE_ENV = 'production';
    process.env.LOGIN_THROTTLE_SECRET = THROTTLE;
    const { config } = await load();
    expect(config.loginThrottle.ephemeral).toBe(false);
    expect(config.loginThrottle.secret.toString('utf8')).toBe(THROTTLE);
  });

  it('treats an empty SSM_PARAM_PREFIX as unset', async () => {
    process.env.NODE_ENV = 'development';
    process.env.SSM_PARAM_PREFIX = '';
    await expect(load()).resolves.toBeDefined();
  });
});

describe('C2: the secret is validated, and no message carries a value', () => {
  beforeEach(() => {
    process.env.NODE_ENV = 'production';
  });

  it('refuses a secret under 32 characters', async () => {
    const short = 'short-secret-31-chars-aaaaaaaaaa';
    expect(short.length).toBe(32);
    process.env.LOGIN_THROTTLE_SECRET = short.slice(0, 31);
    const message = await bootError();
    expect(message).toContain('LOGIN_THROTTLE_SECRET');
    expect(message).not.toContain(short.slice(0, 31));
  });

  it('refuses a secret equal to JWT_SECRET', async () => {
    process.env.LOGIN_THROTTLE_SECRET = JWT;
    const message = await bootError();
    expect(message).toContain('LOGIN_THROTTLE_SECRET must differ from JWT_SECRET');
  });

  it('refuses a previous secret equal to the current one', async () => {
    process.env.LOGIN_THROTTLE_SECRET = THROTTLE;
    process.env.LOGIN_THROTTLE_SECRET_PREVIOUS = THROTTLE;
    expect(await bootError()).toContain('LOGIN_THROTTLE_SECRET_PREVIOUS must differ');
  });

  it('refuses a previous secret without a current one', async () => {
    process.env.NODE_ENV = 'development';
    process.env.LOGIN_THROTTLE_SECRET_PREVIOUS = OTHER;
    expect(await bootError()).toContain('LOGIN_THROTTLE_SECRET_PREVIOUS requires');
  });

  it('refuses a previous secret equal to JWT_SECRET', async () => {
    process.env.LOGIN_THROTTLE_SECRET = THROTTLE;
    process.env.LOGIN_THROTTLE_SECRET_PREVIOUS = JWT;
    expect(await bootError()).toContain(
      'LOGIN_THROTTLE_SECRET_PREVIOUS must differ from JWT_SECRET',
    );
  });

  it('accepts a distinct current and previous pair', async () => {
    process.env.LOGIN_THROTTLE_SECRET = THROTTLE;
    process.env.LOGIN_THROTTLE_SECRET_PREVIOUS = OTHER;
    const { config } = await load();
    expect(config.loginThrottle.previous?.toString('utf8')).toBe(OTHER);
  });
});

describe('C3: an ephemeral secret outside deployed environments', () => {
  for (const nodeEnv of ['development', 'test'] as const) {
    it(`${nodeEnv}: no secret gives a random 32-byte one and sets the flag`, async () => {
      process.env.NODE_ENV = nodeEnv;
      const first = (await load()).config.loginThrottle;
      expect(first.ephemeral).toBe(true);
      expect(first.secret.length).toBe(32);
      expect(first.previous).toBeUndefined();

      vi.resetModules();
      const second = (await load()).config.loginThrottle;
      expect(second.secret.equals(first.secret)).toBe(false);
    });
  }

  it('a configured secret is used as given and is not ephemeral', async () => {
    process.env.NODE_ENV = 'development';
    process.env.LOGIN_THROTTLE_SECRET = THROTTLE;
    const { config } = await load();
    expect(config.loginThrottle.ephemeral).toBe(false);
    expect(config.loginThrottle.secret.toString('utf8')).toBe(THROTTLE);
  });
});
