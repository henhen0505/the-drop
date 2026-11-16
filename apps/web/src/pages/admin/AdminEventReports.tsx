import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import type {
  AdminReportView,
  BulkReviewReportsInput,
  EventStatus,
  ReportResolution,
  ReportStatus,
  ReviewReportInput,
} from '@the-drop/types';
import { MergeEventModal } from '../../components/admin/MergeEventModal';
import { ReportActionDialog } from '../../components/admin/ReportActionDialog';
import { StatusBadge } from '../../components/admin/StatusBadge';
import { EmptyState } from '../../components/ui/EmptyState';
import { LoadingSpinner } from '../../components/ui/LoadingSpinner';
import { useAdminEvent, useAdminEventLookup } from '../../hooks/admin/useAdminEvents';
import {
  bulkBody,
  eventReportRows,
  isDefiniteRefusal,
  planBulkScope,
  reportWriteError,
  useBulkResolveReports,
  useEventReports,
  useQuickEventPatch,
  useReviewReport,
  type BulkScope,
} from '../../hooks/admin/useAdminReports';
import { isStaleConflict } from '../../services/api';
import { REPORT_REASON_LABELS, RESOLUTION_CHOICE_LABELS } from '../../utils/report-labels';
import { isUuid } from '../../utils/uuid';
import styles from './AdminEventReports.module.css';

function formatDateTime(value: string): string {
  const date = new Date(value); // display copy only; updatedAt never goes through here
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(date);
}

/** Two instants are the same moment (the offset or fraction digits may be written differently). */
function sameInstant(a: string, b: string): boolean {
  const left = Date.parse(a);
  const right = Date.parse(b);
  return Number.isNaN(left) || Number.isNaN(right) ? a === b : left === right;
}

type LiveVenue =
  { state: 'loading' } | { state: 'error' } | { state: 'ok'; id: string | null; name: string };

interface DiffRow {
  label: string;
  then: string;
  now: string;
  changed: boolean;
}

/** Snapshot (when the report was filed) against the live listing, for the fields a reporter can be right
 * about. An unknown live venue is never shown as a change. */
function diffRows(report: AdminReportView, venue: LiveVenue): DiffRow[] {
  const snapshot = report.eventSnapshot;
  const live = report.event;
  const venueNow =
    venue.state === 'loading'
      ? 'Loading...'
      : venue.state === 'error'
        ? 'Unavailable'
        : venue.name || 'No venue';
  return [
    {
      label: 'Title',
      then: snapshot.title,
      now: live.title,
      changed: snapshot.title !== live.title,
    },
    {
      label: 'Starts',
      then: formatDateTime(snapshot.startsAt),
      now: formatDateTime(live.startsAt),
      changed: !sameInstant(snapshot.startsAt, live.startsAt),
    },
    {
      label: 'Status',
      then: snapshot.status,
      now: live.status,
      changed: snapshot.status !== live.status,
    },
    {
      label: 'Venue',
      then: snapshot.venueName ?? 'No venue',
      now: venueNow,
      changed: venue.state === 'ok' && (snapshot.venueId ?? null) !== venue.id,
    },
  ];
}

type ActionKind =
  | 'cancel'
  | 'cancelled-resolve'
  | 'unpublish'
  | 'unpublished-resolve'
  | 'updated'
  | 'already-fixed'
  | 'dismiss-all'
  | 'resolve-all'
  | 'one-resolve'
  | 'one-dismiss';

/** What a bulk action will close and the token it will send, fixed when its dialog opens. A refetch while
 * the dialog is open (window focus) must not change either: the admin confirmed what they were shown. */
interface Frozen {
  scope: BulkScope;
  token: string | null;
}

interface ActionSpec {
  kind: ActionKind;
  /** The one report a per-report action closes. */
  report?: AdminReportView;
  /** Bulk actions only. */
  frozen?: Frozen;
}

