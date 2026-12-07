import { createContext } from 'react';
import type { AuthUser, User } from '@the-drop/types';

export interface AuthContextValue {
  user: AuthUser | null;
  isAuthenticated: boolean;
  isLoading: boolean;
  /** Whether a sign-in may start: not while the session restore runs, someone is signed in, or a
   * logout is still being confirmed. Every sign-in form (Login, Register, a Google button) must
   * guard its submit and its button on this. */
  canSignIn: boolean;
  login: (email: string, password: string) => Promise<void>;
  register: (email: string, password: string, displayName: string) => Promise<void>;
  /** Ends the session locally at once and resolves; the server is told in the background. */
  logout: () => Promise<void>;
  loginWithGoogle: (idToken: string) => Promise<{ isNewUser: boolean }>;
  /** Replaces the shown user with a saved profile, if it is the signed-in account's. */
  updateUser: (profile: User) => void;
  /** The signed-out tab is still waiting for the server to confirm the logout. */
  logoutPending: boolean;
  /** The server couldn't confirm the logout (network error, 5xx, refusal, timeout). */
  logoutFailed: boolean;
  /** Tries the unconfirmed logout again. */
  retryLogout: () => Promise<void>;
}

export const AuthContext = createContext<AuthContextValue | undefined>(undefined);
