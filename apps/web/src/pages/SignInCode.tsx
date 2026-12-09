import { useEffect, useState, type FormEvent } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { useAuth } from '../hooks/useAuth';
import { api, ApiRequestError } from '../services/api';
import styles from './AuthForm.module.css';

/**
 * Redeems a sign-in code (architecture/design-login-throttling.md, R4.14.6). The code gives this
 * browser a device cookie, which is its own sign-in budget; it does not sign anyone in. Reached
 * from an admin's link (the code is in the fragment) or by typing a code made on Profile.
 */
export default function SignInCode() {
  const { isAuthenticated, isLoading } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();

  // The code is in the fragment, which never reaches a server or a Referer. Read once and kept only
  // here: the effect below removes it from the URL, by replacing the entry so it isn't left in history.
  const [code, setCode] = useState(
    () => new URLSearchParams(location.hash.slice(1)).get('code') ?? '',
  );
  const [email, setEmail] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  // Set when the code was accepted but this tab can't go to /login (signed in, or still restoring).
  const [accepted, setAccepted] = useState<string | null>(null);

  useEffect(() => {
    if (location.search || location.hash) navigate('/sign-in-code', { replace: true });
  }, [location.search, location.hash, navigate]);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (isSubmitting) return;
    setError(null);
    setIsSubmitting(true);

    const address = email.trim();
    try {
      const result = await api.post<{ message?: unknown }>('/auth/device-enrolment', {
        email: address,
        code,
      });
      // A 2xx without the API's envelope (e.g. an SPA fallback page) is not an accepted code.
      if (typeof result?.message !== 'string') throw new Error('Unexpected response');
    } catch (err) {
      if (err instanceof ApiRequestError && err.status === 400) {
        setError('That code is invalid or has expired. Ask for a new one.');
      } else if (err instanceof ApiRequestError && err.status === 429) {
        setError(err.message);
      } else {
        setError('Something went wrong. Please try again.');
      }
      setIsSubmitting(false);
      return;
    }

    const notice = `Code accepted. This browser can now sign in to ${address}. Enter your password.`;
    // Login sends a signed-in visit away, so navigating there would lose the notice.
    if (!isLoading && !isAuthenticated) {
      navigate('/login', { replace: true, state: { email: address, notice } });
    } else {
      setAccepted(notice);
      setIsSubmitting(false);
    }
  }

  return (
    <div className={styles.wrapper}>
      <div className={styles.card}>
        <h1 className={styles.title}>Use a sign-in code</h1>
        {accepted ? (
          <>
            <p role="status" className={styles.notice}>
              {accepted}
            </p>
            <p className={styles.footer}>
              <Link to="/login">Log in</Link>
            </p>
          </>
        ) : (
          <>
            <p className={styles.notice}>
              This doesn&apos;t sign you in: you&apos;ll still enter your password. Only use a code
              you created yourself, or a link The Drop sent to your account&apos;s email address.
              The Drop staff will never ask you for a code.
            </p>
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
                <label htmlFor="code">Sign-in code</label>
                <input
                  id="code"
                  name="code"
                  type="text"
                  autoComplete="off"
                  spellCheck={false}
                  required
                  value={code}
                  onChange={(event) => setCode(event.target.value)}
                />
              </div>
              {error && <p className={styles.error}>{error}</p>}
              <button type="submit" className={styles.submit} disabled={isSubmitting}>
                {isSubmitting ? 'Checking...' : 'Use code'}
              </button>
            </form>
            <p className={styles.footer}>
              <Link to="/login">Back to log in</Link>
            </p>
          </>
        )}
      </div>
    </div>
  );
}
