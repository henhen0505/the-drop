import { randomUUID } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { expect, type APIRequestContext, type Page } from '@playwright/test';

export const WEB_URL = 'http://localhost:5173';
export const API_URL = 'http://localhost:3000';

/** Written fresh each run: api.log by scripts/start-api.mjs, seed.json by seed.setup.ts. */
const RUN_DIR = path.resolve(__dirname, '..', '.run');
export const SEED_FILE = path.join(RUN_DIR, 'seed.json');
const API_LOG = path.join(RUN_DIR, 'api.log');

const PASSWORD = 'e2e-password-123';

export interface Credentials {
  email: string;
  password: string;
  displayName: string;
}

export interface VenueRef {
  id: string;
  name: string;
  city: string;
}

export interface ArtistRef {
  id: string;
  name: string;
}

export interface EventRef {
  id: string;
  slug: string;
  title: string;
}

export interface Seed {
  admin: Credentials;
  venues: { main: VenueRef; chicago: VenueRef; geo: VenueRef };
  artists: { headliner: ArtistRef; opener: ArtistRef };
  events: { curated: EventRef; empty: EventRef; cancelled: EventRef; chicago: EventRef };
  ticketUrl: string;
}

export function readSeed(): Seed {
  return JSON.parse(readFileSync(SEED_FILE, 'utf8')) as Seed;
}

/** A unique account per test, so tests never share state and a rerun never collides. */
export function newCredentials(tag: string): Credentials {
  const id = randomUUID().slice(0, 8);
  return {
    email: `e2e-${tag}-${id}@example.test`,
    password: PASSWORD,
    displayName: `E2E ${tag} ${id}`,
  };
}

/** Registers through the API. Given page.request, the refresh cookie lands in the page's browser
 * context, so the next page load is signed in. */
export async function registerViaApi(
  request: APIRequestContext,
  tag: string,
): Promise<Credentials> {
  const credentials = newCredentials(tag);
  const response = await request.post('/api/v1/auth/register', { data: credentials });
  expect(response.status(), await response.text()).toBe(201);
  return credentials;
}

/** Logs in through the API and returns the access token (the refresh cookie goes to `request`). */
export async function loginViaApi(
  request: APIRequestContext,
  credentials: Pick<Credentials, 'email' | 'password'>,
): Promise<string> {
  const response = await request.post('/api/v1/auth/login', {
    data: { email: credentials.email, password: credentials.password },
  });
  expect(response.status(), await response.text()).toBe(200);
  const body = (await response.json()) as { data: { accessToken: string } };
  return body.data.accessToken;
}

/** Signs the page's context in without the login form, then opens `target` and waits until the
 * app has restored the session (works at any viewport width). */
export async function openSignedIn(page: Page, credentials: Credentials, target = '/') {
  await loginViaApi(page.request, credentials);
  const profileLoaded = page.waitForResponse(
    (response) => response.url().endsWith('/api/v1/users/me') && response.ok(),
  );
  await page.goto(target);
  await profileLoaded;
}

/** A value for <input type="datetime-local">: `days` from today at 22:00. */
export function dateTimeInput(days: number): string {
  const date = new Date();
  date.setDate(date.getDate() + days);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T22:00`;
}

export function apiLogSize(): number {
  return statSync(API_LOG).size;
}

/** The first password-reset link the API logged (DEV_LOG_RESET_LINKS) after byte `fromOffset`. */
export async function waitForResetLink(fromOffset: number): Promise<string> {
  let link: string | undefined;
  await expect
    .poll(() => {
      const text = readFileSync(API_LOG).subarray(fromOffset).toString('utf8');
      // The last element may be a line still being written.
      for (const line of text.split('\n').slice(0, -1)) {
        if (!line.includes('"resetUrl"')) continue;
        link = (JSON.parse(line) as { resetUrl: string }).resetUrl;
        break;
      }
      return link;
    })
    .toBeDefined();
  return link as string;
}