interface ActionDef {
  status: 'RESOLVED' | 'DISMISSED';
  resolution?: ReportResolution;
  choices?: readonly ReportResolution[];
  /** The event status to PATCH before resolving. */
  patchStatus?: Extract<EventStatus, 'CANCELLED' | 'DRAFT'>;
  title: string;
  confirmLabel: string;
  tone: 'danger' | 'primary';
}

const ALL_RESOLUTIONS: readonly ReportResolution[] = [
  'EVENT_UPDATED',
  'EVENT_CANCELLED',
  'EVENT_UNPUBLISHED',
  'EVENT_MERGED',
  'ALREADY_FIXED',
];

const ACTIONS: Record<ActionKind, ActionDef> = {
  cancel: {
    status: 'RESOLVED',
    resolution: 'EVENT_CANCELLED',
    patchStatus: 'CANCELLED',
    title: 'Mark listing cancelled',
    confirmLabel: 'Cancel listing and resolve',
    tone: 'danger',
  },
  // The listing is already cancelled: nothing to change, so nothing to notify; just close the reports.
  'cancelled-resolve': {
    status: 'RESOLVED',
    resolution: 'EVENT_CANCELLED',
    title: 'Resolve as cancelled',
    confirmLabel: 'Resolve as cancelled',
    tone: 'primary',
  },
  unpublish: {
    status: 'RESOLVED',
    resolution: 'EVENT_UNPUBLISHED',
    patchStatus: 'DRAFT',
    title: 'Unpublish listing',
    confirmLabel: 'Unpublish and resolve',
    tone: 'danger',
  },
  'unpublished-resolve': {
    status: 'RESOLVED',
    resolution: 'EVENT_UNPUBLISHED',
    title: 'Resolve as unpublished',
    confirmLabel: 'Resolve as unpublished',
    tone: 'primary',
  },
  updated: {
    status: 'RESOLVED',
    resolution: 'EVENT_UPDATED',
    title: 'Resolve as updated',
    confirmLabel: 'Resolve',
    tone: 'primary',
  },
  'already-fixed': {
    status: 'RESOLVED',
    resolution: 'ALREADY_FIXED',
    title: 'Resolve as already fixed',
    confirmLabel: 'Resolve',
    tone: 'primary',
  },
  'dismiss-all': {
    status: 'DISMISSED',
    title: 'Dismiss all open reports',
    confirmLabel: 'Dismiss all',
    tone: 'danger',
  },
  'resolve-all': {
    status: 'RESOLVED',
    choices: ['EVENT_UPDATED', 'EVENT_MERGED', 'ALREADY_FIXED'],
    title: 'Resolve all open reports',
    confirmLabel: 'Resolve all',
    tone: 'primary',
  },
  'one-resolve': {
    status: 'RESOLVED',
    choices: ALL_RESOLUTIONS,
    title: 'Resolve report',
    confirmLabel: 'Resolve',
    tone: 'primary',
  },
  'one-dismiss': {
    status: 'DISMISSED',
    title: 'Dismiss report',
    confirmLabel: 'Dismiss',
    tone: 'danger',
  },
};

/** What the admin is told before confirming, including how many reports the request will close. */
function describeScope(scope: BulkScope | null): string {
  if (!scope) return '';
  const noun = scope.count === 1 ? 'report' : 'reports';
  if (scope.kind === 'ids') return `This closes the ${scope.count} open ${noun} listed below.`;
  return (
    `${scope.count} open reports are loaded, and this closes all of them: every open report filed up ` +
    `to ${formatDateTime(scope.filedAtOrBefore)}, including any a merge moved onto this listing. ` +
    'Reports filed after that stay open.'
  );
}

