import assert from 'node:assert/strict';
import { test } from 'node:test';
import bcrypt from 'bcrypt';
import type { NextFunction, Request, Response } from 'express';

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

const { validate } = await import('../src/middlewares/validation.middleware.js');
const { BadRequestError, NotFoundError, UnauthorizedError, ValidationError } = await import(
  '../src/common/errors/app-error.js'
);
const {
  updateProfileSchema,
  changePasswordSchema,
} = await import('../src/modules/users/validation/users.validation.js');
const { UsersService } = await import('../src/modules/users/service/users.service.js');
const { UsersController } = await import('../src/modules/users/controller/users.controller.js');

async function runValidateMiddleware(
  schema: Parameters<typeof validate>[0],
  body: unknown,
): Promise<{ req: Request; error: unknown }> {
  const req = { body, query: {}, params: {} } as Request;
  let capturedError: unknown;
  const next: NextFunction = (err?: unknown) => {
    capturedError = err;
  };
  await validate(schema)(req, {} as Response, next);
  return { req, error: capturedError };
}

test('updateProfileSchema trims valid names and rejects blank, short, missing, or oversized names', async () => {
  const ok = await runValidateMiddleware(updateProfileSchema, { name: '  Alex Mercer  ' });
  assert.equal(ok.error, undefined);
  assert.equal(ok.req.body.name, 'Alex Mercer');

  for (const invalidBody of [
    {},
    { name: '' },
    { name: '   ' },
    { name: ' A ' },
    { name: 'x'.repeat(101) },
  ]) {
    const res = await runValidateMiddleware(updateProfileSchema, invalidBody);
    assert.ok(
      res.error instanceof ValidationError,
      `Expected ValidationError for ${JSON.stringify(invalidBody)}`,
    );
  }
});

test('changePasswordSchema enforces lengths and prevents reusing current password', async () => {
  const ok = await runValidateMiddleware(changePasswordSchema, {
    currentPassword: 'OldPassword123!',
    newPassword: 'NewPassword456!',
  });
  assert.equal(ok.error, undefined);

  for (const invalidBody of [
    {},
    { currentPassword: '', newPassword: 'NewPassword456!' },
    { currentPassword: 'OldPassword123!', newPassword: 'short' },
    { currentPassword: 'OldPassword123!', newPassword: 'OldPassword123!' },
    { currentPassword: 'OldPassword123!', newPassword: 'x'.repeat(129) },
  ]) {
    const res = await runValidateMiddleware(changePasswordSchema, invalidBody);
    assert.ok(
      res.error instanceof ValidationError,
      `Expected ValidationError for ${JSON.stringify(invalidBody)}`,
    );
  }
});

test('UsersService.updateProfile trims name and persists via active user repository', async () => {
  let savedPayload: { name?: string; passwordHash?: string } | null = null;
  const now = new Date('2026-11-29T00:00:00.000Z');
  const service = new UsersService(
    {
      updateProfileIfActive: async (userId: string, data: { name?: string; passwordHash?: string }) => {
        assert.equal(userId, 'user-1');
        savedPayload = data;
        return {
          id: 'user-1',
          name: data.name ?? 'Old Name',
          email: 'alex@example.com',
          passwordHash: 'hashed',
          isVerified: true,
          lifecycleStatus: 'ACTIVE',
          createdAt: now,
          updatedAt: now,
        };
      },
    } as any,
    {} as any,
    {} as any,
  );

  const profile = await service.updateProfile('user-1', { name: '  Alex M.  ' });
  assert.deepEqual(savedPayload, { name: 'Alex M.' });
  assert.equal(profile.name, 'Alex M.');
  assert.equal(profile.email, 'alex@example.com');

  await assert.rejects(
    () => service.updateProfile('user-1', { name: ' A ' }),
    (err: unknown) => err instanceof BadRequestError && err.code === 'INVALID_PROFILE_NAME',
  );
});

test('UsersService.changePassword verifies current password, rejects same password, hashes new password, and revokes refresh tokens', async () => {
  const existingHash = await bcrypt.hash('CurrentPass1!', 4);
  let storedHash = existingHash;
  let revokedForUserId: string | null = null;

  const service = new UsersService(
    {
      findActiveById: async (id: string) =>
        id === 'missing'
          ? null
          : {
              id,
              name: 'Alex',
              email: 'alex@example.com',
              passwordHash: existingHash,
              lifecycleStatus: 'ACTIVE',
            },
      updateProfileIfActive: async (_id: string, data: { passwordHash?: string }) => {
        if (data.passwordHash) storedHash = data.passwordHash;
        return {
          id: 'user-1',
          name: 'Alex',
          email: 'alex@example.com',
          passwordHash: storedHash,
        };
      },
    } as any,
    {
      deleteAllUserRefreshTokens: async (userId: string) => {
        revokedForUserId = userId;
      },
    } as any,
    {} as any,
  );

  await assert.rejects(
    () =>
      service.changePassword('missing', {
        currentPassword: 'CurrentPass1!',
        newPassword: 'BrandNewPass2!',
      }),
    (err: unknown) => err instanceof NotFoundError && err.code === 'USER_NOT_ACTIVE',
  );

  await assert.rejects(
    () =>
      service.changePassword('user-1', {
        currentPassword: 'WrongPassword!',
        newPassword: 'BrandNewPass2!',
      }),
    (err: unknown) => err instanceof UnauthorizedError && err.code === 'INVALID_CURRENT_PASSWORD',
  );

  await assert.rejects(
    () =>
      service.changePassword('user-1', {
        currentPassword: 'CurrentPass1!',
        newPassword: 'CurrentPass1!',
      }),
    (err: unknown) => err instanceof BadRequestError && err.code === 'SAME_PASSWORD',
  );

  await service.changePassword('user-1', {
    currentPassword: 'CurrentPass1!',
    newPassword: 'BrandNewPass2!',
  });

  assert.equal(revokedForUserId, 'user-1');
  assert.notEqual(storedHash, existingHash);
  assert.equal(await bcrypt.compare('BrandNewPass2!', storedHash), true);
});

test('UsersController returns standard 200 ApiResponse envelopes for updateProfile and changePassword', async () => {
  const responses: Array<{ status: number; body: unknown }> = [];
  const res = {
    status(code: number) {
      return {
        json(payload: unknown) {
          responses.push({ status: code, body: payload });
          return this;
        },
      };
    },
  } as unknown as Response;

  const controller = new UsersController({
    updateProfile: async (userId: string, dto: { name: string }) => ({
      id: userId,
      name: dto.name,
      email: 'alex@example.com',
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
      updatedAt: new Date('2026-01-02T00:00:00.000Z'),
    }),
    changePassword: async () => undefined,
  } as any);

  await controller.updateProfile(
    { user: { userId: 'u-1', email: 'alex@example.com' }, body: { name: 'Alex Updated' } } as any,
    res,
    (() => undefined) as NextFunction,
  );
  await controller.changePassword(
    {
      user: { userId: 'u-1', email: 'alex@example.com' },
      body: { currentPassword: 'OldPassword1!', newPassword: 'NewPassword2!' },
    } as any,
    res,
    (() => undefined) as NextFunction,
  );

  assert.equal(responses.length, 2);
  assert.equal(responses[0].status, 200);
  assert.equal((responses[0].body as any).success, true);
  assert.equal((responses[0].body as any).data.name, 'Alex Updated');
  assert.equal(responses[1].status, 200);
  assert.equal((responses[1].body as any).success, true);
  assert.equal((responses[1].body as any).message, 'Password changed successfully');
});
