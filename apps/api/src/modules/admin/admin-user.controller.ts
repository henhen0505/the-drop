import type { NextFunction, Request, RequestHandler, Response } from 'express';
import * as adminUserService from './admin-user.service';
import type { ListAdminUsersQuery, SetUserRoleBody } from './admin-user.validation';

type AsyncHandler = (req: Request, res: Response, next: NextFunction) => Promise<void>;

function asyncHandler(fn: AsyncHandler): RequestHandler {
  return (req, res, next) => {
    fn(req, res, next).catch(next);
  };
}

export const listUsers = asyncHandler(async (req, res) => {
  const query = req.query as unknown as ListAdminUsersQuery;
  const result = await adminUserService.listAdminUsers({
    q: query.q,
    role: query.role,
    limit: query.limit,
    cursor: query.cursor,
  });
  res.json(result);
});

export const getUser = asyncHandler(async (req, res) => {
  const { id } = req.params as { id: string };
  const data = await adminUserService.getAdminUser(id);
  res.json({ data });
});

export const setRole = asyncHandler(async (req, res) => {
  const { id } = req.params as { id: string };
  const body = req.body as SetUserRoleBody;
  // The actor is always the verified token's subject, never anything from the body.
  const data = await adminUserService.updateUserRole(req.user!.id, id, body);
  res.json({ data });
});

export const createSignInLink = asyncHandler(async (req, res) => {
  const { id } = req.params as { id: string };
  // The actor is always the verified token's subject, never anything from the body.
  const data = await adminUserService.createSignInLink(req.user!.id, id);
  res.status(201).json({ data });
});
