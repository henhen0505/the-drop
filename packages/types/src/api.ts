import type { AuthUser, NotificationItem } from './entities';

export interface ApiResponse<T> {
  data: T;
}

export interface CursorResponse<T> {
  data: T[];
  cursor: string | null;
}

/**
 * Mirrors the error envelope built by apps/api/src/middleware/error-handler.ts.
 * `details` is `unknown` because it can be a ZodIssue[] (validation errors),
 * a plain string (non-production internal errors), or omitted entirely.
 */
export interface ApiError {
  error: {
    code: string;
    message: string;
    details?: unknown;
  };
}

export interface AuthResponse {
  data: {
    user: AuthUser;
    accessToken: string;
  };
}

export interface GoogleAuthResponse {
  data: {
    user: AuthUser;
    accessToken: string;
    isNewUser: boolean;
  };
}

export interface RefreshResponse {
  data: {
    accessToken: string;
  };
}

/**
 * GET /notifications -- unlike the other cursor endpoints, this one adds a
 * top-level `unreadCount` alongside `data`/`cursor`
 * (apps/api/src/modules/notifications/notification.service.ts ListNotificationsResult).
 */
export interface NotificationListResponse extends CursorResponse<NotificationItem> {
  unreadCount: number;
}

/** POST /auth/sign-in-codes: a 10-minute code, in its display form (ABCDE-FGHJK), for another device. */
export interface SignInCodeResponse {
  data: {
    code: string;
    expiresAt: string;
  };
}

/** POST /admin/users/:id/device-enrolment: a 24 h link for a non-admin password account. */
export interface SignInLinkResponse {
  data: {
    link: string;
    accountEmail: string;
    expiresAt: string;
  };
}

/** POST /auth/device-enrolment: the code was accepted and a device cookie is set. No session. */
export interface SignInCodeRedeemResponse {
  data: {
    message: string;
  };
}
