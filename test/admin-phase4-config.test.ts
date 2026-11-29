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
const { ValidationError } = await import('../src/common/errors/app-error.js');
const { saveRemoteConfigSchema } = await import(
  '../src/modules/admin/validation/admin.validation.js'
);
const { AdminAuditService } = await import(
  '../src/modules/admin/service/admin-audit.service.js'
);
const { AdminConfigService } = await import(
  '../src/modules/admin/service/admin-config.service.js'
);

const actor = {
  id: 'admin-1',
  name: 'Administrator',
  email: 'admin@docscaniro.com',
  role: 'SUPER_ADMIN' as const,
  ipAddress: '127.0.0.1',
};

const baseConfigPayload = {
  android: {
    minSupportedVersion: '1.4.0',
    latestVersion: '1.6.2',
    forceUpdate: false,
    playStoreUrl: 'https://play.google.com/store/apps/details?id=com.scanpro.app',
  },
  ios: {
    minSupportedVersion: '1.4.0',
    latestVersion: '1.6.2',
    forceUpdate: false,
    appStoreUrl: 'https://apps.apple.com/app/scanpro-scanner/id6449821045',
  },
  maintenance: {
    enabled: false,
    title: 'Scheduled Cloud Sync Maintenance',
    message: 'Encrypted cloud sync is temporarily paused.',
  },
  limits: {
    maxSingleFileSizeMb: 25,
    maxPagesPerDocument: 100,
    defaultFreeStorageQuotaMb: 500,
  },
};

async function runValidate(body: unknown): Promise<unknown> {
  const req = { body, params: {}, query: {} } as Request;
  let captured: unknown;
  await validate(saveRemoteConfigSchema)(req, {} as Response, ((err?: unknown) => {
    captured = err;
  }) as NextFunction);
  return captured;
}

test('saveRemoteConfigSchema enforces semver versions, store URLs, limits, and reason', async () => {
  assert.equal(
    await runValidate({ config: baseConfigPayload, reason: 'Raise PDF limit to 25 MB' }),
    undefined,
  );

  const badSemver = structuredClone(baseConfigPayload);
  badSemver.android.minSupportedVersion = 'v1.4';
  assert.ok((await runValidate({ config: badSemver, reason: 'Bad semver' })) instanceof ValidationError);

  const badUrl = structuredClone(baseConfigPayload);
  badUrl.ios.appStoreUrl = 'javascript:alert(1)';
  assert.ok((await runValidate({ config: badUrl, reason: 'Bad url' })) instanceof ValidationError);

  const badLimit = structuredClone(baseConfigPayload);
  badLimit.limits.maxPagesPerDocument = 0;
  assert.ok((await runValidate({ config: badLimit, reason: 'Zero pages' })) instanceof ValidationError);

  assert.ok((await runValidate({ config: baseConfigPayload, reason: 'x' })) instanceof ValidationError);
});

test('AdminConfigService seeds, reads public/admin config, and records CONFIG_UPDATE audit diff', async () => {
  const now = new Date('2026-11-29T12:00:00.000Z');
  let row = {
    id: 'default',
    androidMinVersion: '1.4.0',
    androidLatestVersion: '1.6.2',
    androidForceUpdate: false,
    playStoreUrl: baseConfigPayload.android.playStoreUrl,
    iosMinVersion: '1.4.0',
    iosLatestVersion: '1.6.2',
    iosForceUpdate: false,
    appStoreUrl: baseConfigPayload.ios.appStoreUrl,
    maintenanceEnabled: false,
    maintenanceTitle: baseConfigPayload.maintenance.title,
    maintenanceMessage: baseConfigPayload.maintenance.message,
    maxSingleFileSizeMb: 25,
    maxPagesPerDocument: 100,
    defaultFreeStorageQuotaMb: 500,
    updatedBy: 'system',
    updatedAt: now,
  };
  const audits: any[] = [];

  const mockDb = {
    $transaction: async <T>(fn: (tx: any) => Promise<T>): Promise<T> => fn(mockDb),
    remoteAppConfig: {
      upsert: async () => row,
      update: async ({ data }: { data: Partial<typeof row> }) => {
        row = { ...row, ...data, updatedAt: new Date('2026-11-29T12:05:00.000Z') };
        return row;
      },
    },
    adminAuditLog: {
      create: async ({ data }: { data: any }) => {
        const entry = { id: 'aud-cfg-1', createdAt: now, ...data };
        audits.push(entry);
        return entry;
      },
    },
  };

  const service = new AdminConfigService(mockDb as any, new AdminAuditService(mockDb as any));

  const initial = await service.getConfig();
  assert.equal(initial.android.minSupportedVersion, '1.4.0');
  assert.equal(initial.updatedBy, 'system');

  const publicCfg = await service.getPublicConfig();
  assert.equal('updatedBy' in publicCfg, false);
  assert.equal(publicCfg.limits.defaultFreeStorageQuotaMb, 500);

  const nextInput = structuredClone(baseConfigPayload);
  nextInput.maintenance.enabled = true;
  nextInput.limits.maxSingleFileSizeMb = 50;

  const saved = await service.saveConfig(
    nextInput,
    'Enable maintenance banner and increase file limit',
    actor,
  );
  assert.equal(saved.maintenance.enabled, true);
  assert.equal(saved.limits.maxSingleFileSizeMb, 50);
  assert.equal(saved.updatedBy, actor.email);
  assert.equal(audits.length, 1);
  assert.equal(audits[0].action, 'CONFIG_UPDATE');
  assert.equal(audits[0].targetId, 'cfg_mobile_policy');
  assert.equal(audits[0].beforeJson.maintenance.enabled, false);
  assert.equal(audits[0].afterJson.maintenance.enabled, true);
});

test('Admin config HTTP routes require admin session while preserving public contract', async () => {
  const app = createApp();
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

  try {
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const baseUrl = `http://127.0.0.1:${address.port}/api/v1/admin`;

    const getRes = await fetch(`${baseUrl}/config`);
    assert.equal(getRes.status, 401);
    const getJson = (await getRes.json()) as { error?: { code?: string } };
    assert.equal(getJson.error?.code, 'ADMIN_SESSION_REQUIRED');

    const putRes = await fetch(`${baseUrl}/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ config: baseConfigPayload, reason: 'Unauthenticated check' }),
    });
    assert.equal(putRes.status, 401);
    const putJson = (await putRes.json()) as { error?: { code?: string } };
    assert.equal(putJson.error?.code, 'ADMIN_SESSION_REQUIRED');
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );
  }
});
