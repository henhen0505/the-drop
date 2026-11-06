import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Request, Response } from 'express';

vi.mock('../../../src/modules/users/current-role', () => ({ getCurrentRole: vi.fn() }));

import { requireCurrentRole } from '../../../src/middleware/require-current-role';
import { getCurrentRole } from '../../../src/modules/users/current-role';
import { ForbiddenError, UnauthorizedError } from '../../../src/utils/errors';

function makeReq(user?: Request['user']): Request {
  return { user } as Request;
}

const ADMIN_USER = { id: 'u1', email: 'a@b.com', role: 'ADMIN' as const };

describe('requireCurrentRole middleware', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('calls next() with no error when the DB role matches', async () => {
    vi.mocked(getCurrentRole).mockResolvedValue('ADMIN');
    const next = vi.fn();

    await requireCurrentRole('ADMIN')(makeReq(ADMIN_USER), {} as Response, next);

    expect(getCurrentRole).toHaveBeenCalledWith('u1');
    expect(next).toHaveBeenCalledOnce();
    expect(next).toHaveBeenCalledWith();
  });

  it('forwards ForbiddenError when the DB role no longer matches', async () => {
    vi.mocked(getCurrentRole).mockResolvedValue('USER');
    const next = vi.fn();

    await requireCurrentRole('ADMIN')(makeReq(ADMIN_USER), {} as Response, next);

    expect(next).toHaveBeenCalledOnce();
    expect(next.mock.calls[0]?.[0]).toBeInstanceOf(ForbiddenError);
  });

  it('forwards UnauthorizedError when the user row is gone', async () => {
    vi.mocked(getCurrentRole).mockResolvedValue(null);
    const next = vi.fn();

    await requireCurrentRole('ADMIN')(makeReq(ADMIN_USER), {} as Response, next);

    expect(next).toHaveBeenCalledOnce();
    expect(next.mock.calls[0]?.[0]).toBeInstanceOf(UnauthorizedError);
  });

  it('forwards a lookup rejection via next(err)', async () => {
    const failure = new Error('connection refused');
    vi.mocked(getCurrentRole).mockRejectedValue(failure);
    const next = vi.fn();

    await requireCurrentRole('ADMIN')(makeReq(ADMIN_USER), {} as Response, next);

    expect(next).toHaveBeenCalledOnce();
    expect(next).toHaveBeenCalledWith(failure);
  });

  it('forwards UnauthorizedError without a lookup when req.user is missing', async () => {
    const next = vi.fn();

    await requireCurrentRole('ADMIN')(makeReq(undefined), {} as Response, next);

    expect(getCurrentRole).not.toHaveBeenCalled();
    expect(next.mock.calls[0]?.[0]).toBeInstanceOf(UnauthorizedError);
  });
});
