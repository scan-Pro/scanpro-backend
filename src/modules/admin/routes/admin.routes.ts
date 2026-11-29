import { Router } from 'express';
import { AdminAuthController } from '../controller/admin-auth.controller.js';
import { requireAdminSession } from '../middleware/admin-auth.middleware.js';
import { adminLoginRateLimiter } from '../../../middlewares/rate-limit.middleware.js';
import { validate } from '../../../middlewares/validation.middleware.js';
import { adminLoginSchema } from '../validation/admin-auth.validation.js';

const router = Router();
const adminAuthController = new AdminAuthController();

router.post(
  '/auth/login',
  adminLoginRateLimiter,
  validate(adminLoginSchema),
  adminAuthController.login,
);
router.get('/auth/session', requireAdminSession, adminAuthController.session);
router.post('/auth/logout', adminAuthController.logout);

export const adminRoutes = router;
