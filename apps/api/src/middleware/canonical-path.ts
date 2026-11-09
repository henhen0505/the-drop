import type { RequestHandler } from 'express';
import { NotFoundError } from '../utils/errors';

/**
 * Rejects any request whose path contains `//` with the standard JSON 404. It rejects rather than
 * rewrites, so no later layer can read the path differently. Only the path is examined; `//` in
 * the query string (`?next=https://x`) is fine.
 */
export const rejectNonCanonicalPath: RequestHandler = (req, _res, next) => {
  if (req.path.includes('//')) {
    next(new NotFoundError('Route not found'));
    return;
  }
  next();
};
