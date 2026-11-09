import { describe, expect, it, vi } from 'vitest';
import type { Request, Response } from 'express';
import { rejectNonCanonicalPath } from '../../../src/middleware/canonical-path';
import { NotFoundError } from '../../../src/utils/errors';

function run(path: string) {
  const next = vi.fn();
  rejectNonCanonicalPath({ path } as Request, {} as Response, next);
  return next;
}

describe('rejectNonCanonicalPath', () => {
  it.each([
    ['//api/v1/events', 'start'],
    ['/api/v1//events', 'middle'],
    ['/api/v1/events//', 'end'],
    ['/api/v1/auth///login', 'triple slash'],
  ])('rejects %s (%s) with a NotFoundError', (path) => {
    const next = run(path);

    expect(next).toHaveBeenCalledOnce();
    expect(next).toHaveBeenCalledWith(expect.any(NotFoundError));
  });

  it.each(['/api/v1/events', '/api/v1/events/', '/'])('passes %s', (path) => {
    const next = run(path);

    expect(next).toHaveBeenCalledOnce();
    expect(next).toHaveBeenCalledWith();
  });
});
