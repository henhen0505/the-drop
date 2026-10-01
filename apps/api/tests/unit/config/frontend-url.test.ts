import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Keep a local apps/api/.env from filling in FRONTEND_URL behind the test's back.
vi.mock('dotenv/config', () => ({}));

let savedEnv: NodeJS.ProcessEnv;

beforeEach(() => {
  savedEnv = { ...process.env };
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
