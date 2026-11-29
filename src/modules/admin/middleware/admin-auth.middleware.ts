import type { NextFunction, Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import { env } from '../../../config/env.js';
import { UnauthorizedError } from '../../../common/errors/app-error.js';
import { prisma } from '../../../config/database.js';
import { ADMIN_SESSION_AUDIENCE } from '../service/admin-auth.service.js';

export const ADMIN_SESSION_COOKIE = 'scaniro_admin_session';
export const ADMIN_SESSION_COOKIE_PATH = '/api/v1/admin';

export function adminSessionCookieOptions() {
  const isProd = env.NODE_ENV === 'production';
  return {
    httpOnly: true,
    maxAge: 8 * 60 * 60 * 1000,
    path: ADMIN_SESSION_COOKIE_PATH,
    sameSite: isProd ? ('none' as const) : ('lax' as const),
    secure: isProd,
  };
}

function readAdminSessionToken(req: Request): string | null {
  const cookie = req.headers.cookie
    ?.split(';')
    .map((value) => value.trim())
    .find((value) => value.startsWith(`${ADMIN_SESSION_COOKIE}=`));

  if (!cookie) return null;
  try {
    return decodeURIComponent(cookie.slice(ADMIN_SESSION_COOKIE.length + 1));
  } catch {
    return null;
  }
}

export function requireAdminSession(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  const token = readAdminSessionToken(req);
  if (!token) {
    next(new UnauthorizedError('Admin sign-in is required', 'ADMIN_SESSION_REQUIRED'));
    return;
  }

  let decoded: string | jwt.JwtPayload;
  try {
    decoded = jwt.verify(token, env.JWT_ACCESS_SECRET, {
      algorithms: ['HS256'],
      audience: ADMIN_SESSION_AUDIENCE,
      issuer: env.JWT_ISSUER,
    });
  } catch {
    next(new UnauthorizedError('Admin session is invalid or expired', 'ADMIN_SESSION_INVALID'));
    return;
  }

  if (
    typeof decoded === 'string' ||
    typeof decoded.sub !== 'string' ||
    decoded.role !== 'ADMIN' ||
    typeof decoded.email !== 'string'
  ) {
    next(new UnauthorizedError('Admin session is invalid or expired', 'ADMIN_SESSION_INVALID'));
    return;
  }

  void prisma.adminAccount
    .findUnique({ where: { id: decoded.sub } })
    .then((account) => {
      if (!account || !account.isActive || account.email !== decoded.email) {
        next(new UnauthorizedError('Admin session is invalid or expired', 'ADMIN_SESSION_INVALID'));
        return;
      }

      res.locals.adminId = account.id;
      res.locals.adminName = account.name;
      res.locals.adminRole = account.role;
      res.locals.adminEmail = account.email;
      next();
    })
    .catch(next);
}
