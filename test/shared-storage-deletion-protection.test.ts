import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { S3Client } from '@aws-sdk/client-s3';

process.env.NODE_ENV = 'test';
process.env.DATABASE_URL ??= 'mysql://test:test@127.0.0.1:3306/scaniro_test';
process.env.JWT_ACCESS_SECRET ??= 'test-access-secret-that-is-at-least-32-chars';
process.env.JWT_REFRESH_SECRET ??= 'test-refresh-secret-that-is-at-least-32-chars';
process.env.OTP_HASH_SECRET ??= 'test-otp-hash-secret-that-is-at-least-32-chars';
process.env.AWS_ACCESS_KEY_ID ??= 'test-access-key';
process.env.AWS_SECRET_ACCESS_KEY ??= 'test-secret-key';
process.env.SMTP_HOST ??= 'localhost';
process.env.SMTP_PORT ??= '1025';
process.env.SMTP_USER ??= 'test@example.com';
process.env.SMTP_PASSWORD ??= 'test-smtp-password';
process.env.SMTP_FROM ??= 'test@example.com';
process.env.ADMIN_EMAIL ??= 'admin-test@example.com';
process.env.ADMIN_PASSWORD ??= 'test-admin-password';
process.env.AWS_REGION ??= 'us-east-005';
process.env.AWS_S3_BUCKET ??= 'scaniro-app';
process.env.AWS_ENDPOINT ??= 'https://s3.us-east-005.backblazeb2.com';

const { DocumentsRepository } = await import(
  '../src/modules/documents/repository/documents.repository.js'
);
const { AccountDeletionService } = await import(
  '../src/modules/users/service/account-deletion.service.js'
);

type StoredPage = {
  id: string;
  documentId: string;
  pageOrder: number;
  imageUrl: string;
  thumbnailUrl: string | null;
  filter: string;
  rotation: number;
  createdAt: Date;
};

