import type { NextFunction, Request, RequestHandler, Response } from 'express';
import * as reviewService from './promoter-application-review.service';
import type {
  ListPromoterApplicationsQuery,
  ReviewPromoterApplicationBody,
} from './promoter-application-review.validation';

type AsyncHandler = (req: Request, res: Response, next: NextFunction) => Promise<void>;

function asyncHandler(fn: AsyncHandler): RequestHandler {
  return (req, res, next) => {
    fn(req, res, next).catch(next);
  };
}

export const listApplications = asyncHandler(async (req, res) => {
  const query = req.query as unknown as ListPromoterApplicationsQuery;
  const result = await reviewService.listPromoterApplications({
    status: query.status,
    limit: query.limit,
    cursor: query.cursor,
  });
  res.json(result);
});

export const reviewApplication = asyncHandler(async (req, res) => {
  const { id } = req.params as { id: string };
  // The reviewer is always the verified token's subject, never anything from the body.
  const data = await reviewService.reviewPromoterApplication(
    id,
    req.user!.id,
    req.body as ReviewPromoterApplicationBody,
  );
  res.json({ data });
});
