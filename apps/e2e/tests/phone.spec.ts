import { expect, test, type Page } from '@playwright/test';
import { openSignedIn, readSeed, registerViaApi } from './support';

// Flow F: phone width (the `phone` project, Pixel 7). Layout judgment stays with the manual pass;
// this checks the objective part: nothing forces sideways scrolling and the key parts are on screen.

async function expectNoSidewaysScroll(page: Page) {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow, 'page is wider than the screen').toBeLessThanOrEqual(0);
}

async function expectWithinWidth(page: Page, locator: ReturnType<Page['locator']>) {
  const box = await locator.boundingBox();
  const width = page.viewportSize()!.width;
  expect(box).not.toBeNull();
  expect(box!.x).toBeGreaterThanOrEqual(0);
  expect(box!.x + box!.width).toBeLessThanOrEqual(width);
}

test('the event page card fits a phone screen', async ({ page }) => {
  await page.goto(`/events/${readSeed().events.curated.slug}`);
  const card = page.getByRole('region', { name: 'Know before you go' });
  await card.scrollIntoViewIfNeeded();
  await expect(card).toBeVisible();
  await expectWithinWidth(page, card);
  await expectNoSidewaysScroll(page);
});

test('/welcome fits a phone screen', async ({ page }) => {
  const me = await registerViaApi(page.request, 'phonewelcome');
  await openSignedIn(page, me, '/welcome');
  await expect(page.getByRole('heading', { name: 'Welcome to The Drop' })).toBeVisible();
  for (const name of ['Save and continue', 'Skip for now']) {
    const button = page.getByRole('button', { name });
    await button.scrollIntoViewIfNeeded();
    await expectWithinWidth(page, button);
  }
  await expectNoSidewaysScroll(page);
});

test('a long guide (the glossary) fits a phone screen', async ({ page }) => {
  await page.goto('/guides/rave-glossary');
  await expect(page.getByRole('heading', { level: 1, name: 'Rave glossary' })).toBeVisible();
  await expectNoSidewaysScroll(page);
});

test('the mobile menu lists Guides right after Discover', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Open menu' }).click();
  const menu = page
    .getByRole('button', { name: 'Close menu' })
    .locator('..')
    .getByRole('navigation');
  await expect(menu.getByRole('link')).toHaveText(['Home', 'Discover', 'Guides']);
  await menu.getByRole('link', { name: 'Guides' }).click();
  await expect(page).toHaveURL(/\/guides$/);
});

test('signed in, the mobile menu still has Guides right after Discover', async ({ page }) => {
  const me = await registerViaApi(page.request, 'phonemenu');
  await openSignedIn(page, me, '/');
  await page.getByRole('button', { name: 'Open menu' }).click();
  const menu = page
    .getByRole('button', { name: 'Close menu' })
    .locator('..')
    .getByRole('navigation');
  await expect(menu.getByRole('link')).toHaveText([
    'Home',
    'Discover',
    'Guides',
    'My Raves',
    'Submit Event',
    'Profile',
  ]);
});
