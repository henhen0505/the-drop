import type { NextFunction, Request, RequestHandler, Response } from 'express';
import * as adminArtistService from './admin-artist.service';
import type {
  CreateAdminArtistInput,
  ListAdminArtistsQuery,
  UpdateAdminArtistInput,
} from './admin-artist.validation';

type AsyncHandler = (req: Request, res: Response, next: NextFunction) => Promise<void>;

function asyncHandler(fn: AsyncHandler): RequestHandler {
  return (req, res, next) => {
    fn(req, res, next).catch(next);
  };
}

export const listArtists = asyncHandler(async (req, res) => {
  const query = req.query as unknown as ListAdminArtistsQuery;
  const result = await adminArtistService.listAdminArtists({
    q: query.q,
    confidence: query.confidence,
    hasSpotify: query.hasSpotify,
    limit: query.limit,
    cursor: query.cursor,
  });
  res.json(result);
});

export const getArtist = asyncHandler(async (req, res) => {
  const { id } = req.params as { id: string };
  const data = await adminArtistService.getAdminArtist(id);
  res.json({ data });
});

export const createArtist = asyncHandler(async (req, res) => {
  // The actor is always the verified token's subject, never anything from the body.
  const data = await adminArtistService.createAdminArtist(
    req.user!.id,
    req.body as CreateAdminArtistInput,
  );
  res.status(201).json({ data });
});

export const updateArtist = asyncHandler(async (req, res) => {
  const { id } = req.params as { id: string };
  const data = await adminArtistService.updateAdminArtist(
    req.user!.id,
    id,
    req.body as UpdateAdminArtistInput,
  );
  res.json({ data });
});

export const deleteArtist = asyncHandler(async (req, res) => {
  const { id } = req.params as { id: string };
  await adminArtistService.deleteAdminArtist(req.user!.id, id);
  res.status(204).send();
});
