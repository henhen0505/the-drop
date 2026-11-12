import { Router } from 'express';
import { requireAuth } from '../../middleware/auth';
import { requireRole } from '../../middleware/require-role';
import { requireCurrentRole } from '../../middleware/require-current-role';
import { validate } from '../../middleware/validate';
import * as controller from './admin-venue.controller';
import {
  createAdminVenueSchema,
  deleteAdminVenueSchema,
  getAdminVenueSchema,
  listAdminVenuesSchema,
  updateAdminVenueSchema,
} from './admin-venue.validation';

export const adminVenueRouter = Router();

adminVenueRouter.use(requireAuth, requireRole('ADMIN'), requireCurrentRole('ADMIN'));

adminVenueRouter.get('/', validate(listAdminVenuesSchema), controller.listVenues);
adminVenueRouter.get('/:id', validate(getAdminVenueSchema), controller.getVenue);
adminVenueRouter.post('/', validate(createAdminVenueSchema), controller.createVenue);
adminVenueRouter.patch('/:id', validate(updateAdminVenueSchema), controller.updateVenue);
adminVenueRouter.delete('/:id', validate(deleteAdminVenueSchema), controller.deleteVenue);
