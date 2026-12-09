import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('dotenv/config', () => ({}));

const JWT = 'test-secret-at-least-32-characters!';
const SECRET_A = 'throttle-secret-A-at-least-32-chars!';
const SECRET_B = 'throttle-secret-B-at-least-32-chars!';
const EMAIL = 'ada@example.com';
const OTHER = 'bob@example.com';
const HASH = '$2b$12$abcdefghijklmnopqrstuuABCDEFGHIJKLMNOPQRSTUVWXYZ01234';
const NEW_HASH = '$2b$12$zzzzzzzzzzzzzzzzzzzzzzuABCDEFGHIJKLMNOPQRSTUVWXYZ01234';
const NOW = new Date('2026-12-08T12:00:00.000Z');
const DAY = 86_400_000;

let savedEnv: NodeJS.ProcessEnv;

beforeEach(() => {
  savedEnv = { ...process.env };
  vi.resetModules();
});

afterEach(() => {
  process.env = savedEnv;
});

type Mod = typeof import('../../../../src/modules/auth/device-cookie');

async function loadWith(env: { secret: string; previous?: string }): Promise<Mod> {
  vi.resetModules();
  process.env.JWT_SECRET = JWT;
  process.env.LOGIN_THROTTLE_SECRET = env.secret;
  if (env.previous) process.env.LOGIN_THROTTLE_SECRET_PREVIOUS = env.previous;
  else delete process.env.LOGIN_THROTTLE_SECRET_PREVIOUS;
  return import('../../../../src/modules/auth/device-cookie');
}

const jar = (c: { name: string; value: string }) => ({ [c.name]: c.value });

describe('D1: round trip', () => {
  it('a cookie verifies for its email and hash and returns its nonce and kid', async () => {
    const m = await loadWith({ secret: SECRET_A });
    const issued = m.issueDeviceCookie(EMAIL, HASH, NOW);
    expect(issued.name).toMatch(/^dt_[0-9a-f]{16}$/);
    expect(issued.value).toMatch(/^v1\.[0-9a-f]{8}\.[A-Za-z0-9_-]{22}\.\d+\.[0-9a-f]{64}$/);
    const verified = m.verifyPresented(jar(issued), EMAIL, HASH, NOW);
    expect(verified).not.toBeNull();
    expect(verified?.nonce).toBe(issued.nonce);
    expect(verified?.kid).toBe(issued.value.split('.')[1]);
  });

  it('two issues give different nonces', async () => {
    const m = await loadWith({ secret: SECRET_A });
    expect(m.issueDeviceCookie(EMAIL, HASH, NOW).nonce).not.toBe(
      m.issueDeviceCookie(EMAIL, HASH, NOW).nonce,
    );
  });

  it('no cookie under this email name gives null', async () => {
    const m = await loadWith({ secret: SECRET_A });
    expect(m.verifyPresented({}, EMAIL, HASH, NOW)).toBeNull();
  });
});

describe('D2: key ids', () => {
  it('accepts the previous kid after a rotation and rejects an unknown kid', async () => {
    const a = await loadWith({ secret: SECRET_A });
    const old = a.issueDeviceCookie(EMAIL, HASH, NOW);
    const rotated = await loadWith({ secret: SECRET_B, previous: SECRET_A });
    const verified = rotated.verifyPresented(jar(old), EMAIL, HASH, NOW);
    expect(verified?.nonce).toBe(old.nonce);

    // A cookie from a secret the server no longer holds.
    const gone = await loadWith({ secret: SECRET_B });
    expect(gone.verifyPresented(jar(old), EMAIL, HASH, NOW)).toBeNull();
  });

  it('a kid swapped for another known kid fails the MAC', async () => {
    const a = await loadWith({ secret: SECRET_A });
    const rotated = await loadWith({ secret: SECRET_B, previous: SECRET_A });
    const old = a.issueDeviceCookie(EMAIL, HASH, NOW);
    const currentKid = rotated.issueDeviceCookie(EMAIL, HASH, NOW).value.split('.')[1] as string;
    const parts = old.value.split('.');
    parts[1] = currentKid;
    expect(rotated.verifyPresented({ [old.name]: parts.join('.') }, EMAIL, HASH, NOW)).toBeNull();
  });
});

