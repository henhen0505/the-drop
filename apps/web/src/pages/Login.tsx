import { useState, type FormEvent } from 'react';
import { Link, Navigate, useLocation, useNavigate } from 'react-router-dom';
import { useAuth } from '../hooks/useAuth';
import { ApiRequestError } from '../services/api';
import styles from './AuthForm.module.css';

interface LocationState {
  from?: { pathname: string };
  notice?: string;
  // Set by /sign-in-code after a code is accepted, so the person only has to type the password.
  email?: string;
}

/** The support address of a throttle 429 (details.supportContact), and of nothing else. */
function supportContactOf(err: ApiRequestError): string | null {
  if (err.status !== 429 || typeof err.details !== 'object' || err.details === null) return null;
  const contact = (err.details as { supportContact?: unknown }).supportContact;
  return typeof contact === 'string' && contact !== '' ? contact : null;
}

export default function Login() {
  const { login, isAuthenticated, canSignIn } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();

  const [email, setEmail] = useState(() => (location.state as LocationState | null)?.email ?? '');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  // The address a throttled person can write to, when the 429 carried one.
  const [supportContact, setSupportContact] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  // Set once this page's own sign-in starts, so the redirect below doesn't fire when login()
  // commits the user before it resolves: handleSubmit navigates once it does.
  const [signInStarted, setSignInStarted] = useState(false);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    // A session restore is still in flight, someone is signed in, or a logout is still being
    // confirmed: a login now would race it and could switch accounts under it.
    if (!canSignIn) return;
    setError(null);
    setSupportContact(null);
    setIsSubmitting(true);
    setSignInStarted(true);

    try {
      await login(email, password);
      const from = (location.state as LocationState | null)?.from?.pathname;
      navigate(from ?? '/', { replace: true });
    } catch (err) {
      setSignInStarted(false);
      if (err instanceof ApiRequestError) {
        setError(err.message);
        setSupportContact(supportContactOf(err));
      } else {
        setError('Something went wrong. Please try again.');
      }
    } finally {
      setIsSubmitting(false);
    }
  }

  const state = location.state as LocationState | null;

  if (isAuthenticated && !signInStarted) {
    return <Navigate to={state?.from?.pathname ?? '/'} replace />;
  }

  return (
    <div className={styles.wrapper}>
      <div className={styles.card}>
        <h1 className={styles.title}>Log in</h1>
        {state?.notice && (
          <p role="status" className={styles.notice}>
            {state.notice}
          </p>
        )}
        <form onSubmit={handleSubmit} noValidate>
          <div className={styles.field}>
            <label htmlFor="email">Email</label>
            <input
              id="email"
              name="email"
              type="email"
              autoComplete="email"
              required
              value={email}
              onChange={(event) => setEmail(event.target.value)}
            />
          </div>
          <div className={styles.field}>
            <label htmlFor="password">Password</label>
            <input
              id="password"
              name="password"
              type="password"
              autoComplete="current-password"
              required
              value={password}
              onChange={(event) => setPassword(event.target.value)}
            />
          </div>
          {error && <p className={styles.error}>{error}</p>}
          {supportContact && (
            <p className={styles.notice}>
              Can&apos;t sign in on any device? Email{' '}
              <a href={`mailto:${supportContact}`}>{supportContact}</a> and we&apos;ll send a
              sign-in link to your account&apos;s email address.
            </p>
          )}
          <button type="submit" className={styles.submit} disabled={isSubmitting || !canSignIn}>
            {isSubmitting ? 'Logging in...' : 'Log in'}
          </button>
        </form>
        <p className={styles.footer}>
          <Link to="/forgot-password">Forgot password?</Link>
        </p>
        <p className={styles.footer}>
          <Link to="/sign-in-code">Have a sign-in code?</Link>
        </p>
        <p className={styles.footer}>
          Don&apos;t have an account? <Link to="/register">Register</Link>
        </p>
      </div>
    </div>
  );
}
