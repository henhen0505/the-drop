import { createHash, timingSafeEqual } from 'node:crypto';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { logger } from '../utils/logger';
import { ForbiddenError } from '../utils/errors';

const sha256 = (value: string): Buffer => createHash('sha256').update(value).digest();

/**
 * CloudFront adds X-Origin-Verify to every request it forwards (infra/cdk frontend.ts). A request
 * without the right value did not come through our distribution, whatever its X-Forwarded-For says.
 * The digests are compared so the check takes the same time for any input length.
 */
export function requireOriginSecret(secret: string): RequestHandler {
  const expected = sha256(secret);

  return (req: Request, _res: Response, next: NextFunction): void => {
    const header = req.headers['x-origin-verify'];
    // Node joins a repeated header with ', ', so a duplicate never equals the secret.
    const given = typeof header === 'string' ? header : '';
    if (!timingSafeEqual(sha256(given), expected)) {
      logger.warn(
        { event: 'origin_secret_reject', present: header !== undefined },
        'Request without the origin secret rejected',
      );
      throw new ForbiddenError('Forbidden');
    }
    next();
  };
}
