import rateLimit from 'express-rate-limit';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { RateLimitedError } from '../utils/errors';
import { optionalAuth } from './auth';

export function rateLimitHandler(_req: Request, _res: Response, next: NextFunction): void {
  next(new RateLimitedError());
}

export interface RateLimiters {
  /** optionalAuth, then the anonymous (IP) and signed-in (user id) limiters. Pathless app.use in app.ts. */
  byIdentity: RequestHandler[];
  /**
   * Failed-attempt limiter, one store shared by login, google and reset-password. Mounted per
   * route inside createAuthRouter, never at app level (see the comment there).
   */
  credentialAttempts: RequestHandler;
  /** Every-request limiter shared by register and forgot-password. Mounted per route in createAuthRouter. */
  signupAndRecovery: RequestHandler;
}

// Shared by every limiter. Each limiter gets its own in-memory store.
const common = {
  standardHeaders: false,
  legacyHeaders: true, // emits X-RateLimit-Limit/Remaining/Reset per api-contracts.md
  handler: rateLimitHandler,
} as const;

/**
 * Builds the app's rate limiters (architecture/decisions.md #5):
 *   - signed-in (valid bearer): 100 req/min per user id
 *   - anonymous, or an invalid/expired bearer: 20 req/min per IP
 *   - credential attempts: 10 failures / 15 min per IP
 *   - signup and recovery: 10 requests / hour per IP
 *
 * Call once per app instance so each app starts with empty stores.
 *
 * IP-keyed limiters see the real client address only once `trust proxy` is
 * configured. Until then, behind nginx they all see the proxy hop.
 */
export function createRateLimiters(): RateLimiters {
  const anonymous = rateLimit({
    ...common,
    windowMs: 60 * 1000,
    limit: 20,
    skip: (req: Request) => req.user !== undefined,
  });

  const signedIn = rateLimit({
    ...common,
    windowMs: 60 * 1000,
    limit: 100,
    skip: (req: Request) => req.user === undefined,
    keyGenerator: (req: Request) => {
      if (!req.user) throw new Error('user rate limiter ran without req.user');
      return req.user.id;
    },
  });

  const credentialAttempts = rateLimit({
    ...common,
    windowMs: 15 * 60 * 1000,
    limit: 10,
    skipSuccessfulRequests: true,
    // A per-account throttle 429 is cheap (no bcrypt) and says nothing about this IP, so it isn't
    // counted. Festival wifi and CGNAT put many people behind one IP, and this budget also covers
    // /google and /reset-password.
    requestWasSuccessful: (_req: Request, res: Response) =>
      res.statusCode < 400 || res.locals.loginThrottled === true,
  });

  const signupAndRecovery = rateLimit({
    ...common,
    windowMs: 60 * 60 * 1000,
    limit: 10,
  });

  return {
    byIdentity: [optionalAuth, anonymous, signedIn],
    credentialAttempts,
    signupAndRecovery,
  };
}
