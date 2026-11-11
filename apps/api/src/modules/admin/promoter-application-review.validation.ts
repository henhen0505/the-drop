import { z } from 'zod';

export const listPromoterApplicationsSchema = {
  query: z.object({
    status: z.enum(['PENDING', 'APPROVED', 'REJECTED']).default('PENDING'),
    limit: z.coerce.number().int().min(1).max(100).optional(),
    cursor: z.string().optional(),
  }),
};

export type ListPromoterApplicationsQuery = z.infer<typeof listPromoterApplicationsSchema.query>;

export const reviewPromoterApplicationSchema = {
  params: z.object({ id: z.string().uuid() }),
  body: z.object({
    status: z.enum(['APPROVED', 'REJECTED']),
    reviewNotes: z.string().trim().max(2000).optional().describe('Shown to the applicant'),
  }),
};

export type ReviewPromoterApplicationBody = z.infer<typeof reviewPromoterApplicationSchema.body>;
