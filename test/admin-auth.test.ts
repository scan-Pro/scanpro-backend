import assert from 'node:assert/strict';
import { test } from 'node:test';
import bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';

process.env.NODE_ENV ??= 'test';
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

const { env } = await import('../src/config/env.js');
const { UnauthorizedError } = await import('../src/common/errors/app-error.js');
const {
  AdminAuthService,
  ADMIN_SESSION_AUDIENCE,
} = await import('../src/modules/admin/service/admin-auth.service.js');

test('admin login issues a separate admin session token', async () => {
  const passwordHash = await bcrypt.hash(env.ADMIN_PASSWORD, 4);
  const account = {
    id: 'admin-account-id',
    email: env.ADMIN_EMAIL.toLowerCase(),
    passwordHash,
    isActive: true,
  };
  const service = new AdminAuthService(async (email) =>
    email === account.email ? account : null,
  );
  const session = await service.login(account.email, env.ADMIN_PASSWORD);
  const claims = jwt.verify(session.token, env.JWT_ACCESS_SECRET, {
    algorithms: ['HS256'],
    audience: ADMIN_SESSION_AUDIENCE,
    issuer: env.JWT_ISSUER,
  });

  assert.equal(session.email, account.email);
  assert.equal(typeof claims, 'object');
  if (typeof claims !== 'string') {
    assert.equal(claims.role, 'ADMIN');
    assert.equal(claims.email, account.email);
    assert.equal(claims.sub, account.id);
  }
});

test('admin login rejects invalid email and password', async () => {
  const passwordHash = await bcrypt.hash(env.ADMIN_PASSWORD, 4);
  const account = {
    id: 'admin-account-id',
    email: env.ADMIN_EMAIL.toLowerCase(),
    passwordHash,
    isActive: true,
  };
  const service = new AdminAuthService(async (email) =>
    email === account.email ? account : null,
  );

  await assert.rejects(
    service.login('other@example.com', env.ADMIN_PASSWORD),
    (error: unknown) =>
      error instanceof UnauthorizedError &&
      error.code === 'INVALID_CREDENTIALS',
  );
  await assert.rejects(
    service.login(account.email, `${env.ADMIN_PASSWORD}wrong`),
    (error: unknown) =>
      error instanceof UnauthorizedError &&
      error.code === 'INVALID_CREDENTIALS',
  );
});

test('admin login rejects disabled accounts', async () => {
  const passwordHash = await bcrypt.hash(env.ADMIN_PASSWORD, 4);
  const service = new AdminAuthService(async () => ({
    id: 'admin-account-id',
    email: env.ADMIN_EMAIL.toLowerCase(),
    passwordHash,
    isActive: false,
  }));

  await assert.rejects(
    service.login(env.ADMIN_EMAIL, env.ADMIN_PASSWORD),
    (error: unknown) =>
      error instanceof UnauthorizedError &&
      error.code === 'INVALID_CREDENTIALS',
  );
});