type StoredDoc = {
  id: string;
  userId: string;
  title: string;
  folderId: string | null;
  thumbnailUrl: string | null;
  pdfUrl: string | null;
  pageCount: number;
  isFavorite: boolean;
  syncStatus: string;
  deletedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

type StoredPendingDeletion = {
  id?: string;
  fileUrl: string;
  bucket: string | null;
  objectKey: string | null;
  documentId?: string;
  userId: string;
  status: string;
  attempts?: number;
  claimToken?: string | null;
  leaseExpiresAt?: Date | null;
  availableAt?: Date;
  lastError?: string | null;
};

const storageUrl = (userId: string, folder: string, fileName: string) =>
  `https://s3.us-east-005.backblazeb2.com/scaniro-app/${folder}/${userId}/${fileName}`;

const testResolveObjectUrl = (url: string, userId: string) => {
  const parsed = new URL(url);
  if (parsed.origin !== 'https://s3.us-east-005.backblazeb2.com') {
    throw new Error('Foreign host');
  }
  const prefix = '/scaniro-app/';
  if (!parsed.pathname.startsWith(prefix)) {
    throw new Error('Wrong bucket');
  }
  const key = decodeURIComponent(parsed.pathname.slice(prefix.length));
  const parts = key.split('/');
  if (parts.length < 3 || parts[1] !== userId) {
    throw new Error('Wrong owner');
  }
  return { bucket: 'scaniro-app', key };
};

function createInMemoryRepoDb(userId: string) {
  const documents = new Map<string, StoredDoc>();
  const pages = new Map<string, StoredPage[]>();
  const tombstones = new Set<string>();
  const pendingDeletions: StoredPendingDeletion[] = [];
  let pageSeq = 0;

  const hydrate = (doc: StoredDoc) => ({
    ...doc,
    folder: null,
    pages: [...(pages.get(doc.id) ?? [])].sort((a, b) => a.pageOrder - b.pageOrder),
  });

  const tx = {
    $queryRaw: async () => [{ id: userId, lifecycle_status: 'ACTIVE' }],
    documentTombstone: {
      findUnique: async (args: { where: { userId_documentId: { userId: string; documentId: string } } }) => {
        const key = `${args.where.userId_documentId.userId}:${args.where.userId_documentId.documentId}`;
        return tombstones.has(key) ? { id: key } : null;
      },
      upsert: async (args: { create: { userId: string; documentId: string } }) => {
        tombstones.add(`${args.create.userId}:${args.create.documentId}`);
      },
    },
    document: {
      findMany: async (args: {
        where: { userId: string; id?: { notIn: string[] }; deletedAt?: { not: null } };
      }) => {
        const excluded = new Set(args.where.id?.notIn ?? []);
        return [...documents.values()]
          .filter((doc) => doc.userId === args.where.userId)
          .filter((doc) => !excluded.has(doc.id))
          .filter((doc) => (!args.where.deletedAt ? true : doc.deletedAt !== null))
          .map(hydrate);
      },
      findFirst: async (args: { where: { id: string; userId: string } }) => {
        const doc = documents.get(args.where.id);
        return doc && doc.userId === args.where.userId ? hydrate(doc) : null;
      },
      findFirstOrThrow: async (args: { where: { id: string; userId: string } }) => {
        const doc = documents.get(args.where.id);
        if (!doc || doc.userId !== args.where.userId) throw new Error('Not found');
        return hydrate(doc);
      },
      create: async (args: {
        data: {
          id?: string;
          userId: string;
          title: string;
          thumbnailUrl?: string | null;
          pdfUrl?: string | null;
          pageCount: number;
          deletedAt?: Date;
          pages?: {
            create?: Array<{
              id?: string;
              pageOrder?: number;
              imageUrl: string;
              thumbnailUrl?: string | null;
            }>;
          };
        };
      }) => {
        const docId = args.data.id ?? `doc-${documents.size + 1}`;
        const now = new Date();
        const stored: StoredDoc = {
          id: docId,
          userId: args.data.userId,
          title: args.data.title,
          folderId: null,
          thumbnailUrl: args.data.thumbnailUrl ?? null,
          pdfUrl: args.data.pdfUrl ?? null,
          pageCount: args.data.pageCount,
          isFavorite: false,
          syncStatus: 'SYNCED',
          deletedAt: args.data.deletedAt ?? null,
          createdAt: now,
          updatedAt: now,
        };
        documents.set(docId, stored);
        pages.set(
          docId,
          (args.data.pages?.create ?? []).map((p, idx) => ({
            id: p.id ?? `page-${++pageSeq}`,
            documentId: docId,
            pageOrder: p.pageOrder ?? idx,
            imageUrl: p.imageUrl,
            thumbnailUrl: p.thumbnailUrl ?? null,
            filter: 'ORIGINAL',
            rotation: 0,
            createdAt: now,
          })),
        );
        return hydrate(stored);
      },
      updateMany: async (args: { where: { id: string; userId: string }; data: Record<string, unknown> }) => {
        const doc = documents.get(args.where.id);
        if (!doc || doc.userId !== args.where.userId) return { count: 0 };
        documents.set(args.where.id, { ...doc, ...(args.data as Partial<StoredDoc>) });
        return { count: 1 };
      },
      deleteMany: async (args: { where: { userId: string; id?: string | { in: string[] } } }) => {
        const ids =
          typeof args.where.id === 'string'
            ? [args.where.id]
            : (args.where.id?.in ?? []);
        let count = 0;
        for (const id of ids) {
          const doc = documents.get(id);
          if (doc && doc.userId === args.where.userId) {
            documents.delete(id);
            pages.delete(id);
            count++;
          }
        }
        return { count };
      },
    },
    documentPage: {
      deleteMany: async (args: { where: { documentId: string } }) => {
        pages.delete(args.where.documentId);
        return { count: 1 };
      },
      createMany: async (args: {
        data: Array<{ id?: string; documentId: string; pageOrder?: number; imageUrl: string; thumbnailUrl?: string | null }>;
      }) => {
        if (args.data.length === 0) return { count: 0 };
        const docId = args.data[0].documentId;
        const now = new Date();
        pages.set(
          docId,
          args.data.map((p, idx) => ({
            id: p.id ?? `page-${++pageSeq}`,
            documentId: docId,
            pageOrder: p.pageOrder ?? idx,
            imageUrl: p.imageUrl,
            thumbnailUrl: p.thumbnailUrl ?? null,
            filter: 'ORIGINAL',
            rotation: 0,
            createdAt: now,
          })),
        );
        return { count: args.data.length };
      },
    },
    uploadGrant: {
      findMany: async () => [],
    },
    pendingDeletion: {
      create: async (args: { data: StoredPendingDeletion }) => {
        pendingDeletions.push(args.data);
        return args.data;
      },
    },
  };

  return {
    db: { $transaction: async <T>(fn: (client: typeof tx) => Promise<T>) => fn(tx) },
    documents,
    pages,
    pendingDeletions,
  };
}

test('deleteDocument spares shared B2 URLs still referenced by a merged document while deleting unshared assets', async () => {
  const userId = 'user-merge-backend';
  const { db, pendingDeletions } = createInMemoryRepoDb(userId);
  const repo = new DocumentsRepository(db as never);

  const sharedPageA = storageUrl(userId, 'pages', 'shared-a.jpg');
  const sharedPageB = storageUrl(userId, 'pages', 'shared-b.jpg');
  const sourceOnlyPdf = storageUrl(userId, 'pdfs', 'source-a.pdf');

  await repo.createDocument(
    userId,
    {
      id: 'source-a',
      title: 'Source A',
      thumbnailUrl: sharedPageA,
      pdfUrl: sourceOnlyPdf,
      pages: [{ id: 'pa-1', pageOrder: 0, imageUrl: sharedPageA, thumbnailUrl: sharedPageA }],
    },
    testResolveObjectUrl,
  );
  await repo.createDocument(
    userId,
    {
      id: 'source-b',
      title: 'Source B',
      thumbnailUrl: sharedPageB,
      pages: [{ id: 'pb-1', pageOrder: 0, imageUrl: sharedPageB, thumbnailUrl: sharedPageB }],
    },
    testResolveObjectUrl,
  );
  await repo.createDocument(
    userId,
    {
      id: 'merged-doc',
      title: 'Merged',
      thumbnailUrl: sharedPageA,
      pages: [
        { id: 'pm-1', pageOrder: 0, imageUrl: sharedPageA, thumbnailUrl: sharedPageA },
        { id: 'pm-2', pageOrder: 1, imageUrl: sharedPageB, thumbnailUrl: sharedPageB },
      ],
    },
    testResolveObjectUrl,
  );

  await repo.deleteDocument('source-a', userId, testResolveObjectUrl);
  await repo.deleteDocument('source-b', userId, testResolveObjectUrl);

  assert.deepEqual(
    pendingDeletions.map((d) => d.objectKey),
    [`pdfs/${userId}/source-a.pdf`],
  );
});

test('partial split updateDocument spares B2 URLs moved into the split document', async () => {
  const userId = 'user-split-backend';
  const { db, pendingDeletions } = createInMemoryRepoDb(userId);
  const repo = new DocumentsRepository(db as never);

  const p1 = storageUrl(userId, 'pages', 'keep.jpg');
  const p2 = storageUrl(userId, 'pages', 'extracted.jpg');
  const oldSourcePdf = storageUrl(userId, 'pdfs', 'orig.pdf');

  await repo.createDocument(
    userId,
    {
      id: 'orig-doc',
      title: 'Original',
      thumbnailUrl: p1,
      pdfUrl: oldSourcePdf,
      pages: [
        { id: 'p-1', pageOrder: 0, imageUrl: p1 },
        { id: 'p-2', pageOrder: 1, imageUrl: p2 },
      ],
    },
    testResolveObjectUrl,
  );
  await repo.createDocument(
    userId,
    {
      id: 'split-doc',
      title: 'Extracted',
      thumbnailUrl: p2,
      pages: [{ id: 'p-2-copy', pageOrder: 0, imageUrl: p2 }],
    },
    testResolveObjectUrl,
  );

  await repo.updateDocument(
    'orig-doc',
    userId,
    {
      pdfUrl: null,
      pages: [{ id: 'p-1', pageOrder: 0, imageUrl: p1 }],
    },
    testResolveObjectUrl,
  );

  assert.deepEqual(
    pendingDeletions.map((d) => d.objectKey),
    [`pdfs/${userId}/orig.pdf`],
  );
});

test('emptyTrash spares shared B2 URLs referenced by active documents', async () => {
  const userId = 'user-trash-shared';
  const { db, pendingDeletions } = createInMemoryRepoDb(userId);
  const repo = new DocumentsRepository(db as never);

  const sharedPage = storageUrl(userId, 'pages', 'shared-trash.jpg');
  const trashedOnlyThumb = storageUrl(userId, 'thumbnails', 'trash-only.jpg');

  await repo.createDocument(
    userId,
    {
      id: 'trashed-src',
      title: 'Trashed Original',
      thumbnailUrl: trashedOnlyThumb,
      deletedAt: new Date(Date.now() - 10_000).toISOString(),
      pages: [{ id: 'pt-1', pageOrder: 0, imageUrl: sharedPage }],
    },
    testResolveObjectUrl,
  );
  await repo.createDocument(
    userId,
    {
      id: 'active-merged',
      title: 'Active Merged',
      thumbnailUrl: sharedPage,
      pages: [{ id: 'pa-1', pageOrder: 0, imageUrl: sharedPage }],
    },
    testResolveObjectUrl,
  );

  const result = await repo.emptyTrash(userId, testResolveObjectUrl);
  assert.equal(result.deletedCount, 1);
  assert.deepEqual(
    pendingDeletions.map((d) => d.objectKey),
    [`thumbnails/${userId}/trash-only.jpg`],
  );
});

test('AccountDeletionService.processPendingDeletionBatch skips S3 deletion for active users when key is referenced by another doc, but deletes during DELETING lifecycle', async () => {
  const userId = 'user-worker-guard';
  const sharedUrl = storageUrl(userId, 'pages', 'still-referenced.jpg');
  const sharedKey = `pages/${userId}/still-referenced.jpg`;
  const orphanUrl = storageUrl(userId, 'pages', 'orphan.jpg');
  const orphanKey = `pages/${userId}/orphan.jpg`;

  let lifecycleStatus: 'ACTIVE' | 'DELETING' = 'ACTIVE';
  const rows: StoredPendingDeletion[] = [
    {
      id: 'job-shared',
      userId,
      fileUrl: sharedUrl,
      bucket: 'scaniro-app',
      objectKey: sharedKey,
      status: 'PENDING',
      attempts: 0,
      claimToken: null,
      leaseExpiresAt: null,
      availableAt: new Date(Date.now() - 1000),
    },
    {
      id: 'job-orphan',
      userId,
      fileUrl: orphanUrl,
      bucket: 'scaniro-app',
      objectKey: orphanKey,
      status: 'PENDING',
      attempts: 0,
      claimToken: null,
      leaseExpiresAt: null,
      availableAt: new Date(Date.now() - 1000),
    },
  ];
  const deletedKeys: string[] = [];
  const grantUpdates: Array<{ key: string; cleanupDone: boolean }> = [];

  const mockDb = {
    $transaction: async <T>(fn: (tx: any) => Promise<T>) => fn(mockDb),
    $queryRaw: async () =>
      rows
        .filter((r) => r.status === 'PENDING')
        .map((r) => ({
          id: r.id,
          user_id: r.userId,
          file_url: r.fileUrl,
          bucket: r.bucket,
          object_key: r.objectKey,
          status: r.status,
          attempts: r.attempts ?? 0,
        })),
    user: {
      findUnique: async () => ({ lifecycleStatus }),
    },
    document: {
      findMany: async () => [
        {
          thumbnailUrl: null,
          pdfUrl: null,
          pages: [{ imageUrl: sharedUrl, thumbnailUrl: null }],
        },
      ],
    },
    pendingDeletion: {
      updateMany: async (args: {
        where: { id: string; status: string; claimToken?: string | null };
        data: Partial<StoredPendingDeletion>;
      }) => {
        const row = rows.find((r) => r.id === args.where.id && r.status === args.where.status);
        if (!row) return { count: 0 };
        if (args.where.claimToken && row.claimToken !== args.where.claimToken) return { count: 0 };
        Object.assign(row, args.data);
        return { count: 1 };
      },
    },
    uploadGrant: {
      updateMany: async (args: { where: { objectKey: string }; data: { cleanupDone: boolean } }) => {
        grantUpdates.push({ key: args.where.objectKey, cleanupDone: args.data.cleanupDone });
        return { count: 1 };
      },
    },
  };

  const fakeUploads = {
    resolveOwnedObjectUrl: testResolveObjectUrl,
    deleteObject: async (_bucket: string, key: string) => {
      deletedKeys.push(key);
    },
  };

  const service = new AccountDeletionService(fakeUploads as unknown as S3Client & never, mockDb as never);
  const firstBatch = await service.processPendingDeletionBatch(10);
  assert.equal(firstBatch.claimed, 2);
  assert.equal(firstBatch.succeeded, 2);
  assert.deepEqual(deletedKeys, [orphanKey]);
  assert.deepEqual(grantUpdates, [{ key: orphanKey, cleanupDone: true }]);
  assert.equal(rows[0].status, 'COMPLETED');

  // Verify DELETING account lifecycle still deletes referenced keys cleanly.
  lifecycleStatus = 'DELETING';
  rows[0].status = 'PENDING';
  rows[0].claimToken = null;
  const secondBatch = await service.processPendingDeletionBatch(10);
  assert.equal(secondBatch.succeeded, 1);
  assert.deepEqual(deletedKeys, [orphanKey, sharedKey]);
});
