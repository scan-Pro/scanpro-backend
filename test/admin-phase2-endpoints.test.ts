import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import { test } from 'node:test';
import bcrypt from 'bcrypt';
import type { NextFunction, Request, Response } from 'express';

process.env.NODE_ENV = 'test';
process.env.ADMIN_UPTIME_FEED_URL = '';
process.env.ADMIN_UPTIMEROBOT_API_KEY = '';
process.env.ADMIN_UPTIMEROBOT_MONITOR_ID = '';
process.env.DATABASE_URL ??= 'mysql://test:test@127.0.0.1:3306/scaniro_test';
process.env.JWT_ACCESS_SECRET ??= 'test-access-secret-that-is-at-least-32-chars';
process.env.JWT_REFRESH_SECRET ??= 'test-refresh-secret-that-is-at-least-32-chars';
process.env.OTP_HASH_SECRET ??= 'test-otp-hash-secret-that-is-at-least-32-chars';
process.env.ADMIN_EMAIL ??= 'admin-test@example.com';
process.env.ADMIN_PASSWORD ??= 'test-admin-password';
process.env.AWS_ACCESS_KEY_ID ??= 'test-access-key';
process.env.AWS_SECRET_ACCESS_KEY ??= 'test-secret-key';
process.env.SMTP_HOST ??= 'localhost';
process.env.SMTP_PORT ??= '1025';
process.env.SMTP_USER ??= 'test@example.com';
process.env.SMTP_PASSWORD ??= 'test-smtp-password';
process.env.SMTP_FROM ??= 'test@example.com';

const { createApp } = await import('../src/app.js');
const { validate } = await import('../src/middlewares/validation.middleware.js');
const {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ValidationError,
} = await import('../src/common/errors/app-error.js');
const {
  forceLogoutUserSchema,
  listAuditLogsQuerySchema,
  listUsersQuerySchema,
  overrideUserQuotaSchema,
  updateUserStatusSchema,
} = await import('../src/modules/admin/validation/admin.validation.js');
const { AdminOverviewService } = await import(
  '../src/modules/admin/service/admin-overview.service.js'
);
const { AdminUsersService } = await import(
  '../src/modules/admin/service/admin-users.service.js'
);
const { AdminAuditService } = await import(
  '../src/modules/admin/service/admin-audit.service.js'
);
const { AuthService } = await import('../src/modules/auth/service/auth.service.js');
const { isSessionTokenVersionValid } = await import('../src/middlewares/auth.middleware.js');
const { hashRefreshToken, signScaniroToken, verifyScaniroToken } = await import(
  '../src/common/utils/jwt.util.js'
);
const { env } = await import('../src/config/env.js');
const { prisma } = await import('../src/config/database.js');

const actor = {
  id: 'admin-1',
  name: 'Administrator',
  email: 'admin@docscaniro.com',
  role: 'SUPER_ADMIN' as const,
  ipAddress: '127.0.0.1',
};

async function runValidate(
  schema: Parameters<typeof validate>[0],
  input: { body?: unknown; params?: unknown; query?: unknown },
): Promise<unknown> {
  const req = {
    body: input.body ?? {},
    params: input.params ?? {},
    query: input.query ?? {},
  } as Request;
  let captured: unknown;
  await validate(schema)(req, {} as Response, ((err?: unknown) => {
    captured = err;
  }) as NextFunction);
  return captured;
}

