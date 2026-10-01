import type { RequestHandler } from 'express';
import { NotFoundError } from '../utils/errors';

/**
 * Catch-all for requests that don't match any mounted router. Register
 * after all routes and before errorHandler.
 */
export const notFoundHandler: RequestHandler = () => {
  throw new NotFoundError('Route not found');
};
