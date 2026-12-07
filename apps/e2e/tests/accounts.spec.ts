import { expect, test, type Page } from '@playwright/test';
import {
  apiLogSize,
  newCredentials,
  registerViaApi,
  waitForResetLink,
  WEB_URL,
  type Credentials,
} from './support';

// Flow B: register, log in, log out, protected routes, password reset.

async function logInWithForm(page: Page, credentials: Pick<Credentials, 'email' | 'password'>) {
  await page.getByLabel('Email').fill(credentials.email);
  await page.getByLabel('Password').fill(credentials.password);
  await page.getByRole('button', { name: 'Log in' }).click();
}

test('registers, logs out and logs back in through the forms', async ({ page, request }) => {
  const me = newCredentials('account');
  const header = page.getByRole('banner');

  await page.goto('/register');
  await page.getByLabel('Display name').fill(me.displayName);
  await page.getByLabel('Email').fill(me.email);
  await page.getByLabel('Password').fill(me.password);
  await page.getByRole('button', { name: 'Create account' }).click();
  await expect(page).toHaveURL(/\/welcome$/);
  await expect(header.getByRole('link', { name: me.displayName, exact: true })).toBeVisible();
  // Leave the protected /welcome page first: logging out there redirects to /login, which has no header.
  await page.getByRole('button', { name: 'Skip for now' }).click();
  await expect(page).toHaveURL(/\/$/);

  const refreshCookie = (await page.context().cookies()).find((c) => c.name === 'refreshToken');
  expect(refreshCookie).toBeDefined();

  const logIn = header.getByRole('link', { name: 'Log in', exact: true });
  await header.getByRole('button', { name: 'Log out' }).click();
  await expect(logIn).toBeVisible();
  await page.reload();
  await expect(logIn).toBeVisible();

  // Logout ended the session on the server, not only in this tab: the old refresh token is dead.
  const replay = await request.post('/api/v1/auth/refresh', {
    headers: { 'X-CSRF-Token': '1', Cookie: `refreshToken=${refreshCookie!.value}` },
  });
  expect(replay.status()).toBe(401);

  await logIn.click();
  await logInWithForm(page, me);
  await expect(
    page.getByRole('heading', { name: `Welcome back, ${me.displayName}` }),
  ).toBeVisible();
});

test('a wrong password shows an error and keeps the user signed out', async ({ page, request }) => {
  const me = await registerViaApi(request, 'wrongpw');
  await page.goto('/login');
  await logInWithForm(page, { email: me.email, password: 'not-the-password' });
  await expect(page.getByText('Invalid email or password')).toBeVisible();
  await expect(page).toHaveURL(/\/login$/);
});

test('registering an email that already has an account is refused', async ({ page, request }) => {
  const existing = await registerViaApi(request, 'dupe');
  await page.goto('/register');
  await page.getByLabel('Display name').fill('Someone Else');
  await page.getByLabel('Email').fill(existing.email);
  await page.getByLabel('Password').fill('another-password-1');
  await page.getByRole('button', { name: 'Create account' }).click();
  await expect(page.getByText('An account with this email already exists.')).toBeVisible();
  await expect(page).toHaveURL(/\/register$/);
});

test('a signed-out visit to a protected page goes to login, then back to the page', async ({
  page,
  request,
}) => {
  const me = await registerViaApi(request, 'redirect');
  await page.goto('/my-raves');
  await expect(page).toHaveURL(/\/login$/);
  await logInWithForm(page, me);
  await expect(page).toHaveURL(/\/my-raves$/);
  await expect(page.getByRole('heading', { level: 1, name: 'My Raves' })).toBeVisible();
});

test.describe('password reset', () => {
  test('the logged reset link sets a new password that works in the login form', async ({
    page,
  }) => {
    const me = await registerViaApi(page.request, 'reset');
    const newPassword = 'brand-new-password-1';

    // No email is sent in dev; the API logs the link (DEV_LOG_RESET_LINKS), as the MVP plan says.
    const offset = apiLogSize();
    const forgot = await page.request.post('/api/v1/auth/forgot-password', {
      data: { email: me.email },
    });
    expect(forgot.status()).toBe(200);
    const link = new URL(await waitForResetLink(offset));
    expect(`${link.origin}${link.pathname}`).toBe(`${WEB_URL}/reset-password`);

    const reset = await page.request.post('/api/v1/auth/reset-password', {
      data: { token: link.searchParams.get('token'), newPassword },
    });
    expect(reset.status(), await reset.text()).toBe(200);

    // A used token is refused.
    const replay = await page.request.post('/api/v1/auth/reset-password', {
      data: { token: link.searchParams.get('token'), newPassword: 'third-password-1' },
    });
    expect(replay.status()).toBe(400);

    await page.context().clearCookies();
    await page.goto('/login');
    await logInWithForm(page, me);
    await expect(page.getByText('Invalid email or password')).toBeVisible();
    await logInWithForm(page, { email: me.email, password: newPassword });
    await expect(
      page.getByRole('heading', { name: `Welcome back, ${me.displayName}` }),
    ).toBeVisible();
  });

  // App gap (auth): the web app has no forgot-password or /reset-password page, so the link 404s.
  test.fixme('the login page offers a reset, and the reset link opens a form', async ({ page }) => {
    await page.goto('/login');
    await expect(page.getByRole('link', { name: /forgot/i })).toBeVisible();
    await page.goto('/reset-password?token=placeholder');
    await expect(page.getByLabel(/new password/i)).toBeVisible();
  });
});

test.skip('Google sign-in', () => {
  // Skipped: Google OAuth is not configured (no GOOGLE_CLIENT_ID; the client is Henry's to create).
});