describe('D3: rejections never throw', () => {
  const tamper = (value: string, index: number, replace: (part: string) => string) => {
    const parts = value.split('.');
    parts[index] = replace(parts[index] as string);
    return parts.join('.');
  };
  const flipLast = (s: string) => s.slice(0, -1) + (s.endsWith('a') ? 'b' : 'a');

  it('rejects each bad cookie and accepts the boundaries', async () => {
    const m = await loadWith({ secret: SECRET_A });
    const good = m.issueDeviceCookie(EMAIL, HASH, NOW);
    const verify = (p: Record<string, string>, email = EMAIL, hash = HASH) =>
      m.verifyPresented(p, email, hash, NOW);

    expect(verify(jar(good))).not.toBeNull();
    expect(verify(jar(good), OTHER)).toBeNull(); // wrong email
    expect(verify(jar(good), EMAIL, NEW_HASH)).toBeNull(); // changed hash
    expect(verify(jar(good), EMAIL, '')).toBeNull(); // empty hash
    expect(verify({ [good.name]: tamper(good.value, 2, flipLast) })).toBeNull(); // nonce
    expect(verify({ [good.name]: tamper(good.value, 4, flipLast) })).toBeNull(); // mac
    expect(verify({ [good.name]: tamper(good.value, 4, (s) => s.slice(0, 32)) })).toBeNull(); // short mac
    expect(
      verify({
        [good.name]: tamper(good.value, 3, () => String(Number(good.value.split('.')[3]) + 1)),
      }),
    ).toBeNull(); // iat
    expect(verify({ [good.name]: 'garbage' })).toBeNull();
    expect(verify({ [good.name]: '' })).toBeNull();
    expect(verify({ [good.name]: `${good.value}.extra` })).toBeNull(); // extra field
    expect(verify({ [good.name]: good.value.replace(/^v1/, 'v2') })).toBeNull();

    // iat: 90 days is the limit, 5 minutes of clock skew ahead
    const at = (offsetMs: number) => {
      const c = m.resignDeviceCookie(good.nonce, EMAIL, HASH, new Date(NOW.getTime() + offsetMs));
      return m.verifyPresented(jar(c), EMAIL, HASH, NOW);
    };
    expect(at(-89 * DAY)).not.toBeNull();
    expect(at(-91 * DAY)).toBeNull();
    expect(at(4 * 60_000)).not.toBeNull();
    expect(at(6 * 60_000)).toBeNull();
  });

  it("another email's valid cookie renamed to this email's cookie name fails", async () => {
    const m = await loadWith({ secret: SECRET_A });
    const mine = m.issueDeviceCookie(EMAIL, HASH, NOW);
    const theirs = m.issueDeviceCookie(OTHER, HASH, NOW);
    expect(m.verifyPresented({ [mine.name]: theirs.value }, EMAIL, HASH, NOW)).toBeNull();
  });
});

describe('D4: names', () => {
  it('is stable for one email, differs between emails, and the previous-key name is recognised', async () => {
    const a = await loadWith({ secret: SECRET_A });
    const n1 = a.issueDeviceCookie(EMAIL, HASH, NOW).name;
    expect(a.issueDeviceCookie(EMAIL, HASH, NOW).name).toBe(n1);
    expect(a.issueDeviceCookie(OTHER, HASH, NOW).name).not.toBe(n1);
    // Not one fixed name: a different secret also names it differently.
    const old = a.issueDeviceCookie(EMAIL, HASH, NOW);
    const rotated = await loadWith({ secret: SECRET_B, previous: SECRET_A });
    const fresh = rotated.issueDeviceCookie(EMAIL, HASH, NOW);
    expect(fresh.name).not.toBe(old.name);
    // The old cookie sits under the old key's name, and is still found.
    expect(rotated.verifyPresented(jar(old), EMAIL, HASH, NOW)?.nonce).toBe(old.nonce);
  });
});

describe('D5: re-sign', () => {
  it('keeps the nonce and the name, with a new iat and the current kid', async () => {
    const a = await loadWith({ secret: SECRET_A });
    const issued = a.issueDeviceCookie(EMAIL, HASH, NOW);
    const later = new Date(NOW.getTime() + 10 * DAY);
    const rotated = await loadWith({ secret: SECRET_B, previous: SECRET_A });
    const signed = rotated.resignDeviceCookie(issued.nonce, EMAIL, HASH, later);
    const parts = signed.value.split('.');
    expect(parts[2]).toBe(issued.nonce);
    expect(parts[3]).toBe(String(Math.floor(later.getTime() / 1000)));
    expect(parts[1]).toBe(rotated.issueDeviceCookie(EMAIL, HASH, NOW).value.split('.')[1]);
    expect(signed.name).toBe(rotated.issueDeviceCookie(EMAIL, HASH, NOW).name);
    expect(rotated.verifyPresented(jar(signed), EMAIL, HASH, later)?.nonce).toBe(issued.nonce);
  });
});

