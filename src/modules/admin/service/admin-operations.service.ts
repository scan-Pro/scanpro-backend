import crypto from 'node:crypto';
import type { AccountDeletionStatus, DeletionStatus } from '@prisma/client';
import { ConflictError, NotFoundError } from '../../../common/errors/app-error.js';
import { prisma } from '../../../config/database.js';
import { env } from '../../../config/env.js';
import { UploadsService } from '../../uploads/service/uploads.service.js';
import type {
  AdminAccountDeletionJobDto,
  AdminAccountDeletionStatusDto,
  AdminActor,
  AdminS3DeletionJobDto,
  AdminS3DeletionStatusDto,
  OrphanCleanupResultDto,
} from '../dto/admin.dto.js';
import { AdminAuditService } from './admin-audit.service.js';

const ORPHAN_GRACE_MS = 24 * 60 * 60 * 1000;
const BYTES_PER_MB = 1024 * 1024;
const ALLOWED_FOLDERS = new Set(['documents', 'pages', 'thumbnails', 'pdfs']);

function mapAccountDeletionStatus(status: AccountDeletionStatus): AdminAccountDeletionStatusDto {
  if (status === 'PROCESSING') return 'PURGING';
  if (status === 'FAILED' || status === 'DEAD_LETTER') return 'FAILED';
  return 'PENDING_DELETION';
}

function mapS3DeletionStatus(status: DeletionStatus): AdminS3DeletionStatusDto {
  if (status === 'PROCESSING') return 'RETRYING';
  if (status === 'FAILED' || status === 'DEAD_LETTER') return 'FAILED';
  return 'QUEUED';
}

export function redactStorageKey(
  objectKey: string | null,
  fileUrl: string,
  fallbackId: string,
): string {
  const hash = crypto
    .createHash('sha256')
    .update(objectKey || fileUrl || fallbackId)
    .digest('hex')
    .slice(0, 12);
  if (objectKey) {
    const parts = objectKey.split('/');
    if (parts.length === 3 && ALLOWED_FOLDERS.has(parts[0]) && parts[1]) {
      const extMatch = /\.([a-zA-Z0-9]+)$/.exec(parts[2]);
      const ext = extMatch ? `.${extMatch[1].toLowerCase()}` : '';
      return `${parts[0]}/${parts[1]}/enc_${hash}${ext}`;
    }
  }
  return `legacy/unresolved/enc_${hash}`;
}

function extractCanonicalKeyFromUrl(fileUrl: string | null | undefined, bucket: string): string | null {
  if (!fileUrl) return null;
  try {
    const parsed = new URL(fileUrl);
    const bucketPrefix = `/${bucket}/`;
    const idx = parsed.pathname.indexOf(bucketPrefix);
    if (idx < 0) return null;
    const key = decodeURIComponent(parsed.pathname.slice(idx + bucketPrefix.length));
    return isCanonicalKey(key) ? key : null;
  } catch {
    return null;
  }
}

function isCanonicalKey(key: string): boolean {
  const parts = key.split('/');
  return (
    parts.length === 3 &&
    ALLOWED_FOLDERS.has(parts[0]) &&
    Boolean(parts[1]) &&
    Boolean(parts[2]) &&
    parts.every((p) => p !== '.' && p !== '..')
  );
}

export class AdminOperationsService {
  constructor(
    private readonly db: typeof prisma = prisma,
    private readonly auditService: AdminAuditService = new AdminAuditService(),
    private readonly uploadsService: UploadsService = new UploadsService(),
  ) {}

  async listAccountDeletions(): Promise<AdminAccountDeletionJobDto[]> {
    const jobs = await this.db.accountDeletionJob.findMany({
      where: { status: { not: 'COMPLETED' } },
      orderBy: { createdAt: 'desc' },
      take: 250,
    });
    if (jobs.length === 0) return [];

    const userIds = Array.from(new Set(jobs.map((j) => j.userId)));
    const [users, pendingGroups] = await Promise.all([
      this.db.user.findMany({
        where: { id: { in: userIds } },
        select: { id: true, email: true },
      }),
      this.db.pendingDeletion.groupBy({
        by: ['userId'],
        where: { userId: { in: userIds }, status: { not: 'COMPLETED' } },
        _count: { _all: true },
      }),
    ]);

    const emailByUserId = new Map(users.map((u) => [u.id, u.email]));
    const pendingCountByUserId = new Map(
      pendingGroups.map((g) => [g.userId, g._count._all]),
    );

    return jobs.map((job) => ({
      id: job.id,
      userId: job.userId,
      userEmail: emailByUserId.get(job.userId) ?? 'purged-user@archived',
      status: mapAccountDeletionStatus(job.status),
      requestedAt: job.createdAt.toISOString(),
      scheduledPurgeAt: (job.leaseExpiresAt ?? job.createdAt).toISOString(),
      retryCount: job.attempts,
      failureReason: job.lastError,
      pendingObjectsCount: pendingCountByUserId.get(job.userId) ?? 0,
    }));
  }

