import { expect, test } from '@playwright/test';
import { newCredentials, openSignedIn, readSeed, registerViaApi, type Seed } from './support';

// The qa Inbox items from raver-mode (2026-12-07): the "Know before you go" card, /welcome, /guides
// and the entry points. Phone-width checks are in phone.spec.ts.

const GUIDE_GROUPS: [string, string[]][] = [
  [
    'Before you go',
    [
      'Your first rave',
      'Your first festival',
      'What to wear and bring',
      'Age limits and ID',
      'Getting in: bags, searches and re-entry',
    ],
  ],
  ['Tickets', ['Ticket types explained', 'Buying tickets safely']],
  [
    'At the event',
    ['Rave etiquette', 'Heat, water and breaks', 'Staying together and finding help'],
  ],
  ['Getting there and home', ['Getting there and home']],
  ['Reference', ['Rave glossary']],
];

let seed: Seed;
test.beforeAll(() => {
  seed = readSeed();
});

test.describe('event page "Know before you go" card', () => {
  test('a curated event lists every field, and door time reads 9:00 PM at the top and in the card', async ({
    page,
  }) => {
    await page.goto(`/events/${seed.events.curated.slug}`);
    await expect(page.getByText('Doors', { exact: true }).locator('..')).toContainText('9:00 PM');

    const card = page.getByRole('region', { name: 'Know before you go' });
    const facts: [string, string][] = [
      ['Age', '21+'],
      ['Door time', '9:00 PM'],
      ['Re-entry', 'No re-entry after midnight.'],
      ['Bag policy', 'Clear bags up to 12 x 12 inches.'],
      ['Prohibited items', 'Glass, aerosols and totems.'],
      ['Dress code', 'Comfortable shoes.'],
    ];
    for (const [label, value] of facts) {
      const term = card.getByRole('term').filter({ hasText: new RegExp(`^${label}$`) });
      await expect(term.locator('xpath=following-sibling::dd[1]')).toHaveText(value);
    }
    await expect(card).not.toContainText('Not listed for this event');
  });

  test('an event with every field empty says nothing is listed', async ({ page }) => {
    await page.goto(`/events/${seed.events.empty.slug}`);
    const card = page.getByRole('region', { name: 'Know before you go' });
    await expect(card).toContainText('Nothing is listed for this event yet.');
    await expect(card.getByRole('term')).toHaveCount(0);
  });

  test('a cancelled event has no card', async ({ page }) => {
    await page.goto(`/events/${seed.events.cancelled.slug}`);
    await expect(
      page.getByRole('heading', { level: 1, name: seed.events.cancelled.title }),
    ).toBeVisible();
    await expect(page.getByText('CANCELLED', { exact: true })).toBeVisible();
    await expect(page.getByRole('region', { name: 'Know before you go' })).toHaveCount(0);
  });

  for (const which of ['curated', 'empty'] as const) {
    test(`the "New to this?" region links the four guides and all guides (${which} event)`, async ({
      page,
    }) => {
      await page.goto(`/events/${seed.events[which].slug}`);
      const card = page.getByRole('region', { name: 'Know before you go' });
      await expect(card.getByRole('heading', { name: 'New to this?' })).toBeVisible();
      await expect(card.getByRole('listitem')).toHaveText([
        'Age limits and ID',
        'Your first rave',
        /^Getting in/,
        'What to wear and bring',
      ]);
      await card.getByRole('link', { name: 'Read the guides' }).click();
      await expect(page).toHaveURL(/\/guides$/);
    });
  }
});

test.describe('/welcome', () => {
  test('registration lands on /welcome, and saved genres show in Profile', async ({ page }) => {
    const me = newCredentials('welcome');
    await page.goto('/register');
    await page.getByLabel('Display name').fill(me.displayName);
    await page.getByLabel('Email').fill(me.email);
    await page.getByLabel('Password').fill(me.password);
    await page.getByRole('button', { name: 'Create account' }).click();
    await expect(page).toHaveURL(/\/welcome$/);
    await expect(page).toHaveTitle('Welcome - The Drop');

    await page.getByRole('checkbox', { name: 'Deep House' }).check();
    await page.getByRole('checkbox', { name: 'Psytrance' }).check();
    await expect(page.getByText(/^2 \/ \d+ selected$/)).toBeVisible();
    await page.getByRole('button', { name: 'Save and continue' }).click();
    await expect(page).toHaveURL(/\/$/);

    await page.getByRole('banner').getByRole('link', { name: me.displayName, exact: true }).click();
    await expect(page.getByRole('checkbox', { name: 'Deep House' })).toBeChecked();
    await expect(page.getByRole('checkbox', { name: 'Psytrance' })).toBeChecked();
    await expect(page.getByRole('checkbox', { name: 'Tech House' })).not.toBeChecked();
  });

  test('Skip goes home without saving', async ({ page }) => {
    const me = await registerViaApi(page.request, 'skip');
    await openSignedIn(page, me, '/welcome');
    await page.getByRole('button', { name: 'Skip for now' }).click();
    await expect(page).toHaveURL(/\/$/);
    await expect(
      page.getByRole('heading', { name: `Welcome back, ${me.displayName}` }),
    ).toBeVisible();
  });

  test('signed out, /welcome goes to /login', async ({ page }) => {
    await page.goto('/welcome');
    await expect(page).toHaveURL(/\/login$/);
  });

  test('"First rave? Read the guides" on /welcome opens the guides', async ({ page }) => {
    const me = await registerViaApi(page.request, 'welcomeguides');
    await openSignedIn(page, me, '/welcome');
    await page.getByRole('link', { name: 'First rave? Read the guides' }).click();
    await expect(page).toHaveURL(/\/guides$/);
  });
});

