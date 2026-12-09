import { randomInt } from 'node:crypto';

/**
 * Sign-in codes (architecture/design-login-throttling.md, R4.14.4). Pure: no database, no config.
 * A code is 10 Crockford base32 characters, 50 bits. It gives one browser a device cookie, which is
 * its own 50-guess budget, so it is single-use and short-lived (modules/auth/device-enrolment.service.ts).
 */

/** Crockford base32 without I, L, O and U, so a code read aloud or copied by hand is unambiguous. */
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
export const CODE_RE = /^[0-9A-HJKMNP-TV-Z]{10}$/;

/** A code made by a signed-in user lasts 10 minutes. A link made by an admin lasts 24 hours. */
export const SELF_CODE_TTL_S = 600;
export const ADMIN_CODE_TTL_S = 86_400;

/** Ten draws of randomInt(32): uniform over the alphabet, with no rejection loop. */
export function generateSignInCode(): string {
  let code = '';
  for (let i = 0; i < 10; i += 1) {
    code += ALPHABET[randomInt(32)];
  }
  return code;
}

/**
 * What a user typed or pasted, as a code: upper-cased, spaces and dashes removed, and the letters
 * Crockford treats as look-alikes mapped (I and L to 1, O to 0). Null unless the result is a code.
 */
export function normalizeSignInCode(input: string): string | null {
  const cleaned = input
    .toUpperCase()
    .replace(/[\s-]/g, '')
    .replace(/[IL]/g, '1')
    .replace(/O/g, '0');
  return CODE_RE.test(cleaned) ? cleaned : null;
}

/** 'ABCDE-FGHJK', for showing a code. normalizeSignInCode undoes it. */
export function formatSignInCode(code: string): string {
  return `${code.slice(0, 5)}-${code.slice(5)}`;
}

/** The admin link. The code is in the fragment: never sent to a server, a CDN log or a Referer. */
export function signInLinkFor(frontendUrl: string, code: string): string {
  const url = new URL('/sign-in-code', frontendUrl);
  url.hash = `code=${code}`;
  return url.toString();
}
