import { z } from 'zod';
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
const uptimeFeedSchema = z.object({
  measuredAt: z.string().datetime({ offset: true }),
  uptime30d: z.record(z.number().min(0).max(100)),
});
const uptimeRatioSchema = z.string().regex(/^\d+(\.\d+)?$/).transform(Number)
  .pipe(z.number().min(0).max(100)).optional();
const uptimeRobotSchema = z.object({
  stat: z.literal('ok'),
  monitors: z.array(z.object({
    id: z.number(),
    custom_uptime_ratio: uptimeRatioSchema,
    custom_uptime_ratios: uptimeRatioSchema,
  })),
});

let apiUptimeCache: { expiresAt: number; value?: number } | undefined;

async function getApiUptime(): Promise<number | undefined> {
  const { ADMIN_UPTIMEROBOT_API_KEY: apiKey, ADMIN_UPTIMEROBOT_MONITOR_ID: monitorId } = env;
  if (!apiKey || !monitorId) return undefined;
  if (apiUptimeCache && Date.now() < apiUptimeCache.expiresAt) return apiUptimeCache.value;
  let value: number | undefined;
  try {
    const response = await fetch('https://api.uptimerobot.com/v2/getMonitors', {
      method: 'POST',
      body: new URLSearchParams({
        api_key: apiKey,
        format: 'json',
        monitors: monitorId,
        custom_uptime_ratios: '30',
      }),
      signal: AbortSignal.timeout(2500),
      redirect: 'error',
    });
    if (response.ok) {
      const result = uptimeRobotSchema.parse(await response.json());
      const monitor = result.monitors.find(({ id }) => String(id) === monitorId);
      value = monitor?.custom_uptime_ratio ?? monitor?.custom_uptime_ratios;
    }
  } catch {
    // The dashboard can still load its live probes if the monitor data is unavailable.
  }
  apiUptimeCache = { value, expiresAt: Date.now() + (value === undefined ? 60_000 : 300_000) };
  return value;
}

async function getUptimeFeed(): Promise<Record<string, number>> {
  if (!env.ADMIN_UPTIME_FEED_URL) return {};
  try {
    const response = await fetch(env.ADMIN_UPTIME_FEED_URL, {
      signal: AbortSignal.timeout(2000),
      redirect: 'error',
    });
    if (!response.ok) return {};
    const feed = uptimeFeedSchema.parse(await response.json());
    const age = Date.now() - Date.parse(feed.measuredAt);
    return age >= 0 && age <= MS_PER_DAY ? feed.uptime30d : {};
  } catch {
    return {};
  }
}

function computeDeltaPct(currentPeriod: number, previousPeriod: number): number {
  if (currentPeriod === 0 && previousPeriod === 0) return 0;
  if (previousPeriod === 0) return 100;
  return Number((((currentPeriod - previousPeriod) / previousPeriod) * 100).toFixed(1));
}

function roundStorageGb(bytes: number): number {
  if (bytes <= 0) return 0;
  const gb = bytes / BYTES_PER_GB;
  return gb >= 0.05 ? Number(gb.toFixed(2)) : Number(gb.toFixed(3));
}

