import { Router } from 'express';
import { requireAuth } from '../../middleware/auth';
import { requireRole } from '../../middleware/require-role';
import { requireCurrentRole } from '../../middleware/require-current-role';
import { validate } from '../../middleware/validate';
import * as controller from './report-review.controller';
import {
  bulkResolveSchema,
  listReportsSchema,
  queueSchema,
  reviewReportSchema,
} from './report-review.validation';

export const reportReviewRouter = Router();

reportReviewRouter.use(requireAuth, requireRole('ADMIN'), requireCurrentRole('ADMIN'));

// '/:id' is PATCH only, so GET '/queue' and POST '/resolve' are never read as a report id.
reportReviewRouter.get('/queue', validate(queueSchema), controller.getQueue);
reportReviewRouter.post('/resolve', validate(bulkResolveSchema), controller.resolveReports);
reportReviewRouter.get('/', validate(listReportsSchema), controller.listReports);
reportReviewRouter.patch('/:id', validate(reviewReportSchema), controller.reviewReport);
