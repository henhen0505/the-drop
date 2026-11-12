import { useRef, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import type { CreatePromoterApplicationInput } from '@the-drop/types';
import { EmptyState } from '../components/ui/EmptyState';
import { LoadingSpinner } from '../components/ui/LoadingSpinner';
import { useApplyForPromoter, usePromoterStatus } from '../hooks/usePromoterStatus';
import { ApiRequestError } from '../services/api';
import { safeHttpUrl } from '../utils/safe-url';
import styles from './PromoterApply.module.css';

// Same limits as promoter-application.validation.ts.
const MAX_ORG_NAME_LENGTH = 200;
const MAX_MESSAGE_LENGTH = 2000;
const MAX_URL_LENGTH = 2048;

interface ZodIssueLike {
  path?: (string | number)[];
  message?: string;
}

function fieldErrors(details: unknown): string[] {
  if (!Array.isArray(details)) return [];
  return details.map((issue: ZodIssueLike) => {
    const field = issue.path?.join('.') ?? 'field';
    return `${field}: ${issue.message ?? 'invalid value'}`;
  });
}

function formatDate(value: string): string {
  return new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  }).format(new Date(value));
}

// The server (utils/http-url.ts) also requires a literal "http://" or "https://" prefix,
// which rejects forms the URL parser accepts, such as "http:example.com".
function isValidLink(value: string): boolean {
  return (
    value.length <= MAX_URL_LENGTH && /^https?:\/\//i.test(value) && safeHttpUrl(value) !== null
  );
}

export default function PromoterApply() {
  const { data: status, isLoading, isError } = usePromoterStatus();
  const { mutate: apply, isPending, error } = useApplyForPromoter();

  const [organizationName, setOrganizationName] = useState('');
  const [websiteUrl, setWebsiteUrl] = useState('');
  const [socialUrl, setSocialUrl] = useState('');
  const [message, setMessage] = useState('');
  const [clientError, setClientError] = useState<string | null>(null);
  const [submitted, setSubmitted] = useState(false);
  // isPending only renders a tick after mutate(); this blocks a second submit in that gap.
  // Cleared by the call's own settlement so a fast error (e.g. an immediate 409) can't stick.
  const inFlight = useRef(false);

  // Checked first: the status refetch that follows a successful submit must not replace this.
  if (submitted) {
    return (
      <div className={styles.page}>
        <div className={styles.card}>
          <h1 className={styles.title}>Application sent</h1>
          <p>We&apos;ll review it and let you know the outcome.</p>
          <Link to="/profile" className={styles.link}>
            Back to profile
          </Link>
        </div>
      </div>
    );
  }

  if (isLoading) return <LoadingSpinner />;

  if (isError || !status) {
    return (
      <EmptyState
        title="Couldn't load your promoter status"
        description="Please try again later."
      />
    );
  }

  if (!status.canApply) {
    let description = 'You can apply once your current status changes.';
    if (status.role !== 'USER') description = 'Your account is already a promoter or admin.';
    else if (status.application?.status === 'PENDING')
      description = 'Your application is under review.';
    else if (status.reapplyAfter)
      description = `You can apply again after ${formatDate(status.reapplyAfter)}.`;
    return (
      <div className={styles.page}>
        <EmptyState title="You can't apply right now" description={description} />
        <Link to="/profile" className={styles.link}>
          Back to profile
        </Link>
      </div>
    );
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (isPending || inFlight.current) return;
    setClientError(null);

    const org = organizationName.trim();
    const website = websiteUrl.trim();
    const social = socialUrl.trim();
    const note = message.trim();

    if (org.length === 0) {
      setClientError('Organization name is required.');
      return;
    }
    if (website.length === 0 && social.length === 0) {
      setClientError('Provide at least one link: a website or a social profile.');
      return;
    }
    if ((website && !isValidLink(website)) || (social && !isValidLink(social))) {
      setClientError('Links must be valid http:// or https:// URLs.');
      return;
    }

    const input: CreatePromoterApplicationInput = {
      organizationName: org,
      websiteUrl: website || undefined,
      socialUrl: social || undefined,
      message: note || undefined,
    };

    inFlight.current = true;
    apply(input, {
      onSuccess: () => setSubmitted(true),
      onSettled: () => {
        inFlight.current = false;
      },
    });
  }

  const serverErrors =
    error instanceof ApiRequestError && error.code === 'VALIDATION_ERROR'
      ? fieldErrors(error.details)
      : [];
  const serverMessage = error
    ? error instanceof ApiRequestError
      ? error.message
      : 'Failed to submit your application. Try again.'
    : null;

  return (
    <div className={styles.page}>
      <h1 className={styles.title}>Become a promoter</h1>
      <form className={styles.form} onSubmit={handleSubmit} noValidate>
        <div className={styles.field}>
          <label htmlFor="promoter-org">Organization name</label>
          <input
            id="promoter-org"
            type="text"
            value={organizationName}
            maxLength={MAX_ORG_NAME_LENGTH}
            onChange={(event) => setOrganizationName(event.target.value)}
          />
        </div>
        <div className={styles.field}>
          <label htmlFor="promoter-website">Website</label>
          <input
            id="promoter-website"
            type="url"
            value={websiteUrl}
            maxLength={MAX_URL_LENGTH}
            onChange={(event) => setWebsiteUrl(event.target.value)}
          />
        </div>
        <div className={styles.field}>
          <label htmlFor="promoter-social">Social link</label>
          <input
            id="promoter-social"
            type="url"
            value={socialUrl}
            maxLength={MAX_URL_LENGTH}
            onChange={(event) => setSocialUrl(event.target.value)}
          />
          <span className={styles.hint}>Provide at least one of website or social link.</span>
        </div>
        <div className={styles.field}>
          <label htmlFor="promoter-message">Message (optional)</label>
          <textarea
            id="promoter-message"
            rows={4}
            value={message}
            maxLength={MAX_MESSAGE_LENGTH}
            onChange={(event) => setMessage(event.target.value)}
          />
        </div>

        {clientError && (
          <p className={styles.error} role="alert">
            {clientError}
          </p>
        )}
        {serverMessage && (
          <div className={styles.error} role="alert">
            <p>{serverMessage}</p>
            {serverErrors.length > 0 && (
              <ul>
                {serverErrors.map((line) => (
                  <li key={line}>{line}</li>
                ))}
              </ul>
            )}
          </div>
        )}

        <button type="submit" className={styles.submitButton} disabled={isPending}>
          {isPending ? 'Submitting...' : 'Submit application'}
        </button>
      </form>
    </div>
  );
}
