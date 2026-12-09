import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { emailSchema } from './auth.validation';
import { currentKid, deviceMacKey, previousKid } from './login-throttle';

/**
 * Device cookies (OWASP's "device cookie" for login throttling; design-login-throttling.md rev 4,
 * 5.5). Pure: no database, and nothing here reads a request or writes a response. A device cookie
 * is `dt_<16 hex>` per email, holding `v1.<kid>.<nonce>.<iat>.<mac>`. The MAC covers the email and
 * the account's current password hash, so a password change kills every cookie of that account.
 *
 * Every function that takes an email throws unless emailSchema leaves it unchanged. Callers that
 * run after a commit wrap these calls and treat a throw as "no cookie".
 */

export type PresentedDeviceCookies = Readonly<Record<string, string>>;

export interface DeviceCookieChange {
  set: { name: string; value: string } | null;
  expire: string[];
}

export const NO_DEVICE_CHANGE: DeviceCookieChange = { set: null, expire: [] };

const NAME_RE = /^dt_[0-9a-f]{16}$/;
const MAX_VALUE_LENGTH = 256;
const MAX_PRESENTED = 16;
/** dt_* cookies a browser keeps in total, the freshly issued one included. */
const MAX_COOKIES = 5;
const MAX_AGE_S = 90 * 86_400;
const MAX_FUTURE_S = 5 * 60;

/** Only well-formed dt_* names with short string values, at most 16: the rest of the jar is not ours. */
export function presentedDeviceCookies(cookies: unknown): PresentedDeviceCookies {
  const out: Record<string, string> = {};
  if (typeof cookies !== 'object' || cookies === null) return out;
  let count = 0;
  for (const [name, value] of Object.entries(cookies)) {
    if (count >= MAX_PRESENTED) break;
    if (!NAME_RE.test(name) || typeof value !== 'string' || value.length > MAX_VALUE_LENGTH)
      continue;
    out[name] = value;
    count += 1;
  }
  return out;
}

function assertNormalized(email: string): void {
  const parsed = emailSchema.safeParse(email);
  if (!parsed.success || parsed.data !== email) {
    throw new Error('device cookie requires an email that emailSchema leaves unchanged');
  }
}

function requireKey(kid: string): Buffer {
  const key = deviceMacKey(kid);
  if (!key) throw new Error('device cookie: unknown key id');
  return key;
}

function nameFor(email: string, key: Buffer): string {
  assertNormalized(email);
  return `dt_${createHmac('sha256', key).update(`name|${email}`, 'utf8').digest('hex').slice(0, 16)}`;
}

function macFor(
  kid: string,
  email: string,
  nonce: string,
  iat: string,
  passwordHash: string,
): string {
  return createHmac('sha256', requireKey(kid))
    .update(`v1|${kid}|${email}|${nonce}|${iat}|${passwordHash}`, 'utf8')
    .digest('hex');
}

interface Parsed {
  kid: string;
  nonce: string;
  iat: string;
  mac: string;
}

function parse(value: string): Parsed | null {
  const parts = value.split('.');
  if (parts.length !== 5) return null;
  const [version, kid, nonce, iat, mac] = parts as [string, string, string, string, string];
  if (version !== 'v1') return null;
  if (!/^[0-9a-f]{8}$/.test(kid)) return null;
  if (!/^[A-Za-z0-9_-]{22}$/.test(nonce)) return null;
  if (!/^\d{1,12}$/.test(iat)) return null;
  if (!/^[0-9a-f]{64}$/.test(mac)) return null;
  return { kid, nonce, iat, mac };
}

/**
 * The nonce (and the key id it was signed under) of this email's valid cookie, or null. Valid means
 * the kid is the current or previous one, `iat` is at most 90 days old and at most 5 minutes ahead,
 * and the MAC matches the email and `passwordHash`. Looks under the current key's cookie name, then
 * the previous key's. Never throws on a bad cookie.
 */
export function verifyPresented(
  presented: PresentedDeviceCookies,
  email: string,
  passwordHash: string,
  now: Date,
): { nonce: string; kid: string } | null {
  assertNormalized(email);
  if (passwordHash === '') return null;
  // An Invalid Date would make every age comparison false and accept any iat.
  if (Number.isNaN(now.getTime())) return null;
  const nowS = Math.floor(now.getTime() / 1000);

  const kids = [currentKid(), previousKid()].filter((k): k is string => k !== undefined);
  for (const nameKid of kids) {
    const name = nameFor(email, requireKey(nameKid));
    const value = Object.hasOwn(presented, name) ? presented[name] : undefined;
    if (value === undefined) continue;
    const parsed = parse(value);
    if (!parsed || !deviceMacKey(parsed.kid)) continue;
    const iat = Number(parsed.iat);
    if (nowS - iat > MAX_AGE_S || iat - nowS > MAX_FUTURE_S) continue;
    const expected = Buffer.from(
      macFor(parsed.kid, email, parsed.nonce, parsed.iat, passwordHash),
      'hex',
    );
    const given = Buffer.from(parsed.mac, 'hex');
    if (given.length === expected.length && timingSafeEqual(given, expected)) {
      return { nonce: parsed.nonce, kid: parsed.kid };
    }
  }
  return null;
}

function sign(nonce: string, email: string, passwordHash: string, now: Date) {
  const kid = currentKid();
  const iat = String(Math.floor(now.getTime() / 1000));
  const mac = macFor(kid, email, nonce, iat, passwordHash);
  return {
    name: nameFor(email, requireKey(kid)),
    value: `v1.${kid}.${nonce}.${iat}.${mac}`,
  };
}

/** A cookie with a fresh nonce, which is a fresh device bucket. */
export function issueDeviceCookie(
  email: string,
  passwordHash: string,
  now: Date,
): { name: string; value: string; nonce: string } {
  const nonce = randomBytes(16).toString('base64url');
  return { ...sign(nonce, email, passwordHash, now), nonce };
}

/** The same nonce under the current key with a new `iat`: not a new bucket. */
export function resignDeviceCookie(
  nonce: string,
  email: string,
  passwordHash: string,
  now: Date,
): { name: string; value: string } {
  return sign(nonce, email, passwordHash, now);
}

function iatOf(value: string | undefined): number {
  const parsed = value === undefined ? null : parse(value);
  return parsed ? Number(parsed.iat) : Number.NEGATIVE_INFINITY;
}

/**
 * Sets `issued` and decides what to expire so that at most 5 dt_* cookies remain: this email's
 * cookie under the previous key's name always goes, then the oldest others (unparsable first, then
 * by `iat`). The browser sends every dt_* cookie to /api/v1/auth, so this bounds the header too.
 */
export function planDeviceCookies(
  presented: PresentedDeviceCookies,
  email: string,
  issued: { name: string; value: string },
): DeviceCookieChange {
  const expire: string[] = [];

  const prevKid = previousKid();
  const previousName = prevKid ? nameFor(email, requireKey(prevKid)) : undefined;
  if (previousName && previousName !== issued.name && Object.hasOwn(presented, previousName)) {
    expire.push(previousName);
  }

  const others = Object.keys(presented)
    .filter((name) => name !== issued.name && name !== previousName)
    .sort((a, b) => iatOf(presented[a]) - iatOf(presented[b]) || (a < b ? -1 : 1));
  const excess = others.length - (MAX_COOKIES - 1);
  if (excess > 0) expire.push(...others.slice(0, excess));

  return { set: { name: issued.name, value: issued.value }, expire };
}
