import { createHash, createHmac, hkdfSync } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Keep a local apps/api/.env from filling in values behind the test's back.
vi.mock('dotenv/config', () => ({}));

const JWT = 'test-secret-at-least-32-characters!';
const SECRET_A = 'throttle-secret-A-at-least-32-chars!';
const SECRET_B = 'throttle-secret-B-at-least-32-chars!';

let savedEnv: NodeJS.ProcessEnv;

beforeEach(() => {
  savedEnv = { ...process.env };
  vi.resetModules();
});

afterEach(() => {
  process.env = savedEnv;
});

type Mod = typeof import('../../../../src/modules/auth/login-throttle');

/** A fresh copy of the module under the given secrets, the way a restart with new config would load it. */
async function loadWith(env: { secret?: string; previous?: string; jwt?: string }): Promise<Mod> {
  vi.resetModules();
  process.env.JWT_SECRET = env.jwt ?? JWT;
  if (env.secret) process.env.LOGIN_THROTTLE_SECRET = env.secret;
  else delete process.env.LOGIN_THROTTLE_SECRET;
  if (env.previous) process.env.LOGIN_THROTTLE_SECRET_PREVIOUS = env.previous;
  else delete process.env.LOGIN_THROTTLE_SECRET_PREVIOUS;
  return import('../../../../src/modules/auth/login-throttle');
}

const HEX64 = /^[0-9a-f]{64}$/;

describe('U1: delaySeconds', () => {
  it('is 0 for n = 1..5, doubles from 30 s at n = 6, and is capped at 3600', async () => {
    const m = await loadWith({ secret: SECRET_A });
    expect([1, 2, 3, 4, 5].map(m.delaySeconds)).toEqual([0, 0, 0, 0, 0]);
    expect([6, 7, 8, 9, 10, 11, 12].map(m.delaySeconds)).toEqual([
      30, 60, 120, 240, 480, 960, 1920,
    ]);
    expect(m.delaySeconds(13)).toBe(3600);
    expect(m.delaySeconds(10_000)).toBe(3600);
  });
});

describe('U2: the policy numbers keep their ordering', () => {
  it('cap < account reset < account prune, lock at 50, device prune > cookie life', async () => {
    const m = await loadWith({ secret: SECRET_A });
    expect(m.CAP_S * 1000).toBeLessThan(m.ACCOUNT_RESET_MS);
    expect(m.ACCOUNT_RESET_MS).toBeLessThan(m.ACCOUNT_PRUNE_MS);
    expect(m.ACCOUNT_PRUNE_MS).toBe(25 * 3600_000);
    expect(m.DEVICE_LOCK_AT).toBe(50);
    expect(m.FREE_FAILURES).toBe(5);
    expect(m.BASE_DELAY_S).toBe(30);
    expect(m.DEVICE_PRUNE_MS).toBe(91 * 86_400_000);
    expect(m.DEVICE_PRUNE_MS).toBeGreaterThan(m.DEVICE_COOKIE_MAX_AGE_S * 1000);
    expect(m.DEVICE_COOKIE_MAX_AGE_S).toBe(7_776_000);
  });
});

const SIGN_IN_CODE_SENTENCE =
  " Signing in on a new device? Use a sign-in code from a device where you're signed in.";

describe('U3: throttleMessage', () => {
  it('speaks seconds under a minute and rounds minutes up, with singular forms, then points to a sign-in code', async () => {
    const m = await loadWith({ secret: SECRET_A });
    const say = (wait: string) =>
      `Too many sign-in attempts. Try again in ${wait}.${SIGN_IN_CODE_SENTENCE}`;
    expect(m.throttleMessage(30)).toBe(say('30 seconds'));
    expect(m.throttleMessage(1)).toBe(say('1 second'));
    expect(m.throttleMessage(60)).toBe(say('1 minute'));
    expect(m.throttleMessage(61)).toBe(say('2 minutes'));
    expect(m.throttleMessage(3600)).toBe(say('60 minutes'));
  });
});

describe('E4: enrolmentCodeHash', () => {
  const CODE = 'ABCDEFGHJK';
  const hkdf = (secret: string, label: string) =>
    Buffer.from(
      hkdfSync('sha256', secret, Buffer.alloc(0), `the-drop/login-throttle/${label}`, 32),
    );
  const hmac = (key: Buffer, input: string) =>
    createHmac('sha256', key).update(input, 'utf8').digest('hex');

  it('is 64 hex and equals an HMAC under an independently derived enrol key', async () => {
    const m = await loadWith({ secret: SECRET_A });
    const hash = m.enrolmentCodeHash(CODE);
    expect(hash).toMatch(HEX64);
    expect(hash).toBe(hmac(hkdf(SECRET_A, 'enrol/v1'), `code|${CODE}`));
    expect(m.enrolmentCodeHash(CODE)).toBe(hash);
  });

  it('is not a bare SHA-256 of the code', async () => {
    const m = await loadWith({ secret: SECRET_A });
    const hash = m.enrolmentCodeHash(CODE);
    expect(hash).not.toBe(createHash('sha256').update(CODE).digest('hex'));
    expect(hash).not.toBe(createHash('sha256').update(`code|${CODE}`).digest('hex'));
  });

  it('changes with LOGIN_THROTTLE_SECRET, and ignores the previous secret', async () => {
    const a = await loadWith({ secret: SECRET_A });
    const b = await loadWith({ secret: SECRET_B });
    expect(b.enrolmentCodeHash(CODE)).not.toBe(a.enrolmentCodeHash(CODE));
    const rotated = await loadWith({ secret: SECRET_B, previous: SECRET_A });
    expect(rotated.enrolmentCodeHash(CODE)).toBe(b.enrolmentCodeHash(CODE));
    expect(rotated.enrolmentCodeHash(CODE)).not.toBe(a.enrolmentCodeHash(CODE));
  });

  it('uses its own key: it differs from the device key of the same string and from the same input under the other keys', async () => {
    const m = await loadWith({ secret: SECRET_A });
    const hash = m.enrolmentCodeHash(CODE);
    expect(hash).not.toBe(m.deviceKey(CODE));
    expect(hash).not.toBe(hmac(hkdf(SECRET_A, 'bucket/v1'), `code|${CODE}`));
    expect(hash).not.toBe(hmac(hkdf(SECRET_A, 'device/v1'), `code|${CODE}`));
  });

  it('throws on anything that is not a normalised code', async () => {
    const m = await loadWith({ secret: SECRET_A });
    expect(() => m.enrolmentCodeHash('abcdefghjk')).toThrow();
    expect(() => m.enrolmentCodeHash('ABCDE-FGHJK')).toThrow();
    expect(() => m.enrolmentCodeHash('ABCDEFGHJ')).toThrow();
    expect(() => m.enrolmentCodeHash('ABCDEFGHJU')).toThrow();
    expect(() => m.enrolmentCodeHash('')).toThrow();
  });
});

