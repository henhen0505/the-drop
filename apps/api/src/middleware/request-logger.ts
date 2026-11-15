import { pinoHttp } from 'pino-http';
import { logger, serializers } from '../utils/logger';

/**
 * Structured per-request logging (method, path, status, latency) via
 * pino-http, reusing the shared pino logger instance/level. The allow-listing
 * serializers keep credentials (Authorization, Cookie, Set-Cookie) out of the
 * request and response lines; pino-http would otherwise log every header.
 */
export const requestLogger = pinoHttp({
  logger,
  autoLogging: true,
  serializers,
});
