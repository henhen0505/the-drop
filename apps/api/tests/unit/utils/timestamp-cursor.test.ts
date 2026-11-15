import { describe, expect, it } from 'vitest';
import { ValidationError } from '../../../src/utils/errors';
import { decodeTimestampIdCursor, encodeCursor } from '../../../src/utils/pagination';

const ID = '550e8400-e29b-41d4-a716-446655440000';

describe('decodeTimestampIdCursor', () => {
  it('round-trips a timestamp and id under the named field', () => {
    const cursor = encodeCursor({ createdAt: '2026-10-01T00:00:00.000Z', id: ID });

    expect(decodeTimestampIdCursor(cursor, 'createdAt')).toEqual({
      at: '2026-10-01T00:00:00.000Z',
      id: ID,
    });
  });

  it('reads whichever field name it is told to', () => {
    const cursor = encodeCursor({ startsAt: '2026-10-01T00:00:00.000Z', id: ID });

    expect(decodeTimestampIdCursor(cursor, 'startsAt').at).toBe('2026-10-01T00:00:00.000Z');
    expect(() => decodeTimestampIdCursor(cursor, 'createdAt')).toThrow(ValidationError);
  });

  it('rejects garbage, a bad timestamp, a bad id, and missing parts', () => {
    expect(() => decodeTimestampIdCursor('not-a-cursor', 'createdAt')).toThrow(ValidationError);
    expect(() =>
      decodeTimestampIdCursor(encodeCursor({ createdAt: 'nope', id: ID }), 'createdAt'),
    ).toThrow(ValidationError);
    expect(() =>
      decodeTimestampIdCursor(
        encodeCursor({ createdAt: '2026-10-01T00:00:00.000Z', id: 'x' }),
        'createdAt',
      ),
    ).toThrow(ValidationError);
    expect(() =>
      decodeTimestampIdCursor(encodeCursor({ createdAt: '2026-10-01T00:00:00.000Z' }), 'createdAt'),
    ).toThrow(ValidationError);
    expect(() => decodeTimestampIdCursor(encodeCursor({ id: ID }), 'createdAt')).toThrow(
      ValidationError,
    );
  });

  it('rejects a number where a timestamp string is expected', () => {
    expect(() =>
      decodeTimestampIdCursor(encodeCursor({ createdAt: 12345, id: ID }), 'createdAt'),
    ).toThrow(ValidationError);
  });

  it('rejects a year outside 0001-9999, which Date.parse accepts but Postgres cannot cast', () => {
    for (const at of [
      '0000-06-01T00:00:00.000Z',
      '+010000-01-01T00:00:00.000Z',
      '-000001-01-01T00:00:00.000Z',
    ]) {
      expect(() =>
        decodeTimestampIdCursor(encodeCursor({ createdAt: at, id: ID }), 'createdAt'),
      ).toThrow(ValidationError);
    }
    for (const at of ['0001-01-01T00:00:00.000Z', '9999-12-31T23:59:59.999Z']) {
      expect(decodeTimestampIdCursor(encodeCursor({ createdAt: at, id: ID }), 'createdAt').at).toBe(
        at,
      );
    }
  });

  it('keeps a microsecond-precision timestamp as sent', () => {
    const at = '2026-10-01T00:00:00.123456Z';
    expect(decodeTimestampIdCursor(encodeCursor({ createdAt: at, id: ID }), 'createdAt').at).toBe(
      at,
    );
  });

  it('rejects timestamps Postgres cannot cast: rolled-over days, trailing NUL, odd formats', () => {
    const bad = [
      '2026-02-30T00:00:00Z',
      '2026-04-31T12:00:00.000Z',
      '2026-13-01T00:00:00Z',
      '2026-10-01T24:00:00Z',
      `2026-10-01T00:00:00.000Z${String.fromCharCode(0)}`,
      '2026-10-01T00:00:00.000Z ',
      '2026-10-01T00:00:00.1234567Z',
      '2026-10-01T00:00:00+02:00',
      '2026-10-01',
      'Oct 1 2026',
    ];
    for (const at of bad) {
      expect(
        () => decodeTimestampIdCursor(encodeCursor({ createdAt: at, id: ID }), 'createdAt'),
        at,
      ).toThrow(ValidationError);
    }
  });

  it('still decodes both encoders: toISOString (ms) and to_char (microseconds)', () => {
    for (const at of [
      new Date('2026-10-01T00:00:00.123Z').toISOString(),
      '2026-10-01T00:00:00.123456Z',
      '2026-10-01T00:00:00Z',
      '2024-02-29T23:59:59.999999Z',
    ]) {
      expect(decodeTimestampIdCursor(encodeCursor({ createdAt: at, id: ID }), 'createdAt').at).toBe(
        at,
      );
    }
  });
});
