import { Router } from 'express';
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
} from './auth.validation';

const router = Router();

// requireSameOrigin guards the cookie-bearing and credential-exchange routes.
// Any new credential-exchange endpoint must also be added to NO_REFRESH_PATHS
// in apps/web/src/services/api.ts.
router.post('/register', requireSameOrigin, validate(registerSchema), controller.register);
router.post('/login', requireSameOrigin, validate(loginSchema), controller.login);
router.post('/refresh', requireSameOrigin, controller.refresh);
router.post('/logout', requireSameOrigin, requireAuth, controller.logout);
router.post('/google', requireSameOrigin, validate(googleSchema), controller.google);
router.post('/forgot-password', validate(forgotPasswordSchema), controller.forgotPassword);
router.post('/reset-password', validate(resetPasswordSchema), controller.resetPassword);

export { router as authRouter };
