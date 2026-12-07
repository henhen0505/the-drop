import { expect, test } from '@playwright/test';
import { dateTimeInput, openSignedIn, readSeed, registerViaApi } from './support';

// Flow C: a community submission goes through admin review and becomes a public event.
test('a user submits an event, an admin approves it, and it is published with its ticket link', async ({
  page,
  browser,
}) => {
  const seed = readSeed();
  const title = 'E2E Community Rooftop';
  const ticketUrl = 'https://tickets.example.test/community-rooftop';

  const submitter = await registerViaApi(page.request, 'submitter');
  await openSignedIn(page, submitter, '/submit');
  await page.getByLabel('Event title').fill(title);
  await page.getByLabel('Date & time').fill(dateTimeInput(40));
  await page.getByPlaceholder('Venue name').fill('E2E Ware');
  await page.getByRole('button', { name: /E2E Warehouse · Brooklyn/ }).click();
  await expect(page.getByText(`Selected: ${seed.venues.main.name}`)).toBeVisible();
  const artistInput = page.getByPlaceholder('Artist name, press Enter to add');
  await artistInput.fill(seed.artists.headliner.name);
  await artistInput.press('Enter');
  await page.getByLabel('Ticket URL').fill(ticketUrl);
  await page.getByLabel('Age restriction').fill('18+');
  await page.getByRole('button', { name: 'Submit event' }).click();
  await expect(page.getByRole('heading', { name: 'Thanks for the submission!' })).toBeVisible();
  await expect(page.getByText('Your event is awaiting review.')).toBeVisible();

  const adminContext = await browser.newContext();
  try {
    const admin = await adminContext.newPage();
    await openSignedIn(admin, seed.admin, '/admin/submissions');
    const item = admin.getByRole('listitem').filter({ hasText: title });
    await expect(item).toContainText(`Submitted by ${submitter.displayName} (USER)`);
    await item.getByRole('button', { name: 'Approve' }).click();
    await item.getByRole('button', { name: 'Confirm approved' }).click();
    // The queue refetches after a review, so the card leaves Pending; its result note is on Approved.
    await expect(item).toHaveCount(0);
    await admin.getByRole('button', { name: 'APPROVED', exact: true }).click();
    await expect(item).toContainText('Result: APPROVED');
    const eventId = /event ([0-9a-f-]{36})/.exec((await item.textContent()) ?? '')?.[1];
    expect(eventId, 'the approval result names the new event').toBeDefined();

    await page.goto(`/events/${eventId}`);
  } finally {
    await adminContext.close();
  }

  await expect(page.getByRole('heading', { level: 1, name: title })).toBeVisible();
  await expect(page.getByRole('link', { name: seed.venues.main.name, exact: true })).toBeVisible();
  const lineup = page
    .locator('section')
    .filter({ has: page.getByRole('heading', { name: 'Lineup' }) });
  await expect(
    lineup.getByRole('link', { name: new RegExp(seed.artists.headliner.name) }),
  ).toBeVisible();
  await expect(page.getByRole('link', { name: 'Buy Tickets' })).toHaveAttribute('href', ticketUrl);
});
