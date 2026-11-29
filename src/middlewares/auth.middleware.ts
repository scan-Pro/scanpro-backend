import { Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { ConflictError, ForbiddenError, UnauthorizedError } from '../common/errors/app-error.js';
import { AuthenticatedRequest, JwtPayload } from '../common/types/index.js';
import { env } from '../config/env.js';
import { prisma } from '../config/database.js';
import {
  verifyLegacyAccessToken,
  verifyScaniroToken,
} from '../common/utils/jwt.util.js';

export const authenticate = (
  req: AuthenticatedRequest,
  _res: Response,
  next: NextFunction
): void => {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return next(new UnauthorizedError('Access token is missing or invalid', 'TOKEN_MISSING'));
  }

  const token = authHeader.split(' ')[1];
  try {
    let decoded: { userId: string; email: string; tv?: number };
    try {
      decoded = verifyScaniroToken(token, 'access', env.JWT_ACCESS_SECRET);
    } catch (error) {
      if (error instanceof jwt.TokenExpiredError) throw error;
      decoded = verifyLegacyAccessToken(token, env.JWT_ACCESS_SECRET);
    }
    req.user = {
      userId: decoded.userId,
      email: decoded.email,
      ...(typeof decoded.tv === 'number' ? { tokenVersion: decoded.tv } : {}),
    } satisfies JwtPayload;
    next();
  } catch (error) {
    if (error instanceof jwt.TokenExpiredError) {
      return next(new UnauthorizedError('Access token has expired', 'TOKEN_EXPIRED'));
    }
    return next(new UnauthorizedError('Invalid access token', 'TOKEN_INVALID'));
  }
};

export const optionalAuthenticate = (
  req: AuthenticatedRequest,
  _res: Response,
  next: NextFunction,
): void => {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    next();
    return;
  }

  const token = authHeader.split(' ')[1];
  try {
    let decoded: { userId: string; email: string; tv?: number };
    try {
      decoded = verifyScaniroToken(token, 'access', env.JWT_ACCESS_SECRET);
    } catch (error) {
      if (error instanceof jwt.TokenExpiredError) throw error;
      decoded = verifyLegacyAccessToken(token, env.JWT_ACCESS_SECRET);
    }
    req.user = {
      userId: decoded.userId,
      email: decoded.email,
      ...(typeof decoded.tv === 'number' ? { tokenVersion: decoded.tv } : {}),
    } satisfies JwtPayload;
  } catch {
    // Allow guest feedback even if a stale client token fails verification.
  }
  next();
};

export function isSessionTokenVersionValid(
  tokenVersionClaim: number | undefined,
  currentTokenVersion: number,
): boolean {
  return (tokenVersionClaim ?? 0) === currentTokenVersion;
}

/**
 * Verifies against the database that the authenticated user's session has not
 * been force-logged-out or suspended (even while a stateless access JWT has remaining TTL).
 */
export const requireValidSession = async (
  req: AuthenticatedRequest,
  _res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const userId = req.user?.userId;
    if (!userId) {
      next(new UnauthorizedError('Authentication is required', 'TOKEN_MISSING'));
      return;
    }
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, isSuspended: true, tokenVersion: true },
    });
    if (!user) {
      next(new UnauthorizedError('Session is no longer valid', 'SESSION_REVOKED'));
      return;
    }
    if (user.isSuspended) {
      next(new ForbiddenError('Your account has been suspended', 'ACCOUNT_SUSPENDED'));
      return;
    }
    if (!isSessionTokenVersionValid(req.user?.tokenVersion, user.tokenVersion)) {
      next(
        new UnauthorizedError(
          'Your session has been revoked. Please sign in again.',
          'SESSION_REVOKED',
        ),
      );
      return;
    }
    next();
  } catch (error) {
    next(error);
  }
};

/**
 * Route-level rejection for mutations after account deletion has been marked.
 * Mutating repositories additionally lock the user row and re-check lifecycle
 * state transactionally, so requests already in flight cannot race the marker.
 */
export const requireActiveAccount = async (
  req: AuthenticatedRequest,
  _res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const userId = req.user?.userId;
    if (!userId) {
      next(new UnauthorizedError('Authentication is required', 'TOKEN_MISSING'));
      return;
    }
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        lifecycleStatus: true,
        isSuspended: true,
        tokenVersion: true,
      },
    });
    if (!user) {
      next(new UnauthorizedError('Session is no longer valid', 'SESSION_REVOKED'));
      return;
    }
    if (!isSessionTokenVersionValid(req.user?.tokenVersion, user.tokenVersion)) {
      next(
        new UnauthorizedError(
          'Your session has been revoked. Please sign in again.',
          'SESSION_REVOKED',
        ),
      );
      return;
    }
    if (user.lifecycleStatus !== 'ACTIVE') {
      next(new ConflictError('Account deletion is in progress; mutations are not allowed', 'ACCOUNT_DELETION_IN_PROGRESS'));
      return;
    }
    if (user.isSuspended) {
      next(new ForbiddenError('Your account has been suspended', 'ACCOUNT_SUSPENDED'));
      return;
    }
    next();
  } catch (error) {
    next(error);
  }
};
