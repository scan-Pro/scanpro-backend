import type { NextFunction, Request, Response } from 'express';
import { ApiResponse } from '../../../common/response/api-response.js';
import { AdminAuthService } from '../service/admin-auth.service.js';
import {
  ADMIN_SESSION_COOKIE,
  adminSessionCookieOptions,
} from '../middleware/admin-auth.middleware.js';

export class AdminAuthController {
  constructor(private readonly authService = new AdminAuthService()) {}

  login = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const { id, name, role, email, token } = await this.authService.login(
        req.body.email,
        req.body.password,
      );
      res.cookie(ADMIN_SESSION_COOKIE, token, adminSessionCookieOptions());
      res.setHeader('Cache-Control', 'no-store');
      ApiResponse.success(res, 'Admin login successful', { id, name, role, email });
    } catch (error) {
      next(error);
    }
  };

  session = (_req: Request, res: Response): void => {
    res.setHeader('Cache-Control', 'no-store');
    ApiResponse.success(res, 'Admin session is active', {
      id: (res.locals.adminId as string | undefined) ?? '',
      name: (res.locals.adminName as string | undefined) ?? 'Administrator',
      role: (res.locals.adminRole as string | undefined) ?? 'SUPER_ADMIN',
      email: res.locals.adminEmail as string,
    });
  };

  logout = (_req: Request, res: Response): void => {
    res.clearCookie(ADMIN_SESSION_COOKIE, adminSessionCookieOptions());
    ApiResponse.success(res, 'Admin logged out');
  };
}
