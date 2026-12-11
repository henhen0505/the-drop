import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { logger } from '../utils/logger';
import { AppError } from '../utils/errors';

/**
 * A short chain means a proxy stopped appending to X-Forwarded-For, so the configured hop count
 * would key the limiters on an address the client chose. It's a server fault, not a client one,
 * so it is a 500 with the generic envelope.
 */
class ProxyChainError extends AppError {
  readonly statusCode = 500;
  readonly code = 'INTERNAL_ERROR';

  constructor() {
    super('An unexpected error occurred');
  }
}

function forwardedEntries(req: Request): number {
  const header = req.headers['x-forwarded-for'];
  if (typeof header !== 'string') return 0;
  return header.split(',').filter((entry) => entry.trim() !== '').length;
}

/**
 * Logs the proxy chain the first time a request carries X-Forwarded-For, once per app instance.
 * First-deploy verification reads this line (design-bfd2-origin-lockdown.md section 3.4).
 */
export function logProxyChainOnce(hops: number): RequestHandler {
  let logged = false;

  return (req: Request, _res: Response, next: NextFunction): void => {
    if (!logged && req.headers['x-forwarded-for'] !== undefined) {
      logged = true;
      logger.info(
        {
          event: 'proxy_chain',
          hops,
          ip: req.ip,
          ips: req.ips,
          xff: req.headers['x-forwarded-for'],
        },
        'Proxy chain',
      );
    }
    next();
  };
}

/**
 * Behind `hops` proxies every clean request carries at least `hops` X-Forwarded-For entries. Fewer
 * means the chain is not what TRUST_PROXY_HOPS assumes, so fail closed and log loudly rather than
 * let a forged entry pick the rate-limit key. With no proxies there is nothing to check.
 */
export function requireProxyChain(hops: number): RequestHandler {
  return (req: Request, _res: Response, next: NextFunction): void => {
    const entries = forwardedEntries(req);
    if (hops > 0 && entries < hops) {
      logger.error(
        { event: 'proxy_chain_short', hops, entries },
        'Proxy chain shorter than expected',
      );
      throw new ProxyChainError();
    }
    next();
  };
}
