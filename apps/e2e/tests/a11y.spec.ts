import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { openSignedIn, readSeed, registerViaApi, type Seed } from './support';

// Flow G: axe-core on the main pages, WCAG 2.0/2.1 A and AA rules. Serious and critical violations
// fail; minor and moderate ones are left to the manual pass.

type Who = 'anonymous' | 'user' | 'admin';

interface PageCheck {
  name: string;
  who: Who;
  path: (seed: Seed) => string;
  /** A heading that is only on screen once the page has loaded its data. */
  ready: string;
  /** Known app bug that fails this page, filed with the owning stream. */
  fixme?: string;
}

// The site-wide accent #d400ff on the #1e1e2b surface is 4.1:1, under the 4.5:1 AA minimum.
const ACCENT_CONTRAST = 'raver-mode: accent #d400ff on #1e1e2b is 4.1:1 (AA needs 4.5:1)';
const AUTH_FOOTER_LINK =
  'raver-mode: footer link differs from its text by color only (1.44:1, no underline)';

const PAGES: PageCheck[] = [
  { name: 'home', who: 'anonymous', path: () => '/', ready: 'Upcoming Events' },
  {
    name: 'discover',
    who: 'anonymous',
    path: () => '/events',
    ready: 'Filters',
    fixme: 'raver-mode: Genre and Age Restriction filter selects have no accessible name',
  },
  {
    name: 'event page',
    who: 'anonymous',
    path: (seed) => `/events/${seed.events.curated.slug}`,
    ready: 'Know before you go',
  },
  { name: 'guides', who: 'anonymous', path: () => '/guides', ready: 'Before you go' },
  {
    name: 'safety guide',
    who: 'anonymous',
    path: () => '/guides/heat-water-and-breaks',
    ready: 'Sources',
  },
  {
    name: 'login',
    who: 'anonymous',
    path: () => '/login',
    ready: 'Log in',
    fixme: AUTH_FOOTER_LINK,
  },
  {
    name: 'register',
    who: 'anonymous',
    path: () => '/register',
    ready: 'Create an account',
    fixme: AUTH_FOOTER_LINK,
  },
  { name: 'welcome', who: 'user', path: () => '/welcome', ready: 'Welcome to The Drop' },
  { name: 'my raves', who: 'user', path: () => '/my-raves', ready: 'My Raves' },
  { name: 'profile', who: 'user', path: () => '/profile', ready: 'Genre Preferences' },
  {
    name: 'submit event',
    who: 'user',
    path: () => '/submit',
    ready: 'Submit an Event',
    fixme: `${ACCENT_CONTRAST}, on the venue picker's active mode button`,
  },
  {
    name: 'admin events',
    who: 'admin',
    path: () => '/admin/events',
    ready: 'Events',
    fixme: `${ACCENT_CONTRAST}, on the active sidebar link; the status filter select has no name`,
  },
];

async function open(page: Page, check: PageCheck, seed: Seed) {
  const target = check.path(seed);
  if (check.who === 'anonymous') {
    await page.goto(target);
  } else if (check.who === 'admin') {
    await openSignedIn(page, seed.admin, target);
  } else {
    await openSignedIn(page, await registerViaApi(page.request, 'a11y'), target);
  }
  await expect(page.getByRole('heading', { name: check.ready, exact: true }).first()).toBeVisible();
}

for (const check of PAGES) {
  test(`${check.name} has no serious or critical axe violations`, async ({ page }) => {
    test.fixme(check.fixme !== undefined, check.fixme);
    await open(page, check, readSeed());
    const results = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
      .analyze();
    const blocking = results.violations
      .filter((v) => v.impact === 'serious' || v.impact === 'critical')
      .map((v) => ({ rule: `${v.impact} ${v.id}`, help: v.help, nodes: v.nodes.length }));
    const details = results.violations
      .filter((v) => v.impact === 'serious' || v.impact === 'critical')
      .flatMap((v) =>
        v.nodes.map((n) => `${v.id} at ${n.target.join(' ')}\n  ${n.failureSummary}`),
      );
    expect(blocking, details.join('\n')).toEqual([]);
  });
}
