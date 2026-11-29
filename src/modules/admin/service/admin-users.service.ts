import { ConflictError, NotFoundError } from '../../../common/errors/app-error.js';
import { prisma } from '../../../config/database.js';
import { UploadsService, type StorageSummarySnapshot } from '../../uploads/service/uploads.service.js';
import type { AdminActor, AdminUserDto, AdminUserStatusDto } from '../dto/admin.dto.js';
import { AdminAuditService } from './admin-audit.service.js';

export interface ListUsersFilter {
  q?: string;
  status?: 'ALL' | AdminUserStatusDto;
  plan?: 'ALL' | 'FREE' | 'PRO';
}

const BYTES_PER_MB = 1024 * 1024;

export class AdminUsersService {
  constructor(
    private readonly db: typeof prisma = prisma,
    private readonly auditService: AdminAuditService = new AdminAuditService(),
    private readonly getStorageSummary: () => Promise<StorageSummarySnapshot | null> = async () => {
      try {
        return await new UploadsService().getCachedStorageSummary();
      } catch {
        return null;
      }
    },
  ) {}

  async listUsers(filter: ListUsersFilter = {}): Promise<AdminUserDto[]> {
    const now = new Date();
    const [users, docStats, sessionCounts, pageByteStats, storageSnapshot] = await Promise.all([
      this.db.user.findMany({
        orderBy: { createdAt: 'desc' },
        select: {
          id: true,
          name: true,
          email: true,
          lifecycleStatus: true,
          isSuspended: true,
          suspensionReason: true,
          plan: true,
          storageQuotaBytes: true,
          lastActiveAt: true,
          lastPlatform: true,
          lastAppVersion: true,
          createdAt: true,
          updatedAt: true,
        },
      }),
      this.db.document.groupBy({
        by: ['userId', 'syncStatus'],
        where: { deletedAt: null },
        _count: { _all: true },
        _sum: { pageCount: true },
      }),
      this.db.refreshToken.groupBy({
        by: ['userId'],
        where: { expiresAt: { gt: now } },
        _count: { _all: true },
      }),
      this.db.documentPage.findMany({
        where: { sizeBytes: { gt: 0 } },
        select: {
          sizeBytes: true,
          document: { select: { userId: true } },
        },
      }),
      this.getStorageSummary(),
    ]);

    const docMap = new Map<
      string,
      { docsCount: number; pagesCount: number; hasFailed: boolean; hasPending: boolean }
    >();
    for (const row of docStats) {
      const current = docMap.get(row.userId) ?? {
        docsCount: 0,
        pagesCount: 0,
        hasFailed: false,
        hasPending: false,
      };
      current.docsCount += row._count._all;
      current.pagesCount += row._sum.pageCount ?? 0;
      if (row.syncStatus === 'FAILED') current.hasFailed = true;
      if (row.syncStatus === 'PENDING') current.hasPending = true;
      docMap.set(row.userId, current);
    }

    const activeSessionsMap = new Map<string, number>();
    for (const row of sessionCounts) {
      activeSessionsMap.set(row.userId, row._count._all);
    }

    const dbBytesMap = new Map<string, number>();
    for (const page of pageByteStats) {
      const ownerId = page.document.userId;
      dbBytesMap.set(ownerId, (dbBytesMap.get(ownerId) ?? 0) + Number(page.sizeBytes));
    }

    const queryText = filter.q?.trim().toLowerCase() ?? '';

    const mapped: AdminUserDto[] = users.map((user) => {
      const docSummary = docMap.get(user.id);
      const status: AdminUserStatusDto =
        user.lifecycleStatus === 'DELETING'
          ? 'PENDING_DELETION'
          : user.isSuspended
            ? 'SUSPENDED'
            : 'ACTIVE';
      const syncStatus: AdminUserDto['syncStatus'] = docSummary?.hasFailed
        ? 'ERROR'
        : docSummary?.hasPending
          ? 'PENDING'
          : 'SYNCED';
      const storageUsedBytes =
        storageSnapshot?.perUserBytes.get(user.id) ?? dbBytesMap.get(user.id) ?? 0;

      return {
        id: user.id,
        name: user.name,
        email: user.email,
        status,
        plan: user.plan,
        docsCount: docSummary?.docsCount ?? 0,
        pagesCount: docSummary?.pagesCount ?? 0,
        storageUsedBytes,
        storageQuotaBytes: Number(user.storageQuotaBytes),
        activeSessionsCount: activeSessionsMap.get(user.id) ?? 0,
        lastActiveAt: (user.lastActiveAt ?? user.updatedAt).toISOString(),
        createdAt: user.createdAt.toISOString(),
        lastAppVersion: user.lastAppVersion ?? '—',
        lastPlatform: user.lastPlatform === 'iOS' ? 'iOS' : 'Android',
        syncStatus,
        ...(user.suspensionReason ? { suspensionReason: user.suspensionReason } : {}),
      };
    });

    return mapped.filter((user) => {
      if (filter.status && filter.status !== 'ALL' && user.status !== filter.status) {
        return false;
      }
      if (filter.plan && filter.plan !== 'ALL' && user.plan !== filter.plan) {
        return false;
      }
      if (queryText) {
        const matches =
          user.id.toLowerCase().includes(queryText) ||
          user.email.toLowerCase().includes(queryText) ||
          user.name.toLowerCase().includes(queryText);
        if (!matches) return false;
      }
      return true;
    });
  }

