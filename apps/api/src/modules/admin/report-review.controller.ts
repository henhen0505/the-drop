import type { NextFunction, Request, RequestHandler, Response } from 'express';
import * as reviewService from './report-review.service';
import type {
  BulkResolveBody,
  ListReportsQuery,
  QueueQuery,
  ReviewReportBody,
} from './report-review.validation';

type AsyncHandler = (req: Request, res: Response, next: NextFunction) => Promise<void>;

function asyncHandler(fn: AsyncHandler): RequestHandler {
  return (req, res, next) => {
    fn(req, res, next).catch(next);
  };
}

export const getQueue = asyncHandler(async (req, res) => {
  const query = req.query as unknown as QueueQuery;
  res.json(await reviewService.listReportQueue(query));
});

export const listReports = asyncHandler(async (req, res) => {
  const query = req.query as unknown as ListReportsQuery;
  res.json(await reviewService.listAdminReports(query));
});

export const reviewReport = asyncHandler(async (req, res) => {
  const { id } = req.params as { id: string };
  // The reviewer is always the verified token's subject, never anything from the body.
  const data = await reviewService.reviewReport(id, req.user!.id, req.body as ReviewReportBody);
  res.json({ data });
});

export const resolveReports = asyncHandler(async (req, res) => {
  const data = await reviewService.resolveReports(req.user!.id, req.body as BulkResolveBody);
  res.json({ data });
});
