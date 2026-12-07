import { expect, test } from '@playwright/test';
import { newCredentials, readSeed } from './support';

// Flow A: the SCOPE.md Part 1 acceptance scenario, end to end through the UI.
test('a new user signs up, picks genres, finds an event in their city, gets a ticket and sees it in My Raves', async ({
  page,
}) => {
  const seed = readSeed();
  const event = seed.events.curated;
  const me = newCredentials('mvp');

  // Creates an account.
  await page.goto('/register');
  await page.getByLabel('Display name').fill(me.displayName);
  await page.getByLabel('Email').fill(me.email);
  await page.getByLabel('Password').fill(me.password);
  await page.getByRole('button', { name: 'Create account' }).click();
  await expect(page).toHaveURL(/\/welcome$/);

  // Selects favorite genres.
  await page.getByRole('checkbox', { name: 'Melodic Techno' }).check();
  await page.getByRole('checkbox', { name: 'Deep House' }).check();
  await page.getByRole('button', { name: 'Save and continue' }).click();
  await expect(
    page.getByRole('heading', { name: `Welcome back, ${me.displayName}` }),
  ).toBeVisible();

  // Discovers events in a selected city.
  await page.getByRole('banner').getByRole('link', { name: 'Discover', exact: true }).click();
  await page.getByPlaceholder('e.g. Brooklyn').fill('Brooklyn');
  await expect(page).toHaveURL(/city=Brooklyn/);
  const card = page.getByRole('link', { name: new RegExp(event.title) });
  await expect(card).toBeVisible();
  await expect(page.getByRole('link', { name: new RegExp(seed.events.chicago.title) })).toHaveCount(
    0,
  );

  // Opens the event page: lineup, venue, rules and ticket links.
  await card.click();
  await expect(page.getByRole('heading', { level: 1, name: event.title })).toBeVisible();
  await expect(page.getByRole('link', { name: seed.venues.main.name, exact: true })).toBeVisible();
  const lineup = page
    .locator('section')
    .filter({ has: page.getByRole('heading', { name: 'Lineup' }) });
  await expect(lineup).toBeVisible();
  await expect(
    lineup.getByRole('link', { name: new RegExp(seed.artists.headliner.name) }),
  ).toBeVisible();
  await expect(
    lineup.getByRole('link', { name: new RegExp(seed.artists.opener.name) }),
  ).toBeVisible();
  const rules = page.getByRole('region', { name: 'Know before you go' });
  await expect(rules).toContainText('Clear bags up to 12 x 12 inches.');
  await expect(rules).toContainText('No re-entry after midnight.');
  await expect(page.getByRole('link', { name: 'Buy Tickets' })).toHaveAttribute(
    'href',
    seed.ticketUrl,
  );

  // Marks it as Have Ticket.
  const haveTicket = page.getByRole('button', { name: 'Have Ticket' });
  await haveTicket.click();
  await expect(haveTicket).toHaveAttribute('aria-pressed', 'true');

  // Sees it in My Raves, after a reload so the state is the server's, not the cache's.
  await page.getByRole('banner').getByRole('link', { name: 'My Raves', exact: true }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'My Raves' })).toBeVisible();
  await page.reload();
  await expect(page.getByRole('link', { name: new RegExp(event.title) })).toBeVisible();
  await page.getByRole('tab', { name: 'Have Ticket' }).click();
  await expect(page.getByRole('link', { name: new RegExp(event.title) })).toBeVisible();
  await page.getByRole('tab', { name: 'Interested' }).click();
  await expect(
    page.getByText("You haven't marked any upcoming events as Interested."),
  ).toBeVisible();
});
