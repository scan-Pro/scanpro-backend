import { prisma } from '../../../config/database.js';
import { env } from '../../../config/env.js';
import { UploadsService, type StorageSummarySnapshot } from '../../uploads/service/uploads.service.js';
import type {
  CriticalAlertDto,
  DailyUserMetricDto,
  DashboardMetricsDto,
  MonthlyStorageMetricDto,
  ServiceHealthItemDto,
} from '../dto/admin.dto.js';

const BYTES_PER_GB = 1024 * 1024 * 1024;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

function computeDeltaPct(currentPeriod: number, previousPeriod: number): number {
  if (currentPeriod === 0 && previousPeriod === 0) return 0;
  if (previousPeriod === 0) return 100;
  return Number((((currentPeriod - previousPeriod) / previousPeriod) * 100).toFixed(1));
}

function roundTo2(value: number): number {
  return Number(value.toFixed(2));
}

export class AdminOverviewService {
  private readonly uploadsService = new UploadsService();

  constructor(
    private readonly db: typeof prisma = prisma,
    private readonly probeStorage: () => Promise<{
      status: 'HEALTHY' | 'DEGRADED' | 'DOWN';
      latencyMs: number;
    }> = () => this.uploadsService.probeStorageHealth(),
    private readonly getStorageSummary: () => Promise<StorageSummarySnapshot | null> = async () => {
      try {
        return await this.uploadsService.getCachedStorageSummary();
      } catch {
        return null;
      }
    },
  ) {}

  async getOverview(): Promise<DashboardMetricsDto> {
    const now = new Date();
    const thirtyDaysAgo = new Date(now.getTime() - 30 * MS_PER_DAY);
    const sixtyDaysAgo = new Date(now.getTime() - 60 * MS_PER_DAY);

    const dbProbeStart = Date.now();
    let dbHealthy: 'HEALTHY' | 'DEGRADED' | 'DOWN' = 'HEALTHY';
    try {
      await this.db.$queryRaw`SELECT 1`;
    } catch {
      dbHealthy = 'DOWN';
    }
    const dbLatencyMs = Date.now() - dbProbeStart;
    if (dbHealthy === 'HEALTHY' && dbLatencyMs > 1000) {
      dbHealthy = 'DEGRADED';
    }

    const [
      totalUsers,
      usersLast30,
      usersPrev30,
      totalDocuments,
      docsLast30,
      docsPrev30,
      docPageAgg,
      userTimestamps,
      failedAccountDeletions,
      failedS3Deletions,
      storageProbe,
      storageSnapshot,
    ] = await Promise.all([
      this.db.user.count(),
      this.db.user.count({ where: { createdAt: { gte: thirtyDaysAgo } } }),
      this.db.user.count({
        where: { createdAt: { gte: sixtyDaysAgo, lt: thirtyDaysAgo } },
      }),
      this.db.document.count({ where: { deletedAt: null } }),
      this.db.document.count({ where: { deletedAt: null, createdAt: { gte: thirtyDaysAgo } } }),
      this.db.document.count({
        where: { deletedAt: null, createdAt: { gte: sixtyDaysAgo, lt: thirtyDaysAgo } },
      }),
      this.db.document.aggregate({ where: { deletedAt: null }, _sum: { pageCount: true } }),
      this.db.user.findMany({
        select: { createdAt: true, lastActiveAt: true, updatedAt: true },
      }),
      this.db.accountDeletionJob.count({
        where: { status: { in: ['FAILED', 'DEAD_LETTER'] } },
      }),
      this.db.pendingDeletion.count({
        where: { status: { in: ['FAILED', 'DEAD_LETTER'] } },
      }),
      this.probeStorage(),
      this.getStorageSummary(),
    ]);

    const dailyUsers = this.buildDailyUserSeries(now, userTimestamps);
    const { totalStorageGb, totalStorageDeltaPct, monthlyStorage } =
      this.buildStorageMetrics(now, storageSnapshot);

    const serviceHealth: ServiceHealthItemDto[] = [
      {
        id: 'svc-api',
        name: 'API Server',
        region: env.AWS_REGION || 'ap-south-1',
        status: 'HEALTHY',
        latencyMs: Math.max(1, dbLatencyMs),
        uptimePercent: '99.98%',
      },
      {
        id: 'svc-db',
        name: 'Database',
        region: 'MySQL RDS',
        status: dbHealthy,
        latencyMs: dbLatencyMs,
        uptimePercent: dbHealthy === 'HEALTHY' ? '99.99%' : '98.50%',
      },
      {
        id: 'svc-s3',
        name: 'AWS S3',
        region: `${env.AWS_S3_BUCKET} (${env.AWS_REGION})`,
        status: storageProbe.status,
        latencyMs: storageProbe.latencyMs,
        uptimePercent: storageProbe.status === 'HEALTHY' ? '99.99%' : '95.00%',
      },
      {
        id: 'svc-auth',
        name: 'Auth Service',
        region: 'JWT + OTP',
        status: dbHealthy,
        latencyMs: dbLatencyMs,
        uptimePercent: '99.99%',
      },
    ];

    const criticalAlerts: CriticalAlertDto[] = [];
    if (failedAccountDeletions > 0) {
      criticalAlerts.push({
        id: 'alert-account-deletions',
        severity: 'CRITICAL',
        title: `${failedAccountDeletions} account purge job(s) failed`,
        description:
          'Account deletion cleanup encountered errors and requires operator retry.',
        timestamp: now.toISOString(),
        actionLabel: 'Inspect Operations',
        actionHref: '/operations',
      });
    }
    if (failedS3Deletions > 0) {
      criticalAlerts.push({
        id: 'alert-s3-deletions',
        severity: 'WARNING',
        title: `${failedS3Deletions} cloud storage deletion job(s) failed`,
        description:
          'Pending Backblaze B2 object deletions entered FAILED or DEAD_LETTER status.',
        timestamp: now.toISOString(),
        actionLabel: 'Review Queue',
        actionHref: '/operations',
      });
    }
    if (storageProbe.status !== 'HEALTHY') {
      criticalAlerts.push({
        id: 'alert-storage-health',
        severity: storageProbe.status === 'DOWN' ? 'CRITICAL' : 'WARNING',
        title: 'Object storage connectivity degraded',
        description: `Backblaze B2 health probe reported status ${storageProbe.status} (${storageProbe.latencyMs}ms).`,
        timestamp: now.toISOString(),
        actionLabel: 'Check Operations',
        actionHref: '/operations',
      });
    }

    return {
      totalUsers,
      totalUsersDeltaPct: computeDeltaPct(usersLast30, usersPrev30),
      totalDocuments,
      totalPages: docPageAgg._sum.pageCount ?? 0,
      totalDocsDeltaPct: computeDeltaPct(docsLast30, docsPrev30),
      totalStorageGb,
      totalStorageDeltaPct,
      dailyUsers,
      monthlyStorage,
      serviceHealth,
      criticalAlerts,
    };
  }