test('admin Zod schemas validate UUIDs, reasons, status enums, quota bounds, and filters', async () => {
  const validUserId = '550e8400-e29b-41d4-a716-446655440000';

  assert.equal(
    await runValidate(forceLogoutUserSchema, {
      params: { userId: validUserId },
      body: { reason: 'Suspected token theft' },
    }),
    undefined,
  );
  assert.ok(
    (await runValidate(forceLogoutUserSchema, {
      params: { userId: 'not-a-uuid' },
      body: { reason: 'Suspected token theft' },
    })) instanceof ValidationError,
  );
  assert.ok(
    (await runValidate(forceLogoutUserSchema, {
      params: { userId: validUserId },
      body: { reason: 'no' },
    })) instanceof ValidationError,
  );

  assert.equal(
    await runValidate(updateUserStatusSchema, {
      params: { userId: validUserId },
      body: { status: 'SUSPENDED', reason: 'Abuse investigation' },
    }),
    undefined,
  );
  assert.ok(
    (await runValidate(updateUserStatusSchema, {
      params: { userId: validUserId },
      body: { status: 'DELETED', reason: 'Invalid status' },
    })) instanceof ValidationError,
  );

  assert.equal(
    await runValidate(overrideUserQuotaSchema, {
      params: { userId: validUserId },
      body: { storageQuotaBytes: 1024 * 1024 * 1024, reason: 'Support upgrade' },
    }),
    undefined,
  );
  assert.ok(
    (await runValidate(overrideUserQuotaSchema, {
      params: { userId: validUserId },
      body: { storageQuotaBytes: 100, reason: 'Too small' },
    })) instanceof ValidationError,
  );

  assert.equal(
    await runValidate(listUsersQuerySchema, {
      query: { q: 'alex', status: 'ACTIVE', plan: 'FREE', page: '2', limit: '8', sortBy: 'lastActiveAt' },
    }),
    undefined,
  );
  for (const query of [{ page: '0' }, { limit: '101' }, { sortBy: 'email' }, { page: ['1', '2'] }]) {
    assert.ok((await runValidate(listUsersQuerySchema, { query })) instanceof ValidationError);
  }
  assert.equal(
    await runValidate(listAuditLogsQuerySchema, {
      query: { action: 'FORCE_LOGOUT', role: 'SUPER_ADMIN', limit: '50' },
    }),
    undefined,
  );
});

test('AdminOverviewService aggregates KPIs, 30d/6m charts, health probes, and critical alerts', async () => {
  const now = new Date();
  const fiveDaysAgo = new Date(now.getTime() - 5 * 24 * 60 * 60 * 1000);
  const fortyDaysAgo = new Date(now.getTime() - 40 * 24 * 60 * 60 * 1000);

  let userCountCall = 0;
  let docCountCall = 0;
  const mockDb = {
    $queryRaw: async () => [{ '1': 1 }],
    user: {
      count: async () => [12, 4, 2][userCountCall++],
      findMany: async () => [
        { createdAt: fiveDaysAgo, lastActiveAt: now, updatedAt: now },
        { createdAt: fortyDaysAgo, lastActiveAt: fortyDaysAgo, updatedAt: fortyDaysAgo },
      ],
    },
    document: {
      count: async () => [50, 15, 10][docCountCall++],
      aggregate: async () => ({ _sum: { pageCount: 210 } }),
    },
    accountDeletionJob: {
      count: async () => 1,
    },
    pendingDeletion: {
      count: async () => 2,
    },
  };

  const monthKey = now.toISOString().slice(0, 7);
  const service = new AdminOverviewService(
    mockDb as any,
    async () => ({ status: 'HEALTHY', latencyMs: 42 }),
    async () => ({
      totalBytes: 2 * 1024 * 1024 * 1024,
      objectCount: 18,
      perUserBytes: new Map([['u-1', 1024 * 1024 * 1024]]),
      monthlyBytes: new Map([[monthKey, 1024 * 1024 * 1024]]),
      collectedAt: now,
    }),
  );

  const metrics = await service.getOverview();
  assert.equal(metrics.totalUsers, 12);
  assert.equal(metrics.totalUsersDeltaPct, 100);
  assert.equal(metrics.totalDocuments, 50);
  assert.equal(metrics.totalPages, 210);
  assert.equal(metrics.totalDocsDeltaPct, 50);
  assert.equal(metrics.totalStorageGb, 2);
  assert.equal(metrics.dailyUsers.length, 30);
  assert.equal(metrics.monthlyStorage.length, 6);
  assert.equal(metrics.serviceHealth.length, 4);
  assert.equal(metrics.serviceHealth.find((s) => s.name === 'AWS S3')?.latencyMs, 42);
  assert.equal(metrics.serviceHealth.find((s) => s.name === 'API Server')?.status, 'UNKNOWN');
  assert.ok(metrics.serviceHealth.every((service) => service.uptimePercent === null));
  assert.equal(metrics.criticalAlerts.length, 2);
  assert.equal(metrics.failedOpsDeltaPct, 0);
  assert.equal(metrics.monthlyStorage[metrics.monthlyStorage.length - 1]?.year, now.getUTCFullYear());
});

