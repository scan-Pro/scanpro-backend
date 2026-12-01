import { z } from 'zod';

const reasonSchema = z
  .string({ required_error: 'Reason is required' })
  .trim()
  .min(3, 'Reason must be at least 3 characters')
  .max(500, 'Reason cannot exceed 500 characters');

const userIdParams = z.object({
  userId: z.string().uuid('Invalid userId format'),
});

export const getAdminUserSchema = z.object({ params: userIdParams });

export const listUsersQuerySchema = z.object({
  query: z.object({
    q: z.string().trim().max(120).optional(),
    status: z.enum(['ALL', 'ACTIVE', 'SUSPENDED', 'PENDING_DELETION']).optional(),
    plan: z.enum(['ALL', 'FREE', 'PRO']).optional(),
    page: z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().min(1).max(1_000_000)).optional(),
    limit: z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().min(1).max(100)).optional(),
    sortBy: z.enum(['createdAt', 'name', 'plan', 'docsCount', 'storageUsedBytes', 'lastActiveAt']).optional(),
    sortOrder: z.enum(['asc', 'desc']).optional(),
  }).strict(),
});

export const forceLogoutUserSchema = z.object({
  params: userIdParams,
  body: z.object({
    reason: reasonSchema,
  }),
});

export const updateUserStatusSchema = z.object({
  params: userIdParams,
  body: z.object({
    status: z.enum(['ACTIVE', 'SUSPENDED']),
    reason: reasonSchema,
  }),
});

export const overrideUserQuotaSchema = z.object({
  params: userIdParams,
  body: z.object({
    storageQuotaBytes: z
      .number({ required_error: 'storageQuotaBytes is required' })
      .int('storageQuotaBytes must be an integer')
      .min(1024 * 1024, 'Quota must be at least 1 MB')
      .max(1024 * 1024 * 1024 * 1024, 'Quota cannot exceed 1 TB'),
    reason: reasonSchema,
  }),
});

export const operationJobIdSchema = z.object({
  params: z.object({
    jobId: z.string().uuid('Invalid jobId format'),
  }),
});

export const orphanCleanupSchema = z.object({
  body: z.object({
    reason: reasonSchema,
  }),
});

const semverSchema = z
  .string()
  .trim()
  .regex(/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/, 'Must be a valid semver version (e.g. 1.6.2)');

const httpUrlSchema = z
  .string()
  .trim()
  .url('Must be a valid URL')
  .max(500)
  .refine((u) => /^https?:\/\//i.test(u), 'URL must use http or https');

export const saveRemoteConfigSchema = z.object({
  body: z.object({
    config: z.object({
      android: z.object({
        minSupportedVersion: semverSchema,
        latestVersion: semverSchema,
        forceUpdate: z.boolean(),
        playStoreUrl: httpUrlSchema,
      }),
      ios: z.object({
        minSupportedVersion: semverSchema,
        latestVersion: semverSchema,
        forceUpdate: z.boolean(),
        appStoreUrl: httpUrlSchema,
      }),
      maintenance: z.object({
        enabled: z.boolean(),
        title: z.string().trim().min(1, 'Maintenance title is required').max(160),
        message: z.string().trim().min(1, 'Maintenance message is required').max(1000),
      }),
      limits: z.object({
        maxSingleFileSizeMb: z.number().int().min(1).max(500),
        maxPagesPerDocument: z.number().int().min(1).max(1000),
        defaultFreeStorageQuotaMb: z.number().int().min(10).max(102400),
      }),
      updatedAt: z.string().optional(),
      updatedBy: z.string().optional(),
    }),
    reason: reasonSchema,
  }),
});

export const listAuditLogsQuerySchema = z.object({
  query: z.object({
    q: z.string().trim().max(120).optional(),
    action: z
      .enum([
        'ALL',
        'FORCE_LOGOUT',
        'USER_SUSPEND',
        'USER_UNSUSPEND',
        'QUOTA_UPDATE',
        'CONFIG_UPDATE',
        'RETRY_DELETION',
        'ORPHAN_CLEANUP',
      ])
      .optional(),
    role: z.enum(['ALL', 'SUPER_ADMIN', 'OPS', 'SUPPORT']).optional(),
    limit: z
      .string()
      .regex(/^\d+$/)
      .transform(Number)
      .pipe(z.number().int().min(1).max(200))
      .optional(),
  }),
});
