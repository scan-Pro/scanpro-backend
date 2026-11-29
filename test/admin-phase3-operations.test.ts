import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';
import type { NextFunction, Request, Response } from 'express';

process.env.NODE_ENV = 'test';
process.env.DATABASE_URL ??= 'mysql://test:test@127.0.0.1:3306/scaniro_test';
process.env.JWT_ACCESS_SECRET ??= 'test-access-secret-that-is-at-least-32-chars';
process.env.JWT_REFRESH_SECRET ??= 'test-refresh-secret-that-is-at-least-32-chars';
process.env.OTP_HASH_SECRET ??= 'test-otp-hash-secret-that-is-at-least-32-chars';
process.env.ADMIN_EMAIL ??= 'admin-test@example.com';
process.env.ADMIN_PASSWORD ??= 'test-admin-password';
process.env.AWS_ACCESS_KEY_ID ??= 'test-access-key';
process.env.AWS_SECRET_ACCESS_KEY ??= 'test-secret-key';
process.env.AWS_REGION = 'us-east-005';
process.env.AWS_S3_BUCKET = 'scaniro-app';
process.env.AWS_ENDPOINT = 'https://s3.us-east-005.backblazeb2.com';
process.env.SMTP_HOST ??= 'localhost';
process.env.SMTP_PORT ??= '1025';
process.env.SMTP_USER ??= 'test@example.com';
process.env.SMTP_PASSWORD ??= 'test-smtp-password';
process.env.SMTP_FROM ??= 'test@example.com';

const { createApp } = await import('../src/app.js');
const { validate } = await import('../src/middlewares/validation.middleware.js');
const {
  ConflictError,
  NotFoundError,
  ValidationError,
} = await import('../src/common/errors/app-error.js');
const {
  operationJobIdSchema,
  orphanCleanupSchema,
} = await import('../src/modules/admin/validation/admin.validation.js');
const { AdminAuditService } = await import(
  '../src/modules/admin/service/admin-audit.service.js'
);
const { AdminOperationsService, redactStorageKey } = await import(
  '../src/modules/admin/service/admin-operations.service.js'
);

const actor = {
  id: 'admin-1',
  name: 'Administrator',
  email: 'admin@docscaniro.com',
  role: 'SUPER_ADMIN' as const,
  ipAddress: '127.0.0.1',
};

async function runValidate(
  schema: Parameters<typeof validate>[0],
  input: { body?: unknown; params?: unknown },
): Promise<unknown> {
  const req = {
    body: input.body ?? {},
    params: input.params ?? {},
    query: {},
  } as Request;
  let captured: unknown;
  await validate(schema)(req, {} as Response, ((err?: unknown) => {
    captured = err;
  }) as NextFunction);
  return captured;
}

test('Phase 3 operation schemas and key redaction enforce safety bounds', async () => {
  const validId = '550e8400-e29b-41d4-a716-446655440000';

  assert.equal(await runValidate(operationJobIdSchema, { params: { jobId: validId } }), undefined);
  assert.ok((await runValidate(operationJobIdSchema, { params: { jobId: 'bad-id' } })) instanceof ValidationError);

  assert.equal(await runValidate(orphanCleanupSchema, { body: { reason: 'Monthly cleanup sweep' } }), undefined);
  assert.ok((await runValidate(orphanCleanupSchema, { body: { reason: 'no' } })) instanceof ValidationError);

  const redacted = redactStorageKey(
    'pages/user-42/secret-invoice-name.pdf',
    'https://s3.us-east-005.backblazeb2.com/scaniro-app/pages/user-42/secret-invoice-name.pdf',
    'job-1',
  );
  assert.ok(redacted.startsWith('pages/user-42/enc_'));
  assert.ok(redacted.endsWith('.pdf'));
  assert.equal(redacted.includes('secret-invoice-name'), false);
});

