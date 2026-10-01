import { describe, expect, it, vi } from 'vitest';
import type { Request, Response } from 'express';
import { rateLimitHandler } from '../../../src/middleware/rate-limit';
import { RateLimitedError } from '../../../src/utils/errors';

describe('rateLimitHandler', () => {
  it('passes a RateLimitedError to next instead of writing the response directly', () => {
    const next = vi.fn();

    rateLimitHandler({} as Request, {} as Response, next);

    expect(next).toHaveBeenCalledOnce();
    expect(next).toHaveBeenCalledWith(expect.any(RateLimitedError));
  });
});
