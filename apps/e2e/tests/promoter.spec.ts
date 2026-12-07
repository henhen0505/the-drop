import { expect, test } from '@playwright/test';
import { dateTimeInput, openSignedIn, readSeed, registerViaApi } from './support';

// Flow D: apply to be a promoter, admin approval, then a promoter submission.
test('a user applies to be a promoter, an admin approves, and the promoter can submit events', async ({
  page,
  browser,
}) => {
  const seed = readSeed();
  const organization = 'E2E Sound Collective';
  const promoterSection = page.locator('section').filter({
    has: page.getByRole('heading', { name: 'Promoter', exact: true }),
  });

  const applicant = await registerViaApi(page.request, 'promoter');
  await openSignedIn(page, applicant, '/profile');
  await promoterSection.getByRole('link', { name: 'Become a promoter' }).click();
  await page.getByLabel('Organization name').fill(organization);
  await page.getByLabel('Website').fill('https://sound-collective.example.test');
  await page.getByLabel('Message (optional)').fill('We run monthly warehouse nights.');
  await page.getByRole('button', { name: 'Submit application' }).click();
  await expect(page.getByRole('heading', { name: 'Application sent' })).toBeVisible();
  await page.getByRole('link', { name: 'Back to profile' }).click();
  await expect(promoterSection).toContainText(
    `Your application for ${organization} is under review.`,
  );

  const adminContext = await browser.newContext();
  try {
    const admin = await adminContext.newPage();
    await openSignedIn(admin, seed.admin, '/admin/promoter-applications');
    const card = admin.getByRole('listitem').filter({ hasText: organization });
    await expect(card).toContainText(applicant.email);
    await card.getByRole('button', { name: 'Approve' }).click();
    const dialog = admin.getByRole('dialog', { name: 'Approve application' });
    await dialog.getByLabel('Visible to the applicant').fill('Welcome aboard.');
    await dialog.getByRole('button', { name: 'Approve' }).click();
    await expect(dialog).toBeHidden();
    await expect(card).toHaveCount(0);
    await admin.getByRole('button', { name: 'Approved' }).click();
    await expect(admin.getByRole('listitem').filter({ hasText: organization })).toContainText(
      'Notes: Welcome aboard.',
    );
  } finally {
    await adminContext.close();
  }

  await page.reload();
  await expect(promoterSection).toContainText("You're a promoter.");

  // A new promoter's events still go to review until enough are approved.
  await page.getByRole('banner').getByRole('link', { name: 'Submit Event', exact: true }).click();
  await page.getByLabel('Event title').fill('E2E Promoter Night');
  await page.getByLabel('Date & time').fill(dateTimeInput(45));
  await page.getByRole('button', { name: 'Enter manually' }).click();
  await page.getByPlaceholder('Venue name').fill('E2E Pop-up Space');
  await page.getByRole('button', { name: 'Submit event' }).click();
  await expect(page.getByText('Your event is awaiting review.')).toBeVisible();
});
