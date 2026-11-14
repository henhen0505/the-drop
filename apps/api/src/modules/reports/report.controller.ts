import type { NextFunction, Request, RequestHandler, Response } from 'express';
import * as reportService from './report.service';
import type { CreateReportBody, CreateReportParams, MyReportsQuery } from './report.validation';

type AsyncHandler = (req: Request, res: Response, next: NextFunction) => Promise<void>;

function asyncHandler(fn: AsyncHandler): RequestHandler {
  return (req, res, next) => {
    fn(req, res, next).catch(next);
  };
}

export const createReport = asyncHandler(async (req, res) => {
  const { id } = req.params as unknown as CreateReportParams;
  // The reporter is always the verified token's subject, never anything from the body.
  const data = await reportService.createReport(req.user!.id, id, req.body as CreateReportBody);
  res.status(201).json({ data });
});

export const listMyReports = asyncHandler(async (req, res) => {
  const query = req.query as unknown as MyReportsQuery;
  const result = await reportService.listMyReports(req.user!.id, {
    eventId: query.eventId,
    status: query.status,
    limit: query.limit,
    cursor: query.cursor,
  });
  res.json(result);
});
