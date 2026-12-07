import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { AuthResponse, AuthUser, GoogleAuthResponse, User } from '@the-drop/types';
import {
  api,
  fetchFreshAccessToken,
  fetchProfileWith,
  logoutRequest,
  onSessionEnded,
} from '../services/api';
import {
  beginSession,
  endLocalSession,
  getAccessToken,
  getSessionEpoch,
  getSessionUserId,
} from '../services/token-store';
import { AuthContext, type AuthContextValue } from './auth-context';

function toAuthUser(profile: User): AuthUser {
  return {
    id: profile.id,
    email: profile.email,
    displayName: profile.displayName,
    role: profile.role,
    avatarUrl: profile.avatarUrl,
  };
}

const AUTH_CHANNEL = 'the-drop-auth';

interface AuthMessage {
  type: 'login' | 'logout';
  userId: string;
  from: string;
}

function parseAuthMessage(data: unknown): AuthMessage | null {
  if (typeof data !== 'object' || data === null) return null;
  const { type, userId, from } = data as Record<string, unknown>;
  if ((type !== 'login' && type !== 'logout') || typeof userId !== 'string') return null;
  if (typeof from !== 'string') return null;
  return { type, userId, from };
}

// The id of the user whose logout the server hasn't confirmed. It outlives the tab, so a reload
// finishes the sign-out instead of restoring the session from the still-valid cookie. Not a
// secret. localStorage may be unavailable or full: every access is best-effort.
const SIGNOUT_MARKER = 'the-drop:signout-pending';

function readMarker(): string | null {
  try {
    return localStorage.getItem(SIGNOUT_MARKER);
  } catch {
    return null;
  }
}

function writeMarker(userId: string): void {
  try {
    localStorage.setItem(SIGNOUT_MARKER, userId);
  } catch {
    // The banner still covers a failed confirmation in this tab.
  }
}

function clearMarker(): void {
  try {
    localStorage.removeItem(SIGNOUT_MARKER);
  } catch {
    // Nothing was written that could need clearing.
  }
}

/** Whether another tab cleared or replaced the marker since now, meaning the sign-out was
 * overtaken (a new login) and must not be sent. Never true if the marker couldn't be stored. */
function markerGuard(userId: string): () => boolean {
  const tracked = readMarker() === userId;
  return () => tracked && readMarker() !== userId;
}

interface SignOut {
  userId: string;
  phase: 'pending' | 'failed';
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const queryClient = useQueryClient();
  const [user, setUser] = useState<AuthUser | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [signOut, setSignOutState] = useState<SignOut | null>(null);
  // Mirrors `signOut` so Retry reads the latest value.
  const signOutRef = useRef<SignOut | null>(null);
  const channelRef = useRef<BroadcastChannel | null>(null);
  const startupRef = useRef<Promise<void> | null>(null);
  const [senderId] = useState(() => Math.random().toString(36).slice(2));

  const setSignOut = useCallback((next: SignOut | null) => {
    signOutRef.current = next;
    setSignOutState(next);
  }, []);

  const broadcast = useCallback(
    (message: Omit<AuthMessage, 'from'>) => {
      channelRef.current?.postMessage({ ...message, from: senderId });
    },
    [senderId],
  );

  // Drops everything cached for the previous session: cancels in-flight queries so a late
  // response can't land in the cache, then empties the query and mutation caches. The cancel
  // calls run synchronously before the clear; the returned promise only waits for them to settle.
  // `clear()` doesn't notify mounted observers, so the routed page tree is also remounted when
  // the signed-in user changes (see PageLayout).
  const resetCache = useCallback(() => {
    const cancelled = queryClient.cancelQueries();
    queryClient.getMutationCache().clear();
    queryClient.clear();
    return cancelled;
  }, [queryClient]);

  // Every path that ends a session goes through here, so the per-user cache is always dropped
  // before the user is cleared.
  const endSession = useCallback(
    (notifyOtherTabs: boolean) => {
      const userId = getSessionUserId();
      endLocalSession();
      void resetCache();
      setUser(null);
      if (notifyOtherTabs && userId !== null) broadcast({ type: 'logout', userId });
    },
    [resetCache, broadcast],
  );

  // Every path that sets a signed-in user goes through here. The token and its owner are stored
  // first, so anything that refetches after the reset uses the new credentials. A sign-in as a
  // different account while another is shown resets the cache; a refresh that would silently
  // change identity is stopped earlier, by the owner check in replaceAccessToken.
  const establish = useCallback(
    async (accessToken: string, next: AuthUser, notifyOtherTabs: boolean) => {
      const previous = getSessionUserId();
      beginSession(accessToken, next.id);
      const epoch = getSessionEpoch();
      clearMarker();
      setSignOut(null);
      if (previous !== null && previous !== next.id) {
        await resetCache();
        // Something ended or replaced this session while the cache was being cancelled.
        if (getSessionEpoch() !== epoch) return;
      }
      setUser(next);
      if (previous === null) {
        // Cached public responses carry anonymous viewer fields (userState null, isFollowed
        // false); refetch what's on screen with the new token.
        void queryClient.invalidateQueries();
      }
      if (notifyOtherTabs) broadcast({ type: 'login', userId: next.id });
    },
    [resetCache, queryClient, broadcast, setSignOut],
  );

  const login = useCallback(
    async (email: string, password: string) => {
      const result = await api.post<AuthResponse['data']>('/auth/login', { email, password });
      await establish(result.accessToken, result.user, true);
    },
    [establish],
  );

