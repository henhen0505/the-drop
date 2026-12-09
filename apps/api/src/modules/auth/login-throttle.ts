import { createHmac, hkdfSync } from 'node:crypto';
import { config } from '../../config/index';
import { emailSchema } from './auth.validation';
import { CODE_RE } from './sign-in-code';

/**
 * Pure policy and key material for per-account login throttling
 * (architecture/design-login-throttling.md, rev 4). No database access: the SQL is in
 * login-throttle-store.ts and the cookies are in device-cookie.ts.
 */

/** Failures a bucket absorbs before the first wait. */
export const FREE_FAILURES = 5;
/** The wait after the first failure past the free ones; it doubles from there. */
export const BASE_DELAY_S = 30;
export const CAP_S = 3600;
/** A device bucket locks for good at this many failures. Account buckets never lock. */
export const DEVICE_LOCK_AT = 50;
/** Account buckets restart 24 h after their last failure. Device buckets never reset. */
export const ACCOUNT_RESET_MS = 24 * 3600_000;
/**
 * Prune ages, for the prune job (P-LT.3; nothing in src reads them yet): cap < reset < account
 * prune, and device prune > the cookie's life.
 */
export const ACCOUNT_PRUNE_MS = 25 * 3600_000;
export const DEVICE_PRUNE_MS = 91 * 86_400_000;
export const DEVICE_COOKIE_MAX_AGE_S = 90 * 86_400;

/** Seconds to wait after the nth failure on one bucket. The claim SQL computes the same series. */
export function delaySeconds(failures: number): number {
  if (failures <= FREE_FAILURES) return 0;
  // The exponent is clamped so a huge count can't overflow to Infinity before the cap applies.
  const exponent = Math.min(failures - FREE_FAILURES - 1, 7);
  return Math.min(BASE_DELAY_S * 2 ** exponent, CAP_S);
}

export function throttleMessage(retryAfterSeconds: number): string {
  const plural = (n: number, unit: string) => `${n} ${unit}${n === 1 ? '' : 's'}`;
  const wait =
    retryAfterSeconds < 60
      ? plural(retryAfterSeconds, 'second')
      : plural(Math.ceil(retryAfterSeconds / 60), 'minute');
  return `Too many sign-in attempts. Try again in ${wait}. Signing in on a new device? Use a sign-in code from a device where you're signed in.`;
}

// One HKDF-SHA256 extraction per secret, with a separate label per purpose, so the outputs
// are independent. The secret is never used as a key directly.
function derive(secret: Buffer, label: string, length: number): Buffer {
  return Buffer.from(
    hkdfSync('sha256', secret, Buffer.alloc(0), `the-drop/login-throttle/${label}`, length),
  );
}

interface Keys {
  kid: string;
  bucket: Buffer;
  device: Buffer;
  enrol: Buffer;
}

function keysFor(secret: Buffer): Keys {
  return {
    // Four bytes of its own HKDF output, so the id says nothing about the secret itself.
    kid: derive(secret, 'kid/v1', 4).toString('hex'),
    bucket: derive(secret, 'bucket/v1', 32),
    device: derive(secret, 'device/v1', 32),
    enrol: derive(secret, 'enrol/v1', 32),
  };
}

const current = keysFor(config.loginThrottle.secret);
const previous = config.loginThrottle.previous ? keysFor(config.loginThrottle.previous) : undefined;
const byKid = new Map<string, Keys>([[current.kid, current]]);
if (previous) byKid.set(previous.kid, previous);

export function currentKid(): string {
  return current.kid;
}

export function previousKid(): string | undefined {
  return previous?.kid;
}

/** K_device for a key id the server still honours (current or previous), else undefined. */
export function deviceMacKey(kid: string): Buffer | undefined {
  return byKid.get(kid)?.device;
}

function hmacHex(key: Buffer, input: string): string {
  return createHmac('sha256', key).update(input, 'utf8').digest('hex');
}

/**
 * The account bucket's key. `email` must be what emailSchema produces: validate() hands the service
 * that value, and a caller that keys on raw input would split one account across case variants.
 * Throwing here, before the claim, fails closed.
 */
export function accountKey(email: string): string {
  const parsed = emailSchema.safeParse(email);
  if (!parsed.success || parsed.data !== email) {
    throw new Error('accountKey requires an email that emailSchema leaves unchanged');
  }
  return hmacHex(current.bucket, `a|${email}`);
}

/**
 * A device bucket's key, under the key id of the cookie that carried the nonce, so a secret
 * rotation does not hand a locked stolen cookie fresh guesses. Defaults to the current key id.
 */
export function deviceKey(nonce: string, kid: string = current.kid): string {
  const keys = byKid.get(kid);
  if (!keys) throw new Error('deviceKey: unknown key id');
  return hmacHex(keys.bucket, `d|${nonce}`);
}

/**
 * The stored form of a sign-in code: HMAC-SHA-256 under K_enrol, so a database dump alone doesn't
 * allow an offline search of the code's 50 bits. Current key only, so a secret rotation voids
 * outstanding codes and links. `code` must be what normalizeSignInCode returns; anything else throws.
 */
export function enrolmentCodeHash(code: string): string {
  if (!CODE_RE.test(code)) {
    throw new Error('enrolmentCodeHash requires a normalised sign-in code');
  }
  return hmacHex(current.enrol, `code|${code}`);
}
