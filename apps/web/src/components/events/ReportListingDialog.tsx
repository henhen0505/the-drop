import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import type { CreateReportInput, ReportReason, SearchEventResult } from '@the-drop/types';
import { LoadingSpinner } from '../ui/LoadingSpinner';
import { useDebounce } from '../../hooks/useDebounce';
import {
  canonicalSearchText,
  EVENT_SEARCH_MIN_LENGTH,
  useEventSearch,
} from '../../hooks/useEventSearch';
import { useCreateReport, useMyOpenReportForEvent } from '../../hooks/useReports';
import { reportErrorOutcome } from '../../utils/report-errors';
import { formatReportDate, REPORT_REASON_OPTIONS } from '../../utils/report-labels';
import styles from './ReportListingDialog.module.css';

// Same limits as report.validation.ts.
const OTHER_DETAILS_MIN_LENGTH = 10;
const DETAILS_MAX_LENGTH = 1000;
const SEARCH_DEBOUNCE_MS = 300;

const DUPLICATE_REASON: ReportReason = 'DUPLICATE';
const OTHER_REASON: ReportReason = 'OTHER';

interface ReportListingDialogProps {
  eventId: string;
  onClose: () => void;
}

function isDisabled(element: HTMLElement): boolean {
  return element.matches(':disabled');
}

function describeCandidate(event: SearchEventResult): string {
  // Duplicates often share a title, so the date and city are what tell them apart.
  const where = event.venue?.city ? ` · ${event.venue.city}` : '';
  return `${event.title} (${formatReportDate(event.startsAt)}${where})`;
}

function isReportReason(value: string): value is ReportReason {
  return REPORT_REASON_OPTIONS.some(([reason]) => reason === value);
}

