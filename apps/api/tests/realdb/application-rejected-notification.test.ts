import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { and, eq, inArray, like, or, sql } from 'drizzle-orm';
import { db, pool } from '../../src/db/client';
import { adminAuditLog } from '../../src/db/schema/admin';
import { notifications } from '../../src/db/schema/notifications';
import { promoterApplications } from '../../src/db/schema/promoter-applications';
import { users } from '../../src/db/schema/users';
import { reviewPromoterApplication } from '../../src/modules/admin/promoter-application-review.service';
import { dedupKeys } from '../../src/modules/notifications/notification-keys';
import { scanPromoterApplicationRejections } from '../../src/modules/notifications/notification-triggers';

// Real Postgres, migrations applied (see vitest.realdb.config.ts). The scan reads every application,
// so assertions look only at the rows of users created here. Every row is deleted afterwards.

const userIds: string[] = [];

async function makeUser(role: 'USER' | 'PROMOTER' | 'ADMIN'): Promise<string> {
  const tag = randomUUID();
  const [row] = await db
    .insert(users)
    .values({ email: `realdb-${tag}@example.test`, displayName: `realdb-user-${tag}`, role })
    .returning({ id: users.id });
  if (!row) throw new Error('user insert returned no row');
  userIds.push(row.id);
  return row.id;
}

async function makePending(userId: string): Promise<string> {
  const tag = randomUUID();
  const [row] = await db
    .insert(promoterApplications)
    .values({
      userId,
      organizationName: `realdb-org-${tag}`,
      websiteUrl: `https://realdb.example/${tag}`,
    })
    .returning({ id: promoterApplications.id });
  if (!row) throw new Error('application insert returned no row');
  return row.id;
}

/** Inserts an already-reviewed application by SQL, with reviewed_at given as a SQL expression. */
async function makeReviewed(
  userId: string,
  status: 'APPROVED' | 'REJECTED',
  reviewedAt: ReturnType<typeof sql>,
): Promise<string> {
  const tag = randomUUID();
  const result = await db.execute<{ id: string }>(
    sql`insert into promoter_applications (user_id, organization_name, website_url, status, reviewed_at)
        values (${userId}, ${`realdb-org-${tag}`}, ${`https://realdb.example/${tag}`}, ${status}, ${reviewedAt})
        returning id`,
  );
  const id = result.rows[0]?.id;
  if (!id) throw new Error('application insert returned no row');
  return id;
}

async function rejectionNotifications(userId: string) {
  return db
    .select()
    .from(notifications)
    .where(
      and(
        eq(notifications.userId, userId),
        like(notifications.dedupKey, 'PROMOTER_APPLICATION_REJECTED:%'),
      ),
    );
}

afterEach(async () => {
  const ids = userIds.splice(0);
  if (ids.length === 0) return;
  // applications and notifications cascade with the user; the audit log does not.
  await db
    .delete(adminAuditLog)
    .where(or(inArray(adminAuditLog.adminId, ids), inArray(adminAuditLog.targetId, ids)));
  await db.delete(users).where(inArray(users.id, ids));
});

afterAll(async () => {
  await pool.end();
});

describe('PROMOTER_APPLICATION_REJECTED notification against real Postgres', () => {
  it('accepts the new enum value after migration', async () => {
    const user = await makeUser('USER');
    const [row] = await db
      .insert(notifications)
      .values({
        userId: user,
        type: 'PROMOTER_APPLICATION_REJECTED',
        dedupKey: `PROMOTER_APPLICATION_REJECTED:${user}`,
        title: 't',
      })
      .returning({ type: notifications.type });
    expect(row?.type).toBe('PROMOTER_APPLICATION_REJECTED');
  });

  it('notifies a rejection made through the review service once, without the review notes', async () => {
    const admin = await makeUser('ADMIN');
    const applicant = await makeUser('USER');
    const applicationId = await makePending(applicant);
    await reviewPromoterApplication(applicationId, admin, {
      status: 'REJECTED',
      reviewNotes: 'internal note',
    });

    await scanPromoterApplicationRejections();

    const rows = await rejectionNotifications(applicant);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      type: 'PROMOTER_APPLICATION_REJECTED',
      title: "Your promoter application wasn't approved",
      body: 'See your profile for details.',
      dedupKey: dedupKeys.PROMOTER_APPLICATION_REJECTED({ applicationId }).dedupKey,
      data: { applicationId },
    });
    // Exact match: nothing beyond the application id may reach the applicant's notification.
    expect(rows[0]?.data).toEqual({ applicationId });
    const stored = JSON.stringify(rows[0]);
    expect(stored).not.toContain('internal note');
    expect(stored).not.toContain(admin);
    expect(stored).not.toContain('realdb-org-');
  });

  it('creates no second row when the scan runs twice', async () => {
    const applicant = await makeUser('USER');
    await makeReviewed(applicant, 'REJECTED', sql`now()`);

    await scanPromoterApplicationRejections();
    await scanPromoterApplicationRejections();

    expect(await rejectionNotifications(applicant)).toHaveLength(1);
  });

  it('ignores a rejection older than 24 hours', async () => {
    const applicant = await makeUser('USER');
    await makeReviewed(applicant, 'REJECTED', sql`now() - interval '25 hours'`);

    await scanPromoterApplicationRejections();

    expect(await rejectionNotifications(applicant)).toHaveLength(0);
  });

  it('ignores approved and pending applications', async () => {
    const approved = await makeUser('PROMOTER');
    await makeReviewed(approved, 'APPROVED', sql`now()`);
    const pending = await makeUser('USER');
    await makePending(pending);

    await scanPromoterApplicationRejections();

    expect(await rejectionNotifications(approved)).toHaveLength(0);
    expect(await rejectionNotifications(pending)).toHaveLength(0);
  });

  it('skips an infinity reviewed_at without failing the scan', async () => {
    const odd = await makeUser('USER');
    await makeReviewed(odd, 'REJECTED', sql`'infinity'::timestamptz`);
    const normal = await makeUser('USER');
    await makeReviewed(normal, 'REJECTED', sql`now()`);

    await expect(scanPromoterApplicationRejections()).resolves.toBeGreaterThanOrEqual(1);

    expect(await rejectionNotifications(odd)).toHaveLength(0);
    expect(await rejectionNotifications(normal)).toHaveLength(1);
  });

  it('sends one notification per rejected application when a user is rejected twice', async () => {
    const applicant = await makeUser('USER');
    const first = await makeReviewed(applicant, 'REJECTED', sql`now() - interval '2 hours'`);
    const second = await makeReviewed(applicant, 'REJECTED', sql`now() - interval '1 hour'`);

    await scanPromoterApplicationRejections();

    const rows = await rejectionNotifications(applicant);
    expect(rows.map((r) => r.dedupKey).sort()).toEqual(
      [
        dedupKeys.PROMOTER_APPLICATION_REJECTED({ applicationId: first }).dedupKey,
        dedupKeys.PROMOTER_APPLICATION_REJECTED({ applicationId: second }).dedupKey,
      ].sort(),
    );
  });
});