test('AdminOperationsService lists and retries account & S3 deletion jobs safely', async () => {
  const now = new Date('2026-11-29T10:00:00.000Z');
  const accountJobs = [
    {
      id: '550e8400-e29b-41d4-a716-446655440101',
      userId: 'user-del-1',
      status: 'FAILED' as string,
      attempts: 3,
      lastError: 'S3 timeout',
      claimToken: null as string | null,
      leaseExpiresAt: null as Date | null,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: '550e8400-e29b-41d4-a716-446655440102',
      userId: 'user-del-2',
      status: 'PROCESSING' as string,
      attempts: 1,
      lastError: null as string | null,
      claimToken: 'tok-1',
      leaseExpiresAt: now,
      createdAt: now,
      updatedAt: now,
    },
  ];
  const s3Jobs = [
    {
      id: '550e8400-e29b-41d4-a716-446655440201',
      fileUrl: 'https://s3.us-east-005.backblazeb2.com/scaniro-app/pages/user-del-1/page1.jpg',
      bucket: 'scaniro-app' as string | null,
      objectKey: 'pages/user-del-1/page1.jpg' as string | null,
      userId: 'user-del-1',
      sizeBytes: BigInt(4096),
      attempts: 5,
      lastError: '503 SlowDown' as string | null,
      status: 'DEAD_LETTER' as string,
      availableAt: now,
      claimToken: null as string | null,
      leaseExpiresAt: null as Date | null,
      createdAt: now,
      updatedAt: now,
    },
  ];
  const audits: any[] = [];

  const mockDb = {
    $transaction: async <T>(fn: (tx: any) => Promise<T>): Promise<T> => fn(mockDb),
    accountDeletionJob: {
      findMany: async () => accountJobs,
      findUnique: async ({ where }: { where: { id: string } }) =>
        accountJobs.find((j) => j.id === where.id) ?? null,
      update: async ({ where, data }: { where: { id: string }; data: any }) => {
        const job = accountJobs.find((j) => j.id === where.id)!;
        Object.assign(job, data);
        return job;
      },
      updateMany: async ({ where, data }: { where: { userId: string }; data: any }) => {
        let count = 0;
        for (const job of accountJobs) {
          if (job.userId === where.userId) {
            Object.assign(job, data);
            count += 1;
          }
        }
        return { count };
      },
    },
    user: {
      findMany: async () => [{ id: 'user-del-1', email: 'del1@example.com' }],
    },
    pendingDeletion: {
      groupBy: async () => [{ userId: 'user-del-1', _count: { _all: 1 } }],
      findMany: async () => s3Jobs,
      findUnique: async ({ where }: { where: { id: string } }) =>
        s3Jobs.find((j) => j.id === where.id) ?? null,
      update: async ({ where, data }: { where: { id: string }; data: any }) => {
        const job = s3Jobs.find((j) => j.id === where.id)!;
        Object.assign(job, data);
        return job;
      },
      updateMany: async ({ where, data }: { where: { userId: string }; data: any }) => {
        let count = 0;
        for (const job of s3Jobs) {
          if (job.userId === where.userId) {
            Object.assign(job, data);
            count += 1;
          }
        }
        return { count };
      },
    },
    adminAuditLog: {
      create: async ({ data }: { data: any }) => {
        const row = { id: `aud-${audits.length + 1}`, createdAt: now, ...data };
        audits.push(row);
        return row;
      },
    },
  };

  const service = new AdminOperationsService(
    mockDb as any,
    new AdminAuditService(mockDb as any),
  );

  const accountList = await service.listAccountDeletions();
  assert.equal(accountList.length, 2);
  assert.equal(accountList[0].userEmail, 'del1@example.com');
  assert.equal(accountList[0].status, 'FAILED');
  assert.equal(accountList[0].pendingObjectsCount, 1);
  assert.equal(accountList[1].userEmail, 'purged-user@archived');
  assert.equal(accountList[1].status, 'PURGING');

  const s3List = await service.listS3Deletions();
  assert.equal(s3List.length, 1);
  assert.equal(s3List[0].status, 'FAILED');
  assert.equal(s3List[0].sizeBytes, 4096);
  assert.equal(s3List[0].s3Key.includes('page1.jpg'), false);

  const retryAccountRes = await service.retryAccountDeletion(accountJobs[0].id, actor);
  assert.equal(retryAccountRes.status, 'PURGING');
  assert.equal(accountJobs[0].status, 'PENDING');
  assert.equal(s3Jobs[0].status, 'PENDING');
  assert.equal(audits.at(-1).targetType, 'ACCOUNT_PURGE');

  await assert.rejects(
    service.retryAccountDeletion(accountJobs[1].id, actor),
    (err: unknown) => err instanceof ConflictError && err.code === 'ACCOUNT_DELETION_JOB_NOT_REQUEUEABLE',
  );

  s3Jobs[0].status = 'DEAD_LETTER';
  const retryS3Res = await service.retryS3Deletion(s3Jobs[0].id, actor);
  assert.equal(retryS3Res.status, 'RETRYING');
  assert.equal(s3Jobs[0].status, 'PENDING');
  assert.equal(audits.at(-1).targetType, 'S3_OBJECT');

  // Legacy job with empty bucket/objectKey but valid canonical owned fileUrl resolves cleanly
  s3Jobs.push({
    id: '550e8400-e29b-41d4-a716-446655440202',
    fileUrl: 'https://s3.us-east-005.backblazeb2.com/scaniro-app/pdfs/user-del-1/legacy.pdf',
    bucket: '',
    objectKey: '',
    userId: 'user-del-1',
    sizeBytes: BigInt(0),
    attempts: 10,
    lastError: 'Legacy deletion requires operator inventory reconciliation',
    status: 'DEAD_LETTER',
    availableAt: now,
    claimToken: null,
    leaseExpiresAt: null,
    createdAt: now,
    updatedAt: now,
  });
  const legacyRetryRes = await service.retryS3Deletion(s3Jobs[1].id, actor);
  assert.equal(legacyRetryRes.status, 'RETRYING');
  assert.equal(s3Jobs[1].bucket, 'scaniro-app');
  assert.equal(s3Jobs[1].objectKey, 'pdfs/user-del-1/legacy.pdf');
  assert.equal(s3Jobs[1].status, 'PENDING');

  // Unsafe external URL still rejects cleanly with CLEANUP_TARGET_UNRESOLVED
  s3Jobs.push({
    id: '550e8400-e29b-41d4-a716-446655440203',
    fileUrl: 'https://evil.example.com/scaniro-app/pdfs/user-del-1/foreign.pdf',
    bucket: '',
    objectKey: '',
    userId: 'user-del-1',
    sizeBytes: BigInt(0),
    attempts: 10,
    lastError: 'Unvalidated external URL',
    status: 'DEAD_LETTER',
    availableAt: now,
    claimToken: null,
    leaseExpiresAt: null,
    createdAt: now,
    updatedAt: now,
  });
  await assert.rejects(
    service.retryS3Deletion(s3Jobs[2].id, actor),
    (err: unknown) => err instanceof ConflictError && err.code === 'CLEANUP_TARGET_UNRESOLVED',
  );

  await assert.rejects(
    service.retryS3Deletion('550e8400-e29b-41d4-a716-446655440999', actor),
    (err: unknown) => err instanceof NotFoundError && err.code === 'CLEANUP_JOB_NOT_FOUND',
  );
});