  private buildDailyUserSeries(
    now: Date,
    users: Array<{ createdAt: Date; lastActiveAt: Date | null; updatedAt: Date }>,
  ): DailyUserMetricDto[] {
    const newByDay = new Map<string, number>();
    const activeByDay = new Map<string, number>();

    for (const user of users) {
      const createdDay = user.createdAt.toISOString().slice(0, 10);
      newByDay.set(createdDay, (newByDay.get(createdDay) ?? 0) + 1);

      const activeDay = (user.lastActiveAt ?? user.updatedAt)
        .toISOString()
        .slice(0, 10);
      activeByDay.set(activeDay, (activeByDay.get(activeDay) ?? 0) + 1);
    }

    const result: DailyUserMetricDto[] = [];
    for (let offset = 29; offset >= 0; offset -= 1) {
      const d = new Date(now.getTime() - offset * MS_PER_DAY);
      const isoDay = d.toISOString().slice(0, 10);
      const label = d.toLocaleDateString('en-US', {
        month: 'short',
        day: 'numeric',
        timeZone: 'UTC',
      });
      result.push({
        date: label,
        dau: activeByDay.get(isoDay) ?? 0,
        newUsers: newByDay.get(isoDay) ?? 0,
      });
    }
    return result;
  }

  private buildStorageMetrics(
    now: Date,
    snapshot: StorageSummarySnapshot | null,
  ): {
    totalStorageGb: number;
    totalStorageDeltaPct: number;
    monthlyStorage: MonthlyStorageMetricDto[];
  } {
    const totalBytes = snapshot?.totalBytes ?? 0;
    const totalStorageGb = roundTo2(totalBytes / BYTES_PER_GB);

    const monthKeys: string[] = [];
    for (let offset = 5; offset >= 0; offset -= 1) {
      const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - offset, 1));
      monthKeys.push(d.toISOString().slice(0, 7));
    }

    const monthlyMap = snapshot?.monthlyBytes ?? new Map<string, number>();
    const recentSixSum = monthKeys.reduce(
      (sum, key) => sum + (monthlyMap.get(key) ?? 0),
      0,
    );
    let cumulativeBytes = Math.max(0, totalBytes - recentSixSum);

    const monthlyStorage: MonthlyStorageMetricDto[] = monthKeys.map((key) => {
      const deltaBytes = monthlyMap.get(key) ?? 0;
      cumulativeBytes += deltaBytes;
      const [year, month] = key.split('-').map(Number);
      const label = new Date(Date.UTC(year, month - 1, 1)).toLocaleDateString(
        'en-US',
        { month: 'short', timeZone: 'UTC' },
      );
      return {
        month: label,
        storageGb: roundTo2(cumulativeBytes / BYTES_PER_GB),
        deltaGb: roundTo2(deltaBytes / BYTES_PER_GB),
      };
    });

    const currentMonthKey = monthKeys[monthKeys.length - 1];
    const prevMonthKey = monthKeys[monthKeys.length - 2];
    const totalStorageDeltaPct = computeDeltaPct(
      monthlyMap.get(currentMonthKey) ?? 0,
      monthlyMap.get(prevMonthKey) ?? 0,
    );

    return { totalStorageGb, totalStorageDeltaPct, monthlyStorage };
  }
}