/** Report-listing modal. Opens with focus on Cancel and hands focus back to the trigger on close. */
export function ReportListingDialog({ eventId, onClose }: ReportListingDialogProps) {
  const existing = useMyOpenReportForEvent(eventId);
  const { mutate: submitReport, reset, isPending, error } = useCreateReport(eventId);

  const [reason, setReason] = useState<ReportReason | ''>('');
  const [details, setDetails] = useState('');
  const [searchText, setSearchText] = useState('');
  const [duplicate, setDuplicate] = useState<{ id: string; label: string } | null>(null);
  const [clientError, setClientError] = useState<string | null>(null);
  const [alreadyReported, setAlreadyReported] = useState(false);
  const [sent, setSent] = useState(false);
  // isPending only renders a tick after mutate(); this blocks a second submit, and a Cancel in the
  // same tick, in that gap. Cleared by the call's own settlement so a fast 409 can't leave it stuck.
  const inFlight = useRef(false);
  const cancelRef = useRef<HTMLButtonElement>(null);

  // After a send the Send button is gone; park focus on Close so Escape and Tab still work.
  useEffect(() => {
    if (sent) cancelRef.current?.focus();
  }, [sent]);

  useEffect(() => {
    const trigger = document.activeElement;
    cancelRef.current?.focus();
    return () => {
      if (trigger instanceof HTMLElement && trigger.isConnected && !isDisabled(trigger)) {
        trigger.focus();
      }
    };
  }, []);

  const debouncedSearch = useDebounce(searchText, SEARCH_DEBOUNCE_MS);
  const search = useEventSearch(reason === DUPLICATE_REASON ? debouncedSearch : '');
  // Results show only for the text currently typed: right after a pick, "Change" or a switch back
  // to DUPLICATE the cached list of the previous query would otherwise flash for the debounce.
  const searchIsCurrent =
    canonicalSearchText(searchText).length >= EVENT_SEARCH_MIN_LENGTH &&
    canonicalSearchText(searchText) === canonicalSearchText(debouncedSearch);
  const candidates = searchIsCurrent
    ? (search.data ?? []).filter(
        (candidate) => candidate.id.toLowerCase() !== eventId.toLowerCase(),
      )
    : [];

  function handleClose() {
    // Closing mid-request would drop the outcome (and a report may already be saved).
    if (inFlight.current || isPending) return;
    onClose();
  }

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === 'Escape') handleClose();
  }

  function handleReasonChange(value: string) {
    setReason(isReportReason(value) ? value : '');
    if (value !== DUPLICATE_REASON) {
      setDuplicate(null);
      setSearchText('');
    }
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (inFlight.current || isPending) return;
    // Clears a stale server error so it can't sit under (or hide) this attempt's validation.
    reset();
    setClientError(null);

    if (reason === '') {
      setClientError('Choose a reason.');
      return;
    }
    const trimmed = details.trim();
    if (reason === OTHER_REASON && trimmed.length < OTHER_DETAILS_MIN_LENGTH) {
      setClientError(`Describe the problem in at least ${OTHER_DETAILS_MIN_LENGTH} characters.`);
      return;
    }
    if (duplicate && duplicate.id.toLowerCase() === eventId.toLowerCase()) {
      setClientError("A listing can't be a duplicate of itself.");
      return;
    }

    const input: CreateReportInput = {
      reason,
      details: trimmed || undefined,
      duplicateOfEventId: reason === DUPLICATE_REASON ? duplicate?.id : undefined,
    };

    inFlight.current = true;
    submitReport(input, {
      onSuccess: () => setSent(true),
      onError: (err) => {
        if (reportErrorOutcome(err).kind === 'already-reported') setAlreadyReported(true);
      },
      onSettled: () => {
        inFlight.current = false;
      },
    });
  }

  const outcome = error ? reportErrorOutcome(error) : null;
  const serverMessage = outcome?.kind === 'message' ? outcome.message : null;
  const openReport = existing.data ?? null;
  const showFormError = clientError ?? serverMessage;

  let body;
  let isForm = false;
  if (sent) {
    body = <p>Thanks. Your report was sent and is under review.</p>;
  } else if (openReport || alreadyReported) {
    body = (
      <p>
        {openReport
          ? `You reported this on ${formatReportDate(openReport.createdAt)}, under review.`
          : 'You already reported this listing. It is under review.'}
      </p>
    );
  } else if (existing.isLoading) {
    body = <LoadingSpinner size="sm" />;
  } else {
    isForm = true;
    body = (
      <form id="report-listing-form" className={styles.form} onSubmit={handleSubmit} noValidate>
        {existing.isError && (
          <p className={styles.hint}>
            Couldn&apos;t check your earlier reports. You can still send one.
          </p>
        )}
        <div className={styles.field}>
          <label htmlFor="report-reason">What&apos;s wrong?</label>
          <select
            id="report-reason"
            value={reason}
            onChange={(event) => handleReasonChange(event.target.value)}
          >
            <option value="">Choose a reason</option>
            {REPORT_REASON_OPTIONS.map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </div>

        {reason === DUPLICATE_REASON && (
          <div className={styles.field}>
            <span id="report-duplicate-label" className={styles.fieldLabel}>
              Which listing is it a duplicate of?
            </span>
            {duplicate ? (
              <div
                className={styles.selected}
                role="group"
                aria-labelledby="report-duplicate-label"
              >
                <span>{duplicate.label}</span>
                <button
                  type="button"
                  className={styles.linkButton}
                  onClick={() => setDuplicate(null)}
                >
                  Change
                </button>
              </div>
            ) : (
              <>
                <input
                  id="report-duplicate-search"
                  type="search"
                  aria-labelledby="report-duplicate-label"
                  aria-describedby="report-duplicate-hint"
                  value={searchText}
                  placeholder="Search events"
                  autoComplete="off"
                  onChange={(event) => setSearchText(event.target.value)}
                />
                {search.isError && searchIsCurrent && (
                  <p className={styles.error}>Search failed. Try again.</p>
                )}
                {candidates.length > 0 && (
                  <ul className={styles.results}>
                    {candidates.map((candidate) => {
                      const label = describeCandidate(candidate);
                      return (
                        <li key={candidate.id}>
                          <button
                            type="button"
                            className={styles.result}
                            onClick={() => {
                              setDuplicate({ id: candidate.id, label });
                              setSearchText('');
                            }}
                          >
                            {label}
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </>
            )}
            <span id="report-duplicate-hint" className={styles.hint}>
              Optional, but it helps us merge them.
            </span>
          </div>
        )}

        <div className={styles.field}>
          <label htmlFor="report-details">
            {reason === OTHER_REASON ? 'Details' : 'Details (optional)'}
          </label>
          <textarea
            id="report-details"
            rows={4}
            value={details}
            maxLength={DETAILS_MAX_LENGTH}
            aria-describedby={reason === OTHER_REASON ? 'report-details-hint' : undefined}
            onChange={(event) => setDetails(event.target.value)}
          />
          {reason === OTHER_REASON && (
            <span id="report-details-hint" className={styles.hint}>
              At least {OTHER_DETAILS_MIN_LENGTH} characters.
            </span>
          )}
        </div>

        {showFormError && (
          <p className={styles.error} role="alert">
            {showFormError}
          </p>
        )}
      </form>
    );
  }

  return (
    <div className={styles.overlay} role="presentation" onClick={handleClose}>
      <div
        className={styles.dialog}
        role="dialog"
        aria-modal="true"
        aria-labelledby="report-dialog-title"
        onClick={(event) => event.stopPropagation()}
        onKeyDown={handleKeyDown}
      >
        <h3 id="report-dialog-title" className={styles.title}>
          Report listing
        </h3>
        {body}
        <div className={styles.actions}>
          <button
            ref={cancelRef}
            type="button"
            className={styles.cancelButton}
            onClick={handleClose}
          >
            {isForm ? 'Cancel' : 'Close'}
          </button>
          {isForm && (
            <button
              type="submit"
              form="report-listing-form"
              className={styles.submitButton}
              disabled={isPending}
            >
              {isPending ? 'Sending...' : 'Send report'}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
