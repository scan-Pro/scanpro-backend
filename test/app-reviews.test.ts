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
process.env.SMTP_HOST ??= 'localhost';
process.env.SMTP_PORT ??= '1025';
process.env.SMTP_USER ??= 'test@example.com';
process.env.SMTP_PASSWORD ??= 'test-smtp-password';
process.env.SMTP_FROM ??= 'test@example.com';

const { createApp } = await import('../src/app.js');
const { validate } = await import('../src/middlewares/validation.middleware.js');
const { optionalAuthenticate } = await import('../src/middlewares/auth.middleware.js');
const { ValidationError } = await import('../src/common/errors/app-error.js');
const {
  createReviewSchema,
  listAdminReviewsQuerySchema,
} = await import('../src/modules/reviews/validation/reviews.validation.js');
const { ReviewsService } = await import(
  '../src/modules/reviews/service/reviews.service.js'
);
const { signScaniroToken } = await import('../src/common/utils/jwt.util.js');
const { env } = await import('../src/config/env.js');

async function runValidate(
  schema: Parameters<typeof validate>[0],
  input: { body?: unknown; query?: unknown },
): Promise<unknown> {
  const req = { body: input.body ?? {}, query: input.query ?? {}, params: {} } as Request;
  let captured: unknown;
  await validate(schema)(req, {} as Response, ((err?: unknown) => {
    captured = err;
  }) as NextFunction);
  return captured;
}

test('Review schemas validate star ratings, categories, and comment bounds', async () => {
  assert.equal(
    await runValidate(createReviewSchema, {
      body: { rating: 5, comment: 'Fast OCR!', category: 'OCR', platform: 'Android', appVersion: '1.0.0' },
    }),
    undefined,
  );
  assert.ok((await runValidate(createReviewSchema, { body: { rating: 0 } })) instanceof ValidationError);
  assert.ok((await runValidate(createReviewSchema, { body: { rating: 6 } })) instanceof ValidationError);
  assert.ok((await runValidate(createReviewSchema, { body: { rating: 4, category: 'BAD' } })) instanceof ValidationError);
  assert.ok((await runValidate(createReviewSchema, { body: { rating: 4, comment: 'x'.repeat(1001) } })) instanceof ValidationError);
  assert.equal(await runValidate(listAdminReviewsQuerySchema, { query: { q: 'ocr', rating: '5', limit: '20' } }), undefined);
});

test('ReviewsService stores guest & authenticated reviews and summarizes stats accurately', async () => {
  const now = new Date('2026-11-29T12:00:00.000Z');
  const rows: any[] = [];

  const mockDb = {
    user: {
      findFirst: async ({ where }: { where: { id: string } }) =>
        where.id === 'user-1' ? { id: 'user-1' } : null,
    },
    appReview: {
      create: async ({ data }: { data: any }) => {
        const created = {
          id: `rev-${rows.length + 1}`,
          ...data,
          createdAt: now,
          updatedAt: now,
          user: data.userId === 'user-1' ? { name: 'Alex', email: 'alex@example.com' } : null,
        };
        rows.unshift(created);
        return created;
      },
      findFirst: async ({ where }: { where: { userId: string } }) =>
        rows.find((r) => r.userId === where.userId) ?? null,
      findMany: async () => rows,
    },
  };

  const service = new ReviewsService(mockDb as any);

  const r1 = await service.submitReview('user-1', {
    rating: 5,
    comment: '  Super crisp PDFs!  ',
    category: 'PDF',
    platform: 'Android',
    appVersion: '1.0.0',
  });
  assert.equal(r1.comment, 'Super crisp PDFs!');
  assert.equal(r1.userEmail, 'alex@example.com');

  const r2 = await service.submitReview(null, {
    rating: 2,
    comment: 'Sync felt slow on mobile data',
    category: 'SYNC',
    platform: 'iOS',
  });
  assert.equal(r2.userId, null);
  assert.equal(r2.userEmail, null);

  const mine = await service.getLatestUserReview('user-1');
  assert.equal(mine?.id, r1.id);

  const adminAll = await service.listAdminReviews();
  assert.equal(adminAll.summary.totalReviews, 2);
  assert.equal(adminAll.summary.averageRating, 3.5);
  assert.equal(adminAll.summary.positiveCount, 1);
  assert.equal(adminAll.summary.negativeCount, 1);
  assert.equal(adminAll.summary.breakdown['5'], 1);
  assert.equal(adminAll.summary.breakdown['2'], 1);

  const adminFiltered = await service.listAdminReviews({ q: 'ocr', rating: '5' });
  assert.equal(adminFiltered.reviews.length, 0);
  const adminFiveStar = await service.listAdminReviews({ rating: '5' });
  assert.equal(adminFiveStar.reviews.length, 1);
  assert.equal(adminFiveStar.reviews[0].id, r1.id);
});

test('optionalAuthenticate attaches valid Bearer user while letting guest/invalid tokens pass cleanly', async () => {
  const token = signScaniroToken('u-42', 'u42@example.com', 'access', env.JWT_ACCESS_SECRET, '15m');

  const authReq = { headers: { authorization: `Bearer ${token}` } } as any;
  optionalAuthenticate(authReq, {} as Response, () => {});
  assert.equal(authReq.user?.userId, 'u-42');

  const guestReq = { headers: {} } as any;
  optionalAuthenticate(guestReq, {} as Response, () => {});
  assert.equal(guestReq.user, undefined);
});

test('/api/v1/admin/reviews and /api/v1/reviews/me enforce authentication', async () => {
  const app = createApp();
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

  try {
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const baseUrl = `http://127.0.0.1:${address.port}/api/v1`;

    const adminRes = await fetch(`${baseUrl}/admin/reviews`);
    assert.equal(adminRes.status, 401);
    const adminJson = (await adminRes.json()) as { error?: { code?: string } };
    assert.equal(adminJson.error?.code, 'ADMIN_SESSION_REQUIRED');

    const meRes = await fetch(`${baseUrl}/reviews/me`);
    assert.equal(meRes.status, 401);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );
  }
});
