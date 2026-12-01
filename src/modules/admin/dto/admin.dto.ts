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
  year?: number;
  storageGb: number;
  deltaGb: number;
}

export interface ServiceHealthItemDto {
  id: string;
  name: 'API Server' | 'Database' | 'AWS S3' | 'Auth Service';
  region: string;
  status: 'HEALTHY' | 'DEGRADED' | 'DOWN' | 'UNKNOWN';
  latencyMs: number | null;
  uptimePercent: string | null;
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
  failedOpsDeltaPct: number;
  dailyUsers: DailyUserMetricDto[];
  monthlyStorage: MonthlyStorageMetricDto[];
  serviceHealth: ServiceHealthItemDto[];
  criticalAlerts: CriticalAlertDto[];
}

export type AdminAccountDeletionStatusDto = 'PENDING_DELETION' | 'PURGING' | 'FAILED';

export interface AdminAccountDeletionJobDto {
  id: string;
  userId: string;
  userEmail: string;
  status: AdminAccountDeletionStatusDto;
  requestedAt: string;
  scheduledPurgeAt: string;
  retryCount: number;
  failureReason: string | null;
  pendingObjectsCount: number;
}

export type AdminS3DeletionStatusDto = 'QUEUED' | 'RETRYING' | 'FAILED';

export interface AdminS3DeletionJobDto {
  id: string;
  s3Key: string;
  userId: string;
  sizeBytes: number;
  status: AdminS3DeletionStatusDto;
  retryCount: number;
  lastError: string | null;
  updatedAt: string;
}

export interface OrphanCleanupResultDto {
  queuedOrphans: number;
  reclaimedMb: number;
}

export interface RemoteAppConfigInputDto {
  android: {
    minSupportedVersion: string;
    latestVersion: string;
    forceUpdate: boolean;
    playStoreUrl: string;
  };
  ios: {
    minSupportedVersion: string;
    latestVersion: string;
    forceUpdate: boolean;
    appStoreUrl: string;
  };
  maintenance: {
    enabled: boolean;
    title: string;
    message: string;
  };
  limits: {
    maxSingleFileSizeMb: number;
    maxPagesPerDocument: number;
    defaultFreeStorageQuotaMb: number;
  };
}

export interface RemoteAppConfigDto extends RemoteAppConfigInputDto {
  updatedAt: string;
  updatedBy: string;
}

export interface PublicAppConfigDto extends RemoteAppConfigInputDto {
  updatedAt: string;
}
