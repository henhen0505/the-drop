import { z } from 'zod';
import { REPORT_REASONS, REPORT_STATUSES } from '@the-drop/types';

export const OTHER_DETAILS_MIN_LENGTH = 10;
export const DETAILS_MAX_LENGTH = 1000;

export const createReportSchema = {
  params: z.object({
    id: z.string().uuid(),
  }),
  body: z
    .object({
      reason: z.enum(REPORT_REASONS),
      details: z
        .string()
        .trim()
        .max(DETAILS_MAX_LENGTH)
        // Postgres text cannot hold NUL; it would be an unmapped 500 at the insert.
        .refine((value) => !value.includes(String.fromCharCode(0)), {
          message: 'details must not contain NUL',
        })
        .optional(),
      duplicateOfEventId: z.string().uuid().optional(),
    })
    .refine(
      (body) => body.reason !== 'OTHER' || (body.details?.length ?? 0) >= OTHER_DETAILS_MIN_LENGTH,
      {
        message: `Details of at least ${OTHER_DETAILS_MIN_LENGTH} characters are required for reason OTHER`,
        path: ['details'],
      },
    )
    // `!= :id` is checked in the service: this schema can't see the path params.
    .refine((body) => body.duplicateOfEventId === undefined || body.reason === 'DUPLICATE', {
      message: 'duplicateOfEventId is only allowed when the reason is DUPLICATE',
      path: ['duplicateOfEventId'],
    }),
};

export type CreateReportParams = z.infer<typeof createReportSchema.params>;
export type CreateReportBody = z.infer<typeof createReportSchema.body>;

export const myReportsSchema = {
  query: z.object({
    eventId: z.string().uuid().optional(),
    status: z.enum(REPORT_STATUSES).optional(),
    limit: z.coerce.number().int().min(1).max(100).optional(),
    cursor: z.string().optional(),
  }),
};

export type MyReportsQuery = z.infer<typeof myReportsSchema.query>;
