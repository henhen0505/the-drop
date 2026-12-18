import { afterAll, describe, expect, it } from 'vitest';
import { pool } from '../../src/db/client';
import { eventLocalDate } from '../../src/modules/notifications/notification-keys';

// Real Postgres. The app's eventLocalDate() and migration 0009's
// to_char(starts_at AT TIME ZONE timezone, 'YYYY-MM-DD') must give the same date for IANA zones,
// including across DST, given the same tzdata version on both sides, or the re-keyed EVENT_TOMORROW
// rows would not match the keys the scan builds.
//
// Canonical names only: Debian 13's tzdata, which the postgres:16 image uses, moved legacy aliases
// such as Asia/Calcutta into tzdata-legacy, so Postgres there doesn't know them.

const ZONES = [
  'America/New_York',
  'America/Los_Angeles',
  'America/Chicago',
  'Europe/London',
  'Asia/Tokyo',
  'Asia/Kolkata',
  'Australia/Lord_Howe',
  'Etc/GMT+5',
  'UTC',
];

const INSTANTS = [
  '2026-03-08T04:30:00Z',
  '2026-03-08T07:30:00Z',
  '2026-03-29T00:30:00Z',
  '2026-10-25T00:30:00Z',
  '2026-11-01T03:59:00Z',
  '2026-11-01T04:00:00Z',
  '2026-11-01T06:30:00Z',
  '2026-11-07T03:00:00Z',
  '2026-12-31T23:59:00Z',
];

afterAll(async () => {
  await pool.end();
});

describe('eventLocalDate against real Postgres', () => {
  it('agrees with AT TIME ZONE for IANA zones across DST instants', async () => {
    const mismatches: string[] = [];
    for (const zone of ZONES) {
      for (const instant of INSTANTS) {
        const { rows } = await pool.query<{ d: string }>(
          `select to_char($1::timestamptz at time zone $2, 'YYYY-MM-DD') as d`,
          [instant, zone],
        );
        const app = eventLocalDate(new Date(instant), zone);
        if (rows[0]?.d !== app) mismatches.push(`${zone} ${instant}: pg ${rows[0]?.d}, app ${app}`);
      }
    }
    expect(mismatches).toEqual([]);
  });

  it('falls back to the UTC date for an offset string, which Postgres would read with the opposite sign', async () => {
    const instant = '2026-11-07T22:00:00Z';
    expect(eventLocalDate(new Date(instant), '+05:00')).toBe('2026-11-07');
    const { rows } = await pool.query<{ known: boolean }>(
      `select exists (select 1 from pg_timezone_names where name = $1) as known`,
      ['+05:00'],
    );
    // The migration only converts names in pg_timezone_names, so this row keeps its UTC-date key.
    expect(rows[0]?.known).toBe(false);
  });
});
