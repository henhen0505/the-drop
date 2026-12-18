import type { NextFunction, Request, Response } from 'express';
import { DrizzleQueryError } from 'drizzle-orm';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../src/db/client', () => ({
  poolStats: vi.fn(() => ({ total: 10, idle: 0, waiting: 3 })),
}));
vi.mock('../../../src/utils/logger', () => ({
  logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

import { errorHandler } from '../../../src/middleware/error-handler';
import { logger } from '../../../src/utils/logger';
import { ServiceUnavailableError } from '../../../src/utils/errors';

const withCode = (code: string): Error =>
  Object.assign(new Error('pg: row (secret-value) conflicts'), { code });

function run(err: unknown): { status: number; body: unknown } {
  let status = 0;
  let body: unknown;
  const res = {
    status(code: number) {
      status = code;
      return this;
    },
    json(value: unknown) {
      body = value;
      return this;
    },
    set() {
      return this;
    },
    locals: {},
  } as unknown as Response;
  const req = { method: 'POST', path: '/api/v1/x' } as unknown as Request;
  errorHandler(err, req, res, vi.fn() as NextFunction);
  return { status, body };
}

const UNAVAILABLE = {
  error: { code: 'SERVICE_UNAVAILABLE', message: 'Service temporarily unavailable' },
};

describe('errorHandler: database timeouts', () => {
  beforeEach(() => {
    vi.mocked(logger.warn).mockClear();
    vi.mocked(logger.error).mockClear();
  });

  it.each([
    ['a raw 55P03', withCode('55P03'), 'lock_timeout'],
    [
      'a wrapped 55P03',
      new DrizzleQueryError('select $1', ['secret-value'], withCode('55P03')),
      'lock_timeout',
    ],
    ['a raw 57014', withCode('57014'), 'statement_timeout'],
    [
      'a wrapped pool timeout (db.execute)',
      new DrizzleQueryError(
        'select $1',
        ['secret-value'],
        new Error('timeout exceeded when trying to connect'),
      ),
      'pool_timeout',
    ],
    [
      'a bare pool timeout (db.transaction)',
      new Error('Connection terminated due to connection timeout'),
      'pool_timeout',
    ],
  ])('answers %s with the fixed 503 body and a warn', (_name, err, reason) => {
    const { status, body } = run(err);

    expect(status).toBe(503);
    expect(body).toEqual(UNAVAILABLE);
    expect(JSON.stringify(body)).not.toContain('secret-value');
    expect(logger.error).not.toHaveBeenCalled();
    const [fields] = vi.mocked(logger.warn).mock.calls[0]!;
    expect(fields).toMatchObject({
      event: 'db_unavailable',
      reason,
      method: 'POST',
      path: '/api/v1/x',
    });
  });

  it('adds pool counts to the log on a pool timeout only', () => {
    run(new Error('timeout exceeded when trying to connect'));
    expect(vi.mocked(logger.warn).mock.calls[0]![0]).toMatchObject({
      pool: { total: 10, idle: 0, waiting: 3 },
    });
    vi.mocked(logger.warn).mockClear();
    run(withCode('55P03'));
    expect(vi.mocked(logger.warn).mock.calls[0]![0]).not.toHaveProperty('pool');
  });

  it('still answers 500 for a deadlock victim and other database errors', () => {
    for (const code of ['40P01', '23505', '42P01']) {
      const { status, body } = run(withCode(code));
      expect(status).toBe(500);
      expect((body as { error: { code: string } }).error.code).toBe('INTERNAL_ERROR');
    }
  });

  it('leaves an AppError ServiceUnavailableError on its own path, unlogged', () => {
    const { status, body } = run(new ServiceUnavailableError());
    expect(status).toBe(503);
    expect(body).toMatchObject(UNAVAILABLE);
    expect(logger.warn).not.toHaveBeenCalled();
  });
});