  const register = useCallback(
    async (email: string, password: string, displayName: string) => {
      const result = await api.post<AuthResponse['data']>('/auth/register', {
        email,
        password,
        displayName,
      });
      await establish(result.accessToken, result.user, true);
    },
    [establish],
  );

  const loginWithGoogle = useCallback(
    async (idToken: string) => {
      const result = await api.post<GoogleAuthResponse['data']>('/auth/google', { idToken });
      await establish(result.accessToken, result.user, true);
      return { isNewUser: result.isNewUser };
    },
    [establish],
  );

  const updateUser = useCallback((profile: User) => {
    if (getSessionUserId() !== profile.id) return;
    setUser(toAuthUser(profile));
  }, []);

  // Tells the server to end `userId`'s session and shows the outcome. Runs after the local end,
  // so the epoch captured here is the signed-out one; anything that changes it (a login in this
  // or another tab) makes the outcome stale and nothing is shown.
  const confirmLogout = useCallback(
    async (userId: string, bearer: string | null) => {
      const epoch = getSessionEpoch();
      const outcome = await logoutRequest({
        bearer,
        userId,
        epoch,
        isSuperseded: markerGuard(userId),
      });
      if (getSessionEpoch() !== epoch) return;
      if (outcome === 'confirmed') {
        clearMarker();
        setSignOut(null);
      } else if (outcome === 'superseded') {
        // Only the marker moved (another tab confirmed or signed in): nothing is left to wait for.
        // Whoever changed the marker owns it, so it stays as it is.
        setSignOut(null);
      } else {
        setSignOut({ userId, phase: 'failed' });
      }
    },
    [setSignOut],
  );

  const logout = useCallback(async () => {
    const userId = getSessionUserId();
    const bearer = getAccessToken();
    if (userId === null || bearer === null) return;
    // The marker first: if the tab is closed before the server answers, the next load finishes
    // the sign-out instead of restoring the session.
    writeMarker(userId);
    endSession(true);
    setSignOut({ userId, phase: 'pending' });
    void confirmLogout(userId, bearer);
  }, [endSession, confirmLogout, setSignOut]);

  const retryLogout = useCallback(async () => {
    const current = signOutRef.current;
    if (current?.phase !== 'failed') return;
    setSignOut({ userId: current.userId, phase: 'pending' });
    // No bearer is held any more: the logout starts with a refresh.
    await confirmLogout(current.userId, null);
  }, [confirmLogout, setSignOut]);

  // Any failure leaves the tab anonymous: no cookie, a dead session and a network error all look
  // the same to a visitor, and none of them is a reason to tell other tabs anything.
  const restoreSession = useCallback(async () => {
    const epoch = getSessionEpoch();
    try {
      const accessToken = await fetchFreshAccessToken(epoch);
      const profile = await fetchProfileWith(accessToken);
      // A login or logout landed while this was in flight: the newer state wins.
      if (getSessionEpoch() !== epoch) return;
      // A logout began in another tab after this restore did: its refresh may have rotated the
      // cookie, but the sign-out wins, and establishing would also erase the marker.
      if (readMarker() !== null) return;
      await establish(accessToken, toAuthUser(profile), false);
    } catch {
      // Stays anonymous.
    }
  }, [establish]);

  const start = useCallback(async () => {
    const pendingUser = readMarker();
    if (pendingUser !== null) {
      // A logout was never confirmed: finish it rather than restore, and don't make the page wait.
      setSignOut({ userId: pendingUser, phase: 'pending' });
      setIsLoading(false);
      await confirmLogout(pendingUser, null);
      return;
    }
    await restoreSession();
    setIsLoading(false);
  }, [confirmLogout, restoreSession, setSignOut]);

  // Refresh failure inside the axios interceptor (any request, not just the mount restore).
  useEffect(() => onSessionEnded((reason) => endSession(reason === 'definitive')), [endSession]);

  // Other tabs share the refresh cookie, so their logout/login changes this tab's session too.
  useEffect(() => {
    if (typeof BroadcastChannel === 'undefined') return;
    const channel = new BroadcastChannel(AUTH_CHANNEL);
    channelRef.current = channel;
    channel.onmessage = (event: MessageEvent<unknown>) => {
      const message = parseAuthMessage(event.data);
      if (!message || message.from === senderId) return;
      const owner = getSessionUserId();
      if (message.type === 'logout') {
        if (owner !== null && owner === message.userId) endSession(false);
        // A signed-out tab with no sign-out of its own may have a restore in flight that read the
        // cookie before this logout: moving the epoch drops it.
        else if (owner === null && signOutRef.current === null) endLocalSession();
      } else if (owner === null) {
        // Signed out here, signed in there: this tab doesn't adopt it. Moving the epoch drops any
        // restore or logout confirmation still in flight, which the new login has overtaken.
        endLocalSession();
        setSignOut(null);
      } else if (owner !== message.userId) {
        endSession(false);
      }
    };
    return () => {
      channel.close();
      channelRef.current = null;
    };
  }, [endSession, senderId, setSignOut]);

  // Once per provider, so React StrictMode's double mount doesn't start the startup twice.
  useEffect(() => {
    startupRef.current ??= start();
  }, [start]);

  const value = useMemo<AuthContextValue>(
    () => ({
      user,
      isAuthenticated: user !== null,
      isLoading,
      canSignIn: !isLoading && user === null && signOut?.phase !== 'pending',
      login,
      register,
      logout,
      loginWithGoogle,
      updateUser,
      logoutPending: signOut?.phase === 'pending',
      logoutFailed: signOut?.phase === 'failed',
      retryLogout,
    }),
    [user, isLoading, signOut, login, register, logout, loginWithGoogle, updateUser, retryLogout],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}
