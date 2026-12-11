import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Keep a local apps/api/.env from filling in values behind the test's back.
vi.mock('dotenv/config', () => ({}));

// Whatever the shell had when the file loaded (usually nothing).
const shellSecret = process.env.LOGIN_THROTTLE_SECRET;

const ORIGIN_SECRET = 'fixture-origin-secret-32-characters!!';
const THROTTLE_SECRET = 'fixture-throttle-secret-32-characters!';

let savedEnv: NodeJS.ProcessEnv;

beforeEach(() => {
  savedEnv = { ...process.env };
  process.env.LOGIN_THROTTLE_SECRET = THROTTLE_SECRET;
  process.env.SUPPORT_CONTACT = 'support@fixture.example';
  process.env.FRONTEND_URL = 'https://app.example';
  vi.resetModules();
  delete process.env.SSM_PARAM_PREFIX;
  delete process.env.TRUST_PROXY_HOPS;
  delete process.env.ORIGIN_SECRET;
  delete process.env.LOGIN_THROTTLE_SECRET_PREVIOUS;
});

afterEach(() => {
  process.env = savedEnv;
});

const load = () => import('../../../src/config/index');

function deployed(hops: string | undefined, secret?: string): void {
  process.env.NODE_ENV = 'production';
  if (hops !== undefined) process.env.TRUST_PROXY_HOPS = hops;
  if (secret !== undefined) process.env.ORIGIN_SECRET = secret;
}

describe('TRUST_PROXY_HOPS values', () => {
  for (const hops of ['0', '1', '2']) {
    it(`accepts '${hops}' when not deployed`, async () => {
      process.env.NODE_ENV = 'development';
      process.env.TRUST_PROXY_HOPS = hops;
      const { config } = await load();
      expect(config.proxy.trustHops).toBe(Number(hops));
    });
  }

  for (const bad of ['3', 'true', '-1', ' 2', '']) {
    it(`refuses '${bad}', naming the variable`, async () => {
      process.env.NODE_ENV = 'development';
      process.env.TRUST_PROXY_HOPS = bad;
      await expect(load()).rejects.toThrow('TRUST_PROXY_HOPS');
    });
  }
});

describe('TRUST_PROXY_HOPS when deployed', () => {
  it('is required under NODE_ENV=production', async () => {
    deployed(undefined);
    await expect(load()).rejects.toThrow(
      'TRUST_PROXY_HOPS is required when NODE_ENV=production or SSM_PARAM_PREFIX is set',
    );
  });

  it('is required when SSM_PARAM_PREFIX is set', async () => {
    deployed(undefined);
    process.env.SSM_PARAM_PREFIX = '/the-drop/dev';
    await expect(load()).rejects.toThrow('TRUST_PROXY_HOPS is required');
  });

  it("refuses '0', which would put every client in one bucket", async () => {
    deployed('0');
    await expect(load()).rejects.toThrow('TRUST_PROXY_HOPS must be 1 or 2');
  });

  it("refuses '0' on an SSM host too", async () => {
    deployed('0');
    process.env.SSM_PARAM_PREFIX = '/the-drop/dev';
    await expect(load()).rejects.toThrow('TRUST_PROXY_HOPS must be 1 or 2');
  });

  it("accepts '1' without a secret", async () => {
    deployed('1');
    const { config } = await load();
    expect(config.proxy).toEqual({ trustHops: 1, originSecret: undefined });
  });
});

describe('not deployed', () => {
  it('defaults to 0 hops and no secret', async () => {
    process.env.NODE_ENV = 'development';
    const { config } = await load();
    expect(config.proxy).toEqual({ trustHops: 0, originSecret: undefined });
  });

  it('defaults to 0 hops under test', async () => {
    process.env.NODE_ENV = 'test';
    const { config } = await load();
    expect(config.proxy.trustHops).toBe(0);
  });
});

describe('ORIGIN_SECRET', () => {
  it("hops '2' without a secret fails", async () => {
    deployed('2');
    await expect(load()).rejects.toThrow('ORIGIN_SECRET is required when TRUST_PROXY_HOPS=2');
  });

  it("hops '2' with a 32+ character secret loads", async () => {
    deployed('2', ORIGIN_SECRET);
    const { config } = await load();
    expect(config.proxy).toEqual({ trustHops: 2, originSecret: ORIGIN_SECRET });
  });

  it('a secret under 32 characters fails, naming the variable', async () => {
    deployed('2', 'short');
    await expect(load()).rejects.toThrow('ORIGIN_SECRET must be at least 32 characters');
  });

  it("hops '1' with a secret fails: the secret is only for the CloudFront layout", async () => {
    deployed('1', ORIGIN_SECRET);
    await expect(load()).rejects.toThrow('ORIGIN_SECRET is only allowed when TRUST_PROXY_HOPS=2');
  });

  it('a secret equal to JWT_SECRET fails', async () => {
    deployed('2', process.env.JWT_SECRET);
    await expect(load()).rejects.toThrow('ORIGIN_SECRET must differ from JWT_SECRET');
  });

  it('a secret equal to LOGIN_THROTTLE_SECRET fails', async () => {
    deployed('2', THROTTLE_SECRET);
    await expect(load()).rejects.toThrow('ORIGIN_SECRET must differ from LOGIN_THROTTLE_SECRET');
  });

  it('a secret equal to LOGIN_THROTTLE_SECRET_PREVIOUS fails', async () => {
    process.env.LOGIN_THROTTLE_SECRET_PREVIOUS = 'fixture-previous-secret-32-characters!';
    deployed('2', process.env.LOGIN_THROTTLE_SECRET_PREVIOUS);
    await expect(load()).rejects.toThrow(
      'ORIGIN_SECRET must differ from LOGIN_THROTTLE_SECRET_PREVIOUS',
    );
  });

  it('error messages never echo a secret value', async () => {
    deployed('2', THROTTLE_SECRET);
    await expect(load()).rejects.not.toThrow(new RegExp(THROTTLE_SECRET));
  });
});

// The fixture secret is set after savedEnv is taken, so afterEach removes it again. Compared as a
// boolean, so a secret set in the shell is never printed.
afterAll(() => {
  expect(process.env.LOGIN_THROTTLE_SECRET === shellSecret).toBe(true);
});