function dialogMessage(spec: ActionSpec, title: string, scope: BulkScope | null): string {
  switch (spec.kind) {
    case 'cancel':
      return `Set "${title}" to Cancelled (people who saved it are notified), then resolve its open reports as "Event cancelled". ${describeScope(scope)}`;
    case 'cancelled-resolve':
      return `"${title}" is already cancelled. Resolve its open reports as "Event cancelled", with no change to the listing. ${describeScope(scope)}`;
    case 'unpublished-resolve':
      return `"${title}" is already a draft. Resolve its open reports as "Listing unpublished", with no change to the listing. ${describeScope(scope)}`;
    case 'unpublish':
      return `Set "${title}" back to a draft, so it disappears everywhere public (no notifications), then resolve its open reports as "Listing unpublished". ${describeScope(scope)}`;
    case 'updated':
      return `Resolve the open reports as "Listing updated". The server checks the listing was edited or merged after the newest report. ${describeScope(scope)}`;
    case 'already-fixed':
      return `Resolve the open reports as "Already fixed", with no change to the listing. ${describeScope(scope)}`;
    case 'dismiss-all':
      return `Dismiss the open reports as not valid, with no change to the listing. ${describeScope(scope)}`;
    case 'resolve-all':
      return `Choose a resolution. ${describeScope(scope)}`;
    case 'one-resolve':
      return 'Resolve this report. The server checks the resolution against the listing.';
    case 'one-dismiss':
      return 'Dismiss this report as not valid, with no change to the listing.';
  }
}

interface RetryState {
  body: BulkReviewReportsInput;
  message: string;
}

function closedMessage(count: number, listingChanged: boolean): string {
  if (count > 0) return `Closed ${count} ${count === 1 ? 'report' : 'reports'}.`;
  return listingChanged
    ? 'The listing was changed, but no reports were closed (they may already have been closed by someone else).'
    : 'No reports were closed (they may already have been closed by someone else).';
}

const DRIFT_MESSAGE =
  'The list or the listing changed since you opened this. Confirm still acts on what you were shown; close this and review to see the latest.';
const GONE_MESSAGE = 'These reports are no longer open. Close this and review the listing.';
const UNKNOWN_PATCH_MESSAGE =
  "The listing may or may not have been changed, and no reports were closed. The page has reloaded: check the listing's status before trying again. Trying again is safe.";

/** One "keep the other listing" action, titled with the listing a DUPLICATE report names. */
function KeepOtherButton({
  targetId,
  disabled,
  onOpen,
}: {
  targetId: string;
  disabled: boolean;
  onOpen: (target: { id: string; title: string; status?: EventStatus }) => void;
}) {
  // One title lookup per button, and the page caps the buttons: see MAX_KEEP_TARGETS.
  const { data, isError } = useAdminEventLookup(targetId);
  const title = data?.title ?? 'the other listing';
  return (
    <button
      type="button"
      className={styles.button}
      // Clickable only once the listing loaded: while loading or after a failure its status is unknown,
      // and the draft/cancelled warning must not be skippable.
      disabled={disabled || !data}
      onClick={() => onOpen({ id: targetId, title, status: data?.status })}
    >
      Keep the other listing
      {data ? `: ${data.title} (${data.status})` : isError ? " (couldn't load)" : ''}
    </button>
  );
}

/** At most this many "keep the other listing" actions: reporters choose how many listings are named. */
export const MAX_KEEP_TARGETS = 3;

/** The listings open DUPLICATE reports name (not this one), most-named first, ties by the earliest report. */
function rankDuplicateTargets(reports: readonly AdminReportView[], selfId: string): string[] {
  const stats = new Map<string, { count: number; earliest: number }>();
  for (const report of reports) {
    if (report.reason !== 'DUPLICATE' || !report.duplicateOfEventId) continue;
    const id = report.duplicateOfEventId.toLowerCase();
    if (id === selfId) continue;
    const at = Date.parse(report.createdAt);
    const entry = stats.get(id);
    if (entry) {
      entry.count += 1;
      entry.earliest = Math.min(entry.earliest, at);
    } else {
      stats.set(id, { count: 1, earliest: at });
    }
  }
  return [...stats.entries()]
    .sort(([, a], [, b]) => b.count - a.count || a.earliest - b.earliest)
    .map(([id]) => id);
}

interface MergeSpec {
  keep: { id: string; title: string; status?: EventStatus };
  /** Set when the merge is into the listing a report names; this page's event is then merged away. */
  initialTarget?: { id: string; title: string };
}

