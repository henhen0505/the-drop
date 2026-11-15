import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('dotenv/config', () => ({}));

let savedEnv: NodeJS.ProcessEnv;

beforeEach(() => {
  savedEnv = { ...process.env };
  vi.resetModules();
  delete process.env.LOG_PRETTY;
  delete process.env.SSM_PARAM_PREFIX;
  delete process.env.FRONTEND_URL;
});

afterEach(() => {
  process.env = savedEnv;
  vi.doUnmock('pino');
});

// Loads the logger with pino's constructor stubbed, so no pino-pretty worker thread is started.
async function loadOptions() {
  const real = await vi.importActual<typeof import('pino')>('pino');
  vi.doMock('pino', () => {
    const stub = Object.assign(() => ({}), real.default, { stdSerializers: real.stdSerializers });
    return { default: stub, stdSerializers: real.stdSerializers };
  });
  return (await import('../../../src/utils/logger')).loggerOptions;
}

describe('logger transport', () => {
  it('is plain JSON in development unless LOG_PRETTY is set', async () => {
    process.env.NODE_ENV = 'development';
    expect((await loadOptions()).transport).toBeUndefined();
  });

  it('uses pino-pretty in development when LOG_PRETTY=true', async () => {
    process.env.NODE_ENV = 'development';
    process.env.LOG_PRETTY = 'true';
    expect((await loadOptions()).transport).toMatchObject({ target: 'pino-pretty' });
  });

  it('is never pretty under test, even with LOG_PRETTY=true', async () => {
    process.env.NODE_ENV = 'test';
    process.env.LOG_PRETTY = 'true';
    expect((await loadOptions()).transport).toBeUndefined();
  });
});
