import { Router } from 'express';
import { requireAuth } from '../../middleware/auth';
import { requireRole } from '../../middleware/require-role';
import { requireCurrentRole } from '../../middleware/require-current-role';
import { validate } from '../../middleware/validate';
import * as controller from './admin-artist.controller';
import {
  createAdminArtistSchema,
  deleteAdminArtistSchema,
  getAdminArtistSchema,
  listAdminArtistsSchema,
  updateAdminArtistSchema,
} from './admin-artist.validation';

export const adminArtistRouter = Router();

adminArtistRouter.use(requireAuth, requireRole('ADMIN'), requireCurrentRole('ADMIN'));

adminArtistRouter.get('/', validate(listAdminArtistsSchema), controller.listArtists);
adminArtistRouter.get('/:id', validate(getAdminArtistSchema), controller.getArtist);
adminArtistRouter.post('/', validate(createAdminArtistSchema), controller.createArtist);
adminArtistRouter.patch('/:id', validate(updateAdminArtistSchema), controller.updateArtist);
adminArtistRouter.delete('/:id', validate(deleteAdminArtistSchema), controller.deleteArtist);
