import { describe, expect, it } from 'vitest';
import {
  bulkResolveSchema,
  listReportsSchema,
  queueSchema,
  reviewReportSchema,
} from '../../../../src/modules/admin/report-review.validation';

const ID = '11111111-1111-4111-8111-111111111111';
const ID2 = '22222222-2222-4222-8222-222222222222';
const NUL = String.fromCharCode(0);

describe('reviewReportSchema', () => {
  const parse = (body: unknown) => reviewReportSchema.body.safeParse(body);

  it('requires a uuid report id', () => {
    expect(reviewReportSchema.params.safeParse({ id: ID }).success).toBe(true);
    expect(reviewReportSchema.params.safeParse({ id: 'queue' }).success).toBe(false);
  });

  it('requires a resolution when RESOLVED', () => {
    expect(parse({ status: 'RESOLVED' }).success).toBe(false);
    expect(parse({ status: 'RESOLVED', resolution: 'ALREADY_FIXED' }).success).toBe(true);
  });

  it('forbids a resolution when DISMISSED', () => {
    expect(parse({ status: 'DISMISSED' }).success).toBe(true);
    expect(parse({ status: 'DISMISSED', resolution: 'ALREADY_FIXED' }).success).toBe(false);
  });

  it('rejects OPEN, an unknown resolution and an unknown status', () => {
    expect(parse({ status: 'OPEN' }).success).toBe(false);
    expect(parse({ status: 'RESOLVED', resolution: 'FIXED_IT' }).success).toBe(false);
    expect(parse({}).success).toBe(false);
  });

  it('trims the note, caps it at 2000 after trimming, and rejects NUL', () => {
    const ok = parse({ status: 'DISMISSED', note: '  not a duplicate  ' });
    expect(ok.success && ok.data.note).toBe('not a duplicate');
    expect(parse({ status: 'DISMISSED', note: 'x'.repeat(2000) }).success).toBe(true);
    expect(parse({ status: 'DISMISSED', note: 'x'.repeat(2001) }).success).toBe(false);
    expect(parse({ status: 'DISMISSED', note: ` ${'x'.repeat(2000)} ` }).success).toBe(true);
    expect(parse({ status: 'DISMISSED', note: `a${NUL}b` }).success).toBe(false);
  });
});

describe('bulkResolveSchema', () => {
  const parse = (body: unknown) => bulkResolveSchema.body.safeParse(body);

  const FILED = '2026-11-01T12:00:00.123456Z';

  it('needs a uuid eventId', () => {
    expect(parse({ eventId: ID, status: 'DISMISSED', filedAtOrBefore: FILED }).success).toBe(true);
    expect(parse({ status: 'DISMISSED', filedAtOrBefore: FILED }).success).toBe(false);
    expect(parse({ eventId: 'nope', status: 'DISMISSED', filedAtOrBefore: FILED }).success).toBe(
      false,
    );
  });

  it('needs reportIds or filedAtOrBefore: closing everything unbounded is a 400', () => {
    expect(parse({ eventId: ID, status: 'DISMISSED' }).success).toBe(false);
    expect(parse({ eventId: ID, status: 'DISMISSED', reportIds: [ID] }).success).toBe(true);
  });

  it('filedAtOrBefore uses the strict timestamp rule', () => {
    const body = { eventId: ID, status: 'DISMISSED' };
    for (const ok of ['2026-11-01T12:00:00.123Z', FILED, '2026-11-01T12:00:00Z']) {
      expect(parse({ ...body, filedAtOrBefore: ok }).success, ok).toBe(true);
    }
    for (const bad of [
      '2026-02-30T00:00:00Z',
      '0000-01-01T00:00:00Z',
      '2026-11-01T12:00:00+02:00',
      `2026-11-01T12:00:00Z${NUL}`,
      'yesterday',
    ]) {
      expect(parse({ ...body, filedAtOrBefore: bad }).success, bad).toBe(false);
    }
  });

  it('keeps both when both are sent (the service lets reportIds win)', () => {
    const r = parse({ eventId: ID, status: 'DISMISSED', reportIds: [ID], filedAtOrBefore: FILED });
    expect(r.success && r.data.filedAtOrBefore).toBe(FILED);
  });

  it('applies the same resolution-iff-RESOLVED rule', () => {
    const w = { eventId: ID, filedAtOrBefore: '2026-11-01T12:00:00.123456Z' };
    expect(parse({ ...w, status: 'RESOLVED' }).success).toBe(false);
    expect(parse({ ...w, status: 'RESOLVED', resolution: 'EVENT_MERGED' }).success).toBe(true);
    expect(parse({ ...w, status: 'DISMISSED', resolution: 'EVENT_MERGED' }).success).toBe(false);
  });

  it('bounds reportIds to 1..50 and dedupes them', () => {
    const base = { eventId: ID, status: 'DISMISSED' };
    expect(parse({ ...base, reportIds: [] }).success).toBe(false);
    const ids = Array.from(
      { length: 50 },
      (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
    );
    expect(parse({ ...base, reportIds: ids }).success).toBe(true);
    expect(parse({ ...base, reportIds: [...ids, ID] }).success).toBe(false);
    expect(parse({ ...base, reportIds: ['x'] }).success).toBe(false);
    const dup = parse({ ...base, reportIds: [ID, ID, ID2, ID.toUpperCase()] });
    expect(dup.success && dup.data.reportIds).toEqual([ID, ID2]);
  });
});

describe('list and queue query schemas', () => {
  it('queue: filters, severe as a real boolean, limit coerced', () => {
    const parsed = queueSchema.query.parse({ reason: 'SCAM', severe: 'false', limit: '5' });
    expect(parsed).toEqual({ reason: 'SCAM', severe: false, limit: 5 });
    expect(queueSchema.query.parse({ severe: 'true' }).severe).toBe(true);
    expect(queueSchema.query.parse({}).severe).toBeUndefined();
  });

  it('queue: rejects a bad reason, severe value and limit', () => {
    expect(queueSchema.query.safeParse({ reason: 'BORING' }).success).toBe(false);
    expect(queueSchema.query.safeParse({ severe: 'yes' }).success).toBe(false);
    expect(queueSchema.query.safeParse({ severe: '1' }).success).toBe(false);
    expect(queueSchema.query.safeParse({ limit: '0' }).success).toBe(false);
    expect(queueSchema.query.safeParse({ limit: '101' }).success).toBe(false);
  });

  it('list: accepts every filter and rejects bad ids, statuses and reasons', () => {
    expect(
      listReportsSchema.query.safeParse({
        eventId: ID,
        reporterId: ID2,
        status: 'OPEN',
        reason: 'SPAM',
        limit: '10',
        cursor: 'abc',
      }).success,
    ).toBe(true);
    expect(listReportsSchema.query.safeParse({ eventId: 'x' }).success).toBe(false);
    expect(listReportsSchema.query.safeParse({ reporterId: 'x' }).success).toBe(false);
    expect(listReportsSchema.query.safeParse({ status: 'DONE' }).success).toBe(false);
    expect(listReportsSchema.query.safeParse({ reason: 'BORING' }).success).toBe(false);
  });
});
