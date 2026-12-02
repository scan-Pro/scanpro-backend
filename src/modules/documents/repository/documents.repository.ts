import { prisma } from '../../../config/database.js';
import { Document, DocumentPage, Prisma } from '@prisma/client';
import { CreateDocumentDto, UpdateDocumentDto, QueryDocumentsDto } from '../dto/documents.dto.js';
import { ConflictError, NotFoundError } from '../../../common/errors/app-error.js';
import { assertUserActive } from '../../../common/utils/account-lifecycle.util.js';

export type DocumentWithRelations = Document & {
  folder: { id: string; name: string } | null;
  pages?: DocumentPage[];
};

export interface StorageObjectTarget {
  bucket: string;
  key: string;
}

export type ResolveOwnedObjectUrl = (url: string, userId: string) => StorageObjectTarget;

const documentIncludeFull = {
  folder: { select: { id: true, name: true } },
  pages: { orderBy: { pageOrder: 'asc' as const } },
};

const PRESIGNED_URL_SAFETY_MS = 65 * 60 * 1000;

export class DocumentsRepository {
  constructor(private readonly db = prisma) {}

  private async assertNotTombstoned(
    tx: Prisma.TransactionClient,
    userId: string,
    documentId: string,
  ): Promise<void> {
    const tombstone = await tx.documentTombstone.findUnique({
      where: { userId_documentId: { userId, documentId } },
      select: { id: true },
    });
    if (tombstone) {
      throw new ConflictError(
        'A deleted document cannot be recreated by a stale sync request',
        'DOCUMENT_DELETED',
      );
    }
  }

