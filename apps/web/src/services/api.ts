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
} from '@the-drop/types';
import { clearTokens, getTokens, setTokens } from './token-store';

const CSRF_HEADER = 'X-CSRF-Token';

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

// Separate instance for the raw refresh call: must NOT carry the response
// interceptor below, or a failed refresh (e.g. expired/missing cookie)
// would recursively try to refresh itself. Exported so tests can attach
// their own mock adapter to it.
export const refreshClient = axios.create({
  baseURL: '/api/v1',
  withCredentials: true,
});

apiClient.interceptors.request.use((config) => {
  const { accessToken } = getTokens();
  if (accessToken) {
    config.headers.set('Authorization', `Bearer ${accessToken}`);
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

async function postRefresh(): Promise<void> {
  const response = await refreshClient.post<RefreshResponse>('/auth/refresh', undefined, {
    headers: { [CSRF_HEADER]: CSRF_HEADER_VALUE },
  });
  setTokens({ accessToken: response.data.data.accessToken });
}

function isRotatedRecently(error: unknown): boolean {
  if (!axios.isAxiosError(error) || error.response?.status !== 401) return false;
  const body: unknown = error.response.data;
  if (!isApiErrorBody(body)) return false;
  const details = body.error.details;
  return (
    typeof details === 'object' &&
    details !== null &&
    (details as { reason?: unknown }).reason === 'ROTATED_RECENTLY'
  );
}

// One retry, no loop. The 401 means another tab or request rotated the same cookie moments ago;
// the browser's cookie jar now holds the new token, so the second send carries it.
async function refreshWithGraceRetry(): Promise<void> {
  try {
    await postRefresh();
  } catch (error) {
    if (!isRotatedRecently(error)) throw error;
    await postRefresh();
  }
}

// Web Locks serialize refreshes across tabs: each tab then sends the cookie the previous one
// received. Without the API (older browsers, jsdom) the grace retry above covers the overlap.
async function withRefreshLock<T>(task: () => Promise<T>): Promise<T> {
  const locks = typeof navigator === 'undefined' ? undefined : navigator.locks;
  return locks ? await locks.request(REFRESH_LOCK_NAME, task) : task();
}

let pendingRefresh: Promise<void> | null = null;

/**
 * Calls POST /auth/refresh directly (bypassing apiClient's interceptors) and updates the
 * in-memory token store on success. It owns the shared in-flight promise, so the interceptor's
 * 401 flow and the auth store's mount refresh (including React StrictMode's double mount) send
 * one request between them.
 */
export function refreshAccessToken(): Promise<void> {
  if (!pendingRefresh) {
    pendingRefresh = withRefreshLock(refreshWithGraceRetry).finally(() => {
      pendingRefresh = null;
    });
  }
  return pendingRefresh;
}

function redirectToLogin(): void {
  clearTokens();
  if (typeof window !== 'undefined' && window.location.pathname !== '/login') {
    window.location.assign('/login');
  }
}

type RetryableRequestConfig = InternalAxiosRequestConfig & { _retried?: boolean };

// Credential-exchange endpoints: a 401 here means bad credentials, not an
// expired access token, so refreshing would only mask the real error.
// /auth/logout is deliberately absent: it needs a valid access token, and
// refreshing first lets an expired token still revoke the refresh token.
const NO_REFRESH_PATHS: ReadonlySet<string> = new Set([
  '/auth/login',
  '/auth/register',
  '/auth/google',
  '/auth/forgot-password',
  '/auth/reset-password',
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
    const originalRequest = error.config as RetryableRequestConfig | undefined;

    if (
      error.response?.status !== 401 ||
      !originalRequest ||
      originalRequest._retried ||
      skipsRefresh(originalRequest.url)
    ) {
      return Promise.reject(error);
    }
    originalRequest._retried = true;

    try {
      await refreshAccessToken();
    } catch (refreshError) {
      redirectToLogin();
      return Promise.reject(refreshError);
    }

    const { accessToken } = getTokens();
    if (accessToken) {
      originalRequest.headers.set('Authorization', `Bearer ${accessToken}`);
    }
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
