import { z } from 'zod';
import { httpUrl } from '../../utils/http-url';

const text = (max: number) => z.string().trim().min(1).max(max);

export const createPromoterApplicationSchema = {
  body: z
    .object({
      organizationName: text(200),
      websiteUrl: httpUrl.optional(),
      socialUrl: httpUrl.optional(),
      message: text(2000).optional(),
    })
    .refine((body) => body.websiteUrl || body.socialUrl, {
      message: 'Provide a website or a social link',
      path: ['websiteUrl'],
    }),
};

export type CreatePromoterApplicationBody = z.infer<typeof createPromoterApplicationSchema.body>;