  private collectDocumentHttpUrls(doc: {
    thumbnailUrl?: string | null;
    pdfUrl?: string | null;
    pages?: Array<{ imageUrl: string; thumbnailUrl?: string | null }>;
  }): string[] {
    return [
      doc.thumbnailUrl,
      doc.pdfUrl,
      ...(doc.pages ?? []).flatMap((page) => [page.imageUrl, page.thumbnailUrl]),
    ].filter((value): value is string => typeof value === 'string' && /^https?:\/\//i.test(value));
  }

  private async enqueuePendingDeletionsForUrls(
    tx: Prisma.TransactionClient,
    documentId: string,
    userId: string,
    urls: string[],
    resolveObjectUrl: ResolveOwnedObjectUrl,
    exclusions?: {
      excludedRawUrls?: Set<string>;
      excludedTargetKeys?: Set<string>;
    },
  ): Promise<void> {
    const targets = new Map<string, { fileUrl: string; bucket: string; key: string }>();
    const unsafe = new Map<string, string>();
    for (const url of urls) {
      if (exclusions?.excludedRawUrls?.has(url)) continue;
      try {
        const target = resolveObjectUrl(url, userId);
        const targetKey = `${target.bucket}\u0000${target.key}`;
        if (exclusions?.excludedTargetKeys?.has(targetKey)) continue;
        targets.set(targetKey, { fileUrl: url, ...target });
      } catch (error) {
        unsafe.set(
          url,
          error instanceof Error ? error.message : 'Object URL could not be validated',
        );
      }
    }

    if (targets.size === 0 && unsafe.size === 0) return;

    const now = new Date();
    const safeDefaultTime = new Date(now.getTime() + PRESIGNED_URL_SAFETY_MS);
    for (const target of targets.values()) {
      const grants = await tx.uploadGrant.findMany({
        where: { userId, bucket: target.bucket, objectKey: target.key },
        select: { expiresAt: true },
      });
      const grantSafeTime = grants.length === 0
        ? safeDefaultTime
        : grants.reduce((latest, grant) => {
            const expiryWithMargin = new Date(grant.expiresAt.getTime() + 5 * 60 * 1000);
            return expiryWithMargin > latest ? expiryWithMargin : latest;
          }, now);
      await tx.pendingDeletion.create({
        data: {
          fileUrl: target.fileUrl,
          bucket: target.bucket,
          objectKey: target.key,
          documentId,
          userId,
          status: 'PENDING',
          availableAt: grantSafeTime,
        },
      });
    }

    for (const [fileUrl, reason] of unsafe) {
      await tx.pendingDeletion.create({
        data: {
          fileUrl,
          bucket: null,
          objectKey: null,
          documentId,
          userId,
          status: 'FAILED',
          lastError: `Requires operator inventory: ${reason}`,
        },
      });
    }
  }

  private async collectOtherDocumentExclusions(
    tx: Prisma.TransactionClient,
    userId: string,
    excludedDocumentIds: string[],
    resolveObjectUrl: ResolveOwnedObjectUrl,
  ): Promise<{ excludedRawUrls: Set<string>; excludedTargetKeys: Set<string> }> {
    const excludedRawUrls = new Set<string>();
    const excludedTargetKeys = new Set<string>();
    const docClient = (
      tx as unknown as {
        document?: {
          findMany?: (args: {
            where: { userId: string; id?: { notIn: string[] } };
            select: {
              id: true;
              thumbnailUrl: true;
              pdfUrl: true;
              pages: { select: { imageUrl: true; thumbnailUrl: true } };
            };
          }) => Promise<
            Array<{
              id?: string;
              thumbnailUrl?: string | null;
              pdfUrl?: string | null;
              pages?: Array<{ imageUrl: string; thumbnailUrl?: string | null }>;
            }>
          >;
        };
      }
    ).document;

    if (!docClient || typeof docClient.findMany !== 'function') {
      return { excludedRawUrls, excludedTargetKeys };
    }

    const excludedSet = new Set(excludedDocumentIds);
    const otherDocs = await docClient.findMany({
      where: {
        userId,
        ...(excludedDocumentIds.length > 0 ? { id: { notIn: excludedDocumentIds } } : {}),
      },
      select: {
        id: true,
        thumbnailUrl: true,
        pdfUrl: true,
        pages: { select: { imageUrl: true, thumbnailUrl: true } },
      },
    });

    for (const doc of otherDocs) {
      if (doc.id && excludedSet.has(doc.id)) continue;
      for (const url of this.collectDocumentHttpUrls(doc)) {
        excludedRawUrls.add(url);
        try {
          const target = resolveObjectUrl(url, userId);
          excludedTargetKeys.add(`${target.bucket}\u0000${target.key}`);
        } catch {
          // Keep raw URL exclusion fallback when an active document holds a legacy/unparsed URL.
        }
      }
    }

    return { excludedRawUrls, excludedTargetKeys };
  }

  private async enqueueReplacedObjectDeletions(
    tx: Prisma.TransactionClient,
    documentId: string,
    userId: string,
    previous: DocumentWithRelations,
    updated: DocumentWithRelations,
    resolveObjectUrl?: ResolveOwnedObjectUrl,
  ): Promise<void> {
    if (!resolveObjectUrl) return;
    const previousUrls = this.collectDocumentHttpUrls(previous);
    if (previousUrls.length === 0) return;

    const retainedRawUrls = new Set(this.collectDocumentHttpUrls(updated));
    const retainedTargetKeys = new Set<string>();
    for (const url of retainedRawUrls) {
      try {
        const target = resolveObjectUrl(url, userId);
        retainedTargetKeys.add(`${target.bucket}\u0000${target.key}`);
      } catch {
        // Keep raw URL exclusion fallback when a retained URL cannot be resolved.
      }
    }

    const sharedExclusions = await this.collectOtherDocumentExclusions(
      tx,
      userId,
      [documentId],
      resolveObjectUrl,
    );
    for (const url of sharedExclusions.excludedRawUrls) {
      retainedRawUrls.add(url);
    }
    for (const key of sharedExclusions.excludedTargetKeys) {
      retainedTargetKeys.add(key);
    }

    await this.enqueuePendingDeletionsForUrls(
      tx,
      documentId,
      userId,
      previousUrls,
      resolveObjectUrl,
      {
        excludedRawUrls: retainedRawUrls,
        excludedTargetKeys: retainedTargetKeys,
      },
    );
  }

  private async writePages(
    tx: Prisma.TransactionClient,
    documentId: string,
    pages: CreateDocumentDto['pages'],
  ): Promise<void> {
    if (pages === undefined) return;
    await tx.documentPage.deleteMany({ where: { documentId } });
    if (pages.length === 0) return;
    await tx.documentPage.createMany({
      data: pages.map((p, idx) => ({
        ...(p.id ? { id: p.id } : {}),
        documentId,
        pageOrder: p.pageOrder ?? idx,
        imageUrl: p.imageUrl,
        thumbnailUrl: p.thumbnailUrl || null,
        filter: p.filter || 'ORIGINAL',
        rotation: p.rotation || 0,
      })),
    });
  }

  async createDocument(
    userId: string,
    data: CreateDocumentDto,
    resolveObjectUrl?: ResolveOwnedObjectUrl,
  ): Promise<DocumentWithRelations> {
    return this.db.$transaction(async (tx) => {
      await assertUserActive(tx, userId);
      if (data.id) {
        await this.assertNotTombstoned(tx, userId, data.id);
        const existing = await tx.document.findFirst({
          where: { id: data.id, userId },
          include: documentIncludeFull,
        });
        if (existing) {
          await tx.document.updateMany({
            where: { id: data.id, userId },
            data: {
              title: data.title,
              folderId: data.folderId || null,
              ...(data.thumbnailUrl !== undefined
                ? { thumbnailUrl: data.thumbnailUrl }
                : {}),
              ...(data.pdfUrl !== undefined ? { pdfUrl: data.pdfUrl } : {}),
              pageCount:
                data.pages && data.pages.length > 0
                  ? data.pages.length
                  : (data.pageCount || 1),
              isFavorite: data.isFavorite ?? false,
              ...(data.deletedAt !== undefined
                ? { deletedAt: data.deletedAt ? new Date(data.deletedAt) : null }
                : {}),
              updatedAt: new Date(),
            },
          });
          await this.writePages(tx, data.id, data.pages);
          const updated = await tx.document.findFirstOrThrow({
            where: { id: data.id, userId },
            include: documentIncludeFull,
          });
          await this.enqueueReplacedObjectDeletions(
            tx,
            data.id,
            userId,
            existing,
            updated,
            resolveObjectUrl,
          );
          return updated;
        }
      }

      return tx.document.create({
        data: {
          ...(data.id ? { id: data.id } : {}),
          userId,
          title: data.title,
          folderId: data.folderId || null,
          thumbnailUrl: data.thumbnailUrl || null,
          pdfUrl: data.pdfUrl || null,
          pageCount:
            data.pages && data.pages.length > 0
              ? data.pages.length
              : (data.pageCount || 1),
          isFavorite: data.isFavorite ?? false,
          ...(data.deletedAt ? { deletedAt: new Date(data.deletedAt) } : {}),
          ...(data.createdAt ? { createdAt: new Date(data.createdAt) } : {}),
          ...(data.updatedAt ? { updatedAt: new Date(data.updatedAt) } : {}),
          pages: data.pages && data.pages.length > 0
            ? {
                create: data.pages.map((p) => ({
                  ...(p.id ? { id: p.id } : {}),
                  pageOrder: p.pageOrder,
                  imageUrl: p.imageUrl,
                  thumbnailUrl: p.thumbnailUrl || null,
                  filter: p.filter || 'ORIGINAL',
                  rotation: p.rotation || 0,
                })),
              }
            : undefined,
        },
        include: documentIncludeFull,
      });
    });
  }

  async findUserDocuments(
    userId: string,
    filters?: QueryDocumentsDto
  ): Promise<{ documents: DocumentWithRelations[]; totalCount: number }> {
    const trashedFilter =
      filters?.trashed === 'true'
        ? { deletedAt: { not: null } }
        : filters?.trashed === 'all'
          ? {}
          : { deletedAt: null };

    const where = {
      userId,
      ...trashedFilter,
      ...(filters?.folderId ? { folderId: filters.folderId } : {}),
      ...(filters?.isFavorite !== undefined ? { isFavorite: filters.isFavorite } : {}),
      ...(filters?.q ? { title: { contains: filters.q } } : {}),
    };

    const page = filters?.page && filters.page > 0 ? filters.page : 1;
    const limit = filters?.limit && filters.limit > 0 ? filters.limit : 20;
    const skip = (page - 1) * limit;

    const [totalCount, documents] = await this.db.$transaction([
      this.db.document.count({ where }),
      this.db.document.findMany({
        where,
        include: documentIncludeFull,
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
      }),
    ]);
    return { documents, totalCount };
  }

  async findById(id: string, userId: string): Promise<DocumentWithRelations | null> {
    return this.db.document.findFirst({
      where: { id, userId },
      include: documentIncludeFull,
    });
  }

  async updateDocument(
    id: string,
    userId: string,
    data: UpdateDocumentDto,
    resolveObjectUrl?: ResolveOwnedObjectUrl,
  ): Promise<DocumentWithRelations> {
    return this.db.$transaction(async (tx) => {
      await assertUserActive(tx, userId);
      await this.assertNotTombstoned(tx, userId, id);
      const previous = await tx.document.findFirst({
        where: { id, userId },
        include: documentIncludeFull,
      });
      if (!previous) throw new NotFoundError('Document not found', 'DOCUMENT_NOT_FOUND');

      const { count } = await tx.document.updateMany({
        where: { id, userId },
        data: {
          ...(data.title !== undefined ? { title: data.title } : {}),
          ...(data.folderId !== undefined ? { folderId: data.folderId } : {}),
          ...(data.thumbnailUrl !== undefined ? { thumbnailUrl: data.thumbnailUrl } : {}),
          ...(data.pdfUrl !== undefined ? { pdfUrl: data.pdfUrl } : {}),
          ...(data.pageCount !== undefined
            ? { pageCount: data.pageCount }
            : data.pages !== undefined
              ? { pageCount: data.pages.length }
              : {}),
          ...(data.isFavorite !== undefined ? { isFavorite: data.isFavorite } : {}),
          updatedAt: new Date(),
        },
      });
      if (count === 0) throw new NotFoundError('Document not found', 'DOCUMENT_NOT_FOUND');
      await this.writePages(tx, id, data.pages);
      const updated = await tx.document.findFirstOrThrow({
        where: { id, userId },
        include: documentIncludeFull,
      });
      await this.enqueueReplacedObjectDeletions(
        tx,
        id,
        userId,
        previous,
        updated,
        resolveObjectUrl,
      );
      return updated;
    });
  }

  async deleteDocument(
    id: string,
    userId: string,
    resolveObjectUrl: ResolveOwnedObjectUrl,
  ): Promise<void> {
    await this.db.$transaction(async (tx) => {
      await assertUserActive(tx, userId);
      const document = await tx.document.findFirst({
        where: { id, userId },
        include: documentIncludeFull,
      });
      if (!document) throw new NotFoundError('Document not found', 'DOCUMENT_NOT_FOUND');

      // Tombstone and cleanup intents commit atomically with metadata deletion.
      await tx.documentTombstone.upsert({
        where: { userId_documentId: { userId, documentId: id } },
        create: { userId, documentId: id },
        update: {},
      });

      const urls = this.collectDocumentHttpUrls(document);
      const exclusions = await this.collectOtherDocumentExclusions(
        tx,
        userId,
        [id],
        resolveObjectUrl,
      );
      await this.enqueuePendingDeletionsForUrls(
        tx,
        id,
        userId,
        urls,
        resolveObjectUrl,
        exclusions,
      );

      const deleted = await tx.document.deleteMany({ where: { id, userId } });
      if (deleted.count !== 1) {
        throw new NotFoundError('Document not found', 'DOCUMENT_NOT_FOUND');
      }
    });
  }

  async toggleFavorite(id: string, userId: string, isFavorite: boolean): Promise<DocumentWithRelations> {
    return this.db.$transaction(async (tx) => {
      await assertUserActive(tx, userId);
      await this.assertNotTombstoned(tx, userId, id);
      const { count } = await tx.document.updateMany({
        where: { id, userId },
        data: { isFavorite, updatedAt: new Date() },
      });
      if (count === 0) throw new NotFoundError('Document not found', 'DOCUMENT_NOT_FOUND');
      return tx.document.findFirstOrThrow({ where: { id, userId }, include: documentIncludeFull });
    });
  }

  async moveToFolder(id: string, userId: string, folderId: string | null): Promise<DocumentWithRelations> {
    return this.db.$transaction(async (tx) => {
      await assertUserActive(tx, userId);
      await this.assertNotTombstoned(tx, userId, id);
      const { count } = await tx.document.updateMany({
        where: { id, userId },
        data: { folderId, updatedAt: new Date() },
      });
      if (count === 0) throw new NotFoundError('Document not found', 'DOCUMENT_NOT_FOUND');
      return tx.document.findFirstOrThrow({ where: { id, userId }, include: documentIncludeFull });
    });
  }

  async setTrashStatus(
    id: string,
    userId: string,
    isTrashed: boolean,
    deletedAt?: string,
  ): Promise<DocumentWithRelations> {
    return this.db.$transaction(async (tx) => {
      await assertUserActive(tx, userId);
      await this.assertNotTombstoned(tx, userId, id);
      const nextDeletedAt = isTrashed
        ? (deletedAt ? new Date(deletedAt) : new Date())
        : null;
      const { count } = await tx.document.updateMany({
        where: { id, userId },
        data: { deletedAt: nextDeletedAt, updatedAt: new Date() },
      });
      if (count === 0) throw new NotFoundError('Document not found', 'DOCUMENT_NOT_FOUND');
      return tx.document.findFirstOrThrow({ where: { id, userId }, include: documentIncludeFull });
    });
  }

  async emptyTrash(
    userId: string,
    resolveObjectUrl: ResolveOwnedObjectUrl,
  ): Promise<{ deletedCount: number }> {
    return this.db.$transaction(async (tx) => {
      await assertUserActive(tx, userId);
      const trashedDocs = await tx.document.findMany({
        where: { userId, deletedAt: { not: null } },
        include: documentIncludeFull,
      });
      if (trashedDocs.length === 0) {
        return { deletedCount: 0 };
      }

      const ids = trashedDocs.map((doc) => doc.id);
      const exclusions = await this.collectOtherDocumentExclusions(
        tx,
        userId,
        ids,
        resolveObjectUrl,
      );
      for (const document of trashedDocs) {
        await tx.documentTombstone.upsert({
          where: { userId_documentId: { userId, documentId: document.id } },
          create: { userId, documentId: document.id },
          update: {},
        });
        const urls = this.collectDocumentHttpUrls(document);
        await this.enqueuePendingDeletionsForUrls(
          tx,
          document.id,
          userId,
          urls,
          resolveObjectUrl,
          exclusions,
        );
      }

      const deleted = await tx.document.deleteMany({
        where: { userId, id: { in: ids } },
      });
      return { deletedCount: deleted.count };
    });
  }

  async purgeExpiredTrashedDocuments(
    cutoffDate: Date,
    resolveObjectUrl: ResolveOwnedObjectUrl,
    limit = 50,
  ): Promise<number> {
    const candidates = await this.db.document.findMany({
      where: {
        deletedAt: { lte: cutoffDate },
      },
      select: { id: true, userId: true },
      orderBy: { deletedAt: 'asc' },
      take: limit,
    });

    let purgedCount = 0;
    for (const candidate of candidates) {
      const deleted = await this.db.$transaction(async (tx) => {
        const document = await tx.document.findFirst({
          where: {
            id: candidate.id,
            userId: candidate.userId,
            deletedAt: { lte: cutoffDate },
          },
          include: documentIncludeFull,
        });
        if (!document) return false;

        await tx.documentTombstone.upsert({
          where: {
            userId_documentId: { userId: document.userId, documentId: document.id },
          },
          create: { userId: document.userId, documentId: document.id },
          update: {},
        });

        const urls = this.collectDocumentHttpUrls(document);
        const exclusions = await this.collectOtherDocumentExclusions(
          tx,
          document.userId,
          [document.id],
          resolveObjectUrl,
        );
        await this.enqueuePendingDeletionsForUrls(
          tx,
          document.id,
          document.userId,
          urls,
          resolveObjectUrl,
          exclusions,
        );

        const result = await tx.document.deleteMany({
          where: { id: document.id, userId: document.userId },
        });
        return result.count === 1;
      });
      if (deleted) purgedCount += 1;
    }

    return purgedCount;
  }
}
