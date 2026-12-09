import { z } from 'zod';
import { USER_ROLES } from '@the-drop/types';

const text = (max: number) => z.string().trim().min(1).max(max);

export const listAdminUsersSchema = {
  query: z.object({
    q: text(100).optional(),
    role: z.enum(USER_ROLES).optional(),
    limit: z.coerce.number().int().min(1).max(100).optional(),
    cursor: z.string().optional(),
  }),
};

export type ListAdminUsersQuery = z.infer<typeof listAdminUsersSchema.query>;

const userIdParams = z.object({ id: z.string().uuid() });

export const getAdminUserSchema = { params: userIdParams };

export const createSignInLinkSchema = { params: userIdParams };

export const setUserRoleSchema = {
  params: userIdParams,
  body: z.object({
    // Deliberately not z.enum(USER_ROLES): ADMIN must be rejected here, never accepted and ignored.
    role: z.enum(['USER', 'PROMOTER']),
    reason: text(500).optional(),
  }),
};

export type SetUserRoleBody = z.infer<typeof setUserRoleSchema.body>;
