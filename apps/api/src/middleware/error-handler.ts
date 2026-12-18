import type { NextFunction, Request, Response } from 'express';
import { ZodError } from 'zod';
import { config } from '../config/index';
import { poolStats } from '../db/client';
import { logger } from '../utils/logger';
import { AppError, LoginThrottledError, ServiceUnavailableError } from '../utils/errors';
import { dbUnavailableReason } from '../utils/pg-error';

interface ErrorEnvelope {
  error: {
    code: string;
    message: string;
    details?: unknown;
  };
}

const CLIENT_ERROR_MESSAGES = {
  PAYLOAD_TOO_LARGE: 'Request body is too large',
  UNSUPPORTED_MEDIA_TYPE: 'Unsupported request body encoding or charset',
  MALFORMED_REQUEST: 'The request could not be parsed',
} as const;

interface ClientError {
  status: number;
  code: keyof typeof CLIENT_ERROR_MESSAGES;
  type: string;
}

/**
 * Recognises a client-side parse failure: http-errors / body-parser / raw-body errors (4xx with
 * `expose === true`) and Express's malformed-URL URIError. Upstream errors that merely carry a
 * `.status` (no `expose`) are not matched and stay 500s.
 */
function asClientError(err: unknown): ClientError | undefined {
  if (typeof err !== 'object' || err === null) return undefined;
  const e = err as { status?: unknown; statusCode?: unknown; expose?: unknown; type?: unknown };
  const status = typeof e.status === 'number' ? e.status : e.statusCode;
  if (typeof status !== 'number' || !Number.isInteger(status)) return undefined;
  if (err instanceof URIError && status === 400) {
    return { status, code: 'MALFORMED_REQUEST', type: 'uri.malformed' };
  }
  if (status < 400 || status > 499 || e.expose !== true) return undefined;
  const type = typeof e.type === 'string' ? e.type : 'unknown';
  const code =
    status === 413
      ? 'PAYLOAD_TOO_LARGE'
      : status === 415
        ? 'UNSUPPORTED_MEDIA_TYPE'
        : 'MALFORMED_REQUEST';
  return { status, code, type };
}

/**
 * Global Express error handler. Formats every error into the standard
 * envelope from architecture/api-contracts.md:
 *   { error: { code, message, details? } }
 * Must be registered last, after all routes.
 */
export function errorHandler(
  err: unknown,
  req: Request,
  res: Response,
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  next: NextFunction,
): void {
  if (err instanceof AppError) {
    const body: ErrorEnvelope = {
      error: { code: err.code, message: err.message, details: err.details },
    };
    if (err instanceof LoginThrottledError) {
      // rate-limit.ts reads the flag on `finish`, so a throttled login doesn't spend the IP budget.
      res.set('Retry-After', String(err.retryAfterSeconds));
      res.locals.loginThrottled = true;
    }
    res.status(err.statusCode).json(body);
    return;
  }

  // A lock wait, statement or pool acquire that hit its limit (db/client.ts) is a temporary
  // condition, not a bug: a fixed 503 and no SQL, parameters or driver text in the response.
  const unavailable = dbUnavailableReason(err);
  if (unavailable) {
    logger.warn(
      {
        event: 'db_unavailable',
        reason: unavailable,
        method: req.method,
        path: req.path,
        err,
        ...(unavailable === 'pool_timeout' ? { pool: poolStats() } : {}),
      },
      'Database unavailable',
    );
    const { code, message } = new ServiceUnavailableError();
    const body: ErrorEnvelope = { error: { code, message } };
    res.status(503).json(body);
    return;
  }

  if (err instanceof ZodError) {
    const body: ErrorEnvelope = {
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Request validation failed',
        details: err.issues,
      },
    };
    res.status(400).json(body);
    return;
  }

  // Body-parser errors carry the raw request body (a password, reset token or ID token) in
  // `err.body` and quote it in `err.message`, so none of the error is logged or returned: fixed
  // messages, and only the machine-readable type goes to the log.
  const clientError = asClientError(err);
  if (clientError) {
    logger.warn(
      {
        event: 'request_rejected',
        type: clientError.type,
        status: clientError.status,
        method: req.method,
        path: req.path,
      },
      'Rejected malformed request',
    );
    const body: ErrorEnvelope = {
      error: { code: clientError.code, message: CLIENT_ERROR_MESSAGES[clientError.code] },
    };
    res.status(clientError.status).json(body);
    return;
  }

  // Unexpected error: log full detail server-side, never leak internals
  // to the client.
  logger.error({ err, path: req.path, method: req.method }, 'Unhandled error');

  const body: ErrorEnvelope = {
    error: {
      code: 'INTERNAL_ERROR',
      message: 'An unexpected error occurred',
      details: config.devOnly.exposeErrorDetails ? String(err) : undefined,
    },
  };
  res.status(500).json(body);
}
