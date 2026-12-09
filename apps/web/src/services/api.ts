import axios, {
  type AxiosError,
  type AxiosRequestConfig,
  type InternalAxiosRequestConfig,
} from 'axios';
import type {
  ApiError,
  ApiResponse,
  ConflictReason,
  CursorResponse,
  RefreshResponse,
  User,
} from '@the-drop/types';
import {
  decodeSub,
  endLocalSession,
  getAccessToken,
  getSessionEpoch,
  replaceAccessToken,
} from './token-store';

const CSRF_HEADER = 'X-CSRF-Token';

/** Bounds every request on `sessionClient`, so a hung refresh or logout ends as a failure. */
export const AUTH_REQUEST_TIMEOUT_MS = 10_000;

/** Thrown by the `api.*` helpers when the server responds with the
 * `{ error: { code, message, details } }` envelope. */
export class ApiRequestError extends Error {
  readonly code: string;
  readonly details?: unknown;
  readonly status?: number;

  constructor(body: ApiError, status?: number) {
    super(body.error.message);
    this.name = 'ApiRequestError';
    this.code = body.error.code;
    this.details = body.error.details;
    this.status = status;
  }
}

/** The server's "another change is in progress; retry" 409 (a deadlock): no details, and a message that
 * says to retry. Other detail-less 409s (e.g. "already following") are not retryable. */
export function isRetryableConflict(error: unknown): boolean {
  return (
    error instanceof ApiRequestError &&
    error.status === 409 &&
    (error.details === undefined || error.details === null) &&
    /retry/i.test(error.message)
  );
}

/** The object `details` of a 409, or undefined for any other error. */
export function conflictDetails(error: unknown): Record<string, unknown> | undefined {
  if (!(error instanceof ApiRequestError) || error.status !== 409) return undefined;
  const details = error.details;
  return typeof details === 'object' && details !== null && !Array.isArray(details)
    ? (details as Record<string, unknown>)
    : undefined;
}

// Typed against ConflictReason so a rename there breaks this build (a runtime import from the
// CommonJS types package would break vite build).
const STALE_REASON: ConflictReason = 'STALE';

/** 409 whose details.reason is 'STALE': the row changed since it was loaded. */
export function isStaleConflict(error: unknown): boolean {
  return conflictDetails(error)?.reason === STALE_REASON;
}

function isApiErrorBody(data: unknown): data is ApiError {
  return typeof data === 'object' && data !== null && 'error' in data;
}

/** Rebuilds the envelope error the api.* helpers throw, for callers that use apiClient directly (204s). */
export function toApiRequestError(error: unknown): unknown {
  if (axios.isAxiosError(error) && isApiErrorBody(error.response?.data)) {
    return new ApiRequestError(error.response!.data as ApiError, error.response!.status);
  }
  return error;
}

export const apiClient = axios.create({
  baseURL: '/api/v1',
  withCredentials: true,
});

// Carries /auth/refresh, /auth/logout and the restore's /users/me. It has no interceptors: a
// failed refresh must not try to refresh itself, and nothing sent here may take the refresh lock
// (see withRefreshLock). Its callers put the token they hold in an explicit Authorization header,
// so a token that isn't the session's never enters the token store. Exported so tests can attach
// their own mock adapter to it.
export const sessionClient = axios.create({
  baseURL: '/api/v1',
  withCredentials: true,
  timeout: AUTH_REQUEST_TIMEOUT_MS,
});

type AuthRequestConfig = InternalAxiosRequestConfig & {
  _retried?: boolean;
  /** Session epoch when the store's bearer was attached; absent if the request went out anonymous. */
  _authEpoch?: number;
};

apiClient.interceptors.request.use((config: AuthRequestConfig) => {
  config.headers.delete('Authorization');
  const accessToken = getAccessToken();
  if (accessToken) {
    config.headers.set('Authorization', `Bearer ${accessToken}`);
    config._authEpoch = getSessionEpoch();
  } else {
    delete config._authEpoch;
  }
  return config;
});

/**
 * Not a secret: the server only checks that the header is present. A cross-site page can't add
 * a custom header without a CORS preflight, which the API refuses. Sent on every refresh and
 * logout, whatever is in memory, so a reload doesn't lose it.
 */
const CSRF_HEADER_VALUE = '1';

const REFRESH_LOCK_NAME = 'the-drop:refresh';

/** A flow whose session ended (logout) or was replaced (another login) while it was in flight.
 * Its result is discarded; callers must not treat it as a sign-out of the newer session. */