test.describe('/guides', () => {
  test('lists 12 guides in 5 groups, in order', async ({ page }) => {
    await page.goto('/guides');
    await expect(page).toHaveTitle('Guides - The Drop');
    const main = page.getByRole('main');
    await expect(main.getByRole('heading', { level: 2 })).toHaveText(GUIDE_GROUPS.map(([g]) => g));
    for (const [group, titles] of GUIDE_GROUPS) {
      const section = main
        .locator('section')
        .filter({ has: page.getByRole('heading', { level: 2, name: group, exact: true }) });
      await expect(section.getByRole('link')).toHaveText(titles);
    }
    await expect(main.getByRole('listitem')).toHaveCount(12);
  });

  test('each guide opens, sets the tab title, and the breadcrumb goes back', async ({ page }) => {
    await page.goto('/guides');
    for (const title of GUIDE_GROUPS.flatMap(([, titles]) => titles)) {
      await page.getByRole('main').getByRole('link', { name: title, exact: true }).click();
      await expect(page.getByRole('heading', { level: 1, name: title, exact: true })).toBeVisible();
      await expect(page).toHaveTitle(`${title} - The Drop`);
      await page
        .getByRole('navigation', { name: 'Breadcrumb' })
        .getByRole('link', { name: 'Guides' })
        .click();
      await expect(page).toHaveTitle('Guides - The Drop');
    }
  });

  test('the safety guide has the disclaimer first, sources in a new tab, and a review date', async ({
    page,
  }) => {
    await page.goto('/guides/heat-water-and-breaks');
    // The guide body has its own callout notes; the disclaimer is the first one.
    const disclaimer = page.getByRole('note').first();
    await expect(disclaimer).toContainText('not medical advice');
    const firstSection = page.getByRole('article').getByRole('heading', { level: 2 }).first();
    const [noteBox, sectionBox] = [
      await disclaimer.boundingBox(),
      await firstSection.boundingBox(),
    ];
    expect(noteBox!.y).toBeLessThan(sectionBox!.y);

    await expect(page.getByText(/^Last reviewed [A-Z][a-z]+ \d{1,2}, \d{4}$/)).toBeVisible();

    const sources = page
      .locator('section')
      .filter({ has: page.getByRole('heading', { name: 'Sources' }) })
      .getByRole('link');
    expect(await sources.count()).toBeGreaterThan(0);
    for (const link of await sources.all()) {
      await expect(link).toHaveAttribute('target', '_blank');
      await expect(link).toHaveAttribute('rel', /noopener/);
    }
  });

  test('/guides/anything shows the 404 page', async ({ page }) => {
    await page.goto('/guides/anything');
    await expect(page.getByRole('heading', { level: 1, name: 'Page not found' })).toBeVisible();
    await expect(page.getByText('404', { exact: true })).toBeVisible();
    await expect(page).toHaveTitle('Page not found - The Drop');
  });
});

test.describe('entry points', () => {
  test('"Guides" is in the header nav signed out and signed in', async ({ page }) => {
    const nav = page.getByRole('banner').getByRole('link', { name: 'Guides', exact: true });
    await page.goto('/');
    await nav.click();
    await expect(page).toHaveURL(/\/guides$/);

    const me = await registerViaApi(page.request, 'navguides');
    await openSignedIn(page, me, '/my-raves');
    await nav.click();
    await expect(page).toHaveURL(/\/guides$/);
  });

  test('"First rave? Start here" is in the signed-out home hero only', async ({ page }) => {
    const hero = page.getByRole('link', { name: 'First rave? Start here' });
    await page.goto('/');
    await expect(hero).toBeVisible();

    const me = await registerViaApi(page.request, 'hero');
    await openSignedIn(page, me, '/');
    await expect(
      page.getByRole('heading', { name: `Welcome back, ${me.displayName}` }),
    ).toBeVisible();
    await expect(hero).toHaveCount(0);
  });
});
