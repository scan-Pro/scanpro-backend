import { z } from 'zod';

export const REVIEW_CATEGORIES = [
  'GENERAL',
  'SCANNER',
  'OCR',
  'SYNC',
  'PDF',
  'BUG',
  'FEATURE',
] as const;

export const createReviewSchema = z.object({
  body: z.object({
    rating: z
      .number({ required_error: 'Rating is required' })
      .int('Rating must be a whole number')
      .min(1, 'Rating must be between 1 and 5')
      .max(5, 'Rating must be between 1 and 5'),
    comment: z
      .string()
      .trim()
      .max(1000, 'Comment cannot exceed 1000 characters')
      .optional()
      .nullable(),
    category: z.enum(REVIEW_CATEGORIES).optional().default('GENERAL'),
    platform: z.string().trim().max(20).optional().nullable(),
    appVersion: z.string().trim().max(32).optional().nullable(),
  }),
});

export const listAdminReviewsQuerySchema = z.object({
  query: z.object({
    q: z.string().trim().max(120).optional(),
    rating: z.enum(['ALL', '1', '2', '3', '4', '5']).optional(),
    limit: z
      .string()
      .regex(/^\d+$/)
      .transform(Number)
      .pipe(z.number().int().min(1).max(200))
      .optional(),
  }),
});
