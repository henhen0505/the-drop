import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { config } from '../../config/index';
import { runDetached } from '../../utils/detached';
import { UnauthorizedError } from '../../utils/errors';
import * as authService from './auth.service';
import * as deviceEnrolmentService from './device-enrolment.service';
import { presentedDeviceCookies, type DeviceCookieChange } from './device-cookie';
import { DEVICE_COOKIE_MAX_AGE_S } from './login-throttle';
import { formatSignInCode } from './sign-in-code';

const REFRESH_COOKIE_NAME = 'refreshToken';

// One rule for every cookie this controller sets, so the refresh cookie and the device cookie can't
// disagree about Secure. False outside production, for localhost.
const COOKIE_SECURE = config.env === 'production';

const COOKIE_OPTIONS = {
  httpOnly: true,
  secure: COOKIE_SECURE,
  sameSite: 'strict' as const,
  path: '/api/v1/auth',
  maxAge: config.jwt.refreshDays * 24 * 60 * 60 * 1000, // 7 days in ms
};

// Same path as the refresh cookie, so /refresh sees it and can re-sign it. Express takes maxAge in ms.
const DEVICE_COOKIE_OPTIONS = {
  httpOnly: true,
  secure: COOKIE_SECURE,
  sameSite: 'strict' as const,
  path: '/api/v1/auth',
  maxAge: DEVICE_COOKIE_MAX_AGE_S * 1000,
};

/** Applies the service's device-cookie decision: expire the listed names, then set the new one. */
function applyDeviceCookies(res: Response, change: DeviceCookieChange): void {
  for (const name of change.expire) {
    res.clearCookie(name, { ...DEVICE_COOKIE_OPTIONS, maxAge: 0 });
  }
  if (change.set) {
    res.cookie(change.set.name, change.set.value, DEVICE_COOKIE_OPTIONS);
  }
}

type AsyncHandler = (req: Request, res: Response, next: NextFunction) => Promise<void>;

/** Wraps an async handler so rejected promises reach the error middleware. */
function asyncHandler(fn: AsyncHandler): RequestHandler {
  return (req, res, next) => {
    fn(req, res, next).catch(next);
  };
}

function requireCsrfHeader(req: Request): void {
  const header = req.headers['x-csrf-token'];
  if (!header || (Array.isArray(header) && header.length === 0)) {
    throw new UnauthorizedError('Missing CSRF token');
  }
}

function requireRefreshCookie(req: Request): string {
  const token = req.cookies?.[REFRESH_COOKIE_NAME];
  if (typeof token !== 'string' || token.length === 0) {
    throw new UnauthorizedError('Missing refresh token');
  }
  return token;
}

export const register = asyncHandler(async (req, res) => {
  const result = await authService.registerUser(req.body, presentedDeviceCookies(req.cookies));
  res.cookie(REFRESH_COOKIE_NAME, result.refreshToken, COOKIE_OPTIONS);
  applyDeviceCookies(res, result.device);
  res.status(201).json({
    data: { user: result.user, accessToken: result.accessToken },
  });
});

export const login = asyncHandler(async (req, res) => {
  const result = await authService.loginUser(req.body, presentedDeviceCookies(req.cookies));
  res.cookie(REFRESH_COOKIE_NAME, result.refreshToken, COOKIE_OPTIONS);
  applyDeviceCookies(res, result.device);
  res.status(200).json({
    data: { user: result.user, accessToken: result.accessToken },
  });
});

export const refresh = asyncHandler(async (req, res) => {
  requireCsrfHeader(req);
  const rawToken = requireRefreshCookie(req);

  const result = await authService.rotateRefreshToken(
    rawToken,
    presentedDeviceCookies(req.cookies),
  );
  res.cookie(REFRESH_COOKIE_NAME, result.refreshToken, COOKIE_OPTIONS);
  applyDeviceCookies(res, result.device);
  res.status(200).json({
    data: { accessToken: result.accessToken },
  });
});

export const logout = asyncHandler(async (req, res) => {
  requireCsrfHeader(req);
  const rawToken = requireRefreshCookie(req);

  if (!req.user) {
    throw new UnauthorizedError();
  }

  const outcome = await authService.logoutSession(rawToken, req.user.id);

  // A cookie that belongs to someone else isn't this browser's to clear.
  if (outcome !== 'foreign') {
    res.clearCookie(REFRESH_COOKIE_NAME, { ...COOKIE_OPTIONS, maxAge: 0 });
  }
  res.status(204).send();
});

export const google = asyncHandler(async (req, res) => {
  const result = await authService.loginOrRegisterWithGoogle(req.body.idToken);
  res.cookie(REFRESH_COOKIE_NAME, result.refreshToken, COOKIE_OPTIONS);
  res.status(200).json({
    data: {
      user: result.user,
      accessToken: result.accessToken,
      isNewUser: result.isNewUser,
    },
  });
});

export const forgotPassword = asyncHandler(async (req, res) => {
  const email: string = req.body.email; // already emailSchema-parsed by validate
  res.status(200).json({
    data: { message: 'If the email exists, a reset link was sent.' },
  });
  // N5: the lookup and insert (and, later, the email) run after the response, so the response is
  // the same, in content and timing, for every address.
  runDetached('password_reset_request', () => authService.requestPasswordReset(email));
});

export const resetPassword = asyncHandler(async (req, res) => {
  const { device } = await authService.resetPassword(
    req.body.token,
    req.body.newPassword,
    presentedDeviceCookies(req.cookies),
  );
  applyDeviceCookies(res, device);
  res.status(200).json({
    data: { message: 'Password reset successfully.' },
  });
});

export const createSignInCode = asyncHandler(async (req, res) => {
  // Identity is the verified bearer's subject. The refresh cookie only proves that a session of
  // this user is still live: the service checks its family (R4.14.1).
  const cookie = req.cookies?.[REFRESH_COOKIE_NAME];
  const { code, expiresAt } = await deviceEnrolmentService.createEnrolment({
    issuedBy: 'self',
    userId: req.user!.id,
    rawRefreshToken: typeof cookie === 'string' && cookie.length > 0 ? cookie : undefined,
  });
  res.status(201).json({ data: { code: formatSignInCode(code), expiresAt } });
});

export const redeemSignInCode = asyncHandler(async (req, res) => {
  const { device } = await deviceEnrolmentService.redeemEnrolment(
    req.body.email,
    req.body.code,
    presentedDeviceCookies(req.cookies),
  );
  applyDeviceCookies(res, device);
  res.status(200).json({
    data: { message: 'Code accepted. Sign in with your password.' },
  });
});
