import express, { type Express } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import cookieParser from 'cookie-parser';
import { config } from './config/index';
import { readBuildVersion } from './build-info';
import { requestLogger } from './middleware/request-logger';
import { createRateLimiters } from './middleware/rate-limit';
import { rejectNonCanonicalPath } from './middleware/canonical-path';
import { requireOriginSecret } from './middleware/origin-secret';
import { logProxyChainOnce, requireProxyChain } from './middleware/proxy-chain-log';
import { rejectCrossSiteFetch } from './middleware/same-origin';
import { rejectNulInput } from './middleware/validate';
import { notFoundHandler } from './middleware/not-found';
import { errorHandler } from './middleware/error-handler';
import { createAuthRouter } from './modules/auth/auth.router';
import { userRouter } from './modules/users/user.router';
import { artistRouter } from './modules/artists/artist.router';
import { venueRouter } from './modules/venues/venue.router';
import { eventRouter } from './modules/events/event.router';
import { genreRouter } from './modules/genres/genre.router';
import { searchRouter } from './modules/search/search.router';
import { recommendationRouter } from './modules/recommendations/recommendation.router';
import { submissionRouter } from './modules/submissions/submission.router';
import { notificationRouter } from './modules/notifications/notification.router';
import { adminEventRouter } from './modules/admin/admin-event.router';
import { adminArtistRouter } from './modules/admin/admin-artist.router';
import { adminVenueRouter } from './modules/admin/admin-venue.router';
import { adminUserRouter } from './modules/admin/admin-user.router';
import { submissionReviewRouter } from './modules/admin/submission-review.router';
import { promoterApplicationReviewRouter } from './modules/admin/promoter-application-review.router';
import { dedupRouter } from './modules/admin/dedup.router';
import { reportReviewRouter } from './modules/admin/report-review.router';
import { syncRouter } from './modules/admin/sync.router';

export function createApp(): Express {
  const app = express();

  // Set from TRUST_PROXY_HOPS in every environment, 0 included (see config/index.ts and
  // design-bfd2-origin-lockdown.md section 2). req.ip, and so every IP rate limit, depends on it.
  app.set('trust proxy', config.proxy.trustHops);

  app.use(helmet());
  // Same-origin in every real setup (Vite proxy, CloudFront), so no FRONTEND_URL means no CORS headers.
  app.use(cors({ origin: config.frontendUrl ?? false, credentials: true }));
  // First after the headers, so every response is logged, including a rejected or malformed one.
  app.use(requestLogger);

  // A path containing `//` is rejected before any matcher can interpret it two ways.
  app.use(rejectNonCanonicalPath);

  // Health is registered ahead of the guards and limiters so it is never counted. The version is
  // read once here; the deploy workflow polls health through CloudFront until it shows the new SHA.
  const version = readBuildVersion();
  app.get('/api/v1/health', (_req, res) => {
    res.status(200).json({ status: 'ok', version });
  });

  // A request that did not come through our CloudFront distribution is refused before it can spend
  // any budget. Health stays ahead of it, so a wrong secret is told apart from a dead app.
  if (config.proxy.originSecret) app.use(requireOriginSecret(config.proxy.originSecret));
  app.use(logProxyChainOnce(config.proxy.trustHops));
  app.use(requireProxyChain(config.proxy.trustHops));

  // Cross-site fetches must not spend a visitor's anonymous budget.
  app.use(rejectCrossSiteFetch);

  const { byIdentity, credentialAttempts, signupAndRecovery } = createRateLimiters();
  app.use(byIdentity);

  // Body parsing runs after the guards and the global limiters, so a throttled or cross-site client
  // never makes the server parse a body. No limiter here reads req.body (they key on bearer user id
  // or IP); the per-route auth limiters run inside the router, after the parser.
  app.use(express.json());
  app.use(rejectNulInput);
  app.use(cookieParser());

  // The auth router owns its limiters, mounted per route next to each handler.
  app.use('/api/v1/auth', createAuthRouter({ credentialAttempts, signupAndRecovery }));
  app.use('/api/v1/users', userRouter);
  app.use('/api/v1/artists', artistRouter);
  app.use('/api/v1/venues', venueRouter);
  app.use('/api/v1/events', eventRouter);
  app.use('/api/v1/genres', genreRouter);
  app.use('/api/v1/search', searchRouter);
  app.use('/api/v1/recommendations', recommendationRouter);
  app.use('/api/v1/submissions', submissionRouter);
  app.use('/api/v1/notifications', notificationRouter);
  app.use('/api/v1/admin/events', adminEventRouter);
  app.use('/api/v1/admin/artists', adminArtistRouter);
  app.use('/api/v1/admin/venues', adminVenueRouter);
  app.use('/api/v1/admin/users', adminUserRouter);
  app.use('/api/v1/admin/submissions', submissionReviewRouter);
  app.use('/api/v1/admin/promoter-applications', promoterApplicationReviewRouter);
  app.use('/api/v1/admin/dedup', dedupRouter);
  app.use('/api/v1/admin/reports', reportReviewRouter);
  // Mounted after the more specific /admin/* prefixes above so Express's registration-order matching
  // doesn't let this broader /admin prefix shadow them.
  app.use('/api/v1/admin', syncRouter);

  // Unmatched routes get the JSON error envelope, not Express's HTML 404.
  app.use(notFoundHandler);

  // Must be registered last: Express only treats a 4-arg middleware as
  // an error handler.
  app.use(errorHandler);

  return app;
}
