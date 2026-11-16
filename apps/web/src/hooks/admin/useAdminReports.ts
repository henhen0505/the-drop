import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
  type QueryClient,
} from '@tanstack/react-query';
import type {
  AdminEventDetail,
  AdminReportView,
  BulkReviewReportsInput,
  BulkReviewReportsResult,
  ConflictReason,
  ReportQueueItem,
  ReportReason,
  ReportResolution,
  ReportStatus,
  ReviewReportInput,
  UpdateAdminEventInput,
} from '@the-drop/types';
import { api, ApiRequestError, conflictDetails, isRetryableConflict } from '../../services/api';
import { isUuid } from '../../utils/uuid';

/** Prefix of every admin reports query (the queue and each event's report lists). */
export const ADMIN_REPORTS_KEY = ['admin-reports'] as const;

/** Server limits (report-review.validation.ts). */
export const NOTE_MAX_LENGTH = 2000;
export const BULK_MAX_REPORT_IDS = 50;
export const REPORTS_PAGE_SIZE = 100;

export interface ReportQueueFilters {
  reason?: ReportReason | '';
  severe?: boolean;
}

/** GET /admin/reports/queue: events with OPEN reports, oldest first, cursor-paged. */
export function useReportQueue(filters: ReportQueueFilters = {}) {
  // Canonical params: a blank reason and severe=false both mean "no filter", so they share one entry.
  const params = { reason: filters.reason || undefined, severe: filters.severe ? true : undefined };
  return useInfiniteQuery({
    queryKey: [...ADMIN_REPORTS_KEY, 'queue', params],
    queryFn: ({ pageParam }) =>
      api.cursor<ReportQueueItem>('/admin/reports/queue', {
        params: { ...params, cursor: pageParam },
      }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (lastPage) => lastPage.cursor ?? undefined,
  });
}

/** Drops a repeat of an earlier item. The queue's keyset is over an aggregate that moves as reports are
 * filed, closed or merged, so an event can come back on a later page; the first copy wins. */
export function uniqueBy<T>(items: readonly T[], key: (item: T) => string): T[] {
  const seen = new Set<string>();
  const result: T[] = [];
  for (const item of items) {
    const id = key(item);
    if (seen.has(id)) continue;
    seen.add(id);
    result.push(item);
  }
  return result;
}

/** Every queue event across the loaded pages, once each. */
export function queueEvents(pages: readonly { data: ReportQueueItem[] }[] | undefined) {
  return uniqueBy(pages?.flatMap((page) => page.data) ?? [], (item) => item.event.id);
}

/** GET /admin/reports?eventId=&status=: one event's reports, newest first, cursor-paged. */
export function useEventReports(
  eventId: string,
  status: ReportStatus,
  options: { enabled?: boolean } = {},
) {
  const id = eventId.toLowerCase();
  return useInfiniteQuery({
    queryKey: [...ADMIN_REPORTS_KEY, 'event', id, status],
    queryFn: ({ pageParam }) =>
      api.cursor<AdminReportView>('/admin/reports', {
        params: { eventId: id, status, limit: REPORTS_PAGE_SIZE, cursor: pageParam },
      }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (lastPage) => lastPage.cursor ?? undefined,
    enabled: isUuid(id) && (options.enabled ?? true),
  });
}

/** Every report across the loaded pages, once each (a page boundary can repeat a row that moved). */
export function eventReportRows(pages: readonly { data: AdminReportView[] }[] | undefined) {
  return uniqueBy(pages?.flatMap((page) => page.data) ?? [], (report) => report.id);
}

/** Whether an event has at least one OPEN report (for the banner on the event form). */
export function useEventHasOpenReport(eventId: string | undefined) {
  const id = eventId?.toLowerCase();
  return useQuery({
    queryKey: [...ADMIN_REPORTS_KEY, 'has-open', id],
    queryFn: async () => {
      const page = await api.cursor<AdminReportView>('/admin/reports', {
        params: { eventId: id, status: 'OPEN', limit: 1 },
      });
      return page.data.length > 0;
    },
    enabled: isUuid(id),
  });
}

/** After any write the queue, the event's reports, the event detail and the event list are all stale. */
function invalidateAfterWrite(queryClient: QueryClient) {
  void queryClient.invalidateQueries({ queryKey: ADMIN_REPORTS_KEY });
  void queryClient.invalidateQueries({ queryKey: ['admin-event'] });
  void queryClient.invalidateQueries({ queryKey: ['admin-events'] });
}

/** PATCH /admin/reports/:id: close one report. */
export function useReviewReport() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, body }: { id: string; body: ReviewReportInput }) =>
      api.patch<AdminReportView>(`/admin/reports/${id.toLowerCase()}`, body),
    // onSettled: a 409 (already closed, resolution mismatch) means what is on screen is stale too.
    onSettled: () => invalidateAfterWrite(queryClient),
  });
}

