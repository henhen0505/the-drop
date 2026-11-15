import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('dotenv/config', () => ({}));

let savedEnv: NodeJS.ProcessEnv;

beforeEach(() => {
  savedEnv = { ...process.env };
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
