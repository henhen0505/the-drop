import { describe, expect, it } from 'vitest';
import { ApiRequestError } from '../services/api';
import { reportErrorOutcome } from './report-errors';

function apiError(status: number, code: string, message: string, details?: unknown) {
  return new ApiRequestError({ error: { code, message, details } }, status);
}

const message = (text: string | RegExp) => ({
  kind: 'message',
  message: typeof text === 'string' ? text : (expect.stringMatching(text) as unknown),
});

describe('reportErrorOutcome', () => {
  it('400 bad duplicate target uses client copy, never the server text', () => {
    const outcome = reportErrorOutcome(
      apiError(400, 'VALIDATION_ERROR', 'duplicateOfEventId does not match a listing', {
        field: 'duplicateOfEventId',
      }),
    );
    expect(outcome).toEqual(message(/isn't a listing/));
    expect(JSON.stringify(outcome)).not.toMatch(/draft|does not match/i);
  });

  it('400 MALFORMED_REQUEST is generic', () => {
    expect(reportErrorOutcome(apiError(400, 'MALFORMED_REQUEST', 'x'))).toEqual(
      message(/couldn't be read/),
    );
  });

  it('401 maps to the account-gone copy', () => {
    expect(reportErrorOutcome(apiError(401, 'UNAUTHORIZED', 'jwt thing'))).toEqual(
      message(/account no longer exists/),
    );
  });

  it('404 maps to the event-gone copy', () => {
    expect(reportErrorOutcome(apiError(404, 'NOT_FOUND', 'x'))).toEqual(
      message(/no longer available/),
    );
  });

  it('409 with a reportId, and the race case without one, are already-reported', () => {
    const text = 'You already have an open report on this listing';
    expect(reportErrorOutcome(apiError(409, 'CONFLICT', text, { reportId: 'r1' }))).toEqual({
      kind: 'already-reported',
    });
    expect(reportErrorOutcome(apiError(409, 'CONFLICT', text))).toEqual({
      kind: 'already-reported',
    });
  });

  it('retryable 409 says to try again', () => {
    expect(
      reportErrorOutcome(apiError(409, 'CONFLICT', 'Another change was in progress; retry')),
    ).toEqual(message(/try again/i));
  });

  it('other 409 (the 10-open cap) and 429 show the server message', () => {
    expect(reportErrorOutcome(apiError(409, 'CONFLICT', 'cap text from server'))).toEqual(
      message('cap text from server'),
    );
    expect(reportErrorOutcome(apiError(429, 'RATE_LIMITED', 'limit text from server'))).toEqual(
      message('limit text from server'),
    );
  });

  it('a non-API error is generic', () => {
    expect(reportErrorOutcome(new Error('network'))).toEqual(message(/Couldn't send/));
  });
});