test('AdminOverviewService tracks distinct DAU, DB storage fallback, and UptimeRobot API uptime', async (t) => {
  env.ADMIN_UPTIMEROBOT_API_KEY = 'fixture-key';
  env.ADMIN_UPTIMEROBOT_MONITOR_ID = '123';
  t.after(() => {
    env.ADMIN_UPTIMEROBOT_API_KEY = '';
    env.ADMIN_UPTIMEROBOT_MONITOR_ID = undefined;
  });
  let requestedMonitor: string | null = null;
  t.mock.method(globalThis, 'fetch', async (_url: string, options: RequestInit) => {
    const body = options.body as URLSearchParams;
    requestedMonitor = body.get('monitors');
    assert.equal(body.get('custom_uptime_ratios'), '30');
    return Response.json({ stat: 'ok', monitors: [{ id: 123, custom_uptime_ratio: '99.876' }] });
  });
  const now = new Date();
  const twoDaysAgo = new Date(now.getTime() - 2 * 24 * 60 * 60 * 1000);
  const fourDaysAgo = new Date(now.getTime() - 4 * 24 * 60 * 60 * 1000);
  const fortyDaysAgo = new Date(now.getTime() - 40 * 24 * 60 * 60 * 1000);
  const fmt = (d: Date) =>
    d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });

  const mockDb = {
    $queryRaw: async (sql: TemplateStringsArray) =>
      sql[0].includes('DATE_FORMAT')
        ? [{ month: now.toISOString().slice(0, 7), bytes: BigInt(10 * 1024 * 1024), objectCount: 1n }]
        : [{ '1': 1 }],
    user: {
      count: async () => 1,
      findMany: async () => [
        { id: 'u-1', createdAt: fourDaysAgo, lastActiveAt: now, updatedAt: now },
      ],
    },
    document: {
      count: async () => 2,
      aggregate: async () => ({ _sum: { pageCount: 8 } }),
      findMany: async () => [
        // Two updates on the same day should still count u-1 once for twoDaysAgo
        { userId: 'u-1', createdAt: twoDaysAgo, updatedAt: twoDaysAgo },
        { userId: 'u-1', createdAt: twoDaysAgo, updatedAt: now },
      ],
    },
    refreshToken: {
      findMany: async () => [{ userId: 'u-1', createdAt: twoDaysAgo }],
    },
    accountDeletionJob: {
      count: async ({ where }: any) => (where?.updatedAt?.gte && !where?.updatedAt?.lt ? 3 : where?.updatedAt?.lt ? 1 : 3),
    },
    pendingDeletion: {
      count: async ({ where }: any) => (where?.updatedAt?.gte && !where?.updatedAt?.lt ? 1 : where?.updatedAt?.lt ? 1 : 1),
    },
  };

  // Force storage summary null so DB fallback kicks in cleanly.
  const service = new AdminOverviewService(
    mockDb as any,
    async () => ({ status: 'HEALTHY', latencyMs: 18 }),
    async () => null,
  );

  const metrics = await service.getOverview();
  assert.equal(requestedMonitor, '123');
  assert.equal(metrics.serviceHealth.find(({ id }) => id === 'svc-api')?.uptimePercent, '99.88%');
  assert.equal(metrics.serviceHealth.find(({ id }) => id === 'svc-db')?.uptimePercent, null);
  const byDate = new Map(metrics.dailyUsers.map((p) => [p.date, p]));
  assert.equal(byDate.get(fmt(fourDaysAgo))?.dau, 1);
  assert.equal(byDate.get(fmt(twoDaysAgo))?.dau, 1);
  assert.equal(byDate.get(fmt(now))?.dau, 1);
  assert.equal(byDate.get(fmt(fortyDaysAgo)), undefined);
  assert.equal(metrics.failedOpsDeltaPct, 100); // (3+1)=4 vs prev (1+1)=2 -> +100%
  assert.ok(metrics.totalStorageGb > 0); // DB fallback computed ~0.01 GB instead of 0
  assert.equal(metrics.monthlyStorage[5]?.year, now.getUTCFullYear());
});