  async retryAccountDeletion(
    jobId: string,
    actor: AdminActor,
  ): Promise<{ status: 'PURGING' }> {
    return this.db.$transaction(async (tx) => {
      const job = await tx.accountDeletionJob.findUnique({ where: { id: jobId } });
      if (!job) {
        throw new NotFoundError('Account deletion job not found', 'ACCOUNT_DELETION_JOB_NOT_FOUND');
      }
      if (job.status === 'COMPLETED' || job.status === 'PROCESSING') {
        throw new ConflictError(
          'Account deletion job is already completed or currently purging',
          'ACCOUNT_DELETION_JOB_NOT_REQUEUEABLE',
        );
      }

      const now = new Date();
      await tx.accountDeletionJob.update({
        where: { id: jobId },
        data: {
          status: 'PENDING',
          attempts: 0,
          claimToken: null,
          leaseExpiresAt: null,
          lastError: null,
        },
      });

      // Unblock any failed/dead-letter object deletions owned by the same user.
      await tx.pendingDeletion.updateMany({
        where: {
          userId: job.userId,
          bucket: { not: null },
          objectKey: { not: null },
          status: { in: ['FAILED', 'DEAD_LETTER'] },
        },
        data: {
          status: 'PENDING',
          attempts: 0,
          availableAt: now,
          claimToken: null,
          leaseExpiresAt: null,
          lastError: null,
        },
      });

      await this.auditService.record(
        {
          actor,
          action: 'RETRY_DELETION',
          targetId: job.id,
          targetType: 'ACCOUNT_PURGE',
          reason: `Manual retry triggered for account deletion job (${job.userId}).`,
          before: {
            status: mapAccountDeletionStatus(job.status),
            retryCount: job.attempts,
            failureReason: job.lastError,
          },
          after: {
            status: 'PURGING',
            retryCount: job.attempts + 1,
            failureReason: null,
          },
        },
        tx,
      );

      return { status: 'PURGING' as const };
    });
  }

  async listS3Deletions(): Promise<AdminS3DeletionJobDto[]> {
    const rows = await this.db.pendingDeletion.findMany({
      where: { status: { not: 'COMPLETED' } },
      orderBy: { updatedAt: 'desc' },
      take: 500,
    });

    return rows.map((row) => ({
      id: row.id,
      s3Key: redactStorageKey(row.objectKey, row.fileUrl, row.id),
      userId: row.userId,
      sizeBytes: Number(row.sizeBytes),
      status: mapS3DeletionStatus(row.status),
      retryCount: row.attempts,
      lastError: row.lastError,
      updatedAt: row.updatedAt.toISOString(),
    }));
  }

  async retryS3Deletion(
    jobId: string,
    actor: AdminActor,
  ): Promise<{ status: 'RETRYING' }> {
    return this.db.$transaction(async (tx) => {
      const job = await tx.pendingDeletion.findUnique({ where: { id: jobId } });
      if (!job) {
        throw new NotFoundError('S3 deletion job not found', 'CLEANUP_JOB_NOT_FOUND');
      }
      if (job.status === 'COMPLETED' || job.status === 'PROCESSING') {
        throw new ConflictError(
          'Only queued, failed, or dead-letter jobs can be retried',
          'CLEANUP_JOB_NOT_REQUEUEABLE',
        );
      }

      let resolvedBucket = job.bucket?.trim() || null;
      let resolvedObjectKey = job.objectKey?.trim() || null;
      if ((!resolvedBucket || !resolvedObjectKey) && job.fileUrl && job.userId) {
        try {
          const target = this.uploadsService.resolveOwnedObjectUrl(job.fileUrl, job.userId);
          resolvedBucket = target.bucket;
          resolvedObjectKey = target.key;
        } catch {
          // Reject below with CLEANUP_TARGET_UNRESOLVED if fileUrl is not a valid canonical owned URL.
        }
      }
      if (!resolvedBucket || !resolvedObjectKey) {
        throw new ConflictError(
          'Cleanup target lacks an exact bucket/key; inventory it before requeueing',
          'CLEANUP_TARGET_UNRESOLVED',
        );
      }

      const now = new Date();
      await tx.pendingDeletion.update({
        where: { id: jobId },
        data: {
          bucket: resolvedBucket,
          objectKey: resolvedObjectKey,
          status: 'PENDING',
          attempts: 0,
          availableAt: now,
          claimToken: null,
          leaseExpiresAt: null,
          lastError: null,
        },
      });
      await tx.accountDeletionJob.updateMany({
        where: {
          userId: job.userId,
          status: { in: ['FAILED', 'DEAD_LETTER'] },
        },
        data: {
          status: 'PENDING',
          attempts: 0,
          claimToken: null,
          leaseExpiresAt: null,
          lastError: null,
        },
      });

      const redactedKey = redactStorageKey(resolvedObjectKey, job.fileUrl, job.id);
      await this.auditService.record(
        {
          actor,
          action: 'RETRY_DELETION',
          targetId: redactedKey,
          targetType: 'S3_OBJECT',
          reason: 'Manual retry triggered for encrypted S3 object deletion.',
          before: {
            status: mapS3DeletionStatus(job.status),
            retryCount: job.attempts,
            lastError: job.lastError,
          },
          after: {
            status: 'RETRYING',
            retryCount: job.attempts + 1,
            lastError: null,
          },
        },
        tx,
      );

      return { status: 'RETRYING' as const };
    });
  }

