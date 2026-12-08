import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { config } from '../../config/index';
import { runDetached } from '../../utils/detached';
import { UnauthorizedError } from '../../utils/errors';
import * as authService from './auth.service';

const REFRESH_COOKIE_NAME = 'refreshToken';

const COOKIE_OPTIONS = {
  httpOnly: true,
  secure: config.env === 'production', // false in dev for localhost
  sameSite: 'strict' as const,
  path: '/api/v1/auth',
  maxAge: config.jwt.refreshDays * 24 * 60 * 60 * 1000, // 7 days in ms
};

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
  const result = await authService.registerUser(req.body);
  res.cookie(REFRESH_COOKIE_NAME, result.refreshToken, COOKIE_OPTIONS);
  res.status(201).json({
    data: { user: result.user, accessToken: result.accessToken },
  });
});

export const login = asyncHandler(async (req, res) => {
  const result = await authService.loginUser(req.body);
  res.cookie(REFRESH_COOKIE_NAME, result.refreshToken, COOKIE_OPTIONS);
  res.status(200).json({
    data: { user: result.user, accessToken: result.accessToken },
  });
});

export const refresh = asyncHandler(async (req, res) => {
  requireCsrfHeader(req);
  const rawToken = requireRefreshCookie(req);

  const result = await authService.rotateRefreshToken(rawToken);
  res.cookie(REFRESH_COOKIE_NAME, result.refreshToken, COOKIE_OPTIONS);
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
  await authService.resetPassword(req.body.token, req.body.newPassword);
  res.status(200).json({
    data: { message: 'Password reset successfully.' },
  });
});
