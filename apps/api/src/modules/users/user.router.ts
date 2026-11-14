import { Router } from 'express';
import * as controller from './user.controller';
import { validate } from '../../middleware/validate';
import { requireAuth } from '../../middleware/auth';
import { requireRole } from '../../middleware/require-role';
import {
  updateProfileSchema,
  setGenrePreferencesSchema,
  updateNotificationPrefsSchema,
} from './user.validation';
import { followedArtistsQuerySchema } from '../artists/artist.validation';
import * as stateController from '../events/user-event-state.controller';
import { myRavesSchema } from '../events/user-event-state.validation';
import * as submissionController from '../submissions/submission.controller';
import { mySubmissionsSchema } from '../submissions/submission.validation';
import * as reportController from '../reports/report.controller';
import { myReportsSchema } from '../reports/report.validation';
import * as promoterController from '../promoters/promoter-application.controller';
import { createPromoterApplicationSchema } from '../promoters/promoter-application.validation';

const router = Router();

router.use(requireAuth);

router.get('/me', controller.getProfile);
router.patch('/me', validate(updateProfileSchema), controller.updateProfile);
router.get('/me/genre-preferences', controller.getGenrePreferences);
router.put(
  '/me/genre-preferences',
  validate(setGenrePreferencesSchema),
  controller.setGenrePreferences,
);
router.get('/me/notification-preferences', controller.getNotificationPreferences);
router.patch(
  '/me/notification-preferences',
  validate(updateNotificationPrefsSchema),
  controller.updateNotificationPreferences,
);
router.get(
  '/me/followed-artists',
  validate(followedArtistsQuerySchema),
  controller.getFollowedArtists,
);
router.get('/me/raves', validate(myRavesSchema), stateController.listMyRaves);
router.get(
  '/me/submissions',
  validate(mySubmissionsSchema),
  submissionController.listMySubmissions,
);
router.get('/me/reports', validate(myReportsSchema), reportController.listMyReports);
router.get('/me/promoter', promoterController.getStatus);
router.post(
  '/me/promoter-application',
  requireRole('USER'),
  validate(createPromoterApplicationSchema),
  promoterController.apply,
);

export { router as userRouter };
