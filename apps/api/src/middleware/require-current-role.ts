import type { RequestHandler } from 'express';
import type { UserRole } from '@the-drop/types';
import { ForbiddenError, UnauthorizedError } from '../utils/errors';
import { getCurrentRole } from '../modules/users/current-role';

/**
 * Re-checks the caller's role against the database. Must run after
 * requireAuth and requireRole, so non-privileged tokens are rejected before
 * any DB read. A deleted user gets 401, a user whose stored role no longer
 * matches gets 403. The handler is async, so lookup failures go to
 * next(err); Express 4 does not catch rejected promises.
 */
export function requireCurrentRole(...roles: UserRole[]): RequestHandler {
  return async (req, _res, next) => {
    try {
      if (!req.user) throw new UnauthorizedError();
      const current = await getCurrentRole(req.user.id);
      if (current === null) throw new UnauthorizedError('Account no longer exists');
      if (!roles.includes(current)) {
        throw new ForbiddenError(`Required role: ${roles.join(' or ')}`);
      }
    } catch (err) {
      next(err);
      return;
    }
    // Outside the try, so an error thrown further down the chain is never caught here.
    next();
  };
}
