import { z } from 'zod';
import { REPORT_REASONS, REPORT_RESOLUTIONS, REPORT_STATUSES } from '@the-drop/types';
import { isStrictTimestamp } from '../../utils/pagination';

export const NOTE_MAX_LENGTH = 2000;
export const BULK_MAX_REPORT_IDS = 50;

const uuid = z.string().uuid();
const limit = z.coerce.number().int().min(1).max(100).optional();
// Not z.coerce.boolean(): Boolean("false") is true, which would silently invert the filter.
const flag = z.enum(['true', 'false']).transform((value) => value === 'true');

// The admin note is stored as given (trimmed); only ever bound as a parameter.
const note = z
  .string()
  .trim()
  .max(NOTE_MAX_LENGTH)
  // Postgres text cannot hold NUL; it would be an unmapped 500 at the update.
  .refine((value) => !value.includes(String.fromCharCode(0)), {
    message: 'note must not contain NUL',
  })
  .optional();

const decision = z.object({
  status: z.enum(['RESOLVED', 'DISMISSED']),
  resolution: z.enum(REPORT_RESOLUTIONS).optional(),
  note,
});

/** `resolution` is present if and only if the report is being RESOLVED. */
function resolutionMatchesStatus(body: { status: string; resolution?: string }): boolean {
  return (body.status === 'RESOLVED') === (body.resolution !== undefined);
}
const RESOLUTION_RULE = {
  message: 'resolution is required when status is RESOLVED and not allowed when it is DISMISSED',
  path: ['resolution'],
};

export const queueSchema = {
  query: z.object({
    reason: z.enum(REPORT_REASONS).optional(),
    severe: flag.optional(),
    limit,
    cursor: z.string().optional(),
  }),
};

export type QueueQuery = z.infer<typeof queueSchema.query>;

export const listReportsSchema = {
  query: z.object({
    eventId: uuid.optional(),
    reporterId: uuid.optional(),
    status: z.enum(REPORT_STATUSES).optional(),
    reason: z.enum(REPORT_REASONS).optional(),
    limit,
    cursor: z.string().optional(),
  }),
};

export type ListReportsQuery = z.infer<typeof listReportsSchema.query>;

export const reviewReportSchema = {
  params: z.object({ id: uuid }),
  body: decision.refine(resolutionMatchesStatus, RESOLUTION_RULE),
};

export type ReviewReportParams = z.infer<typeof reviewReportSchema.params>;
export type ReviewReportBody = z.infer<typeof reviewReportSchema.body>;

export const bulkResolveSchema = {
  body: decision
    .extend({
      eventId: uuid,
      reportIds: z
        .array(uuid)
        .min(1)
        .max(BULK_MAX_REPORT_IDS)
        .transform((ids) => [...new Set(ids.map((id) => id.toLowerCase()))])
        .optional(),
      // Newest report createdAt the admin's screen showed. The list sends milliseconds; a bound with at
      // most 3 fraction digits covers that whole millisecond, 4-6 digits compare exactly.
      filedAtOrBefore: z
        .string()
        .refine(isStrictTimestamp, 'Must be a UTC timestamp like 2026-11-01T12:00:00.123456Z')
        .optional(),
    })
    .refine(resolutionMatchesStatus, RESOLUTION_RULE)
    // Closing "everything" without saying what was seen would also close reports filed after the admin
    // looked. reportIds names them explicitly; filedAtOrBefore bounds the default. If both are sent,
    // reportIds wins and filedAtOrBefore is ignored.
    .refine((body) => body.reportIds !== undefined || body.filedAtOrBefore !== undefined, {
      message:
        'Send reportIds, or filedAtOrBefore to close every open report filed up to that time',
      path: ['filedAtOrBefore'],
    }),
};

export type BulkResolveBody = z.infer<typeof bulkResolveSchema.body>;
