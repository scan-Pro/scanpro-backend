import type { AdminAuditAction, AdminRole } from '@prisma/client';
import type { NextFunction, Request, Response } from 'express';
import { ApiResponse } from '../../../common/response/api-response.js';
import type { RemoteAppConfigInputDto } from '../dto/admin.dto.js';
import type { AdminActor } from '../dto/admin.dto.js';
import { AdminAuditService } from '../service/admin-audit.service.js';
import { AdminConfigService } from '../service/admin-config.service.js';
import { AdminOperationsService } from '../service/admin-operations.service.js';
import { AdminOverviewService } from '../service/admin-overview.service.js';
import { AdminUsersService } from '../service/admin-users.service.js';
import { listUsersQuerySchema } from '../validation/admin.validation.js';
import { UploadsService } from '../../uploads/service/uploads.service.js';

function extractAdminActor(req: Request, res: Response): AdminActor {
  const role = (res.locals.adminRole as AdminRole | undefined) ?? 'SUPER_ADMIN';
  return {
    id: (res.locals.adminId as string | undefined) ?? 'admin',
    name: (res.locals.adminName as string | undefined) ?? 'Administrator',
    email: (res.locals.adminEmail as string | undefined) ?? 'admin',
    role,
    ipAddress: req.ip || 'unknown',
  };
}

const defaultUploadsService = new UploadsService();

export class AdminController {
  constructor(
    private readonly overviewService: AdminOverviewService = new AdminOverviewService(
      undefined,
      () => defaultUploadsService.probeStorageHealth(),
      async () => {
        try {
          return await defaultUploadsService.getCachedStorageSummary();
        } catch {
          return null;
        }
      },
    ),
    private readonly usersService: AdminUsersService = new AdminUsersService(
      undefined,
      undefined,
      async () => {
        try {
          return await defaultUploadsService.getCachedStorageSummary();
        } catch {
          return null;
        }
      },
    ),
    private readonly operationsService: AdminOperationsService = new AdminOperationsService(
      undefined,
      undefined,
      defaultUploadsService,
    ),
    private readonly configService: AdminConfigService = new AdminConfigService(),
    private readonly auditService: AdminAuditService = new AdminAuditService(),
  ) {}

  getOverview = async (_req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const metrics = await this.overviewService.getOverview();
      ApiResponse.success(res, 'Admin overview fetched successfully', metrics);
    } catch (error) {
      next(error);
    }
  };

  listUsers = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const { query } = listUsersQuerySchema.parse({ query: req.query });
      const users = await this.usersService.listUsers(query);
      ApiResponse.success(res, 'Admin users fetched successfully', users);
    } catch (error) {
      next(error);
    }
  };

  getUser = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const user = await this.usersService.getUser(String(req.params.userId));
      ApiResponse.success(res, 'Admin user fetched successfully', user);
    } catch (error) {
      next(error);
    }
  };

  forceLogoutUser = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const userId = String(req.params.userId);
      const { reason } = req.body as { reason: string };
      const result = await this.usersService.forceLogoutUser(
        userId,
        reason,
        extractAdminActor(req, res),
      );
      ApiResponse.success(res, 'All active sessions revoked', result);
    } catch (error) {
      next(error);
    }
  };

  updateUserStatus = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const userId = String(req.params.userId);
      const { status, reason } = req.body as {
        status: 'ACTIVE' | 'SUSPENDED';
        reason: string;
      };
      const result = await this.usersService.updateUserStatus(
        userId,
        status,
        reason,
        extractAdminActor(req, res),
      );
      ApiResponse.success(res, 'User status updated successfully', result);
    } catch (error) {
      next(error);
    }
  };

  overrideUserQuota = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const userId = String(req.params.userId);
      const { storageQuotaBytes, reason } = req.body as {
        storageQuotaBytes: number;
        reason: string;
      };
      const result = await this.usersService.overrideUserQuota(
        userId,
        storageQuotaBytes,
        reason,
        extractAdminActor(req, res),
      );
      ApiResponse.success(res, 'User storage quota updated successfully', result);
    } catch (error) {
      next(error);
    }
  };

  listAuditLogs = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const q = req.query.q as string | undefined;
      const action = req.query.action as 'ALL' | AdminAuditAction | undefined;
      const role = req.query.role as 'ALL' | AdminRole | undefined;
      const rawLimit = req.query.limit;
      const limit = typeof rawLimit === 'number' ? rawLimit : undefined;
      const logs = await this.auditService.listAuditLogs({ q, action, role, limit });
      ApiResponse.success(res, 'Audit logs fetched successfully', logs);
    } catch (error) {
      next(error);
    }
  };

  listAccountDeletions = async (_req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const jobs = await this.operationsService.listAccountDeletions();
      ApiResponse.success(res, 'Account deletion jobs fetched successfully', jobs);
    } catch (error) {
      next(error);
    }
  };

  retryAccountDeletion = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const jobId = String(req.params.jobId);
      const result = await this.operationsService.retryAccountDeletion(
        jobId,
        extractAdminActor(req, res),
      );
      ApiResponse.success(res, 'Account deletion job re-queued', result);
    } catch (error) {
      next(error);
    }
  };

  listS3Deletions = async (_req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const jobs = await this.operationsService.listS3Deletions();
      ApiResponse.success(res, 'S3 pending deletions fetched successfully', jobs);
    } catch (error) {
      next(error);
    }
  };

  retryS3Deletion = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const jobId = String(req.params.jobId);
      const result = await this.operationsService.retryS3Deletion(
        jobId,
        extractAdminActor(req, res),
      );
      ApiResponse.success(res, 'S3 deletion job re-queued', result);
    } catch (error) {
      next(error);
    }
  };

  runOrphanCleanup = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const { reason } = req.body as { reason: string };
      const result = await this.operationsService.runOrphanCleanup(
        reason,
        extractAdminActor(req, res),
      );
      ApiResponse.success(res, 'Orphan cleanup sweep queued successfully', result);
    } catch (error) {
      next(error);
    }
  };

  getRemoteConfig = async (_req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const config = await this.configService.getConfig();
      ApiResponse.success(res, 'Remote config fetched successfully', config);
    } catch (error) {
      next(error);
    }
  };

  saveRemoteConfig = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const { config, reason } = req.body as {
        config: RemoteAppConfigInputDto;
        reason: string;
      };
      const saved = await this.configService.saveConfig(
        config,
        reason,
        extractAdminActor(req, res),
      );
      ApiResponse.success(res, 'Remote config updated successfully', saved);
    } catch (error) {
      next(error);
    }
  };

  getPublicAppConfig = async (_req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const config = await this.configService.getPublicConfig();
      res.setHeader('Cache-Control', 'public, max-age=60');
      ApiResponse.success(res, 'App configuration fetched successfully', config);
    } catch (error) {
      next(error);
    }
  };
}
