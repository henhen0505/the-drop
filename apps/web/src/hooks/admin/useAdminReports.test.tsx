import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import MockAdapter from 'axios-mock-adapter';
import type { AdminReportView, ReportQueueItem } from '@the-drop/types';
import { ApiRequestError, apiClient } from '../../services/api';
import {
  BULK_MAX_REPORT_IDS,
  NOTE_MAX_LENGTH,
  bulkBody,
  eventReportRows,
  isDefiniteRefusal,
  noteProblem,
  planBulkScope,
  queueEvents,
  reportWriteError,
  resolutionMismatch,
  uniqueBy,
  useBulkResolveReports,
  useEventHasOpenReport,
  useEventReports,
  useQuickEventPatch,
  useReportQueue,
  useReviewReport,
} from './useAdminReports';

const EVENT_ID = 'abcdefab-abcd-4bcd-8bcd-abcdefabcdef';
const REPORT_ID = '11111111-1111-4111-8111-111111111111';

function report(id: string, createdAt: string): AdminReportView {
  return { id, createdAt } as AdminReportView;
}

function queueItem(id: string): ReportQueueItem {
  return { event: { id } } as ReportQueueItem;
}

function apiError(status: number, message: string, details?: unknown, code = 'CONFLICT') {
  return { status, body: { error: { code, message, details } } };
}

