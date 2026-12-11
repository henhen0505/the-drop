import { isIP } from 'node:net';
import ipaddr from 'ipaddr.js';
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

const IPV6_PREFIX_BITS = 56;
const NOT_AN_IP_KEY = 'not-an-ip';

// parts is the eight 16-bit groups. /56 is three whole groups plus the top byte of the fourth.
function ipv6Network(address: ipaddr.IPv6): ipaddr.IPv6 {
  const kept = address.parts.map((part, i) => (i < 3 ? part : i === 3 ? part & 0xff00 : 0));
  return new ipaddr.IPv6(kept);
}

/**
 * Bucket key for the per-IP limiters. IPv4 is used as is and an IPv4-mapped IPv6 address is reduced
 * to its IPv4 address. Any other IPv6 address becomes its /56, because a client controls at least a
 * /64 and could otherwise take a fresh bucket per request. Anything that is not an IP address
 * (X-Forwarded-For entries are client text when the hop count is wrong) shares one bucket.
 *
 * express-rate-limit's default key generator also runs its own `ip`, `trustProxy` and
 * `xForwardedForHeader` checks. A custom generator skips them: the first is this function's job, and
 * the other two are covered by config (`trust proxy` is never `true`, and hops 0 with the header
 * present is a valid local setup).
 */
export function clientIpKey(req: Request): string {
  const ip = req.ip;
  const family = ip === undefined ? 0 : isIP(ip);
  if (ip === undefined || family === 0) return NOT_AN_IP_KEY;
  if (family === 4) return ip;
  // isIP accepts IPv6 with an embedded IPv4 tail (::1.2.3.4) that ipaddr.js 1.9.1 can't parse.
  if (!ipaddr.IPv6.isValid(ip)) return NOT_AN_IP_KEY;

  const address = ipaddr.IPv6.parse(ip);
  if (address.isIPv4MappedAddress()) return address.toIPv4Address().toString();
  return `${ipv6Network(address).toNormalizedString()}/${IPV6_PREFIX_BITS}`;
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
 * The IP-keyed limiters see the client address because app.ts sets `trust proxy` from
 * TRUST_PROXY_HOPS (architecture/design-bfd2-origin-lockdown.md). They key on clientIpKey.
 */
export function createRateLimiters(): RateLimiters {
  const anonymous = rateLimit({
    ...common,
    windowMs: 60 * 1000,
    limit: 20,
    skip: (req: Request) => req.user !== undefined,
    keyGenerator: clientIpKey,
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
    keyGenerator: clientIpKey,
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
    keyGenerator: clientIpKey,
  });

  return {
    byIdentity: [optionalAuth, anonymous, signedIn],
    credentialAttempts,
    signupAndRecovery,
  };
}
