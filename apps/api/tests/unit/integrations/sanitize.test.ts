import { describe, expect, it } from 'vitest';
import {
  JsonTooDeepError,
  MAX_JSON_DEPTH,
  sanitizeJson,
  sanitizeText,
} from '../../../src/integrations/sanitize';
import { isUuid } from '../../../src/utils/uuid';

function nested(depth: number): unknown {
  let value: unknown = 'leaf';
  for (let i = 0; i < depth; i++) value = [value];
  return value;
}

describe('sanitizeText', () => {
  // U1
  it('strips NUL', () => {
    expect(sanitizeText('a\u0000b')).toBe('ab');
    expect(sanitizeText('\u0000a\u0000\u0000b\u0000')).toBe('ab');
    expect(sanitizeText('\u0000\u0000\u0000')).toBe('');
  });

  // U2
  it('replaces each lone surrogate with U+FFFD and keeps valid pairs', () => {
    expect(sanitizeText('a\uD800b')).toBe('a\uFFFDb');
    expect(sanitizeText('a\uDC00b')).toBe('a\uFFFDb');
    expect(sanitizeText('\uDC00\uD800')).toBe('\uFFFD\uFFFD');
    expect(sanitizeText('ab\uD800')).toBe('ab\uFFFD');
    expect(sanitizeText('\uDC00ab')).toBe('\uFFFDab');
    expect(sanitizeText('a\uD83D\uDE00b')).toBe('a\uD83D\uDE00b');
  });

  it('turns every lone surrogate code unit into U+FFFD', () => {
    for (let unit = 0xd800; unit <= 0xdfff; unit++) {
      expect(sanitizeText(String.fromCharCode(unit))).toBe('\uFFFD');
    }
  });

  // U3
  it('well-forms before stripping NUL, so a NUL cannot join two halves into a pair', () => {
    expect(sanitizeText('\uD800\u0000\uDC00')).toBe('\uFFFD\uFFFD');
  });
});

describe('sanitizeJson', () => {
  // U4
  it('sanitizes object keys, last key in enumeration order wins on collision', () => {
    expect(sanitizeJson({ 'k\u0000': 1, 'j\uD800': 2 })).toEqual({ k: 1, 'j\uFFFD': 2 });
    expect(sanitizeJson({ a: 1, 'a\u0000': 2 })).toEqual({ a: 2 });
  });

  // U5
  it('walks arrays and objects, leaves other leaves alone', () => {
    const input = [{ list: ['a\u0000', { deep: ['\uD800x'] }], n: -0, t: true, z: null, k: 3.5 }];
    const out = sanitizeJson(input) as typeof input;
    expect(out).toEqual([{ list: ['a', { deep: ['\uFFFDx'] }], n: -0, t: true, z: null, k: 3.5 }]);
    expect(Object.is(out[0]!.n, -0)).toBe(true);
  });

  // U6
  it('returns clean subtrees by reference and rebuilds only dirty ancestors', () => {
    const clean = { a: ['x', { b: 'y' }], c: 1 };
    expect(sanitizeJson(clean)).toBe(clean);

    const cleanChild = { p: 'q' };
    const dirtyChild = { r: 's\u0000' };
    const root = { cleanChild, dirtyChild };
    const out = sanitizeJson(root);
    expect(out).not.toBe(root);
    expect(out.cleanChild).toBe(cleanChild);
    expect(out.dirtyChild).not.toBe(dirtyChild);
    expect(dirtyChild.r).toBe('s\u0000');
    expect(root.dirtyChild).toBe(dirtyChild);
  });

  // U7
  it('keeps an own __proto__ key as data and leaves the prototype alone', () => {
    const parsed = JSON.parse('{"__proto__":{"p":1},"n":"\\u0000"}') as Record<string, unknown>;
    const out = sanitizeJson(parsed);
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
    expect(Object.prototype.hasOwnProperty.call(out, '__proto__')).toBe(true);
    expect((out as { p?: unknown }).p).toBeUndefined();
    expect(out.n).toBe('');
  });

  // U8
  it('allows MAX_JSON_DEPTH and throws one past it', () => {
    expect(() => sanitizeJson(nested(MAX_JSON_DEPTH + 1))).not.toThrow();
    expect(() => sanitizeJson(nested(MAX_JSON_DEPTH + 2))).toThrow(JsonTooDeepError);
  });

  it('throws JsonTooDeepError without payload text in the message', () => {
    let value: unknown = ['SECRET-MARKER'];
    for (let i = 0; i < MAX_JSON_DEPTH + 5; i++) value = { k: value };
    try {
      sanitizeJson(value);
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(JsonTooDeepError);
      expect((err as Error).name).toBe('JsonTooDeepError');
      expect((err as Error).message).not.toContain('SECRET-MARKER');
    }
  });

  it('survives a 200,000-deep array with JsonTooDeepError, not RangeError', () => {
    expect(() => sanitizeJson(nested(200_000))).toThrow(JsonTooDeepError);
  });

  // U10
  it('produces JSON that holds no NUL escape and no lone surrogate escape', () => {
    const fixture = {
      'k\u0000ey\uD800': ['a\u0000', 'b\uDC00', '\uD800\u0000\uDC00', { z: '\uDBFF' }],
      ok: 'fine \uD83D\uDE00',
    };
    const json = JSON.stringify(sanitizeJson(fixture));
    expect(json).not.toContain('\\u0000');
    expect(json).not.toMatch(/\\ud[89a-f][0-9a-f]{2}/i);
    expect(json).toContain('\uD83D\uDE00');
  });
});

// U9
describe('isUuid', () => {
  it('accepts canonical uuids in either case', () => {
    expect(isUuid('123e4567-e89b-12d3-a456-426614174000')).toBe(true);
    expect(isUuid('123E4567-E89B-12D3-A456-426614174000')).toBe(true);
  });

  it('rejects everything else', () => {
    expect(isUuid('')).toBe(false);
    expect(isUuid('not-a-uuid')).toBe(false);
    expect(isUuid('{123e4567-e89b-12d3-a456-426614174000}')).toBe(false);
    expect(isUuid('123e4567e89b12d3a456426614174000')).toBe(false);
    expect(isUuid('123e4567-e89b-12d3-a456-426614174000\n')).toBe(false);
    expect(isUuid(null)).toBe(false);
    expect(isUuid(42)).toBe(false);
  });
});