test('MySQL: admin users filter and sort before pagination, with matching storage and document totals', {
  skip: process.env.RUN_MYSQL_INTEGRATION !== '1',
}, async () => {
  const marker = randomUUID();
  const ids = [randomUUID(), randomUUID(), randomUUID()];
  const createdAt = new Date('2026-01-01T00:00:00Z');
  await prisma.user.createMany({
    data: ids.map((id, index) => ({
      id, email: `${index}-${marker}@example.invalid`, name: `Fixture ${index}`,
      passwordHash: 'test-fixture', createdAt, updatedAt: createdAt,
      lifecycleStatus: index === 2 ? 'DELETING' : 'ACTIVE',
      plan: index === 1 ? 'PRO' : 'FREE',
      isSuspended: index > 0,
    })),
  });
  try {
    await prisma.document.create({
      data: {
        userId: ids[1], title: 'Fixture document',
        pages: { create: { pageOrder: 1, sizeBytes: 2048n, imageUrl: 'https://example.invalid/page' } },
      },
    });
    const service = new AdminUsersService(prisma, undefined, async () => ({
      totalBytes: 4096, objectCount: 1, perUserBytes: new Map([[ids[0], 4096]]),
      monthlyBytes: new Map(), collectedAt: createdAt,
    }));
    const pending = await service.listUsers({ q: marker.toUpperCase(), status: 'PENDING_DELETION', plan: 'FREE' });
    assert.deepEqual(pending.items.map(({ id }) => id), [ids[2]]);
    const suspended = await service.listUsers({ q: marker, status: 'SUSPENDED', plan: 'PRO' });
    assert.deepEqual(suspended.items.map(({ id }) => id), [ids[1]]);
    const docs = await service.listUsers({ q: marker, sortBy: 'docsCount', limit: 1 });
    assert.equal(docs.items[0].id, ids[1]);
    assert.equal(docs.items[0].docsCount, 1);
    assert.equal(docs.pagination.totalCount, 3);
    const storage = await service.listUsers({ q: marker, sortBy: 'storageUsedBytes', limit: 1, page: 2 });
    assert.equal(storage.items[0].id, ids[1]);
    assert.equal(storage.items[0].storageUsedBytes, 2048);
    assert.equal((await service.getUser(ids[0])).storageUsedBytes, 4096);
  } finally {
    await prisma.user.deleteMany({ where: { id: { in: ids } } });
    await prisma.$disconnect();
  }
});

