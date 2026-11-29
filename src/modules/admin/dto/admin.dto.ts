import type { AdminAuditAction, AdminAuditTargetType, AdminRole, SubscriptionPlan } from '@prisma/client';

export interface AdminActor {
  id: string;
  name: string;
  email: string;
  role: AdminRole;
  ipAddress: string;
}

export type AdminUserStatusDto = 'ACTIVE' | 'SUSPENDED' | 'PENDING_DELETION';

export interface AdminUserDto {
  id: string;
  name: string;
  email: string;
  status: AdminUserStatusDto;
  plan: SubscriptionPlan;
  docsCount: number;
  pagesCount: number;
  storageUsedBytes: number;
  storageQuotaBytes: number;
  activeSessionsCount: number;
  lastActiveAt: string;
  createdAt: string;
  lastAppVersion: string;
  lastPlatform: 'iOS' | 'Android';
  syncStatus: 'SYNCED' | 'PENDING' | 'ERROR';
  suspensionReason?: string;
}

export interface AuditLogEntryDto {
  id: string;
  timestamp: string;
  adminName: string;
  adminEmail: string;
  adminRole: AdminRole;
  action: AdminAuditAction;
  targetId: string;
  targetType: AdminAuditTargetType;
  reason: string;
  ipAddress: string;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
}

export interface DailyUserMetricDto {
  date: string;
  dau: number;
  newUsers: number;
}

export interface MonthlyStorageMetricDto {
  month: string;
  storageGb: number;
  deltaGb: number;
}

export interface ServiceHealthItemDto {
  id: string;
  name: 'API Server' | 'Database' | 'AWS S3' | 'Auth Service';
  region: string;
  status: 'HEALTHY' | 'DEGRADED' | 'DOWN';
  latencyMs: number;
  uptimePercent: string;
}

export interface CriticalAlertDto {
  id: string;
  severity: 'CRITICAL' | 'WARNING';
  title: string;
  description: string;
  timestamp: string;
  actionLabel: string;
  actionHref: string;
}

export interface DashboardMetricsDto {
  totalUsers: number;
  totalUsersDeltaPct: number;
  totalDocuments: number;
  totalPages: number;
  totalDocsDeltaPct: number;
  totalStorageGb: number;
  totalStorageDeltaPct: number;
  dailyUsers: DailyUserMetricDto[];
  monthlyStorage: MonthlyStorageMetricDto[];
  serviceHealth: ServiceHealthItemDto[];
  criticalAlerts: CriticalAlertDto[];
}
