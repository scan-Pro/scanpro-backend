import { z } from 'zod';

export const updateProfileSchema = z.object({
  body: z.object({
    name: z
      .string({ required_error: 'Name is required' })
      .trim()
      .min(2, 'Name must be at least 2 characters')
      .max(100, 'Name must be at most 100 characters'),
  }),
});

export const changePasswordSchema = z.object({
  body: z
    .object({
      currentPassword: z
        .string({ required_error: 'Current password is required' })
        .min(1, 'Current password cannot be empty')
        .max(128, 'Current password is too long'),
      newPassword: z
        .string({ required_error: 'New password is required' })
        .min(8, 'New password must be at least 8 characters')
        .max(128, 'New password must be at most 128 characters'),
    })
    .refine((data) => data.newPassword !== data.currentPassword, {
      message: 'New password must be different from current password',
      path: ['newPassword'],
    }),
});