/** POST /admin/reports/resolve: close several reports on one event. */
export function useBulkResolveReports() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: BulkReviewReportsInput) =>
      api.post<BulkReviewReportsResult>('/admin/reports/resolve', body),
    onSettled: () => invalidateAfterWrite(queryClient),
  });
}

/** PATCH /admin/events/:id for a quick action. `expectedUpdatedAt` is the opaque `event.updatedAt` of the
 * report view, sent as given. */
export function useQuickEventPatch(eventId: string) {
  const queryClient = useQueryClient();
  const id = eventId.toLowerCase();
  return useMutation({
    mutationFn: (input: UpdateAdminEventInput) =>
      api.patch<AdminEventDetail>(`/admin/events/${id}`, input),
    onSettled: () => invalidateAfterWrite(queryClient),
  });
}

/** The note rule shared with the server: trimmed, at most 2000 characters, no NUL byte. */
export function noteProblem(note: string): string | null {
  if (note.includes(String.fromCharCode(0))) return 'The note cannot contain a NUL character.';
  if (note.trim().length > NOTE_MAX_LENGTH) {
    return `The note is too long (at most ${NOTE_MAX_LENGTH} characters).`;
  }
  return null;
}

/** How a "close every open report" request names its reports (design addendum R-1). */
export type BulkScope =
  | { kind: 'ids'; reportIds: string[]; count: number }
  | { kind: 'bound'; filedAtOrBefore: string; count: number };

/**
 * The scope for closing every OPEN report the admin has loaded. At most 50: name them (`reportIds` wins
 * server-side, so nothing unseen closes). More: the server takes at most 50 ids, so send the newest
 * `createdAt` shown as `filedAtOrBefore`, copied as is; the caller must have loaded every OPEN report.
 */
export function planBulkScope(reports: readonly AdminReportView[]): BulkScope | null {
  const first = reports[0];
  if (!first) return null;
  if (reports.length <= BULK_MAX_REPORT_IDS) {
    return { kind: 'ids', reportIds: reports.map((report) => report.id), count: reports.length };
  }
  let newest = first.createdAt;
  for (const report of reports) {
    // Same-format millisecond ISO text; Date.parse is only used to order two of them.
    if (Date.parse(report.createdAt) > Date.parse(newest)) newest = report.createdAt;
  }
  return { kind: 'bound', filedAtOrBefore: newest, count: reports.length };
}

export function bulkBody(
  eventId: string,
  scope: BulkScope,
  decision: ReviewReportInput,
): BulkReviewReportsInput {
  const target =
    scope.kind === 'ids'
      ? { reportIds: scope.reportIds }
      : { filedAtOrBefore: scope.filedAtOrBefore };
  return { eventId: eventId.toLowerCase(), ...decision, ...target };
}

/** A response that says the request was refused and nothing was applied: a 4xx from the server. A network
 * error, a timeout or a 5xx may have been applied before the connection failed. */
export function isDefiniteRefusal(error: unknown): boolean {
  return (
    error instanceof ApiRequestError &&
    error.status !== undefined &&
    error.status >= 400 &&
    error.status < 500
  );
}

// Typed against ConflictReason so a rename there breaks this build.
const MISMATCH_REASON: ConflictReason = 'RESOLUTION_MISMATCH';

/** The resolution of a 409 RESOLUTION_MISMATCH, or null for any other error. */
export function resolutionMismatch(error: unknown): ReportResolution | null {
  const details = conflictDetails(error);
  if (details?.reason !== MISMATCH_REASON) return null;
  return typeof details.resolution === 'string' ? (details.resolution as ReportResolution) : null;
}

/** Admin-facing copy for a failed report write. */
export function reportWriteError(error: unknown): string {
  if (!(error instanceof ApiRequestError)) return 'Something went wrong. Try again.';
  if (isRetryableConflict(error)) return 'Another change was in progress. Try again.';
  const mismatch = resolutionMismatch(error);
  if (mismatch !== null) {
    // An edit never satisfies EVENT_MERGED: it needs a merge, so the hint differs.
    const hint =
      mismatch === 'EVENT_UPDATED'
        ? 'No edit after the newest report; edit the listing first, or use Already fixed.'
        : mismatch === 'EVENT_MERGED'
          ? 'No merge after the newest report; merge the duplicate first, or use Already fixed.'
          : 'Change the listing first, or use Already fixed.';
    return `${error.message}. ${hint}`;
  }
  return error.message;
}
