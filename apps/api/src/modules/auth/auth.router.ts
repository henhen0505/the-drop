import { Router } from 'express';
import type { RateLimiters } from '../../middleware/rate-limit';
import * as controller from './auth.controller';
import { validate } from '../../middleware/validate';
import { requireAuth } from '../../middleware/auth';
import { requireSameOrigin } from '../../middleware/same-origin';
import {
  registerSchema,
  loginSchema,
  googleSchema,
  forgotPasswordSchema,
  resetPasswordSchema,
  redeemSignInCodeSchema,
} from './auth.validation';

export function createAuthRouter(
  limiters: Pick<RateLimiters, 'credentialAttempts' | 'signupAndRecovery'>,
): Router {
  const { credentialAttempts, signupAndRecovery } = limiters;
  const router = Router();

  // requireSameOrigin guards every route and runs first, so a cross-site request is rejected
  // before it can spend rate-limit budget. Each limiter sits in the same route definition as its
  // handler, so any path Express resolves to the handler passes through it. validate comes after
  // the limiter, so a malformed same-origin attempt still counts.
  // Any new credential-exchange endpoint must also be added to NO_REFRESH_PATHS
  // in apps/web/src/services/api.ts. /device-enrolment is one: it trades a code for device trust.
  // A signed-in call that reads the refresh cookie (/sign-in-codes) is not credential exchange and
  // stays refreshable.
  router.post(
    '/register',
    requireSameOrigin,
    signupAndRecovery,
    validate(registerSchema),
    controller.register,
  );
  router.post(
    '/login',
    requireSameOrigin,
    credentialAttempts,
    validate(loginSchema),
    controller.login,
  );
  router.post('/refresh', requireSameOrigin, controller.refresh);
  router.post('/logout', requireSameOrigin, requireAuth, controller.logout);
  router.post(
    '/google',
    requireSameOrigin,
    credentialAttempts,
    validate(googleSchema),
    controller.google,
  );
  router.post(
    '/forgot-password',
    requireSameOrigin,
    signupAndRecovery,
    validate(forgotPasswordSchema),
    controller.forgotPassword,
  );
  router.post(
    '/reset-password',
    requireSameOrigin,
    credentialAttempts,
    validate(resetPasswordSchema),
    controller.resetPassword,
  );

  router.post('/sign-in-codes', requireSameOrigin, requireAuth, controller.createSignInCode);
  router.post(
    '/device-enrolment',
    requireSameOrigin,
    credentialAttempts,
    validate(redeemSignInCodeSchema),
    controller.redeemSignInCode,
  );

  return router;
}