describe('D6: the cap on dt_* cookies', () => {
  /** n cookies of other emails, issued `i` days apart (oldest first), keyed by name. */
  const others = (m: Mod, n: number) => {
    const out: Record<string, string> = {};
    const names: string[] = [];
    for (let i = 0; i < n; i++) {
      const c = m.issueDeviceCookie(
        `user${i}@example.com`,
        HASH,
        new Date(NOW.getTime() - (n - i) * DAY),
      );
      out[c.name] = c.value;
      names.push(c.name);
    }
    return { jar: out, names };
  };

  it('with 5 others present, the oldest expires and 5 remain', async () => {
    const m = await loadWith({ secret: SECRET_A });
    const { jar: p, names } = others(m, 5);
    const issued = m.issueDeviceCookie(EMAIL, HASH, NOW);
    const change = m.planDeviceCookies(p, EMAIL, issued);
    expect(change.set).toEqual({ name: issued.name, value: issued.value });
    expect(change.expire).toEqual([names[0]]);
    expect(Object.keys(p).length - change.expire.length + 1).toBe(5);
  });

  it('expires an unparsable value before any parsable one', async () => {
    const m = await loadWith({ secret: SECRET_A });
    const { jar: p, names } = others(m, 4);
    p['dt_0123456789abcdef'] = 'garbage';
    const change = m.planDeviceCookies(p, EMAIL, m.issueDeviceCookie(EMAIL, HASH, NOW));
    expect(change.expire).toEqual(['dt_0123456789abcdef']);
    expect(names).toHaveLength(4);
  });

  it('with 7 others, expires the 3 oldest, oldest first', async () => {
    const m = await loadWith({ secret: SECRET_A });
    const { jar: p, names } = others(m, 7);
    const change = m.planDeviceCookies(p, EMAIL, m.issueDeviceCookie(EMAIL, HASH, NOW));
    expect(change.expire).toEqual(names.slice(0, 3));
  });

  it('with 3 others, nothing expires', async () => {
    const m = await loadWith({ secret: SECRET_A });
    const { jar: p } = others(m, 3);
    expect(m.planDeviceCookies(p, EMAIL, m.issueDeviceCookie(EMAIL, HASH, NOW)).expire).toEqual([]);
  });

  it("this email's own current cookie is replaced, not counted as an other", async () => {
    const m = await loadWith({ secret: SECRET_A });
    const { jar: p } = others(m, 4);
    const mine = m.issueDeviceCookie(EMAIL, HASH, new Date(NOW.getTime() - 50 * DAY));
    p[mine.name] = mine.value;
    expect(m.planDeviceCookies(p, EMAIL, m.issueDeviceCookie(EMAIL, HASH, NOW)).expire).toEqual([]);
  });

  it('the previous-key name of the same email always expires (R4-10)', async () => {
    const a = await loadWith({ secret: SECRET_A });
    const old = a.issueDeviceCookie(EMAIL, HASH, NOW);
    const rotated = await loadWith({ secret: SECRET_B, previous: SECRET_A });
    const issued = rotated.issueDeviceCookie(EMAIL, HASH, NOW);
    const change = rotated.planDeviceCookies(jar(old), EMAIL, issued);
    expect(change.expire).toEqual([old.name]);
    // And it is not counted against the cap: 4 others + the old name leaves nothing else to expire.
    const { jar: p } = others(rotated, 4);
    p[old.name] = old.value;
    expect(rotated.planDeviceCookies(p, EMAIL, issued).expire).toEqual([old.name]);
  });
});

describe('D7: the filter on presented cookies', () => {
  it('keeps only well-formed dt_ names with short string values, at most 16', async () => {
    const m = await loadWith({ secret: SECRET_A });
    const hex = (i: number) => i.toString(16).padStart(16, '0');
    const input: Record<string, unknown> = {
      refreshToken: 'x',
      dt_short: 'x',
      dt_ZZZZZZZZZZZZZZZZ: 'x',
      [`dt_${hex(900)}`]: 'y'.repeat(257),
      [`dt_${hex(901)}`]: 12345,
      [`dt_${hex(902)}`]: 'y'.repeat(256),
    };
    for (let i = 0; i < 20; i++) input[`dt_${hex(i)}`] = 'v';
    const out = m.presentedDeviceCookies(input);
    const names = Object.keys(out);
    expect(names.every((n) => /^dt_[0-9a-f]{16}$/.test(n))).toBe(true);
    expect(names).toHaveLength(16);
    expect(out[`dt_${hex(900)}`]).toBeUndefined();
    expect(out[`dt_${hex(901)}`]).toBeUndefined();
    expect(out.refreshToken).toBeUndefined();
    expect(
      m.presentedDeviceCookies({ [`dt_${hex(902)}`]: 'y'.repeat(256) })[`dt_${hex(902)}`],
    ).toBe('y'.repeat(256));
  });

  it('returns an empty set for a non-object', async () => {
    const m = await loadWith({ secret: SECRET_A });
    expect(m.presentedDeviceCookies(undefined)).toEqual({});
    expect(m.presentedDeviceCookies(null)).toEqual({});
    expect(m.presentedDeviceCookies('dt_0123456789abcdef=x')).toEqual({});
  });
});

describe('verifyPresented with an Invalid Date', () => {
  it('rejects a valid cookie rather than skipping the age checks', async () => {
    const m = await loadWith({ secret: SECRET_A });
    const good = m.issueDeviceCookie(EMAIL, HASH, NOW);
    expect(m.verifyPresented(jar(good), EMAIL, HASH, NOW)).not.toBeNull();
    expect(m.verifyPresented(jar(good), EMAIL, HASH, new Date('not a date'))).toBeNull();
  });
});
