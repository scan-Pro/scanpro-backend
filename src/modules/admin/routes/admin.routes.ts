import { Router } from 'express';
import { AdminAuthController } from '../controller/admin-auth.controller.js';
import { AdminController } from '../controller/admin.controller.js';
import { requireAdminSession } from '../middleware/admin-auth.middleware.js';
import { adminLoginRateLimiter } from '../../../middlewares/rate-limit.middleware.js';
import { validate } from '../../../middlewares/validation.middleware.js';
import { adminLoginSchema } from '../validation/admin-auth.validation.js';
import {
  forceLogoutUserSchema,
  listAuditLogsQuerySchema,
  listUsersQuerySchema,
  overrideUserQuotaSchema,
  updateUserStatusSchema,
} from '../validation/admin.validation.js';

const router = Router();
const adminAuthController = new AdminAuthController();
const adminController = new AdminController();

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

export const adminRoutes = router;
