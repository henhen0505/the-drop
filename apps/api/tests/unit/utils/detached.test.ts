import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../src/utils/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { logger } from '../../../src/utils/logger';
import { DETACHED_MAX_IN_FLIGHT, runDetached, settleDetached } from '../../../src/utils/detached';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(async () => {
  await settleDetached();
});

describe('runDetached', () => {
  it('does not call the task synchronously, and calls it once by the time it settles (D1)', async () => {
    const fn = vi.fn();
    runDetached('t', fn);
    expect(fn).not.toHaveBeenCalled();
    await settleDetached();
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('logs a rejecting task under err and settles without rejecting (D2)', async () => {
    const boom = new Error('boom');
    runDetached('t', () => Promise.reject(boom));
    await expect(settleDetached()).resolves.toBeUndefined();
    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(logger.error).toHaveBeenCalledWith(
      { event: 'detached_task', task: 't', outcome: 'failed', err: boom },
      expect.any(String),
    );
  });

  it('survives a task that throws synchronously, and logs it (D3)', async () => {
    const boom = new Error('sync boom');
    expect(() =>
      runDetached('t', () => {
        throw boom;
      }),
    ).not.toThrow();
    await expect(settleDetached()).resolves.toBeUndefined();
    expect(logger.error).toHaveBeenCalledWith(
      { event: 'detached_task', task: 't', outcome: 'failed', err: boom },
      expect.any(String),
    );
  });

  it('still settles when the logger itself throws (D4)', async () => {
    vi.mocked(logger.error).mockImplementationOnce(() => {
      throw new Error('logger down');
    });
    runDetached('t', () => Promise.reject(new Error('boom')));
    await expect(settleDetached()).resolves.toBeUndefined();
    expect(logger.error).toHaveBeenCalledTimes(1);
  });

  it('drops a task past the cap with one warn, then runs new work once the others settle (D5)', async () => {
    const gate = deferred();
    const running = vi.fn(() => gate.promise);
    const extra = vi.fn();
    try {
      for (let i = 0; i < DETACHED_MAX_IN_FLIGHT; i++) runDetached('fill', running);

      runDetached('extra', extra);
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(
        { event: 'detached_task', task: 'extra', outcome: 'dropped' },
        expect.any(String),
      );
    } finally {
      // Release the fillers even when an assertion fails, or afterEach(settleDetached) hangs.
      gate.resolve();
    }
    await settleDetached();
    expect(running).toHaveBeenCalledTimes(DETACHED_MAX_IN_FLIGHT);
    expect(extra).not.toHaveBeenCalled();

    const later = vi.fn();
    runDetached('later', later);
    await settleDetached();
    expect(later).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });
});