  async runOrphanCleanup(
    reason: string,
    actor: AdminActor,
  ): Promise<OrphanCleanupResultDto> {
    const bucket = env.AWS_S3_BUCKET;
    const now = new Date();
    const graceCutoffMs = now.getTime() - ORPHAN_GRACE_MS;

    const [bucketObjects, docs, pages, grants, existingPending] = await Promise.all([
      this.uploadsService.listBucketObjectsDetailed(),
      this.db.document.findMany({
        select: { pdfUrl: true, thumbnailUrl: true },
      }),
      this.db.documentPage.findMany({
        select: { imageUrl: true, thumbnailUrl: true },
      }),
      this.db.uploadGrant.findMany({
        where: { cleanupDone: false },
        select: { objectKey: true, fileUrl: true },
      }),
      this.db.pendingDeletion.findMany({
        where: { status: { not: 'COMPLETED' } },
        select: { objectKey: true, fileUrl: true },
      }),
    ]);

    const protectedKeys = new Set<string>();
    const addProtectedUrl = (url: string | null | undefined) => {
      const key = extractCanonicalKeyFromUrl(url, bucket);
      if (key) protectedKeys.add(key);
    };

    for (const doc of docs) {
      addProtectedUrl(doc.pdfUrl);
      addProtectedUrl(doc.thumbnailUrl);
    }
    for (const page of pages) {
      addProtectedUrl(page.imageUrl);
      addProtectedUrl(page.thumbnailUrl);
    }
    for (const grant of grants) {
      if (grant.objectKey && isCanonicalKey(grant.objectKey)) {
        protectedKeys.add(grant.objectKey);
      } else {
        addProtectedUrl(grant.fileUrl);
      }
    }
    for (const queued of existingPending) {
      if (queued.objectKey && isCanonicalKey(queued.objectKey)) {
        protectedKeys.add(queued.objectKey);
      } else {
        addProtectedUrl(queued.fileUrl);
      }
    }

    const orphans = bucketObjects.filter((obj) => {
      if (!isCanonicalKey(obj.key)) return false;
      if (protectedKeys.has(obj.key)) return false;
      if (!obj.lastModified || obj.lastModified.getTime() >= graceCutoffMs) return false;
      return true;
    });

    const reclaimedBytes = orphans.reduce((sum, obj) => sum + obj.sizeBytes, 0);
    const reclaimedMb = Number((reclaimedBytes / BYTES_PER_MB).toFixed(2));
    const sweepId = `s3_orphan_sweep_${now.toISOString().slice(0, 10).replace(/-/g, '')}`;

    await this.db.$transaction(async (tx) => {
      if (orphans.length > 0) {
        await tx.pendingDeletion.createMany({
          data: orphans.map((obj) => {
            const ownerId = obj.key.split('/')[1]!;
            return {
              bucket: obj.bucket,
              objectKey: obj.key,
              fileUrl: this.uploadsService.publicUrlForObjectKey(obj.key),
              userId: ownerId,
              sizeBytes: BigInt(obj.sizeBytes),
              status: 'PENDING',
              availableAt: now,
            };
          }),
        });
      }

      await this.auditService.record(
        {
          actor,
          action: 'ORPHAN_CLEANUP',
          targetId: sweepId,
          targetType: 'SYSTEM',
          reason,
          before: { orphanBlobsQueued: 0 },
          after: {
            orphanBlobsQueued: orphans.length,
            estimatedReclaimMb: reclaimedMb,
          },
        },
        tx,
      );
    });

    this.uploadsService.invalidateStorageCache();

    return {
      queuedOrphans: orphans.length,
      reclaimedMb,
    };
  }
}