test('AdminOperationsService.runOrphanCleanup queues only unreferenced blobs older than 24h', async () => {
  const now = Date.now();
  const staleDate = new Date(now - 48 * 60 * 60 * 1000);
  const freshDate = new Date(now - 2 * 60 * 60 * 1000);
  const insertedPending: any[] = [];
  const audits: any[] = [];
  let cacheInvalidated = false;

  const mockDb = {
    $transaction: async <T>(fn: (tx: any) => Promise<T>): Promise<T> => fn(mockDb),
    document: {
      findMany: async () => [
        {
          pdfUrl: 'https://s3.us-east-005.backblazeb2.com/scaniro-app/pdfs/user-1/active.pdf',
          thumbnailUrl: null,
        },
      ],
    },
    documentPage: {
      findMany: async () => [
        {
          imageUrl: 'https://s3.us-east-005.backblazeb2.com/scaniro-app/pages/user-1/page.jpg',
          thumbnailUrl: null,
        },
      ],
    },
    uploadGrant: {
      findMany: async () => [{ objectKey: 'documents/user-1/granted.jpg', fileUrl: '' }],
    },
    pendingDeletion: {
      findMany: async () => [{ objectKey: 'pages/user-1/already-queued.jpg', fileUrl: '' }],
      createMany: async ({ data }: { data: any[] }) => {
        insertedPending.push(...data);
        return { count: data.length };
      },
    },
    adminAuditLog: {
      create: async ({ data }: { data: any }) => {
        audits.push(data);
        return { id: 'aud-orphan', createdAt: new Date(now), ...data };
      },
    },
  };

  const mockUploads = {
    listBucketObjectsDetailed: async () => [
      { bucket: 'scaniro-app', key: 'pdfs/user-1/active.pdf', sizeBytes: 1000, lastModified: staleDate },
      { bucket: 'scaniro-app', key: 'pages/user-1/page.jpg', sizeBytes: 1000, lastModified: staleDate },
      { bucket: 'scaniro-app', key: 'documents/user-1/granted.jpg', sizeBytes: 1000, lastModified: staleDate },
      { bucket: 'scaniro-app', key: 'pages/user-1/already-queued.jpg', sizeBytes: 1000, lastModified: staleDate },
      { bucket: 'scaniro-app', key: 'pages/user-1/fresh-unreferenced.jpg', sizeBytes: 2048, lastModified: freshDate },
      { bucket: 'scaniro-app', key: 'pages/user-2/orphan-stale.jpg', sizeBytes: 2 * 1024 * 1024, lastModified: staleDate },
      { bucket: 'scaniro-app', key: 'outside-namespace/system.bin', sizeBytes: 5000, lastModified: staleDate },
    ],
    publicUrlForObjectKey: (key: string) =>
      `https://s3.us-east-005.backblazeb2.com/scaniro-app/${key}`,
    invalidateStorageCache: () => {
      cacheInvalidated = true;
    },
  };

  const service = new AdminOperationsService(
    mockDb as any,
    new AdminAuditService(mockDb as any),
    mockUploads as any,
  );

  const result = await service.runOrphanCleanup('Scheduled orphan sweep', actor);
  assert.equal(result.queuedOrphans, 1);
  assert.equal(result.reclaimedMb, 2);
  assert.equal(cacheInvalidated, true);
  assert.equal(insertedPending.length, 1);
  assert.equal(insertedPending[0].objectKey, 'pages/user-2/orphan-stale.jpg');
  assert.equal(insertedPending[0].userId, 'user-2');
  assert.equal(audits[0].action, 'ORPHAN_CLEANUP');
});

test('Phase 3 operations routes reject unauthenticated callers with 401 ADMIN_SESSION_REQUIRED', async () => {
  const app = createApp();
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

  try {
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const baseUrl = `http://127.0.0.1:${address.port}/api/v1/admin`;
    const jobId = '550e8400-e29b-41d4-a716-446655440000';

    for (const [method, path, body] of [
      ['GET', '/operations/account-deletions'],
      ['POST', `/operations/account-deletions/${jobId}/retry`],
      ['GET', '/operations/s3-deletions'],
      ['POST', `/operations/s3-deletions/${jobId}/retry`],
      ['POST', '/operations/s3-deletions/orphan-cleanup', { reason: 'Quarterly cleanup' }],
    ] as Array<[string, string, unknown?]>) {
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
