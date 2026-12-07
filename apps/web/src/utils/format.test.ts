import { describe, expect, it } from 'vitest';
import { formatDoorTime } from './format';

describe('formatDoorTime', () => {
  it.each([
    ['21:00:00', '9:00 PM'],
    ['00:30:00', '12:30 AM'],
    ['12:00', '12:00 PM'],
    ['09:05:00', '9:05 AM'],
    ['23:59:59', '11:59 PM'],
  ])('formats %s as %s', (input, expected) => {
    expect(formatDoorTime(input)).toBe(expected);
  });

  it.each(['', 'late', '25:00:00', '21:60', '9pm', '21:00:00:00'])(
    'returns malformed input %j unchanged',
    (input) => {
      expect(formatDoorTime(input)).toBe(input);
    },
  );
});