interface ReportCardProps {
  report: AdminReportView;
  venue: LiveVenue;
  onResolve?: () => void;
  onDismiss?: () => void;
  disabled: boolean;
}

/** One report, its snapshot against the live listing, and (if open) its own resolve and dismiss. Every
 * string from a reporter or an admin is rendered as text. */
function ReportCard({ report, venue, onResolve, onDismiss, disabled }: ReportCardProps) {
  const { stats } = report.reporter;
  return (
    <li className={styles.card}>
      <div className={styles.cardHeader}>
        <span className={styles.reason}>{REPORT_REASON_LABELS[report.reason]}</span>
        <span className={styles.meta}>{formatDateTime(report.createdAt)}</span>
      </div>
      <p className={styles.meta}>
        Reporter:{' '}
        <Link to={`/admin/users/${report.reporter.id}`} className={styles.link}>
          {report.reporter.displayName}
        </Link>{' '}
        ({report.reporter.role}). Their reports: {stats.open} open, {stats.resolved} resolved,{' '}
        {stats.dismissed} dismissed.
      </p>
      {report.details && <p className={styles.details}>{report.details}</p>}
      {report.duplicateOfEventId && (
        <p className={styles.meta}>
          Reporter says it duplicates{' '}
          <Link to={`/admin/events/${report.duplicateOfEventId}/edit`} className={styles.link}>
            this listing
          </Link>
          .
        </p>
      )}
      <table className={styles.diff}>
        <caption className={styles.srOnly}>Listing when reported compared with now</caption>
        <thead>
          <tr>
            <th scope="col">Field</th>
            <th scope="col">When reported</th>
            <th scope="col">Now</th>
          </tr>
        </thead>
        <tbody>
          {diffRows(report, venue).map((row) => (
            <tr key={row.label} className={row.changed ? styles.changed : undefined}>
              <th scope="row">{row.label}</th>
              <td>{row.then}</td>
              <td>
                {row.now}
                {row.changed && <span className={styles.changedTag}> (changed)</span>}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {report.status !== 'OPEN' && (
        <div className={styles.reviewed}>
          <p className={styles.meta}>
            {report.status === 'DISMISSED'
              ? 'Dismissed'
              : `Resolved: ${report.resolution ? RESOLUTION_CHOICE_LABELS[report.resolution] : 'no resolution recorded'}`}
            {report.reviewedAt ? ` ${formatDateTime(report.reviewedAt)}` : ''}
            {report.reviewedBy ? ` by ${report.reviewedBy.displayName}` : ''}
          </p>
          {report.resolutionNote && (
            <p className={styles.details}>Admin note: {report.resolutionNote}</p>
          )}
        </div>
      )}
      {report.status === 'OPEN' && onResolve && onDismiss && (
        <div className={styles.cardActions}>
          <button type="button" className={styles.button} disabled={disabled} onClick={onResolve}>
            Resolve...
          </button>
          <button
            type="button"
            className={styles.dangerButton}
            disabled={disabled}
            onClick={onDismiss}
          >
            Dismiss...
          </button>
        </div>
      )}
    </li>
  );
}

function AdminEventReportsInner({ eventId }: { eventId: string }) {
  const eventQuery = useAdminEvent(eventId);
  const openQuery = useEventReports(eventId, 'OPEN');
  const [historyStatus, setHistoryStatus] = useState<Extract<
    ReportStatus,
    'RESOLVED' | 'DISMISSED'
  > | null>(null);
  const historyQuery = useEventReports(eventId, historyStatus ?? 'RESOLVED', {
    enabled: historyStatus !== null,
  });
  const patchEvent = useQuickEventPatch(eventId);
  const bulkResolve = useBulkResolveReports();
  const reviewReport = useReviewReport();

  const [spec, setSpec] = useState<ActionSpec | null>(null);
  const [dialogError, setDialogError] = useState<string | null>(null);
  const [retry, setRetry] = useState<RetryState | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [pageError, setPageError] = useState<string | null>(null);
  const [merging, setMerging] = useState<MergeSpec | null>(null);
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  // busy only renders a tick after a click; this blocks a second click or a Cancel in that gap.
  // Released in the finally that runs after both requests.
  const inFlight = useRef(false);

  const openReports = eventReportRows(openQuery.data?.pages);

  // "Resolve all" needs every OPEN report on screen (design addendum R-1), so page through them all.
  const { hasNextPage, isFetchingNextPage, isFetchNextPageError, fetchNextPage } = openQuery;
  const loadFailed = openQuery.isError;
  useEffect(() => {
    if (hasNextPage && !isFetchingNextPage && !loadFailed) void fetchNextPage();
  }, [hasNextPage, isFetchingNextPage, loadFailed, fetchNextPage]);
  const allLoaded = openQuery.isSuccess && !hasNextPage;

  // The token: the live listing's updatedAt as the reports carry it, never parsed. Pages fetched at
  // different moments can disagree after a sync; then there is no safe token.
  const tokens = new Set(openReports.map((report) => report.event.updatedAt));
  const token = tokens.size === 1 ? ([...tokens][0] ?? null) : null;

  const detail = eventQuery.data;
  const liveVenue: LiveVenue = eventQuery.isError
    ? { state: 'error' }
    : detail
      ? { state: 'ok', id: detail.venue?.id ?? null, name: detail.venue?.name ?? '' }
      : { state: 'loading' };
  const live = openReports[0]?.event ?? historyQuery.data?.pages[0]?.data[0]?.event;
  const title = detail?.title ?? live?.title ?? 'this listing';

  const scope = allLoaded ? planBulkScope(openReports) : null;
  const actionsReady = scope !== null && !openQuery.isFetching && !busy;

  const rankedTargets = rankDuplicateTargets(openReports, eventId);
  const duplicateTargets = rankedTargets.slice(0, MAX_KEEP_TARGETS);
  const hiddenTargets = rankedTargets.length - duplicateTargets.length;

  function openAction(next: ActionSpec) {
    if (busy || inFlight.current) return;
    let opened = next;
    if (!next.report) {
      // Bulk: freeze what it closes and the token now (see Frozen).
      if (!actionsReady || !scope) return;
      opened = { ...next, frozen: { scope, token } };
    }
    setDialogError(null);
    setSpec(opened);
  }

  // The dialog still acts on what it froze; this only tells the admin the screen has moved on.
  const current = planBulkScope(openReports);
  const drifted =
    spec?.frozen !== undefined &&
    (JSON.stringify(current) !== JSON.stringify(spec.frozen.scope) || token !== spec.frozen.token);

  function closeDialog() {
    if (inFlight.current) return;
    setSpec(null);
  }

  async function submit(input: {
    note: string | undefined;
    resolution: ReportResolution | undefined;
  }) {
    if (inFlight.current || !spec) return;
    const def = ACTIONS[spec.kind];
    const decision: ReviewReportInput =
      def.status === 'RESOLVED'
        ? { status: 'RESOLVED', resolution: def.resolution ?? input.resolution }
        : { status: 'DISMISSED' };
    if (input.note !== undefined) decision.note = input.note;

    inFlight.current = true;
    setBusy(true);
    setDialogError(null);
    setNotice(null);
    setPageError(null);
    setRetry(null);
    try {
      if (spec.report) {
        try {
          await reviewReport.mutateAsync({ id: spec.report.id, body: decision });
          setNotice('Report closed.');
          setSpec(null);
        } catch (error) {
          setDialogError(reportWriteError(error));
        }
        return;
      }

      const frozen = spec.frozen;
      if (!frozen) {
        setDialogError('This action is not ready. Close it and try again.');
        return;
      }
      if (openQuery.isSuccess && openReports.length === 0) {
        setDialogError(GONE_MESSAGE);
        return;
      }
      const body = bulkBody(eventId, frozen.scope, decision);

      if (def.patchStatus) {
        if (frozen.token === null) {
          setDialogError(
            'The listing changed while the reports loaded. Reload them and try again.',
          );
          return;
        }
        // The listing change goes first and must succeed; a failure here never reaches the resolve.
        try {
          await patchEvent.mutateAsync({
            status: def.patchStatus,
            expectedUpdatedAt: frozen.token,
          });
        } catch (error) {
          if (isStaleConflict(error)) {
            setSpec(null);
            setPageError(
              'The listing changed since you opened this page (a sync or another admin). It has been reloaded. Nothing was changed and no reports were closed. Review it and try again.',
            );
          } else if (isDefiniteRefusal(error)) {
            setDialogError(
              `The listing was not changed and no reports were closed. ${reportWriteError(error)}`,
            );
          } else {
            // Network error, timeout or 5xx: the PATCH may have been applied. The hook already refetched.
            setDialogError(UNKNOWN_PATCH_MESSAGE);
          }
          return;
        }
        try {
          const result = await bulkResolve.mutateAsync(body);
          setNotice(closedMessage(result.resolvedCount, true));
          setSpec(null);
        } catch (error) {
          setSpec(null);
          setRetry({ body, message: reportWriteError(error) });
        }
        return;
      }

      try {
        const result = await bulkResolve.mutateAsync(body);
        setNotice(closedMessage(result.resolvedCount, false));
        setSpec(null);
      } catch (error) {
        setDialogError(reportWriteError(error));
      }
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  async function retryResolve() {
    if (inFlight.current || !retry) return;
    inFlight.current = true;
    setBusy(true);
    try {
      const result = await bulkResolve.mutateAsync(retry.body);
      setRetry(null);
      setNotice(closedMessage(result.resolvedCount, true));
    } catch (error) {
      setRetry({ body: retry.body, message: reportWriteError(error) });
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  function showHistory(status: 'RESOLVED' | 'DISMISSED') {
    setHistoryStatus((current) => (current === status ? null : status));
  }

  if (openQuery.isLoading) return <LoadingSpinner size="lg" />;
  if (openQuery.isError && openReports.length === 0) {
    return <EmptyState title="Couldn't load reports" description="Please try again later." />;
  }

  const historyReports = eventReportRows(historyQuery.data?.pages);

  return (
    <div className={styles.page}>
      <p>
        <Link to="/admin/reports" className={styles.link}>
          Back to the queue
        </Link>
      </p>
      <div className={styles.header}>
        <h1 className={styles.title}>{title}</h1>
        {live && <StatusBadge status={live.status} variant="event" />}
      </div>
      {live && (
        <p className={styles.meta}>
          Starts {formatDateTime(live.startsAt)}.{' '}
          <Link to={`/admin/events/${eventId}/edit`} className={styles.link}>
            Edit listing
          </Link>
        </p>
      )}

      {notice && (
        <p className={styles.notice} role="status">
          {notice}
        </p>
      )}
      {pageError && (
        <p className={styles.error} role="alert">
          {pageError}
        </p>
      )}
      {retry && (
        <div className={styles.retry} role="alert">
          <p>Listing updated; reports still open. Closing them failed: {retry.message}</p>
          <div className={styles.cardActions}>
            <button
              type="button"
              className={styles.button}
              disabled={busy}
              onClick={() => void retryResolve()}
            >
              Retry resolve
            </button>
            <button
              type="button"
              className={styles.secondaryButton}
              disabled={busy}
              onClick={() => setRetry(null)}
            >
              Dismiss this notice
            </button>
          </div>
        </div>
      )}

      <section aria-label="Quick actions" className={styles.section}>
        <h2 className={styles.sectionTitle}>Open reports ({openReports.length})</h2>
        {openQuery.isError && !isFetchNextPageError && openReports.length > 0 && (
          <p className={styles.error} role="alert">
            Couldn&apos;t refresh the open reports. What is shown may be out of date, so actions are
            off.{' '}
            <button
              type="button"
              className={styles.linkButton}
              onClick={() => void openQuery.refetch()}
            >
              Retry
            </button>
          </p>
        )}
        {!allLoaded && !(openQuery.isError && !isFetchNextPageError) && openReports.length > 0 && (
          <p className={styles.meta}>
            Loading every open report ({openReports.length} so far). Actions unlock when they are
            all here.
            {isFetchNextPageError && (
              <>
                {' '}
                <button
                  type="button"
                  className={styles.linkButton}
                  onClick={() => void fetchNextPage()}
                >
                  Retry loading
                </button>
              </>
            )}
          </p>
        )}
        {openReports.length > 0 && token === null && (
          <p className={styles.meta}>
            The listing changed while the reports loaded, so listing changes are off.{' '}
            <button
              type="button"
              className={styles.linkButton}
              onClick={() => void openQuery.refetch()}
            >
              Reload reports
            </button>
          </p>
        )}
        {openReports.length === 0 ? (
          <p className={styles.meta}>No open reports on this listing.</p>
        ) : (
          <div className={styles.actions}>
            <div className={styles.actionGroup}>
              <Link to={`/admin/events/${eventId}/edit`} className={styles.button}>
                Wrong info: edit listing
              </Link>
              <button
                type="button"
                className={styles.button}
                disabled={!actionsReady}
                onClick={() => openAction({ kind: 'updated' })}
              >
                Mark updated
              </button>
            </div>
            {live?.status === 'CANCELLED' ? (
              <button
                type="button"
                className={styles.button}
                disabled={!actionsReady}
                onClick={() => openAction({ kind: 'cancelled-resolve' })}
              >
                Resolve as cancelled
              </button>
            ) : (
              <button
                type="button"
                className={styles.dangerButton}
                disabled={!actionsReady || token === null || live?.status === 'DRAFT'}
                onClick={() => openAction({ kind: 'cancel' })}
              >
                Actually cancelled
              </button>
            )}
            {live?.status === 'DRAFT' ? (
              <button
                type="button"
                className={styles.button}
                disabled={!actionsReady}
                onClick={() => openAction({ kind: 'unpublished-resolve' })}
              >
                Resolve as unpublished
              </button>
            ) : (
              <button
                type="button"
                className={styles.dangerButton}
                disabled={!actionsReady || token === null}
                onClick={() => openAction({ kind: 'unpublish' })}
              >
                Spam or scam: unpublish
              </button>
            )}
            <button
              type="button"
              className={styles.button}
              disabled={!actionsReady}
              onClick={() => setMerging({ keep: { id: eventId, title, status: live?.status } })}
            >
              Duplicate: merge
            </button>
            {duplicateTargets.map((targetId) => (
              <KeepOtherButton
                key={targetId}
                targetId={targetId}
                disabled={!actionsReady}
                onOpen={(keep) => setMerging({ keep, initialTarget: { id: eventId, title } })}
              />
            ))}
            {hiddenTargets > 0 && (
              <p className={styles.meta}>
                +{hiddenTargets} more {hiddenTargets === 1 ? 'listing' : 'listings'} named
              </p>
            )}
            <button
              type="button"
              className={styles.button}
              disabled={!actionsReady}
              onClick={() => openAction({ kind: 'already-fixed' })}
            >
              Already fixed
            </button>
            <button
              type="button"
              className={styles.dangerButton}
              disabled={!actionsReady}
              onClick={() => openAction({ kind: 'dismiss-all' })}
            >
              Not valid: dismiss all
            </button>
            <button
              type="button"
              className={styles.button}
              disabled={!actionsReady}
              onClick={() => openAction({ kind: 'resolve-all' })}
            >
              Resolve all...
            </button>
          </div>
        )}
        {live?.status === 'DRAFT' && openReports.length > 0 && (
          <p className={styles.meta}>
            This listing is unpublished; cancelling would make it public, so that action is off.
          </p>
        )}
        {openReports.length > 0 && (
          <p className={styles.meta}>
            &quot;Duplicate: merge&quot; keeps this listing and merges the one you pick into it.
            When a report names another listing, &quot;Keep the other listing&quot; merges this one
            into it.
          </p>
        )}
      </section>

      <ul className={styles.list}>
        {openReports.map((report) => (
          <ReportCard
            key={report.id}
            report={report}
            venue={liveVenue}
            disabled={busy}
            onResolve={() => openAction({ kind: 'one-resolve', report })}
            onDismiss={() => openAction({ kind: 'one-dismiss', report })}
          />
        ))}
      </ul>

      <section aria-label="Closed reports" className={styles.section}>
        <h2 className={styles.sectionTitle}>Closed reports</h2>
        <div className={styles.actionGroup}>
          <button
            type="button"
            className={historyStatus === 'RESOLVED' ? styles.tabActive : styles.tab}
            aria-pressed={historyStatus === 'RESOLVED'}
            onClick={() => showHistory('RESOLVED')}
          >
            Resolved
          </button>
          <button
            type="button"
            className={historyStatus === 'DISMISSED' ? styles.tabActive : styles.tab}
            aria-pressed={historyStatus === 'DISMISSED'}
            onClick={() => showHistory('DISMISSED')}
          >
            Dismissed
          </button>
        </div>
        {historyStatus !== null &&
          (historyQuery.isLoading ? (
            <LoadingSpinner size="sm" />
          ) : historyQuery.isError && historyReports.length === 0 ? (
            <p className={styles.error}>Couldn&apos;t load these reports.</p>
          ) : historyReports.length === 0 ? (
            <p className={styles.meta}>None.</p>
          ) : (
            <>
              <ul className={styles.list}>
                {historyReports.map((report) => (
                  <ReportCard key={report.id} report={report} venue={liveVenue} disabled />
                ))}
              </ul>
              {historyQuery.hasNextPage && (
                <button
                  type="button"
                  className={styles.secondaryButton}
                  disabled={historyQuery.isFetchingNextPage}
                  onClick={() => void historyQuery.fetchNextPage()}
                >
                  Load more
                </button>
              )}
            </>
          ))}
      </section>

      {spec && (
        <ReportActionDialog
          key={spec.report?.id ?? spec.kind}
          title={ACTIONS[spec.kind].title}
          message={dialogMessage(spec, title, spec.frozen?.scope ?? null)}
          confirmLabel={ACTIONS[spec.kind].confirmLabel}
          tone={ACTIONS[spec.kind].tone}
          resolutionChoices={ACTIONS[spec.kind].choices}
          isSubmitting={busy}
          errorMessage={dialogError ?? (drifted ? DRIFT_MESSAGE : null)}
          onSubmit={(input) => void submit(input)}
          onCancel={closeDialog}
        />
      )}

      {merging !== null && (
        <MergeEventModal
          keepEvent={merging.keep}
          initialTarget={merging.initialTarget}
          keepStatus={merging.keep.status}
          onClose={() => setMerging(null)}
          onMerged={(mergedEventId) => {
            const keepId = merging.keep.id;
            // Only when the listing merged away is this one (the admin may have swapped the target).
            const thisListingMergedAway = mergedEventId.toLowerCase() === eventId;
            setMerging(null);
            if (thisListingMergedAway) {
              // This listing is gone; its reports moved to the one kept.
              navigate(`/admin/reports/${keepId}`);
              return;
            }
            if (merging.initialTarget !== undefined) {
              // The admin swapped the target: another listing went into the one kept, nothing here changed.
              setNotice(`Merged the selected listing into ${merging.keep.title}.`);
              return;
            }
            setNotice(
              'Merged. Duplicate reports that named the merged listing were closed automatically. Other open reports are still open: close them with Resolve all.',
            );
          }}
        />
      )}
    </div>
  );
}

/** The route element. Keyed by the URL id so a different event remounts the page: no dialog, retry state
 * or in-flight guard carries over. A malformed id never reaches the API. */
export default function AdminEventReports() {
  const { eventId } = useParams<{ eventId: string }>();
  if (!isUuid(eventId)) {
    return <EmptyState title="Event not found" description="That is not a valid event id." />;
  }
  const id = eventId.toLowerCase();
  return <AdminEventReportsInner key={id} eventId={id} />;
}
