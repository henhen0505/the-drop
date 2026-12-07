/**
 * Module-level in-memory session record. Deliberately NOT React state: both services/api.ts (axios
 * interceptors) and store/auth.tsx (the React context) need access to it, and having api.ts import
 * the auth context would create a circular dependency between the two modules. The access token
 * lives only in memory (this module's closure), never localStorage/sessionStorage, so it is lost
 * on page refresh, which is why the auth provider re-establishes it via a silent /auth/refresh on
 * mount.
 */

interface Session {
  accessToken: string;
  userId: string;
}

/** The token and the account it belongs to are written and cleared together, so the store never
 * holds a token it can't attribute. */
let session: Session | null = null;

/**
 * Session epoch: bumped whenever a session begins (login/register/google/restore) or ends. An
 * async flow captures it when it starts and drops its result if it has moved, so a response that
 * outlives a logout or a switch to another user can't act on the newer session.
 */
let epoch = 0;

export type TokenCommit = 'ok' | 'stale' | 'mismatch';

export function getSessionEpoch(): number {
  return epoch;
}

export function getAccessToken(): string | null {
  return session?.accessToken ?? null;
}

export function getSessionUserId(): string | null {
  return session?.userId ?? null;
}

/** Starts a session for `userId`. Invalidates every flow that captured an earlier epoch. */
export function beginSession(accessToken: string, userId: string): void {
  epoch += 1;
  session = { accessToken, userId };
}

/**
 * Stores a refreshed token for the running session. 'stale' if the session ended or was replaced
 * since `startEpoch`; 'mismatch' if the token isn't the session owner's, which includes a token
 * whose owner can't be read. Neither outcome touches the store.
 */
export function replaceAccessToken(startEpoch: number, accessToken: string): TokenCommit {
  if (session === null || startEpoch !== epoch) return 'stale';
  if (decodeSub(accessToken) !== session.userId) return 'mismatch';
  session = { accessToken, userId: session.userId };
  return 'ok';
}

export function endLocalSession(): void {
  epoch += 1;
  session = null;
}

/**
 * Reads the `sub` claim from a JWT access token without verifying it (the server verifies; this
 * is only to refuse a refreshed token that belongs to a different account than the session).
 * Returns null for anything that isn't a decodable JWT with a string `sub`.
 */
export function decodeSub(accessToken: string): string | null {
  const payload = accessToken.split('.')[1];
  if (!payload) return null;
  try {
    const base64 = payload.replace(/-/g, '+').replace(/_/g, '/');
    const json = new TextDecoder().decode(
      Uint8Array.from(atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, '=')), (c) =>
        c.charCodeAt(0),
      ),
    );
    const claims: unknown = JSON.parse(json);
    if (typeof claims === 'object' && claims !== null && 'sub' in claims) {
      const sub = (claims as { sub: unknown }).sub;
      return typeof sub === 'string' ? sub : null;
    }
    return null;
  } catch {
    return null;
  }
}
