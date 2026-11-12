import type { NextFunction, Request, RequestHandler, Response } from 'express';
import * as adminVenueService from './admin-venue.service';
import type {
  CreateAdminVenueInput,
  ListAdminVenuesQuery,
  UpdateAdminVenueInput,
} from './admin-venue.validation';

type AsyncHandler = (req: Request, res: Response, next: NextFunction) => Promise<void>;

function asyncHandler(fn: AsyncHandler): RequestHandler {
  return (req, res, next) => {
    fn(req, res, next).catch(next);
  };
}

export const listVenues = asyncHandler(async (req, res) => {
  const query = req.query as unknown as ListAdminVenuesQuery;
  const result = await adminVenueService.listAdminVenues({
    q: query.q,
    city: query.city,
    state: query.state,
    missing: query.missing,
    limit: query.limit,
    cursor: query.cursor,
  });
  res.json(result);
});

export const getVenue = asyncHandler(async (req, res) => {
  const { id } = req.params as { id: string };
  const data = await adminVenueService.getAdminVenue(id);
  res.json({ data });
});

export const createVenue = asyncHandler(async (req, res) => {
  // The actor is always the verified token's subject, never anything from the body.
  const data = await adminVenueService.createAdminVenue(
    req.user!.id,
    req.body as CreateAdminVenueInput,
  );
  res.status(201).json({ data });
});

export const updateVenue = asyncHandler(async (req, res) => {
  const { id } = req.params as { id: string };
  const data = await adminVenueService.updateAdminVenue(
    req.user!.id,
    id,
    req.body as UpdateAdminVenueInput,
  );
  res.json({ data });
});

export const deleteVenue = asyncHandler(async (req, res) => {
  const { id } = req.params as { id: string };
  await adminVenueService.deleteAdminVenue(req.user!.id, id);
  res.status(204).send();
});
