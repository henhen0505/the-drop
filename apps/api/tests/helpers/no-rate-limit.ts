import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { RateLimitedError } from '../../src/utils/errors';

// Stand-in for src/middleware/rate-limit in tests that are not about rate
// limiting. Every limiter passes through. req.user is not populated here;
// routes that read it mount optionalAuth themselves.
const passThrough: RequestHandler = (_req, _res, next) => next();

export function rateLimitHandler(_req: Request, _res: Response, next: NextFunction): void {
  next(new RateLimitedError());
}

export function createRateLimiters() {
  return {
    byIdentity: [passThrough],
    credentialAttempts: passThrough,
    signupAndRecovery: passThrough,
  };
}
