import { useState } from 'react';
import { api, ApiRequestError } from '../../services/api';
import styles from './SignInCodeSection.module.css';

interface CreatedCode {
  code: string;
  expiresAt: string;
}

function formatTime(value: string): string {
  return new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit' }).format(
    new Date(value),
  );
}

/**
 * Profile section: a 10-minute code for signing in on another device when a login there is
 * throttled (architecture/design-login-throttling.md, R4.14.6). The code lives in this component's
 * state only: never cached, and gone when the page is left.
 */
export function SignInCodeSection() {
  const [created, setCreated] = useState<CreatedCode | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [isCreating, setIsCreating] = useState(false);

  async function create() {
    if (isCreating) return;
    setError(null);
    setCreated(null);
    setIsCreating(true);
    try {
      const result = await api.post<Partial<CreatedCode>>('/auth/sign-in-codes');
      if (typeof result?.code !== 'string' || typeof result.expiresAt !== 'string') {
        throw new Error('Unexpected response');
      }
      setCreated({ code: result.code, expiresAt: result.expiresAt });
    } catch (err) {
      // 409 (a Google account) and 429 (the budget) carry a message written for the person.
      if (err instanceof ApiRequestError && (err.status === 409 || err.status === 429)) {
        setError(err.message);
      } else {
        setError("Couldn't create a sign-in code. Try again.");
      }
    } finally {
      setIsCreating(false);
    }
  }

  return (
    <section className={styles.section}>
      <h2 className={styles.heading}>Sign in on another device</h2>
      <p className={styles.muted}>
        Enter this code on the device you want to sign in on. Never read or send this code to
        anyone. The Drop staff will never ask for it.
      </p>
      <button type="button" className={styles.button} onClick={create} disabled={isCreating}>
        {isCreating ? 'Creating...' : 'Create a sign-in code'}
      </button>
      {error && (
        <p className={styles.error} role="alert">
          {error}
        </p>
      )}
      {created && (
        <div role="status">
          <p className={styles.code}>{created.code}</p>
          <p className={styles.muted}>Expires at {formatTime(created.expiresAt)}.</p>
        </div>
      )}
    </section>
  );
}
