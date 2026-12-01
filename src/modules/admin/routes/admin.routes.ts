import { Router } from 'express';
import { AdminAuthController } from '../controller/admin-auth.controller.js';
import { AdminController } from '../controller/admin.controller.js';
import { ReviewsController } from '../../reviews/controller/reviews.controller.js';
import { listAdminReviewsQuerySchema } from '../../reviews/validation/reviews.validation.js';
import { requireAdminSession } from '../middleware/admin-auth.middleware.js';
import { adminLoginRateLimiter } from '../../../middlewares/rate-limit.middleware.js';
import { validate } from '../../../middlewares/validation.middleware.js';
import { adminLoginSchema } from '../validation/admin-auth.validation.js';
import {
  forceLogoutUserSchema,
  getAdminUserSchema,
  listAuditLogsQuerySchema,
  listUsersQuerySchema,
  operationJobIdSchema,
  orphanCleanupSchema,
  overrideUserQuotaSchema,
  saveRemoteConfigSchema,
  updateUserStatusSchema,
} from '../validation/admin.validation.js';

const router = Router();
const adminAuthController = new AdminAuthController();
const adminController = new AdminController();
const reviewsController = new ReviewsController();

router.post(
  '/auth/login',
  adminLoginRateLimiter,
  validate(adminLoginSchema),
  adminAuthController.login,
);
router.get('/auth/session', requireAdminSession, adminAuthController.session);
router.post('/auth/logout', adminAuthController.logout);

router.get('/overview', requireAdminSession, adminController.getOverview);
router.get(
  '/users',
  requireAdminSession,
  validate(listUsersQuerySchema),
  adminController.listUsers,
);
router.get('/users/:userId', requireAdminSession, validate(getAdminUserSchema), adminController.getUser);
router.post(
  '/users/:userId/force-logout',
  requireAdminSession,
  validate(forceLogoutUserSchema),
  adminController.forceLogoutUser,
);
router.patch(
  '/users/:userId/status',
  requireAdminSession,
  validate(updateUserStatusSchema),
  adminController.updateUserStatus,
);
router.patch(
  '/users/:userId/quota',
  requireAdminSession,
  validate(overrideUserQuotaSchema),
  adminController.overrideUserQuota,
);
router.get(
  '/audit-logs',
  requireAdminSession,
  validate(listAuditLogsQuerySchema),
  adminController.listAuditLogs,
);

router.get(
  '/operations/account-deletions',
  requireAdminSession,
  adminController.listAccountDeletions,
);
router.post(
  '/operations/account-deletions/:jobId/retry',
  requireAdminSession,
  validate(operationJobIdSchema),
  adminController.retryAccountDeletion,
);
router.get(
  '/operations/s3-deletions',
  requireAdminSession,
  adminController.listS3Deletions,
);
router.post(
  '/operations/s3-deletions/:jobId/retry',
  requireAdminSession,
  validate(operationJobIdSchema),
  adminController.retryS3Deletion,
);
router.post(
  '/operations/s3-deletions/orphan-cleanup',
  requireAdminSession,
  validate(orphanCleanupSchema),
  adminController.runOrphanCleanup,
);

router.get('/config', requireAdminSession, adminController.getRemoteConfig);
router.put(
  '/config',
  requireAdminSession,
  validate(saveRemoteConfigSchema),
  adminController.saveRemoteConfig,
);

router.get(
  '/reviews',
  requireAdminSession,
  validate(listAdminReviewsQuerySchema),
  reviewsController.listAdminReviews,
);

const appConfigRouter = Router();
appConfigRouter.get('/config', adminController.getPublicAppConfig);

export const adminRoutes = router;
export const appConfigRoutes = appConfigRouter;