  async forceLogoutUser(
    userId: string,
    reason: string,
    actor: AdminActor,
  ): Promise<{ revokedSessions: number }> {
    return this.db.$transaction(async (tx) => {
      const user = await tx.user.findUnique({
        where: { id: userId },
        select: { id: true, email: true },
      });
      if (!user) {
        throw new NotFoundError('User not found', 'USER_NOT_FOUND');
      }

      const activeSessionsBefore = await tx.refreshToken.count({
        where: { userId, expiresAt: { gt: new Date() } },
      });
      await tx.user.update({
        where: { id: userId },
        data: { tokenVersion: { increment: 1 } },
      });
      const deleted = await tx.refreshToken.deleteMany({ where: { userId } });

      await this.auditService.record(
        {
          actor,
          action: 'FORCE_LOGOUT',
          targetId: userId,
          targetType: 'USER',
          reason,
          before: {
            activeSessionsCount: activeSessionsBefore,
            refreshTokensValid: activeSessionsBefore > 0,
          },
          after: {
            activeSessionsCount: 0,
            refreshTokensValid: false,
          },
        },
        tx,
      );

      return { revokedSessions: deleted.count };
    });
  }

  async updateUserStatus(
    userId: string,
    targetStatus: 'ACTIVE' | 'SUSPENDED',
    reason: string,
    actor: AdminActor,
  ): Promise<{ status: 'ACTIVE' | 'SUSPENDED' }> {
    return this.db.$transaction(async (tx) => {
      const user = await tx.user.findUnique({
        where: { id: userId },
        select: {
          id: true,
          lifecycleStatus: true,
          isSuspended: true,
        },
      });
      if (!user) {
        throw new NotFoundError('User not found', 'USER_NOT_FOUND');
      }
      if (user.lifecycleStatus !== 'ACTIVE') {
        throw new ConflictError(
          'Cannot modify status while account deletion is in progress',
          'ACCOUNT_DELETION_IN_PROGRESS',
        );
      }

      const previousStatus = user.isSuspended ? 'SUSPENDED' : 'ACTIVE';
      const activeSessionsBefore = await tx.refreshToken.count({
        where: { userId, expiresAt: { gt: new Date() } },
      });

      const isSuspending = targetStatus === 'SUSPENDED';
      await tx.user.update({
        where: { id: userId },
        data: {
          isSuspended: isSuspending,
          suspensionReason: isSuspending ? reason.trim() : null,
          ...(isSuspending ? { tokenVersion: { increment: 1 } } : {}),
        },
      });

      if (isSuspending) {
        await tx.refreshToken.deleteMany({ where: { userId } });
      }

      await this.auditService.record(
        {
          actor,
          action: isSuspending ? 'USER_SUSPEND' : 'USER_UNSUSPEND',
          targetId: userId,
          targetType: 'USER',
          reason,
          before: {
            status: previousStatus,
            activeSessionsCount: activeSessionsBefore,
          },
          after: {
            status: targetStatus,
            activeSessionsCount: isSuspending ? 0 : activeSessionsBefore,
          },
        },
        tx,
      );

      return { status: targetStatus };
    });
  }

  async overrideUserQuota(
    userId: string,
    storageQuotaBytes: number,
    reason: string,
    actor: AdminActor,
  ): Promise<{ storageQuotaBytes: number }> {
    return this.db.$transaction(async (tx) => {
      const user = await tx.user.findUnique({
        where: { id: userId },
        select: { id: true, storageQuotaBytes: true },
      });
      if (!user) {
        throw new NotFoundError('User not found', 'USER_NOT_FOUND');
      }

      const previousQuotaBytes = Number(user.storageQuotaBytes);
      await tx.user.update({
        where: { id: userId },
        data: { storageQuotaBytes: BigInt(storageQuotaBytes) },
      });

      await this.auditService.record(
        {
          actor,
          action: 'QUOTA_UPDATE',
          targetId: userId,
          targetType: 'USER',
          reason,
          before: {
            storageQuotaMb: Math.round(previousQuotaBytes / BYTES_PER_MB),
          },
          after: {
            storageQuotaMb: Math.round(storageQuotaBytes / BYTES_PER_MB),
          },
        },
        tx,
      );

      return { storageQuotaBytes };
    });
  }
}
