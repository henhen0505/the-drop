import { describe, expect, it, vi } from 'vitest';
import type { Request, Response } from 'express';
import { createRateLimiters, rateLimitHandler } from '../../../src/middleware/rate-limit';
import { RateLimitedError } from '../../../src/utils/errors';

describe('rateLimitHandler', () => {
  it('passes a RateLimitedError to next instead of writing the response directly', () => {
    const next = vi.fn();

    rateLimitHandler({} as Request, {} as Response, next);

    expect(next).toHaveBeenCalledOnce();
    expect(next).toHaveBeenCalledWith(expect.any(RateLimitedError));
  });
});

describe('createRateLimiters', () => {
  it('returns three handlers for byIdentity and one each for the other limiters', () => {
    const limiters = createRateLimiters();

    expect(limiters.byIdentity).toHaveLength(3);
    expect(limiters.byIdentity.every((fn) => typeof fn === 'function')).toBe(true);
    expect(typeof limiters.credentialAttempts).toBe('function');
    expect(typeof limiters.signupAndRecovery).toBe('function');
  });

  it('returns distinct limiter instances on each call', () => {
    const a = createRateLimiters();
    const b = createRateLimiters();

    expect(a.byIdentity[1]).not.toBe(b.byIdentity[1]);
    expect(a.byIdentity[2]).not.toBe(b.byIdentity[2]);
    expect(a.credentialAttempts).not.toBe(b.credentialAttempts);
    expect(a.signupAndRecovery).not.toBe(b.signupAndRecovery);
  });
});