test('AdminUsersService lists users cleanly and persists mutations with audit logs', async () => {
  const now = new Date('2026-11-29T10:00:00.000Z');
  const usersState = [
    {
      id: '550e8400-e29b-41d4-a716-446655440001',
      name: 'Alice',
      email: 'alice@example.com',
      lifecycleStatus: 'ACTIVE' as const,
      isSuspended: false,
      suspensionReason: null as string | null,
      plan: 'FREE' as const,
      storageQuotaBytes: BigInt(524288000),
      lastActiveAt: now,
      lastPlatform: 'iOS',
      lastAppVersion: '2.4.0',
      createdAt: now,
      updatedAt: now,
    },
    {
      id: '550e8400-e29b-41d4-a716-446655440002',
      name: 'Bob',
      email: 'bob@example.com',
      lifecycleStatus: 'DELETING' as const,
      isSuspended: false,
      suspensionReason: null as string | null,
      plan: 'PRO' as const,
      storageQuotaBytes: BigInt(1073741824),
      lastActiveAt: null,
      lastPlatform: null,
      lastAppVersion: null,
      createdAt: now,
      updatedAt: now,
    },
  ];
  let refreshTokens = [
    { id: 'rt-1', userId: usersState[0].id },
    { id: 'rt-2', userId: usersState[0].id },
  ];
  const audits: any[] = [];

  const mockDb = {
    $transaction: async <T>(fn: (tx: any) => Promise<T>): Promise<T> => fn(mockDb),
    $queryRaw: async (sql: TemplateStringsArray, ...bindings: any[]) => {
      if (sql[0].includes('COUNT(*)')) return [{ count: 2n }];
      if (sql.join('').includes(' AS bytes')) return [{ id: usersState[1].id, bytes: 2048n }];
      assert.ok(bindings[0].values.includes('alice'));
      assert.deepEqual(bindings.slice(-2), [1, 1]);
      return [{ id: usersState[0].id }];
    },
    user: {
      findMany: async ({ where }: { where: { id: { in: string[] } } }) =>
        usersState.filter((user) => where.id.in.includes(user.id)),
      findUnique: async ({ where }: { where: { id: string } }) =>
        usersState.find((u) => u.id === where.id) ?? null,
      update: async ({
        where,
        data,
      }: {
        where: { id: string };
        data: {
          isSuspended?: boolean;
          suspensionReason?: string | null;
          storageQuotaBytes?: bigint;
          tokenVersion?: { increment?: number };
        };
      }) => {
        const target = usersState.find((u) => u.id === where.id)! as typeof usersState[number] & {
          tokenVersion?: number;
        };
        if (data.isSuspended !== undefined) target.isSuspended = data.isSuspended;
        if (data.suspensionReason !== undefined) target.suspensionReason = data.suspensionReason;
        if (data.storageQuotaBytes !== undefined) target.storageQuotaBytes = data.storageQuotaBytes;
        if (data.tokenVersion?.increment) {
          target.tokenVersion = (target.tokenVersion ?? 0) + data.tokenVersion.increment;
        }
        return target;
      },
    },
    document: {
      groupBy: async ({ where }: { where: { userId: { in: string[] } } }) =>
        where.userId.in.includes(usersState[0].id)
          ? [{ userId: usersState[0].id, syncStatus: 'SYNCED', _count: { _all: 3 }, _sum: { pageCount: 9 } }]
          : [],
    },
    refreshToken: {
      groupBy: async ({ where }: { where: { userId: { in: string[] } } }) =>
        refreshTokens.length > 0 && where.userId.in.includes(usersState[0].id)
          ? [{ userId: usersState[0].id, _count: { _all: refreshTokens.length } }]
          : [],
      count: async ({ where }: { where: { userId: string } }) =>
        refreshTokens.filter((t) => t.userId === where.userId).length,
      deleteMany: async ({ where }: { where: { userId: string } }) => {
        const before = refreshTokens.length;
        refreshTokens = refreshTokens.filter((t) => t.userId !== where.userId);
        return { count: before - refreshTokens.length };
      },
    },
    adminAuditLog: {
      create: async ({ data }: { data: any }) => {
        const row = { id: `aud-${audits.length + 1}`, createdAt: now, ...data };
        audits.push(row);
        return row;
      },
      findMany: async () => audits,
    },
  };

  const auditService = new AdminAuditService(mockDb as any);
  const service = new AdminUsersService(
    mockDb as any,
    auditService,
    async () => ({
      totalBytes: 4096,
      objectCount: 1,
      perUserBytes: new Map([[usersState[0].id, 4096]]),
      monthlyBytes: new Map(),
      collectedAt: now,
    }),
  );

  const { items: list, pagination } = await service.listUsers({ q: 'alice', page: 2, limit: 1 });
  assert.equal(list.length, 1);
  assert.deepEqual(pagination, { page: 2, limit: 1, totalCount: 2, totalPages: 2, hasNextPage: false, hasPrevPage: true });
  assert.equal(list[0].docsCount, 3);
  assert.equal(list[0].pagesCount, 9);
  assert.equal(list[0].storageUsedBytes, 4096);
  assert.equal(list[0].activeSessionsCount, 2);
  assert.equal(list[0].lastPlatform, 'iOS');
  assert.equal((await service.getUser(usersState[1].id)).storageUsedBytes, 2048);

  const oldTokenClaims = verifyScaniroToken(
    signScaniroToken(usersState[0].id, usersState[0].email, 'access', env.JWT_ACCESS_SECRET, '15m', 0),
    'access',
    env.JWT_ACCESS_SECRET,
  );
  assert.equal(isSessionTokenVersionValid(oldTokenClaims.tv, 0), true);

  const logoutRes = await service.forceLogoutUser(usersState[0].id, 'Compromised phone', actor);
  assert.equal(logoutRes.revokedSessions, 2);
  assert.equal((usersState[0] as { tokenVersion?: number }).tokenVersion, 1);
  assert.equal(isSessionTokenVersionValid(oldTokenClaims.tv, 1), false);
  assert.equal(audits.at(-1).action, 'FORCE_LOGOUT');

  refreshTokens.push({ id: 'rt-3', userId: usersState[0].id });
  const suspendRes = await service.updateUserStatus(
    usersState[0].id,
    'SUSPENDED',
    'Policy violation',
    actor,
  );
  assert.equal(suspendRes.status, 'SUSPENDED');
  assert.equal((usersState[0] as { tokenVersion?: number }).tokenVersion, 2);
  assert.equal(refreshTokens.length, 0);
  assert.equal(audits.at(-1).action, 'USER_SUSPEND');

  const quotaRes = await service.overrideUserQuota(
    usersState[0].id,
    1024 * 1024 * 1024,
    'Approved quota bump',
    actor,
  );
  assert.equal(quotaRes.storageQuotaBytes, 1073741824);
  assert.equal(audits.at(-1).action, 'QUOTA_UPDATE');

  await assert.rejects(
    service.updateUserStatus(usersState[1].id, 'SUSPENDED', 'Test deleting guard', actor),
    (err: unknown) => err instanceof ConflictError && err.code === 'ACCOUNT_DELETION_IN_PROGRESS',
  );

  await assert.rejects(
    service.forceLogoutUser('550e8400-e29b-41d4-a716-446655449999', 'Missing user', actor),
    (err: unknown) => err instanceof NotFoundError && err.code === 'USER_NOT_FOUND',
  );
});