export class StaleSessionError extends Error {
  constructor() {
    super('Session changed during token refresh');
    this.name = 'StaleSessionError';
  }
}

function assertCurrent(epoch: number): void {
  if (getSessionEpoch() !== epoch) throw new StaleSessionError();
}

function errorMessage(error: unknown): string | undefined {
  const body: unknown = axios.isAxiosError(error) ? error.response?.data : undefined;
  return isApiErrorBody(body) ? body.error.message : undefined;
}

function isRotatedRecently(error: AxiosError): boolean {
  const body: unknown = error.response?.data;
  if (!isApiErrorBody(body)) return false;
  const details = body.error.details;
  return (
    typeof details === 'object' &&
    details !== null &&
    (details as { reason?: unknown }).reason === 'ROTATED_RECENTLY'
  );
}

export type RefreshFailureClass = 'stale' | 'grace' | 'definitive' | 'transient';

/**
 * What a failed refresh means. `stale`: the session changed meanwhile. `grace`: another tab or
 * request rotated the same cookie moments ago (ROTATED_RECENTLY). `definitive`: any other 401,
 * so no session is left behind the cookie. `transient`: anything else (no response, timeout,
 * 403, 429, 5xx...), which says nothing about the session. Deliberately not keyed on the message
 * text, so a new 401 message from the server still ends the session.
 */
export function classifyRefreshFailure(error: unknown): RefreshFailureClass {
  if (error instanceof StaleSessionError) return 'stale';
  if (!axios.isAxiosError(error) || error.response?.status !== 401) return 'transient';
  return isRotatedRecently(error) ? 'grace' : 'definitive';
}

async function postRefresh(): Promise<string> {
  const response = await sessionClient.post<RefreshResponse>('/auth/refresh', undefined, {
    headers: { [CSRF_HEADER]: CSRF_HEADER_VALUE },
  });
  return response.data.data.accessToken;
}

// One retry, no loop. A ROTATED_RECENTLY 401 means another tab or request rotated the same cookie
// moments ago; the browser's cookie jar now holds the new token, so the second send carries it.
// Returns the token without storing it. The one outer try covers every tail, the retry included:
// a refresh whose session changed meanwhile is stale whether it succeeded or failed.
async function refreshWithGraceRetry(epoch: number): Promise<string> {
  try {
    // Queued behind another tab's refresh for a while: the session may have ended meanwhile.
    assertCurrent(epoch);
    let accessToken: string;
    try {
      accessToken = await postRefresh();
    } catch (error) {
      if (classifyRefreshFailure(error) !== 'grace') throw error;
      assertCurrent(epoch);
      accessToken = await postRefresh();
    }
    assertCurrent(epoch);
    return accessToken;
  } catch (error) {
    assertCurrent(epoch);
    throw error;
  }
}

// Web Locks serialize refreshes across tabs: each tab then sends the cookie the previous one
// received. Without the API (older browsers, jsdom) the grace retry above covers the overlap.
//
// The lock is not re-entrant. Inside `task`, never call withRefreshLock, fetchFreshAccessToken or
// apiClient (whose 401 handler refreshes under this lock): the task would wait on itself forever.
// Use sessionClient and refreshWithGraceRetry, which take no lock.
async function withRefreshLock<T>(task: () => Promise<T>): Promise<T> {
  const locks = typeof navigator === 'undefined' ? undefined : navigator.locks;
  return locks ? await locks.request(REFRESH_LOCK_NAME, task) : task();
}

let pendingRefresh: { promise: Promise<string>; epoch: number } | null = null;

/**
 * Gets a fresh access token from POST /auth/refresh (bypassing apiClient's interceptors) and
 * returns it without storing it: the caller decides whether it belongs to a session. It owns the
 * shared in-flight promise, so callers in one epoch (the interceptor's 401 flow, React
 * StrictMode's double mount) send one request between them. Rejects with StaleSessionError if
 * the session changed after `epoch` was captured.
 */
export function fetchFreshAccessToken(epoch: number): Promise<string> {
  // A refresh started under an older session is never shared: its result will be discarded, so
  // a request made after a logout/login needs its own.
  if (pendingRefresh?.epoch !== epoch) {
    const promise: Promise<string> = withRefreshLock(() => refreshWithGraceRetry(epoch)).finally(
      () => {
        if (pendingRefresh?.promise === promise) pendingRefresh = null;
      },
    );
    pendingRefresh = { promise, epoch };
  }
  return pendingRefresh.promise;
}

