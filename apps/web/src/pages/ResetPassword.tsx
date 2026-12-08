import { useEffect, useState, type FormEvent } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { useAuth } from '../hooks/useAuth';
import { api, ApiRequestError } from '../services/api';
import styles from './AuthForm.module.css';

// Must match apps/api/src/modules/auth/auth.validation.ts resetPasswordSchema.
const PASSWORD_MIN_LENGTH = 8;
const PASSWORD_MAX_LENGTH = 72;

export default function ResetPassword() {
  const { isAuthenticated, isLoading, logout } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();

  // The token is in the fragment, which never reaches a server or a Referer. Read once and kept
  // only here: the effect below removes it from the URL.
  const [token] = useState(() => new URLSearchParams(location.hash.slice(1)).get('token') || null);
  const [newPassword, setNewPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  // The token is spent or dead: the form goes away.
  const [linkInvalid, setLinkInvalid] = useState(false);

  useEffect(() => {
    if (location.search || location.hash) navigate('/reset-password', { replace: true });
  }, [location.search, location.hash, navigate]);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    // While the session restore runs, isAuthenticated can't be trusted: the restore could sign
    // this tab in after the reset has revoked its session.
    if (token === null || isLoading) return;
    if (newPassword.length < PASSWORD_MIN_LENGTH || newPassword.length > PASSWORD_MAX_LENGTH) {
      setError(
        `Password must be between ${PASSWORD_MIN_LENGTH} and ${PASSWORD_MAX_LENGTH} characters.`,
      );
      return;
    }
    if (newPassword !== confirm) {
      setError('Passwords do not match.');
      return;
    }
    setError(null);
    setIsSubmitting(true);

    try {
      const result = await api.post<{ message?: unknown }>('/auth/reset-password', {
        token,
        newPassword,
      });
      // A 2xx without the API's envelope (e.g. an SPA fallback page) is not a reset.
      if (typeof result?.message !== 'string') throw new Error('Unexpected reset response');
    } catch (err) {
      if (err instanceof ApiRequestError && err.status === 400) {
        setLinkInvalid(true);
      } else if (err instanceof ApiRequestError && err.status === 429) {
        setError(err.message);
      } else {
        setError('Something went wrong. Please try again.');
      }
      setIsSubmitting(false);
      return;
    }

    // The server revoked every session; this ends the local one.
    try {
      if (isAuthenticated) await logout();
    } finally {
      navigate('/login', {
        replace: true,
        state: { notice: 'Your password was changed. Log in with your new password.' },
      });
    }
  }

  let body;
  if (token === null) {
    body = (
      <>
        <p className={styles.error}>This reset link is incomplete. Request a new one.</p>
        <p className={styles.footer}>
          <Link to="/forgot-password">Request a new link</Link>
        </p>
      </>
    );
  } else if (linkInvalid) {
    body = (
      <>
        <p className={styles.error}>This reset link is invalid or has expired.</p>
        <p className={styles.footer}>
          <Link to="/forgot-password">Request a new link</Link>
        </p>
      </>
    );
  } else {
    body = (
      <form onSubmit={handleSubmit} noValidate>
        <div className={styles.field}>
          <label htmlFor="newPassword">New password</label>
          <input
            id="newPassword"
            name="newPassword"
            type="password"
            autoComplete="new-password"
            required
            value={newPassword}
            onChange={(event) => setNewPassword(event.target.value)}
          />
        </div>
        <div className={styles.field}>
          <label htmlFor="confirmPassword">Confirm password</label>
          <input
            id="confirmPassword"
            name="confirmPassword"
            type="password"
            autoComplete="new-password"
            required
            value={confirm}
            onChange={(event) => setConfirm(event.target.value)}
          />
        </div>
        {error && <p className={styles.error}>{error}</p>}
        <button type="submit" className={styles.submit} disabled={isSubmitting || isLoading}>
          {isSubmitting ? 'Resetting...' : 'Reset password'}
        </button>
      </form>
    );
  }

  return (
    <div className={styles.wrapper}>
      <div className={styles.card}>
        <h1 className={styles.title}>Choose a new password</h1>
        {body}
      </div>
    </div>
  );
}
