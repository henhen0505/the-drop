import { eq } from 'drizzle-orm';
import type { UserRole } from '@the-drop/types';
import { db } from '../../db/client';
import { users } from '../../db/schema/users';

/**
 * Reads the user's role straight from the DB by primary key. Access tokens
 * carry the role as of sign-in, so privileged routes use this to catch a
 * demoted or deleted user before the token expires. Returns null when the
 * user row no longer exists.
 */
export async function getCurrentRole(userId: string): Promise<UserRole | null> {
  const [row] = await db
    .select({ role: users.role })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  return row?.role ?? null;
}
