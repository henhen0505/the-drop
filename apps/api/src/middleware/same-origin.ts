import type { NextFunction, Request, Response } from 'express';
import { config } from '../config/index';
import { logger } from '../utils/logger';
import { ForbiddenError } from '../utils/errors';

/**
 * CSRF defense for the cookie-bearing and credential-exchange auth routes
 * (architecture/design-raver-mode-google-signin.md section 4.2, step 4).
 *
 * Rejects with 403 when
 *   1. Sec-Fetch-Site is present and is not `same-origin`, or
 *   2. Origin is present, FRONTEND_URL is set, and the two differ.
 *
 * A request carrying neither header passes: browsers always send Origin on cross-origin POSTs,
 * and non-browser clients carry no victim's cookie. When FRONTEND_URL is unset (dev and test
 * only, production refuses to boot without it) the Origin comparison is skipped, because the
 * Vite proxy makes the browser's Origin differ from the API host.
 */
export function requireSameOrigin(req: Request, _res: Response, next: NextFunction): void {
  const secFetchSite = req.headers['sec-fetch-site'];
  const origin = req.headers.origin;

  const crossSite = secFetchSite !== undefined && secFetchSite !== 'same-origin';
  const wrongOrigin =
    origin !== undefined &&
    config.frontendUrl !== undefined &&
    origin !== new URL(config.frontendUrl).origin;

  if (crossSite || wrongOrigin) {
    logger.warn({ event: 'csrf_block', secFetchSite, origin }, 'Cross-site request blocked');
    throw new ForbiddenError('Cross-site request blocked');
  }

  next();
}

/**
 * Pathless global guard, placed after health and before the rate limiters. Rejects with 403 when
 * Sec-Fetch-Site is `cross-site` or `same-site`, so a hostile page cannot spend a visitor's
 * anonymous request budget with no-cors fetches. `same-origin`, `none` (typed URL) and an absent
 * header pass. requireSameOrigin stays the authoritative CSRF check on the auth routes.
 *
 * Assumes the SPA and the API share one origin (CloudFront in production, the Vite proxy in dev).
 * If the API ever moves to a sibling subdomain, every SPA call becomes `same-site` and gets a 403.
 */
export function rejectCrossSiteFetch(req: Request, _res: Response, next: NextFunction): void {
  const secFetchSite = req.headers['sec-fetch-site'];
  if (secFetchSite === 'cross-site' || secFetchSite === 'same-site') {
    logger.warn({ event: 'csrf_block', secFetchSite }, 'Cross-site request blocked');
    throw new ForbiddenError('Cross-site request blocked');
  }
  next();
}
