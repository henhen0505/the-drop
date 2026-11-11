import type { NextFunction, Request, RequestHandler, Response } from 'express';
import * as service from './promoter-application.service';
import type { CreatePromoterApplicationBody } from './promoter-application.validation';

type AsyncHandler = (req: Request, res: Response, next: NextFunction) => Promise<void>;

function asyncHandler(fn: AsyncHandler): RequestHandler {
  return (req, res, next) => {
    fn(req, res, next).catch(next);
  };
}

export const getStatus = asyncHandler(async (req, res) => {
  res.json({ data: await service.getPromoterStatus(req.user!.id) });
});

export const apply = asyncHandler(async (req, res) => {
  // The applicant is always the verified token's subject, never anything from the body.
  const data = await service.createPromoterApplication(
    req.user!.id,
    req.body as CreatePromoterApplicationBody,
  );
  res.status(201).json({ data });
});