describe('admin report hooks', () => {
  let apiMock: MockAdapter;
  let queryClient: QueryClient;

  beforeEach(() => {
    apiMock = new MockAdapter(apiClient);
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  });

  afterEach(() => {
    apiMock.restore();
  });

  function wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
  }

  describe('useReportQueue', () => {
    it('sends only the filters that are set, and follows the cursor', async () => {
      apiMock
        .onGet('/admin/reports/queue')
        .replyOnce(200, { data: [queueItem('a')], cursor: 'next' })
        .onGet('/admin/reports/queue')
        .replyOnce(200, { data: [queueItem('b')], cursor: null });

      const { result } = renderHook(() => useReportQueue({ reason: 'SCAM', severe: true }), {
        wrapper,
      });
      await waitFor(() => expect(result.current.isSuccess).toBe(true));
      expect(apiMock.history.get[0]?.params).toEqual({
        reason: 'SCAM',
        severe: true,
        cursor: undefined,
      });

      await act(async () => {
        await result.current.fetchNextPage();
      });
      expect(apiMock.history.get[1]?.params.cursor).toBe('next');
    });

    it('treats a blank reason and severe=false as no filter, sharing one cache entry', async () => {
      apiMock.onGet('/admin/reports/queue').reply(200, { data: [], cursor: null });

      const first = renderHook(() => useReportQueue({ reason: '', severe: false }), { wrapper });
      await waitFor(() => expect(first.result.current.isSuccess).toBe(true));
      const second = renderHook(() => useReportQueue({}), { wrapper });
      await waitFor(() => expect(second.result.current.isSuccess).toBe(true));

      expect(
        queryClient.getQueryCache().findAll({ queryKey: ['admin-reports', 'queue'] }),
      ).toHaveLength(1);
      expect(apiMock.history.get[0]?.params).toEqual({
        reason: undefined,
        severe: undefined,
        cursor: undefined,
      });
    });
  });

  describe('dedupe', () => {
    it('keeps the first copy of an event that repeats across pages', () => {
      const pages = [
        { data: [queueItem('a'), queueItem('b')] },
        { data: [queueItem('b'), queueItem('c')] },
      ];
      expect(queueEvents(pages).map((item) => item.event.id)).toEqual(['a', 'b', 'c']);
    });

    it('dedupes report rows by id', () => {
      const pages = [{ data: [report('1', 'x'), report('2', 'x')] }, { data: [report('2', 'x')] }];
      expect(eventReportRows(pages).map((row) => row.id)).toEqual(['1', '2']);
      expect(uniqueBy([1, 1, 2], String)).toEqual([1, 2]);
    });
  });

  describe('useEventReports', () => {
    it('asks for one event and one status at the page limit, with the id lowercased', async () => {
      apiMock.onGet('/admin/reports').reply(200, { data: [], cursor: null });
      const { result } = renderHook(() => useEventReports(EVENT_ID.toUpperCase(), 'OPEN'), {
        wrapper,
      });
      await waitFor(() => expect(result.current.isSuccess).toBe(true));
      expect(apiMock.history.get[0]?.params).toEqual({
        eventId: EVENT_ID,
        status: 'OPEN',
        limit: 100,
        cursor: undefined,
      });
    });

    it('is not sent for a malformed id or while disabled', () => {
      apiMock.onGet('/admin/reports').reply(200, { data: [], cursor: null });
      renderHook(() => useEventReports('nope', 'OPEN'), { wrapper });
      renderHook(() => useEventReports(EVENT_ID, 'RESOLVED', { enabled: false }), { wrapper });
      expect(apiMock.history.get).toHaveLength(0);
    });
  });

  describe('useEventHasOpenReport', () => {
    it('is true when one OPEN report comes back, and is not sent for a bad id', async () => {
      apiMock.onGet('/admin/reports').reply(200, { data: [report('1', 'x')], cursor: null });
      const { result } = renderHook(() => useEventHasOpenReport(EVENT_ID), { wrapper });
      await waitFor(() => expect(result.current.data).toBe(true));
      expect(apiMock.history.get[0]?.params).toEqual({
        eventId: EVENT_ID,
        status: 'OPEN',
        limit: 1,
      });

      apiMock.resetHistory();
      renderHook(() => useEventHasOpenReport('nope'), { wrapper });
      expect(apiMock.history.get).toHaveLength(0);
    });
  });

  describe('planBulkScope (R-1)', () => {
    function reports(count: number): AdminReportView[] {
      return Array.from({ length: count }, (_, index) =>
        report(`id-${index}`, new Date(Date.UTC(2026, 10, 1, 0, 0, count - index)).toISOString()),
      );
    }

    it('names the reports when there are 50 or fewer', () => {
      const scope = planBulkScope(reports(BULK_MAX_REPORT_IDS));
      expect(scope?.kind).toBe('ids');
      expect(scope?.kind === 'ids' && scope.reportIds).toHaveLength(50);
    });

    it('sends the newest createdAt, as written, when there are more than 50', () => {
      const rows = reports(51);
      // Newest is not first here, so the max has to be found, not assumed.
      const shuffled = [...rows.slice(10), ...rows.slice(0, 10)];
      const scope = planBulkScope(shuffled);
      expect(scope).toEqual({
        kind: 'bound',
        filedAtOrBefore: rows[0]?.createdAt,
        count: 51,
      });
    });

    it('has no scope for no reports', () => {
      expect(planBulkScope([])).toBeNull();
    });

    it('builds a body with reportIds or filedAtOrBefore, never both', () => {
      const ids = bulkBody(
        EVENT_ID.toUpperCase(),
        { kind: 'ids', reportIds: ['a'], count: 1 },
        { status: 'DISMISSED' },
      );
      expect(ids).toEqual({ eventId: EVENT_ID, status: 'DISMISSED', reportIds: ['a'] });
      const bound = bulkBody(
        EVENT_ID,
        { kind: 'bound', filedAtOrBefore: '2026-11-01T00:00:00.123Z', count: 60 },
        { status: 'RESOLVED', resolution: 'ALREADY_FIXED', note: 'n' },
      );
      expect(bound).toEqual({
        eventId: EVENT_ID,
        status: 'RESOLVED',
        resolution: 'ALREADY_FIXED',
        note: 'n',
        filedAtOrBefore: '2026-11-01T00:00:00.123Z',
      });
    });
  });

  describe('noteProblem', () => {
    it('accepts a note of exactly the limit and trims before counting', () => {
      expect(noteProblem('a'.repeat(NOTE_MAX_LENGTH))).toBeNull();
      expect(noteProblem(`  ${'a'.repeat(NOTE_MAX_LENGTH)}  `)).toBeNull();
      expect(noteProblem('')).toBeNull();
    });

    it('rejects one character over and a NUL byte', () => {
      expect(noteProblem('a'.repeat(NOTE_MAX_LENGTH + 1))).toMatch(/too long/);
      expect(noteProblem(`ok${String.fromCharCode(0)}`)).toMatch(/NUL/);
    });
  });

  describe('error copy', () => {
    function mismatch(resolution: string) {
      return new ApiRequestError(
        {
          error: {
            code: 'CONFLICT',
            message:
              'EVENT_UPDATED needs an admin edit or merge of the event after the report was filed',
            details: { reason: 'RESOLUTION_MISMATCH', resolution },
          },
        },
        409,
      );
    }

    it('explains a RESOLUTION_MISMATCH for an edit-based resolution', () => {
      expect(resolutionMismatch(mismatch('EVENT_UPDATED'))).toBe('EVENT_UPDATED');
      const text = reportWriteError(mismatch('EVENT_UPDATED'));
      expect(text).toContain('EVENT_UPDATED needs an admin edit or merge');
      expect(text).toContain(
        'No edit after the newest report; edit the listing first, or use Already fixed.',
      );
    });

    it('explains a RESOLUTION_MISMATCH for a status-based resolution', () => {
      expect(reportWriteError(mismatch('EVENT_CANCELLED'))).toContain(
        'Change the listing first, or use Already fixed.',
      );
    });

    it('tells an edit apart from a merge in the EVENT_MERGED hint', () => {
      const text = reportWriteError(mismatch('EVENT_MERGED'));
      expect(text).toContain('merge the duplicate first, or use Already fixed');
      expect(text).not.toContain('edit the listing first');
    });

    it('treats only a 4xx envelope as a definite refusal', () => {
      const make = (status: number) =>
        new ApiRequestError({ error: { code: 'X', message: 'm' } }, status);
      expect(isDefiniteRefusal(make(400))).toBe(true);
      expect(isDefiniteRefusal(make(409))).toBe(true);
      expect(isDefiniteRefusal(make(499))).toBe(true);
      expect(isDefiniteRefusal(make(500))).toBe(false);
      expect(isDefiniteRefusal(make(503))).toBe(false);
      expect(isDefiniteRefusal(new Error('Network Error'))).toBe(false);
    });

    it('reads the retryable 409 and other errors', () => {
      const retry = new ApiRequestError(
        { error: { code: 'CONFLICT', message: 'Another change was in progress; retry' } },
        409,
      );
      expect(reportWriteError(retry)).toBe('Another change was in progress. Try again.');
      const other = new ApiRequestError(
        { error: { code: 'CONFLICT', message: 'Report has already been reviewed' } },
        409,
      );
      expect(resolutionMismatch(other)).toBeNull();
      expect(reportWriteError(other)).toBe('Report has already been reviewed');
      expect(reportWriteError(new Error('x'))).toBe('Something went wrong. Try again.');
    });
  });

  describe('writes', () => {
    it('PATCHes one report at a lowercased id', async () => {
      apiMock.onPatch(`/admin/reports/${REPORT_ID}`).reply(200, { data: { id: REPORT_ID } });
      const { result } = renderHook(() => useReviewReport(), { wrapper });
      await act(async () => {
        await result.current.mutateAsync({
          id: REPORT_ID.toUpperCase(),
          body: { status: 'DISMISSED', note: 'spam' },
        });
      });
      expect(JSON.parse(apiMock.history.patch[0]?.data as string)).toEqual({
        status: 'DISMISSED',
        note: 'spam',
      });
    });

    it('sends the event token exactly as given, microseconds included', async () => {
      const token = '2026-11-01T12:00:00.123456Z';
      apiMock.onPatch(`/admin/events/${EVENT_ID}`).reply(200, { data: {} });
      const { result } = renderHook(() => useQuickEventPatch(EVENT_ID.toUpperCase()), { wrapper });
      await act(async () => {
        await result.current.mutateAsync({ status: 'CANCELLED', expectedUpdatedAt: token });
      });
      expect(JSON.parse(apiMock.history.patch[0]?.data as string)).toEqual({
        status: 'CANCELLED',
        expectedUpdatedAt: token,
      });
    });

    it.each([
      ['success', 200],
      ['a 409', 409],
    ])(
      'invalidates the queue, event reports, event detail and list on %s',
      async (_name, status) => {
        const failure = apiError(409, 'Report has already been reviewed');
        apiMock
          .onPost('/admin/reports/resolve')
          .reply(
            status,
            status === 200 ? { data: { resolvedCount: 1, reportIds: [REPORT_ID] } } : failure.body,
          );
        const spy = vi.spyOn(queryClient, 'invalidateQueries');
        const { result } = renderHook(() => useBulkResolveReports(), { wrapper });
        await act(async () => {
          await result.current
            .mutateAsync({
              eventId: EVENT_ID,
              status: 'RESOLVED',
              resolution: 'ALREADY_FIXED',
              reportIds: [REPORT_ID],
            })
            .catch(() => undefined);
        });
        const keys = spy.mock.calls.map((call) => (call[0]?.queryKey as string[])[0]);
        expect(keys).toEqual(
          expect.arrayContaining(['admin-reports', 'admin-event', 'admin-events']),
        );
      },
    );

    it('invalidates after a failed single review and a failed event PATCH too', async () => {
      apiMock
        .onPatch(`/admin/reports/${REPORT_ID}`)
        .reply(409, { error: { code: 'CONFLICT', message: 'x' } });
      apiMock
        .onPatch(`/admin/events/${EVENT_ID}`)
        .reply(409, { error: { code: 'CONFLICT', message: 'x' } });
      const spy = vi.spyOn(queryClient, 'invalidateQueries');
      const review = renderHook(() => useReviewReport(), { wrapper });
      const patch = renderHook(() => useQuickEventPatch(EVENT_ID), { wrapper });
      await act(async () => {
        await review.result.current
          .mutateAsync({ id: REPORT_ID, body: { status: 'DISMISSED' } })
          .catch(() => undefined);
      });
      expect(spy.mock.calls.length).toBe(3);
      await act(async () => {
        await patch.result.current
          .mutateAsync({ status: 'DRAFT', expectedUpdatedAt: 't' })
          .catch(() => undefined);
      });
      expect(spy.mock.calls.length).toBe(6);
    });
  });
});
