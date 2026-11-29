import assert from 'node:assert/strict';
import { test } from 'node:test';

process.env.NODE_ENV = 'test';
process.env.DATABASE_URL ??= 'mysql://test:test@127.0.0.1:3306/scaniro_test';
process.env.JWT_ACCESS_SECRET ??= 'test-access-secret-that-is-at-least-32-chars';
process.env.JWT_REFRESH_SECRET ??= 'test-refresh-secret-that-is-at-least-32-chars';
process.env.OTP_HASH_SECRET ??= 'test-otp-hash-secret-that-is-at-least-32-chars';
process.env.AWS_ACCESS_KEY_ID ??= 'test-access-key';
process.env.AWS_SECRET_ACCESS_KEY ??= 'test-secret-key';
process.env.AWS_S3_BUCKET ??= 'scanpro-test-bucket';
process.env.AWS_REGION ??= 'us-east-005';
process.env.AWS_ENDPOINT ??= 'https://s3.us-east-005.backblazeb2.com';
process.env.SMTP_HOST ??= 'localhost';
process.env.SMTP_PORT ??= '1025';
process.env.SMTP_USER ??= 'test@example.com';
process.env.SMTP_PASSWORD ??= 'test-smtp-password';
process.env.SMTP_FROM ??= 'test@example.com';
process.env.ADMIN_EMAIL ??= 'admin-test@example.com';
process.env.ADMIN_PASSWORD ??= 'test-admin-password';

const {
  createDocumentSchema,
  searchDocumentsSchema,
  trashToggleSchema,
} = await import('../src/modules/documents/validation/documents.validation.js');
const { DocumentsRepository } = await import(
  '../src/modules/documents/repository/documents.repository.js'
);
const { DocumentsService } = await import(
  '../src/modules/documents/service/documents.service.js'
);
const { swaggerSpec } = await import('../src/config/swagger.js');
const { createApp } = await import('../src/app.js');

test('Recycle Bin Zod schemas validate trashed query, deletedAt, and trash toggle body', () => {
  const defaultQuery = searchDocumentsSchema.parse({ query: {} });
  assert.equal(defaultQuery.query.trashed, 'false');

  const allQuery = searchDocumentsSchema.parse({ query: { trashed: 'all' } });
  assert.equal(allQuery.query.trashed, 'all');

  const invalidQuery = searchDocumentsSchema.safeParse({
    query: { trashed: 'invalid' },
  });
  assert.equal(invalidQuery.success, false);

  const trashPayload = trashToggleSchema.parse({
    params: { id: '550e8400-e29b-41d4-a716-446655440000' },
    body: { isTrashed: true, deletedAt: '2026-11-29T18:30:00.000Z' },
  });
  assert.equal(trashPayload.body.isTrashed, true);

  const createPayload = createDocumentSchema.parse({
    body: {
      title: 'Offline Trashed Scan',
      deletedAt: '2026-11-29T18:30:00.000Z',
    },
  });
  assert.equal(createPayload.body.deletedAt, '2026-11-29T18:30:00.000Z');
});

