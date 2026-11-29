import { Prisma, type AdminAuditAction, type AdminAuditLog, type AdminAuditTargetType, type AdminRole } from '@prisma/client';
import { prisma } from '../../../config/database.js';
import type { AdminActor, AuditLogEntryDto } from '../dto/admin.dto.js';

export interface RecordAuditInput {
  actor: AdminActor;
  action: AdminAuditAction;
  targetId: string;
  targetType: AdminAuditTargetType;
  reason: string;
  before?: Record<string, unknown> | null;
  after?: Record<string, unknown> | null;
}

export interface ListAuditLogsFilter {
  q?: string;
  action?: 'ALL' | AdminAuditAction;
  role?: 'ALL' | AdminRole;
  limit?: number;
}

type AuditWriter = Pick<Prisma.TransactionClient, 'adminAuditLog'>;

function toRecord(value: Prisma.JsonValue | null): Record<string, unknown> | null {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return null;
}

export function mapAuditLogRow(row: AdminAuditLog): AuditLogEntryDto {
  return {
    id: row.id,
    timestamp: row.createdAt.toISOString(),
    adminName: row.adminName,
    adminEmail: row.adminEmail,
    adminRole: row.adminRole,
    action: row.action,
    targetId: row.targetId,
    targetType: row.targetType,
    reason: row.reason,
    ipAddress: row.ipAddress,
    before: toRecord(row.beforeJson),
    after: toRecord(row.afterJson),
  };
}

export class AdminAuditService {
  constructor(private readonly db: typeof prisma = prisma) {}

  async record(
    input: RecordAuditInput,
    client: AuditWriter = this.db,
  ): Promise<AuditLogEntryDto> {
    const created = await client.adminAuditLog.create({
      data: {
        adminId: input.actor.id,
        adminEmail: input.actor.email,
        adminName: input.actor.name,
        adminRole: input.actor.role,
        action: input.action,
        targetId: input.targetId,
        targetType: input.targetType,
        reason: input.reason.trim(),
        ipAddress: input.actor.ipAddress || 'unknown',
        beforeJson:
          input.before == null
            ? Prisma.JsonNull
            : (input.before as Prisma.InputJsonValue),
        afterJson:
          input.after == null
            ? Prisma.JsonNull
            : (input.after as Prisma.InputJsonValue),
      },
    });
    return mapAuditLogRow(created);
  }

  async listAuditLogs(filter: ListAuditLogsFilter = {}): Promise<AuditLogEntryDto[]> {
    const where: Prisma.AdminAuditLogWhereInput = {};
    if (filter.action && filter.action !== 'ALL') {
      where.action = filter.action;
    }
    if (filter.role && filter.role !== 'ALL') {
      where.adminRole = filter.role;
    }
    const q = filter.q?.trim();
    if (q) {
      where.OR = [
        { adminEmail: { contains: q } },
        { adminName: { contains: q } },
        { targetId: { contains: q } },
        { reason: { contains: q } },
      ];
    }

    const rows = await this.db.adminAuditLog.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: filter.limit ?? 100,
    });
    return rows.map(mapAuditLogRow);
  }
}
