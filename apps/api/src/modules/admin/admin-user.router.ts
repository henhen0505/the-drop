import { Router } from 'express';
import { requireAuth } from '../../middleware/auth';
import { requireRole } from '../../middleware/require-role';
import { requireCurrentRole } from '../../middleware/require-current-role';
import { validate } from '../../middleware/validate';
import * as controller from './admin-user.controller';
import {
  createSignInLinkSchema,
  getAdminUserSchema,
  listAdminUsersSchema,
  setUserRoleSchema,
} from './admin-user.validation';

export const adminUserRouter = Router();

adminUserRouter.use(requireAuth, requireRole('ADMIN'), requireCurrentRole('ADMIN'));

adminUserRouter.get('/', validate(listAdminUsersSchema), controller.listUsers);
adminUserRouter.get('/:id', validate(getAdminUserSchema), controller.getUser);
adminUserRouter.put('/:id/role', validate(setUserRoleSchema), controller.setRole);
adminUserRouter.post(
  '/:id/device-enrolment',
  validate(createSignInLinkSchema),
  controller.createSignInLink,
);
