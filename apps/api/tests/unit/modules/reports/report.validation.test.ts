import { describe, expect, it } from 'vitest';
import { REPORT_REASONS } from '@the-drop/types';
import {
  createReportSchema,
  myReportsSchema,
} from '../../../../src/modules/reports/report.validation';

const EVENT_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_EVENT_ID = '22222222-2222-4222-8222-222222222222';

describe('createReportSchema params', () => {
  it('requires a uuid event id', () => {
    expect(createReportSchema.params.safeParse({ id: EVENT_ID }).success).toBe(true);
    expect(createReportSchema.params.safeParse({ id: 'knock2-mirage' }).success).toBe(false);
  });
});

describe('createReportSchema body', () => {
  const parse = (body: unknown) => createReportSchema.body.safeParse(body);

  it('accepts every reason except OTHER with no details', () => {
    for (const reason of REPORT_REASONS.filter((r) => r !== 'OTHER')) {
      expect(parse({ reason }).success, reason).toBe(true);
    }
  });

  it('rejects a NUL character in details, which Postgres text cannot store', () => {
    const nul = String.fromCharCode(0);
    expect(parse({ reason: 'SPAM', details: `bad${nul}text` }).success).toBe(false);
    expect(parse({ reason: 'OTHER', details: `long enough${nul} details` }).success).toBe(false);
    expect(parse({ reason: 'SPAM', details: 'fine text' }).success).toBe(true);
  });

  it('rejects an unknown reason', () => {
    expect(parse({ reason: 'BORING' }).success).toBe(false);
  });

  it('trims details and caps them at 1000 characters after trimming', () => {
    const trimmed = parse({ reason: 'WRONG_LINEUP', details: '  Headliner changed  ' });
    expect(trimmed.success && trimmed.data.details).toBe('Headliner changed');

    expect(parse({ reason: 'WRONG_LINEUP', details: `  ${'a'.repeat(1000)}  ` }).success).toBe(
      true,
    );
    expect(parse({ reason: 'WRONG_LINEUP', details: 'a'.repeat(1001) }).success).toBe(false);
  });

  it('requires at least 10 characters of details for OTHER, counted after trimming', () => {
    expect(parse({ reason: 'OTHER' }).success).toBe(false);
    expect(parse({ reason: 'OTHER', details: '         too short   ' }).success).toBe(false);
    expect(parse({ reason: 'OTHER', details: '123456789' }).success).toBe(false);
    expect(parse({ reason: 'OTHER', details: '1234567890' }).success).toBe(true);
  });

  it('allows duplicateOfEventId only with DUPLICATE', () => {
    expect(parse({ reason: 'DUPLICATE', duplicateOfEventId: OTHER_EVENT_ID }).success).toBe(true);
    expect(parse({ reason: 'DUPLICATE' }).success).toBe(true);
    for (const reason of REPORT_REASONS.filter((r) => r !== 'DUPLICATE')) {
      const details = reason === 'OTHER' ? 'long enough details' : undefined;
      expect(parse({ reason, details, duplicateOfEventId: OTHER_EVENT_ID }).success, reason).toBe(
        false,
      );
    }
  });

  it('requires duplicateOfEventId to be a uuid', () => {
    expect(parse({ reason: 'DUPLICATE', duplicateOfEventId: 'not-a-uuid' }).success).toBe(false);
  });

  it('does not compare duplicateOfEventId with the path id: that check lives in the service', () => {
    expect(parse({ reason: 'DUPLICATE', duplicateOfEventId: EVENT_ID }).success).toBe(true);
  });
});

describe('myReportsSchema', () => {
  it('accepts the documented filters and coerces limit', () => {
    const parsed = myReportsSchema.query.parse({ eventId: EVENT_ID, status: 'OPEN', limit: '20' });
    expect(parsed).toEqual({ eventId: EVENT_ID, status: 'OPEN', limit: 20 });
  });

  it('rejects a bad status, a non-uuid eventId and an out-of-range limit', () => {
    expect(myReportsSchema.query.safeParse({ status: 'DONE' }).success).toBe(false);
    expect(myReportsSchema.query.safeParse({ eventId: 'x' }).success).toBe(false);
    expect(myReportsSchema.query.safeParse({ limit: '0' }).success).toBe(false);
    expect(myReportsSchema.query.safeParse({ limit: '101' }).success).toBe(false);
  });
});
