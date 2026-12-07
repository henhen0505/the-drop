import { expect, test } from '@playwright/test';
import {
  dateTimeInput,
  loginViaApi,
  openSignedIn,
  readSeed,
  registerViaApi,
  type Seed,
} from './support';

// Flow E: admin catalog editing, plus the qa Inbox admin items from raver-mode (2026-12-07).

let seed: Seed;
test.beforeAll(() => {
  seed = readSeed();
});

test('a non-admin who opens /admin is sent home', async ({ page }) => {
  const user = await registerViaApi(page.request, 'notadmin');
  await openSignedIn(page, user, '/admin/events');
  await expect(page).toHaveURL(/\/$/);
  await expect(
    page.getByRole('banner').getByRole('link', { name: 'Admin', exact: true }),
  ).toHaveCount(0);
});

test('an admin creates a venue and a curated event; door time shows as 9:00 PM', async ({
  page,
}) => {
  await openSignedIn(page, seed.admin, '/admin/venues/new');
  await page.getByLabel('Name', { exact: true }).fill('E2E Admin Loft');
  await page.getByLabel('City', { exact: true }).fill('Brooklyn');
  await page.getByLabel('State', { exact: true }).fill('NY');
  await page.getByLabel('Timezone', { exact: true }).fill('America/New_York');
  await page.getByRole('button', { name: 'Create venue' }).click();
  await expect(page).toHaveURL(/\/admin\/venues$/);
  await expect(page.getByRole('link', { name: 'E2E Admin Loft' })).toBeVisible();

  await page.goto('/admin/events/new');
  await page.getByLabel('Title').fill('E2E Admin Showcase');
  await page.getByLabel('Starts at').fill(dateTimeInput(50));
  await page.getByPlaceholder('Venue name').fill('E2E Admin');
  await page.getByRole('button', { name: /E2E Admin Loft · Brooklyn/ }).click();
  // Whole words: the picker can't find partial ones (see the fixme test below).
  await page.getByPlaceholder('Search artists').fill(seed.artists.headliner.name);
  await page.getByRole('button', { name: seed.artists.headliner.name, exact: true }).click();
  await page.getByRole('checkbox', { name: 'Melodic Techno' }).check();
  await page.getByLabel('Status').selectOption('PUBLISHED');
  await page.getByLabel('Age restriction').fill('18+');
  await page.getByLabel('Door time (HH:MM)').fill('21:00');
  await page.getByLabel('Bag policy').fill('Small bags only.');
  await page.getByRole('button', { name: 'Create event' }).click();
  await expect(page).toHaveURL(/\/admin\/events$/);

  const editLink = page.getByRole('link', { name: 'E2E Admin Showcase' });
  const href = await editLink.getAttribute('href');
  const eventId = /\/admin\/events\/([0-9a-f-]{36})\/edit/.exec(href ?? '')?.[1];
  expect(eventId).toBeDefined();

  await page.goto(`/events/${eventId}`);
  await expect(page.getByRole('heading', { level: 1, name: 'E2E Admin Showcase' })).toBeVisible();
  const keyInfo = page.getByText('Doors', { exact: true }).locator('..');
  await expect(keyInfo).toContainText('9:00 PM');
  const card = page.getByRole('region', { name: 'Know before you go' });
  await expect(card.getByRole('definition').filter({ hasText: '9:00 PM' })).toBeVisible();
  await expect(card).toContainText('18+');
  await expect(card).toContainText('Small bags only.');
});

// App bug (raver-mode): the picker uses full-text GET /search, so "E2E Head" finds no "E2E Headliner".
test.fixme('the event form artist picker finds an artist from part of a word', async ({ page }) => {
  await openSignedIn(page, seed.admin, '/admin/events/new');
  await page.getByPlaceholder('Search artists').fill('E2E Head');
  await expect(page.getByRole('button', { name: seed.artists.headliner.name })).toBeVisible();
});

test('the event form age field suggests All Ages, 18+ and 21+', async ({ page }) => {
  await openSignedIn(page, seed.admin, '/admin/events/new');
  const age = page.getByLabel('Age restriction');
  const listId = await age.getAttribute('list');
  expect(listId).toBeTruthy();
  const options = await page
    .locator(`datalist[id="${listId}"] option`)
    .evaluateAll((nodes) => nodes.map((node) => (node as HTMLOptionElement).value));
  expect(options).toEqual(['All Ages', '18+', '21+']);
});

test('a venue latitude of 0.0000001 survives a second save of another field', async ({
  page,
  request,
}) => {
  const venue = seed.venues.geo;
  await openSignedIn(page, seed.admin, `/admin/venues/${venue.id}/edit`);
  await page.getByLabel('Latitude', { exact: true }).fill('0.0000001');
  await page.getByLabel('Longitude', { exact: true }).fill('-73.9');
  await page.getByRole('button', { name: 'Save changes' }).click();
  await expect(page).toHaveURL(/\/admin\/venues$/);

  await page.getByRole('link', { name: venue.name }).click();
  await expect(page.getByLabel('Latitude', { exact: true })).toHaveValue('0.0000001');
  await page.getByLabel('Capacity', { exact: true }).fill('500');
  await page.getByRole('button', { name: 'Save changes' }).click();
  await expect(page).toHaveURL(/\/admin\/venues$/);

  const token = await loginViaApi(request, seed.admin);
  const saved = await request.get(`/api/v1/admin/venues/${venue.id}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const body = (await saved.json()) as {
    data: { latitude: number; longitude: number; capacity: number };
  };
  expect(body.data).toMatchObject({ latitude: 0.0000001, longitude: -73.9, capacity: 500 });
});

test('changing the city of a venue with no Ticketmaster ID warns about the missing ID', async ({
  page,
}) => {
  await openSignedIn(page, seed.admin, `/admin/venues/${seed.venues.chicago.id}/edit`);
  await expect(page.getByLabel('Venue details')).toContainText('Ticketmaster ID: -');
  await page.getByLabel('City', { exact: true }).fill('Evanston');
  await expect(page.getByText(/Changing the city changes which incoming records/)).toContainText(
    'This venue has no Ticketmaster ID',
  );
});
