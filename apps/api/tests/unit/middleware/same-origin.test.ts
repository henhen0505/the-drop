import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Request, Response } from 'express';
import { config } from '../../../src/config/index';
import { rejectCrossSiteFetch, requireSameOrigin } from '../../../src/middleware/same-origin';
import { ForbiddenError } from '../../../src/utils/errors';

const FRONTEND = 'https://app.example.com';
const mutableConfig = config as { frontendUrl: string | undefined };
const originalFrontendUrl = mutableConfig.frontendUrl;

function run(headers: Record<string, string>): {
  blocked: boolean;
  next: ReturnType<typeof vi.fn>;
} {
  const next = vi.fn();
  try {
    requireSameOrigin({ headers } as unknown as Request, {} as Response, next);
    return { blocked: false, next };
  } catch (err) {
    expect(err).toBeInstanceOf(ForbiddenError);
    return { blocked: true, next };
  }
}

afterEach(() => {
  mutableConfig.frontendUrl = originalFrontendUrl;
});

describe('requireSameOrigin, FRONTEND_URL set', () => {
  // [Sec-Fetch-Site, Origin, blocked]
  const table: Array<[string | undefined, string | undefined, boolean]> = [
    [undefined, undefined, false],
    [undefined, FRONTEND, false],
    [undefined, 'https://evil.example', true],
    [undefined, 'null', true],
    ['same-origin', undefined, false],
    ['same-origin', FRONTEND, false],
    ['same-origin', 'https://evil.example', true],
    ['same-site', undefined, true],
    ['same-site', FRONTEND, true],
    ['cross-site', undefined, true],
    ['cross-site', FRONTEND, true],
    ['none', undefined, true],
    ['none', FRONTEND, true],
  ];

  it.each(table)('Sec-Fetch-Site=%s Origin=%s -> blocked=%s', (site, origin, blocked) => {
    mutableConfig.frontendUrl = FRONTEND;
    const headers: Record<string, string> = {};
    if (site !== undefined) headers['sec-fetch-site'] = site;
    if (origin !== undefined) headers.origin = origin;

    const result = run(headers);

    expect(result.blocked).toBe(blocked);
    expect(result.next).toHaveBeenCalledTimes(blocked ? 0 : 1);
  });

  it('compares against the origin of FRONTEND_URL, ignoring a trailing slash or path', () => {
    mutableConfig.frontendUrl = `${FRONTEND}/some/path/`;
    expect(run({ origin: FRONTEND }).blocked).toBe(false);
    expect(run({ origin: `${FRONTEND}/` }).blocked).toBe(true);
  });
});

describe('requireSameOrigin, FRONTEND_URL unset (dev)', () => {
  const table: Array<[string | undefined, string | undefined, boolean]> = [
    [undefined, undefined, false],
    [undefined, 'http://localhost:5173', false],
    [undefined, 'https://evil.example', false],
    ['same-origin', 'http://localhost:5173', false],
    ['same-site', 'http://localhost:5173', true],
    ['cross-site', undefined, true],
    ['none', undefined, true],
  ];

  it.each(table)('Sec-Fetch-Site=%s Origin=%s -> blocked=%s', (site, origin, blocked) => {
    mutableConfig.frontendUrl = undefined;
    const headers: Record<string, string> = {};
    if (site !== undefined) headers['sec-fetch-site'] = site;
    if (origin !== undefined) headers.origin = origin;

    expect(run(headers).blocked).toBe(blocked);
  });
});

describe('rejectCrossSiteFetch', () => {
  const table: Array<[string | undefined, boolean]> = [
    ['cross-site', true],
    ['same-site', true],
    ['same-origin', false],
    ['none', false],
    [undefined, false],
  ];

  it.each(table)('Sec-Fetch-Site=%s -> blocked=%s', (site, blocked) => {
    const headers: Record<string, string> = {};
    if (site !== undefined) headers['sec-fetch-site'] = site;
    const next = vi.fn();

    if (blocked) {
      expect(() =>
        rejectCrossSiteFetch({ headers } as unknown as Request, {} as Response, next),
      ).toThrow(ForbiddenError);
      expect(next).not.toHaveBeenCalled();
    } else {
      rejectCrossSiteFetch({ headers } as unknown as Request, {} as Response, next);
      expect(next).toHaveBeenCalledOnce();
    }
  });
});