test('AuthService blocks suspended users on login and refreshTokens', async () => {
  const passwordHash = await bcrypt.hash('Password123!', 4);
  const suspendedUser = {
    id: 'user-suspended-1',
    name: 'Suspended User',
    email: 'suspended@example.com',
    passwordHash,
    createdAt: new Date(),
    emailVerified: true,
    lifecycleStatus: 'ACTIVE' as const,
    isSuspended: true,
  };

  const refreshToken = signScaniroToken(
    suspendedUser.id,
    suspendedUser.email,
    'refresh',
    env.JWT_REFRESH_SECRET,
    '1d',
  );

  const authService = new AuthService({
    findUserByEmail: async () => suspendedUser,
    findRefreshToken: async () => ({
      id: 'rt-susp',
      userId: suspendedUser.id,
      tokenHash: hashRefreshToken(refreshToken),
      expiresAt: new Date(Date.now() + 60_000),
      user: suspendedUser,
    }),
  } as any);

  await assert.rejects(
    authService.login({ email: suspendedUser.email, password: 'Password123!' }),
    (err: unknown) => err instanceof ForbiddenError && err.code === 'ACCOUNT_SUSPENDED',
  );

  await assert.rejects(
    authService.refreshTokens({ refreshToken }),
    (err: unknown) => err instanceof ForbiddenError && err.code === 'ACCOUNT_SUSPENDED',
  );
});

test('Phase 2 admin HTTP routes reject unauthenticated callers with 401 ADMIN_SESSION_REQUIRED', async () => {
  const app = createApp();
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

  try {
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const baseUrl = `http://127.0.0.1:${address.port}/api/v1/admin`;
    const sampleUserId = '550e8400-e29b-41d4-a716-446655440000';

    const endpoints: Array<[string, string, unknown?]> = [
      ['GET', '/overview'],
      ['GET', '/users'],
      ['GET', `/users/${sampleUserId}`],
      ['POST', `/users/${sampleUserId}/force-logout`, { reason: 'Audit check' }],
      ['PATCH', `/users/${sampleUserId}/status`, { status: 'SUSPENDED', reason: 'Audit check' }],
      ['PATCH', `/users/${sampleUserId}/quota`, { storageQuotaBytes: 104857600, reason: 'Audit check' }],
      ['GET', '/audit-logs'],
    ];

    for (const [method, path, body] of endpoints) {
      const res = await fetch(`${baseUrl}${path}`, {
        method,
        headers: body ? { 'Content-Type': 'application/json' } : undefined,
        body: body ? JSON.stringify(body) : undefined,
      });
      const json = (await res.json()) as { error?: { code?: string } };
      assert.equal(res.status, 401, `${method} ${path} should require admin session`);
      assert.equal(json.error?.code, 'ADMIN_SESSION_REQUIRED');
    }
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );
  }
});
