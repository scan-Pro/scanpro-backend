import assert from 'node:assert/strict';
import { test } from 'node:test';
import bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';
import { env } from '../src/config/env.js';
import { UnauthorizedError } from '../src/common/errors/app-error.js';
import {
  AdminAuthService,
  ADMIN_SESSION_AUDIENCE,
} from '../src/modules/admin/service/admin-auth.service.js';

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