test('DocumentsRepository filters trashed/active docs and toggles trash without deleting B2 objects', async () => {
  const ownerId = 'user-recycle-1';
  const docId = '550e8400-e29b-41d4-a716-446655440010';
  let capturedWhere: Record<string, unknown> | undefined;
  let tombstoneCreated = 0;
  let pendingDeletionsCreated = 0;

  const docState = {
    id: docId,
    userId: ownerId,
    folderId: null,
    title: 'Invoice 2026',
    thumbnailUrl: `https://s3.us-east-005.backblazeb2.com/scanpro-test-bucket/users/${ownerId}/thumbnails/t1.jpg`,
    pdfUrl: null,
    pageCount: 1,
    isFavorite: false,
    syncStatus: 'SYNCED' as const,
    deletedAt: null as Date | null,
    createdAt: new Date(),
    updatedAt: new Date(),
    folder: null,
    pages: [],
  };

  const mockDb = {
    $transaction: async <T>(fnOrArr: ((tx: any) => Promise<T>) | Promise<unknown>[]) =>
      Array.isArray(fnOrArr) ? Promise.all(fnOrArr) : fnOrArr(mockDb),
    $queryRaw: async () => [{ lifecycle_status: 'ACTIVE', is_suspended: false }],
    user: {
      findUnique: async () => ({ id: ownerId, lifecycleStatus: 'ACTIVE', isSuspended: false }),
    },
    documentTombstone: {
      findUnique: async () => null,
      upsert: async () => {
        tombstoneCreated += 1;
      },
    },
    pendingDeletion: {
      create: async () => {
        pendingDeletionsCreated += 1;
      },
    },
    document: {
      count: async ({ where }: { where: Record<string, unknown> }) => {
        capturedWhere = where;
        return 1;
      },
      findMany: async ({ where }: { where: Record<string, unknown> }) => {
        capturedWhere = where;
        return [docState];
      },
      findFirstOrThrow: async () => docState,
      updateMany: async ({ data }: { data: { deletedAt?: Date | null; updatedAt?: Date } }) => {
        if (data.deletedAt !== undefined) docState.deletedAt = data.deletedAt;
        if (data.updatedAt) docState.updatedAt = data.updatedAt;
        return { count: 1 };
      },
    },
  };

  const repo = new DocumentsRepository(mockDb as never);

  await repo.findUserDocuments(ownerId, { trashed: 'false' });
  assert.equal(capturedWhere?.deletedAt, null);

  await repo.findUserDocuments(ownerId, { trashed: 'true' });
  assert.deepEqual(capturedWhere?.deletedAt, { not: null });

  await repo.findUserDocuments(ownerId, { trashed: 'all' });
  assert.equal('deletedAt' in (capturedWhere ?? {}), false);

  const trashed = await repo.setTrashStatus(docId, ownerId, true, '2026-11-29T18:30:00.000Z');
  assert.equal(trashed.deletedAt?.toISOString(), '2026-11-29T18:30:00.000Z');
  assert.equal(tombstoneCreated, 0);
  assert.equal(pendingDeletionsCreated, 0);

  const restored = await repo.setTrashStatus(docId, ownerId, false);
  assert.equal(restored.deletedAt, null);
});

test('DocumentsService.purgeExpiredTrashedDocuments permanently removes docs and queues B2 cleanup', async () => {
  const ownerId = 'user-expire-1';
  const expiredDocId = '550e8400-e29b-41d4-a716-446655440099';
  const tombstones: string[] = [];
  const queuedKeys: string[] = [];
  const deletedDocIds: string[] = [];

  const expiredDoc = {
    id: expiredDocId,
    userId: ownerId,
    title: 'Old Receipt',
    thumbnailUrl: `https://s3.us-east-005.backblazeb2.com/scanpro-test-bucket/thumbnails/${ownerId}/old.jpg`,
    pdfUrl: null,
    deletedAt: new Date(Date.now() - 31 * 24 * 60 * 60 * 1000),
    folder: null,
    pages: [],
  };

  const mockDb = {
    $transaction: async <T>(fn: (tx: any) => Promise<T>): Promise<T> => fn(mockDb),
    document: {
      findMany: async () => [{ id: expiredDocId, userId: ownerId }],
      findFirst: async () => expiredDoc,
      deleteMany: async ({ where }: { where: { id: string } }) => {
        deletedDocIds.push(where.id);
        return { count: 1 };
      },
    },
    uploadGrant: {
      findMany: async () => [],
    },
    documentTombstone: {
      upsert: async ({ create }: { create: { documentId: string } }) => {
        tombstones.push(create.documentId);
      },
    },
    pendingDeletion: {
      create: async ({ data }: { data: { objectKey: string } }) => {
        queuedKeys.push(data.objectKey);
      },
    },
  };

  const repo = new DocumentsRepository(mockDb as never);
  const service = new DocumentsService(repo);
  const purged = await service.purgeExpiredTrashedDocuments(30, 50);

  assert.equal(purged, 1);
  assert.deepEqual(tombstones, [expiredDocId]);
  assert.deepEqual(queuedKeys, [`thumbnails/${ownerId}/old.jpg`]);
  assert.deepEqual(deletedDocIds, [expiredDocId]);
});

test('Recycle Bin Swagger docs and HTTP auth guards are wired cleanly', async () => {
  assert.ok((swaggerSpec.paths as Record<string, unknown>)['/documents/{id}/trash']);
  assert.ok((swaggerSpec.paths as Record<string, unknown>)['/documents/trash']);
  const docProps = (swaggerSpec.components.schemas as Record<string, any>).Document.properties;
  assert.ok(docProps.deletedAt);

  const app = createApp();
  const server = app.listen(0);
  const address = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${address.port}/api/v1`;

  try {
    const patchRes = await fetch(
      `${baseUrl}/documents/550e8400-e29b-41d4-a716-446655440000/trash`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ isTrashed: true }),
      },
    );
    assert.equal(patchRes.status, 401);

    const emptyRes = await fetch(`${baseUrl}/documents/trash`, {
      method: 'DELETE',
    });
    assert.equal(emptyRes.status, 401);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );
  }
});