describe('U4: bucket keys', () => {
  it('the account and device keys of one string differ, and both are 64 hex', async () => {
    const m = await loadWith({ secret: SECRET_A });
    const a = m.accountKey('victim@example.com');
    const d = m.deviceKey('victim@example.com');
    expect(a).toMatch(HEX64);
    expect(d).toMatch(HEX64);
    expect(a).not.toBe(d);
    expect(m.accountKey('victim@example.com')).toBe(a);
  });
});

describe('U5: accountKey refuses an email that emailSchema would change', () => {
  it('throws on mixed case, padding and non-emails', async () => {
    const m = await loadWith({ secret: SECRET_A });
    expect(() => m.accountKey('A@x.com')).toThrow();
    expect(() => m.accountKey(' a@x.com')).toThrow();
    expect(() => m.accountKey('not-an-email')).toThrow();
    expect(() => m.accountKey('a@x.com')).not.toThrow();
  });
});

describe('U6: keys depend on LOGIN_THROTTLE_SECRET and not on JWT_SECRET', () => {
  it('changes with the throttle secret only', async () => {
    const a1 = await loadWith({ secret: SECRET_A });
    const keyA = a1.accountKey('v@x.com');
    const devA = a1.deviceKey('nonce-1');
    const a2 = await loadWith({ secret: SECRET_A, jwt: 'a-different-jwt-secret-32-characters!!' });
    expect(a2.accountKey('v@x.com')).toBe(keyA);
    expect(a2.deviceKey('nonce-1')).toBe(devA);
    const b = await loadWith({ secret: SECRET_B });
    expect(b.accountKey('v@x.com')).not.toBe(keyA);
    expect(b.deviceKey('nonce-1')).not.toBe(devA);
  });
});

describe('U7: the key id', () => {
  it('is 8 hex, differs between secrets and is not a prefix of sha256(secret)', async () => {
    const a = await loadWith({ secret: SECRET_A });
    const b = await loadWith({ secret: SECRET_B });
    expect(a.currentKid()).toMatch(/^[0-9a-f]{8}$/);
    expect(b.currentKid()).toMatch(/^[0-9a-f]{8}$/);
    expect(a.currentKid()).not.toBe(b.currentKid());
    for (const [secret, kid] of [
      [SECRET_A, a.currentKid()],
      [SECRET_B, b.currentKid()],
    ] as const) {
      const digest = createHash('sha256').update(secret).digest('hex');
      expect(digest.startsWith(kid)).toBe(false);
    }
  });

  it('a rotation keeps the old secret reachable under its own kid', async () => {
    const a = await loadWith({ secret: SECRET_A });
    const rotated = await loadWith({ secret: SECRET_B, previous: SECRET_A });
    expect(rotated.previousKid()).toBe(a.currentKid());
    expect(rotated.currentKid()).not.toBe(rotated.previousKid());
    expect(rotated.deviceMacKey(a.currentKid())).toBeDefined();
    expect(rotated.deviceMacKey('deadbeef')).toBeUndefined();
  });
});

describe('fold-in 7: the device key is derived under the cookie kid', () => {
  it('a nonce keys to the same bucket after a rotation, when asked under its original kid', async () => {
    const a = await loadWith({ secret: SECRET_A });
    const before = a.deviceKey('nonce-1');
    const rotated = await loadWith({ secret: SECRET_B, previous: SECRET_A });
    expect(rotated.deviceKey('nonce-1', a.currentKid())).toBe(before);
    expect(rotated.deviceKey('nonce-1')).not.toBe(before);
    expect(() => rotated.deviceKey('nonce-1', 'deadbeef')).toThrow();
  });
});

describe('U8: emailSchema is the pipe-safe, bounded normaliser', () => {
  it('rejects |, inner whitespace and 255 characters; accepts 254', async () => {
    const { emailSchema } = await import('../../../../src/modules/auth/auth.validation');
    expect(emailSchema.safeParse('a|b@example.com').success).toBe(false);
    expect(emailSchema.safeParse('a@example.com|x').success).toBe(false);
    expect(emailSchema.safeParse('a b@example.com').success).toBe(false);
    const withLength = (n: number) => `${'a'.repeat(n - '@example.com'.length)}@example.com`;
    expect(withLength(254)).toHaveLength(254);
    expect(emailSchema.safeParse(withLength(254)).success).toBe(true);
    expect(emailSchema.safeParse(withLength(255)).success).toBe(false);
  });
});
