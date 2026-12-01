import { Prisma } from '@prisma/client';
import { ConflictError, NotFoundError } from '../../../common/errors/app-error.js';
import { prisma } from '../../../config/database.js';
import { UploadsService, type StorageSummarySnapshot } from '../../uploads/service/uploads.service.js';
import type { AdminActor, AdminUserDto, AdminUserStatusDto } from '../dto/admin.dto.js';
import { AdminAuditService } from './admin-audit.service.js';

export interface ListUsersFilter {
  q?: string;
  status?: 'ALL' | AdminUserStatusDto;
  plan?: 'ALL' | 'FREE' | 'PRO';
  page?: number;
  limit?: number;
  sortBy?: 'createdAt' | 'name' | 'plan' | 'docsCount' | 'storageUsedBytes' | 'lastActiveAt';
  sortOrder?: 'asc' | 'desc';
}

const BYTES_PER_MB = 1024 * 1024;

const pageBytes = Prisma.sql`SELECT SUM(p.size_bytes)
  FROM documents d JOIN document_pages p ON p.document_id = d.id
  WHERE d.user_id = u.id AND p.size_bytes > 0`;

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

  async listUsers(filter: ListUsersFilter = {}) {
    const { page = 1, limit = 8, sortBy = 'createdAt', sortOrder = 'desc' } = filter;
    const conditions: Prisma.Sql[] = [];
    const q = filter.q?.trim().toLowerCase();
    if (q) {
      conditions.push(Prisma.sql`(INSTR(LOWER(u.id), ${q}) > 0
        OR INSTR(LOWER(u.name), ${q}) > 0 OR INSTR(LOWER(u.email), ${q}) > 0)`);
    }
    if (filter.plan && filter.plan !== 'ALL') {
      conditions.push(Prisma.sql`u.plan = ${filter.plan}`);
    }
    if (filter.status === 'PENDING_DELETION') {
      conditions.push(Prisma.sql`u.lifecycle_status = 'DELETING'`);
    } else if (filter.status === 'ACTIVE' || filter.status === 'SUSPENDED') {
      conditions.push(Prisma.sql`u.lifecycle_status = 'ACTIVE' AND u.is_suspended = ${filter.status === 'SUSPENDED'}`);
    }
    const where = conditions.length ? Prisma.sql`WHERE ${Prisma.join(conditions, ' AND ')}` : Prisma.empty;
    const storageSnapshot = sortBy === 'storageUsedBytes' ? await this.getStorageSummary() : undefined;
    const storageOrderCases = Array.from(
      storageSnapshot?.perUserBytes ?? [],
      ([id, bytes]) => Prisma.sql`WHEN ${id} THEN ${bytes}`,
    );
    const storageFallback = Prisma.sql`COALESCE((${pageBytes}), 0)`;
    const orderFields = {
      createdAt: Prisma.sql`u.created_at`,
      name: Prisma.sql`u.name`,
      plan: Prisma.sql`CAST(u.plan AS CHAR)`,
      lastActiveAt: Prisma.sql`COALESCE(u.last_active_at, u.updated_at)`,
      docsCount: Prisma.sql`(SELECT COUNT(*) FROM documents d WHERE d.user_id = u.id AND d.deleted_at IS NULL)`,
      storageUsedBytes: storageOrderCases.length
        ? Prisma.sql`CASE u.id ${Prisma.join(storageOrderCases, ' ')} ELSE ${storageFallback} END`
        : storageFallback,
    };
    const direction = sortOrder === 'asc' ? Prisma.sql`ASC` : Prisma.sql`DESC`;
    const [rows, counts] = await Promise.all([
      this.db.$queryRaw<Array<{ id: string }>>`
        SELECT u.id FROM users u ${where}
        ORDER BY ${orderFields[sortBy]} ${direction}, u.id ASC
        LIMIT ${limit} OFFSET ${(page - 1) * limit}
      `,
      this.db.$queryRaw<Array<{ count: bigint }>>`SELECT COUNT(*) AS count FROM users u ${where}`,
    ]);
    const items = await this.loadUsers(rows.map(({ id }) => id), storageSnapshot);
    const totalCount = Number(counts[0]?.count ?? 0);
    const totalPages = Math.ceil(totalCount / limit);
    return {
      items,
      pagination: { page, limit, totalCount, totalPages, hasNextPage: page < totalPages, hasPrevPage: page > 1 },
    };
  }

  async getUser(id: string): Promise<AdminUserDto> {
    const [user] = await this.loadUsers([id]);
    if (!user) throw new NotFoundError('User not found', 'USER_NOT_FOUND');
    return user;
  }

  private async loadUsers(ids: string[], snapshot?: StorageSummarySnapshot | null): Promise<AdminUserDto[]> {
    if (!ids.length) return [];
    const now = new Date();
    const [users, docStats, sessionCounts, storageSnapshot] = await Promise.all([
      this.db.user.findMany({
        where: { id: { in: ids } },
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
        where: { userId: { in: ids }, deletedAt: null },
        _count: { _all: true },
        _sum: { pageCount: true },
      }),
      this.db.refreshToken.groupBy({
        by: ['userId'],
        where: { userId: { in: ids }, expiresAt: { gt: now } },
        _count: { _all: true },
      }),
      snapshot === undefined ? this.getStorageSummary() : snapshot,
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

    const missingStorageIds = users.filter(({ id }) => !storageSnapshot?.perUserBytes.has(id)).map(({ id }) => id);
    const fallbackBytes = missingStorageIds.length
      ? await this.db.$queryRaw<Array<{ id: string; bytes: bigint | null }>>`
          SELECT u.id, (${pageBytes}) AS bytes FROM users u WHERE u.id IN (${Prisma.join(missingStorageIds)})
        `
      : [];
    const dbBytesMap = new Map(fallbackBytes.map(({ id, bytes }) => [id, Number(bytes ?? 0)]));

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

    const byId = new Map(mapped.map((user) => [user.id, user]));
    return ids.flatMap((id) => {
      const user = byId.get(id);
      return user ? [user] : [];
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
