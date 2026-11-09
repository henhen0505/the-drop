import { describe, expect, it } from 'vitest';
import { isValidTimeZone } from '../../../src/utils/timezone';

describe('isValidTimeZone', () => {
  it('accepts IANA zone names', () => {
    expect(isValidTimeZone('America/New_York')).toBe(true);
    expect(isValidTimeZone('America/Los_Angeles')).toBe(true);
    expect(isValidTimeZone('America/Argentina/Buenos_Aires')).toBe(true);
    expect(isValidTimeZone('UTC')).toBe(true);
    expect(isValidTimeZone('Etc/UTC')).toBe(true);
  });

  it('accepts IANA aliases, which Intl and Postgres both know', () => {
    expect(isValidTimeZone('Asia/Calcutta')).toBe(true);
    expect(isValidTimeZone('Asia/Kolkata')).toBe(true);
    expect(isValidTimeZone('US/Eastern')).toBe(true);
  });

  it('accepts Etc/GMT+5, whose sign is inverted by design in IANA (it is UTC-5)', () => {
    expect(isValidTimeZone('Etc/GMT+5')).toBe(true);
  });

  it('rejects offset and POSIX-style strings that Postgres would read with the opposite sign', () => {
    for (const bad of [
      '+05:00',
      '-03:00',
      '+0530',
      'UTC+5',
      'UTC-5',
      'GMT-8',
      'GMT+8',
      'UTC+05:00',
    ]) {
      expect(isValidTimeZone(bad)).toBe(false);
    }
  });

  it('rejects garbage, wrong case, padding and the empty string without throwing', () => {
    for (const bad of [
      '',
      ' ',
      'Mars/Olympus_Mons',
      'Not/AZone',
      'america/new_york',
      ' America/New_York ',
      'EST',
      'garbage',
    ]) {
      expect(isValidTimeZone(bad)).toBe(false);
    }
    expect(isValidTimeZone(undefined as unknown as string)).toBe(false);
  });
});