function addActivityForDay(
  activeByDay: Map<string, Set<string>>,
  dayKey: string,
  actorKey: string,
): void {
  let set = activeByDay.get(dayKey);
  if (!set) {
    set = new Set<string>();
    activeByDay.set(dayKey, set);
  }
  set.add(actorKey);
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
      recentDocActivity,
      recentTokenActivity,
      failedAccountDeletions,
      failedAccountLast30,
      failedAccountPrev30,
      failedS3Deletions,
      failedS3Last30,
      failedS3Prev30,
      storageProbe,
      storageSnapshot,
      uptime,
      apiUptime,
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
        where: {
          OR: [
            { createdAt: { gte: thirtyDaysAgo } },
            { lastActiveAt: { gte: thirtyDaysAgo } },
            { lastActiveAt: null, updatedAt: { gte: thirtyDaysAgo } },
          ],
        },
        select: { id: true, createdAt: true, lastActiveAt: true, updatedAt: true },
      }),
      typeof this.db.document?.findMany === 'function'
        ? this.db.document.findMany({
            where: {
              OR: [
                { createdAt: { gte: thirtyDaysAgo } },
                { updatedAt: { gte: thirtyDaysAgo } },
              ],
            },
            select: { userId: true, createdAt: true, updatedAt: true },
          })
        : Promise.resolve([]),
      typeof this.db.refreshToken?.findMany === 'function'
        ? this.db.refreshToken.findMany({
            where: { createdAt: { gte: thirtyDaysAgo } },
            select: { userId: true, createdAt: true },
          })
        : Promise.resolve([]),
      this.db.accountDeletionJob.count({
        where: { status: { in: ['FAILED', 'DEAD_LETTER'] } },
      }),
      this.db.accountDeletionJob.count({
        where: {
          status: { in: ['FAILED', 'DEAD_LETTER'] },
          updatedAt: { gte: thirtyDaysAgo },
        },
      }),
      this.db.accountDeletionJob.count({
        where: {
          status: { in: ['FAILED', 'DEAD_LETTER'] },
          updatedAt: { gte: sixtyDaysAgo, lt: thirtyDaysAgo },
        },
      }),
      this.db.pendingDeletion.count({
        where: { status: { in: ['FAILED', 'DEAD_LETTER'] } },
      }),
      this.db.pendingDeletion.count({
        where: {
          status: { in: ['FAILED', 'DEAD_LETTER'] },
          updatedAt: { gte: thirtyDaysAgo },
        },
      }),
      this.db.pendingDeletion.count({
        where: {
          status: { in: ['FAILED', 'DEAD_LETTER'] },
          updatedAt: { gte: sixtyDaysAgo, lt: thirtyDaysAgo },
        },
      }),
      this.probeStorage(),
      this.getStorageSummary(),
      getUptimeFeed(),
      getApiUptime(),
    ]);

    const effectiveStorageSnapshot =
      storageSnapshot ?? (await this.buildDbFallbackStorageSnapshot());

    const dailyUsers = this.buildDailyUserSeries(
      now,
      userTimestamps,
      recentDocActivity,
      recentTokenActivity,
    );
    const { totalStorageGb, totalStorageDeltaPct, monthlyStorage } =
      this.buildStorageMetrics(now, effectiveStorageSnapshot);

    const failedOpsDeltaPct = computeDeltaPct(
      failedAccountLast30 + failedS3Last30,
      failedAccountPrev30 + failedS3Prev30,
    );
    const storageRegion = env.AWS_ENDPOINT.toLowerCase().includes('backblazeb2')
      ? `Backblaze B2 · ${env.AWS_S3_BUCKET}`
      : `${env.AWS_S3_BUCKET} (${env.AWS_REGION})`;

    const serviceHealth: ServiceHealthItemDto[] = [
      {
        id: 'svc-api',
        name: 'API Server',
        region: env.AWS_REGION || 'ap-south-1',
        status: 'UNKNOWN',
        latencyMs: null,
        uptimePercent: null,
      },
      {
        id: 'svc-db',
        name: 'Database',
        region: 'MySQL RDS',
        status: dbHealthy,
        latencyMs: dbLatencyMs,
        uptimePercent: null,
      },
      {
        id: 'svc-s3',
        name: 'AWS S3',
        region: storageRegion,
        status: storageProbe.status,
        latencyMs: storageProbe.latencyMs,
        uptimePercent: null,
      },
      {
        id: 'svc-auth',
        name: 'Auth Service',
        region: 'Admin session',
        status: 'UNKNOWN',
        latencyMs: null,
        uptimePercent: null,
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
      failedOpsDeltaPct,
      dailyUsers,
      monthlyStorage,
      serviceHealth: serviceHealth.map((service) => ({
        ...service,
        uptimePercent: service.id === 'svc-api' && apiUptime !== undefined
          ? `${apiUptime.toFixed(2)}%`
          : Object.hasOwn(uptime, service.id) ? `${uptime[service.id].toFixed(2)}%` : null,
      })),
      criticalAlerts,
    };
  }

  private async buildDbFallbackStorageSnapshot(): Promise<StorageSummarySnapshot> {
    const months = await this.db.$queryRaw<Array<{ month: string; bytes: bigint; objectCount: bigint }>>`
      SELECT DATE_FORMAT(created_at, '%Y-%m') AS month, SUM(size_bytes) AS bytes, COUNT(*) AS objectCount
      FROM document_pages WHERE size_bytes > 0 GROUP BY DATE_FORMAT(created_at, '%Y-%m')
    `;
    let totalBytes = 0;
    let objectCount = 0;
    const monthlyBytes = new Map<string, number>();
    for (const month of months) {
      totalBytes += Number(month.bytes);
      objectCount += Number(month.objectCount);
      monthlyBytes.set(month.month, Number(month.bytes));
    }
    return {
      totalBytes,
      objectCount,
      perUserBytes: new Map(),
      monthlyBytes,
      collectedAt: new Date(),
    };
  }

  private buildDailyUserSeries(
    now: Date,
    users: Array<{ id?: string; createdAt: Date; lastActiveAt: Date | null; updatedAt: Date }>,
    docActivity: Array<{ userId: string; createdAt: Date; updatedAt: Date }> = [],
    tokenActivity: Array<{ userId: string; createdAt: Date }> = [],
  ): DailyUserMetricDto[] {
    const newByDay = new Map<string, number>();
    const activeByDay = new Map<string, Set<string>>();

    users.forEach((user, idx) => {
      const actorKey = user.id ?? `user_${idx}`;
      const createdDay = user.createdAt.toISOString().slice(0, 10);
      newByDay.set(createdDay, (newByDay.get(createdDay) ?? 0) + 1);
      addActivityForDay(activeByDay, createdDay, actorKey);

      const activeDay = (user.lastActiveAt ?? user.updatedAt)
        .toISOString()
        .slice(0, 10);
      addActivityForDay(activeByDay, activeDay, actorKey);
    });

    for (const doc of docActivity) {
      addActivityForDay(activeByDay, doc.createdAt.toISOString().slice(0, 10), doc.userId);
      addActivityForDay(activeByDay, doc.updatedAt.toISOString().slice(0, 10), doc.userId);
    }

    for (const token of tokenActivity) {
      addActivityForDay(activeByDay, token.createdAt.toISOString().slice(0, 10), token.userId);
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
        dau: activeByDay.get(isoDay)?.size ?? 0,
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
    const totalStorageGb = roundStorageGb(totalBytes);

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
        year,
        storageGb: roundStorageGb(cumulativeBytes),
        deltaGb: roundStorageGb(deltaBytes),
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
