import { Router } from 'express';
import { requireAuth } from '../../middleware/auth';
import { requireRole } from '../../middleware/require-role';
import { requireCurrentRole } from '../../middleware/require-current-role';
import { validate } from '../../middleware/validate';
import * as controller from './promoter-application-review.controller';
import {
  listPromoterApplicationsSchema,
  reviewPromoterApplicationSchema,
} from './promoter-application-review.validation';

export const promoterApplicationReviewRouter = Router();

promoterApplicationReviewRouter.use(requireAuth, requireRole('ADMIN'), requireCurrentRole('ADMIN'));

promoterApplicationReviewRouter.get(
  '/',
  validate(listPromoterApplicationsSchema),
  controller.listApplications,
);
promoterApplicationReviewRouter.patch(
  '/:id',
  validate(reviewPromoterApplicationSchema),
  controller.reviewApplication,
);