/** GET /users/me with a token this module's caller holds but the store doesn't (the mount restore). */
export async function fetchProfileWith(accessToken: string): Promise<User> {
  const response = await sessionClient.get<ApiResponse<User>>('/users/me', {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  return response.data.data;
}

export type LogoutOutcome = 'confirmed' | 'unconfirmed' | 'superseded';

// A refresh 401 with one of these messages means no live session is left behind the cookie.
// Anything else (Missing CSRF token, a message the client has never seen) may mean the cookie is
// still good, so it doesn't count as a confirmed logout. The server must keep these strings.
const SESSION_GONE_MESSAGES: ReadonlySet<string> = new Set([
  'Session ended',
  'Invalid refresh token',
  'Refresh token expired',
  'Missing refresh token',
]);

/** Status of POST /auth/logout sent with `accessToken`, or null if there was no response. */
async function postLogout(accessToken: string): Promise<number | null> {
  try {
    const response = await sessionClient.post('/auth/logout', undefined, {
      headers: { Authorization: `Bearer ${accessToken}`, [CSRF_HEADER]: CSRF_HEADER_VALUE },
    });
    return response.status;
  } catch (error) {
    return axios.isAxiosError(error) && error.response ? error.response.status : null;
  }
}

// The server answers a logout with exactly 204. Any other 2xx (an HTML fallback page, say) came
// from something in between, so it says nothing about the session.
const isLogoutConfirmed = (status: number | null): boolean => status === 204;

/**
 * Asks the server to end the session of `userId`, after the tab has already ended it locally.
 * Never rejects and never writes the token store: the bearer captured at sign-out and any token
 * refreshed here stay local, so a signed-out tab can't be handed a token. Runs on sessionClient
 * under the refresh lock, after any in-flight refresh has settled, so the server sees the current
 * cookie rather than one a refresh is rotating.
 *
 * `bearer` is null for a Retry or a confirmation after reload, which starts with a refresh.
 * `epoch` is the epoch after the local end; `isSuperseded` covers newer state held outside the
 * token store (the sign-out marker). Either one changing yields 'superseded'.
 */
export async function logoutRequest(params: {
  bearer: string | null;
  userId: string;
  epoch: number;
  isSuperseded: () => boolean;
}): Promise<LogoutOutcome> {
  const { bearer, userId, epoch, isSuperseded } = params;
  const superseded = () => getSessionEpoch() !== epoch || isSuperseded();

  try {
    await pendingRefresh?.promise.catch(() => undefined);
    return await withRefreshLock(async (): Promise<LogoutOutcome> => {
      if (superseded()) return 'superseded';

      if (bearer !== null) {
        const status = await postLogout(bearer);
        if (superseded()) return 'superseded';
        if (isLogoutConfirmed(status)) return 'confirmed';
        // Anything but a 401 (an expired access token) says nothing about the cookie's session.
        if (status !== 401) return 'unconfirmed';
      }

      let accessToken: string;
      try {
        accessToken = await refreshWithGraceRetry(epoch);
      } catch (error) {
        switch (classifyRefreshFailure(error)) {
          case 'stale':
            return 'superseded';
          case 'definitive':
            return SESSION_GONE_MESSAGES.has(errorMessage(error) ?? '')
              ? 'confirmed'
              : 'unconfirmed';
          default:
            return 'unconfirmed';
        }
      }
      if (superseded()) return 'superseded';

      const sub = decodeSub(accessToken);
      if (sub === null) return 'unconfirmed';
      // The cookie belongs to someone else: this account's session isn't reachable from here, and
      // revoking theirs would sign them out.
      if (sub !== userId) return 'confirmed';

      const status = await postLogout(accessToken);
      if (superseded()) return 'superseded';
      return isLogoutConfirmed(status) ? 'confirmed' : 'unconfirmed';
    });
  } catch {
    return 'unconfirmed';
  }
}

/** 'definitive': the refresh failed, so the session is gone. 'mismatch': it returned another account. */
export type SessionEndReason = 'definitive' | 'mismatch';

let sessionEndedHandler: ((reason: SessionEndReason) => void) | null = null;

/**
 * Registers the callback run when the interceptor below ends the session (it has no React access).
 * The auth provider uses it to drop the user and the per-user query cache. Returns an unregister
 * function.
 */
export function onSessionEnded(handler: (reason: SessionEndReason) => void): () => void {
  sessionEndedHandler = handler;
  return () => {
    if (sessionEndedHandler === handler) sessionEndedHandler = null;
  };
}

function endSession(reason: SessionEndReason): void {
  if (sessionEndedHandler) sessionEndedHandler(reason);
  else endLocalSession();
  if (
    reason === 'definitive' &&
    typeof window !== 'undefined' &&
    window.location.pathname !== '/login'
  ) {
    window.location.assign('/login');
  }
}

// Credential-exchange endpoints: a 401 here means bad credentials, not an
// expired access token, so refreshing would only mask the real error.
// /auth/logout and /auth/refresh run on sessionClient; they are listed as a backstop.
const NO_REFRESH_PATHS: ReadonlySet<string> = new Set([
  '/auth/login',
  '/auth/register',
  '/auth/google',
  '/auth/forgot-password',
  '/auth/reset-password',
  '/auth/device-enrolment',
  '/auth/logout',
  '/auth/refresh',
]);

// error.config.url is the string passed to the call (baseURL not prepended),
// possibly with a query string or fragment. Strip those, then compare exactly.
function skipsRefresh(url: string | undefined): boolean {
  if (!url) return false;
  const path = url.split(/[?#]/, 1)[0] ?? '';
  return NO_REFRESH_PATHS.has(path);
}

apiClient.interceptors.response.use(
  (response) => response,
  async (error: AxiosError) => {
    const originalRequest = error.config as AuthRequestConfig | undefined;

    // A request sent without the store's bearer has no session to refresh: its 401 means "log in".
    if (
      error.response?.status !== 401 ||
      !originalRequest ||
      originalRequest._retried ||
      originalRequest._authEpoch === undefined ||
      skipsRefresh(originalRequest.url)
    ) {
      return Promise.reject(error);
    }
    const epoch = originalRequest._authEpoch;
    // The session it was sent under has ended or been replaced: its 401 is not the current one's.
    if (epoch !== getSessionEpoch()) return Promise.reject(new StaleSessionError());
    originalRequest._retried = true;

    try {
      const accessToken = await fetchFreshAccessToken(epoch);
      const commit = replaceAccessToken(epoch, accessToken);
      if (commit === 'mismatch') endSession('mismatch');
      if (commit !== 'ok') return Promise.reject(new StaleSessionError());
    } catch (refreshError) {
      // A stale refresh says nothing about the current session: don't sign it out. The epoch check
      // also keeps concurrent requests that shared this failure from each ending the session.
      if (refreshError instanceof StaleSessionError || getSessionEpoch() !== epoch) {
        return Promise.reject(new StaleSessionError());
      }
      endSession('definitive');
      return Promise.reject(refreshError);
    }

    // The request interceptor attaches the committed token.
    return apiClient(originalRequest);
  },
);

function unwrap<T>(request: Promise<{ data: ApiResponse<T> }>): Promise<T> {
  return request
    .then((response) => response.data.data)
    .catch((error: unknown) => {
      throw toApiRequestError(error);
    });
}

// Some endpoints (GET /events, GET /recommendations) return the cursor
// envelope `{ data: T[], cursor }` directly as the HTTP body, not
// double-wrapped in `{ data: ... }` -- unwrap one level less than `unwrap`.
function unwrapRaw<T>(request: Promise<{ data: T }>): Promise<T> {
  return request
    .then((response) => response.data)
    .catch((error: unknown) => {
      throw toApiRequestError(error);
    });
}

/** Typed request helpers that unwrap the `{ data: T }` success envelope and
 * throw `ApiRequestError` on the `{ error: {...} }` failure envelope. */
export const api = {
  get: <T>(url: string, config?: AxiosRequestConfig) =>
    unwrap<T>(apiClient.get<ApiResponse<T>>(url, config)),
  post: <T>(url: string, body?: unknown, config?: AxiosRequestConfig) =>
    unwrap<T>(apiClient.post<ApiResponse<T>>(url, body, config)),
  patch: <T>(url: string, body?: unknown, config?: AxiosRequestConfig) =>
    unwrap<T>(apiClient.patch<ApiResponse<T>>(url, body, config)),
  put: <T>(url: string, body?: unknown, config?: AxiosRequestConfig) =>
    unwrap<T>(apiClient.put<ApiResponse<T>>(url, body, config)),
  delete: <T>(url: string, config?: AxiosRequestConfig) =>
    unwrap<T>(apiClient.delete<ApiResponse<T>>(url, config)),
  /** For endpoints returning `{ data: T[], cursor }` directly (GET /events,
   * GET /recommendations) -- using `api.get` on these would silently strip
   * the cursor. */
  cursor: <T>(url: string, config?: AxiosRequestConfig) =>
    unwrapRaw<CursorResponse<T>>(apiClient.get<CursorResponse<T>>(url, config)),
};

export { CSRF_HEADER, CSRF_HEADER_VALUE };
