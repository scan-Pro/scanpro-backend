import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { test } from 'node:test';
import jwt from 'jsonwebtoken';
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
process.env.FIREBASE_PROJECT_ID ??= 'docscano-app-2026';

const { AuthProvider, EmailOtpPurpose } = await import('@prisma/client');
const { validate } = await import('../src/middlewares/validation.middleware.js');
const { googleLoginSchema } = await import('../src/modules/auth/validation/auth.validation.js');
const {
  FirebaseTokenVerifierService,
  parseCacheControlMaxAge,
} = await import('../src/modules/auth/service/firebase-token-verifier.service.js');
const { AuthService } = await import('../src/modules/auth/service/auth.service.js');
const { UsersService } = await import('../src/modules/users/service/users.service.js');
const {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  UnauthorizedError,
  ValidationError,
} = await import('../src/common/errors/app-error.js');

const { privateKey: rsaPrivateKey, publicKey: rsaPublicKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

interface MockUser {
  id: string;
  name: string;
  email: string;
  passwordHash: string | null;
  googleId: string | null;
  authProvider: (typeof AuthProvider)[keyof typeof AuthProvider];
  createdAt: Date;
  emailVerified: boolean;
  lifecycleStatus: 'ACTIVE' | 'DELETING';
  isSuspended: boolean;
  tokenVersion: number;
}

class InMemoryGoogleAuthRepo {
  readonly users = new Map<string, MockUser>();
  readonly refreshTokens: Array<{ userId: string; tokenHash: string; expiresAt: Date }> = [];
  private seq = 1;

  seedUser(partial: Partial<MockUser> & Pick<MockUser, 'email' | 'name'>): MockUser {
    const user: MockUser = {
      id: partial.id ?? `user-${this.seq++}`,
      name: partial.name,
      email: partial.email.toLowerCase(),
      passwordHash: partial.passwordHash === undefined ? null : partial.passwordHash,
      googleId: partial.googleId ?? null,
      authProvider: partial.authProvider ?? AuthProvider.EMAIL,
      createdAt: partial.createdAt ?? new Date('2026-12-05T00:00:00.000Z'),
      emailVerified: partial.emailVerified ?? true,
      lifecycleStatus: partial.lifecycleStatus ?? 'ACTIVE',
      isSuspended: partial.isSuspended ?? false,
      tokenVersion: partial.tokenVersion ?? 0,
    };
    this.users.set(user.id, user);
    return user;
  }

  async findUserByEmail(email: string): Promise<MockUser | null> {
    const normalized = email.toLowerCase();
    for (const user of this.users.values()) {
      if (user.email === normalized) return user;
    }
    return null;
  }

  async findUserByGoogleId(googleId: string): Promise<MockUser | null> {
    for (const user of this.users.values()) {
      if (user.googleId === googleId) return user;
    }
    return null;
  }

  async createUser(data: {
    name: string;
    email: string;
    passwordHash: string;
    emailVerified?: boolean;
  }): Promise<MockUser> {
    return this.seedUser({
      name: data.name,
      email: data.email,
      passwordHash: data.passwordHash,
      emailVerified: data.emailVerified ?? true,
    });
  }

  async createGoogleUser(data: {
    name: string;
    email: string;
    googleId: string;
  }): Promise<MockUser> {
    return this.seedUser({
      name: data.name,
      email: data.email,
      googleId: data.googleId,
      passwordHash: null,
      authProvider: AuthProvider.GOOGLE,
      emailVerified: true,
    });
  }

  async linkGoogleAccount(
    userId: string,
    data: {
      googleId: string;
      name: string;
      replaceUnverifiedAccount?: boolean;
    },
  ): Promise<MockUser> {
    const user = this.users.get(userId);
    assert.ok(user, 'Expected user to exist when linking Google account');
    user.googleId = data.googleId;
    user.emailVerified = true;
    if (data.replaceUnverifiedAccount) {
      user.name = data.name;
      user.passwordHash = null;
      user.authProvider = AuthProvider.GOOGLE;
      user.tokenVersion += 1;
    }
    return user;
  }

  async saveOtp(_e: string, _p: typeof EmailOtpPurpose[keyof typeof EmailOtpPurpose], _c: string, _x: Date) {}
  async verifyOtp() { return false; }
  async completePasswordReset() { return false; }
  async saveRefreshToken(userId: string, tokenHash: string, expiresAt: Date) {
    const rec = { userId, tokenHash, expiresAt };
    this.refreshTokens.push(rec);
    return rec;
  }
  async findRefreshToken() { return null; }
  async findLegacyRefreshToken() { return null; }
  async deleteRefreshToken() {}
  async deleteExpiredRefreshToken() {}
  async rotateRefreshToken() {}
  async deleteAllUserRefreshTokens() {}
}

test('googleLoginSchema validates idToken presence and trims whitespace', async () => {
  const validReq = { body: { idToken: '  firebase-token-123  ' }, query: {}, params: {} } as Request;
  let captured: unknown;
  await validate(googleLoginSchema)(validReq, {} as Response, ((err?: unknown) => {
    captured = err;
  }) as NextFunction);
  assert.equal(captured, undefined);
  assert.equal(validReq.body.idToken, 'firebase-token-123');

  for (const invalidBody of [{}, { idToken: '' }, { idToken: '   ' }]) {
    const req = { body: invalidBody, query: {}, params: {} } as Request;
    let err: unknown;
    await validate(googleLoginSchema)(req, {} as Response, ((e?: unknown) => {
      err = e;
    }) as NextFunction);
    assert.ok(err instanceof ValidationError);
  }
});

test('parseCacheControlMaxAge parses max-age directives safely', () => {
  assert.equal(parseCacheControlMaxAge('public, max-age=18234, must-revalidate'), 18234);
  assert.equal(parseCacheControlMaxAge(null), 300);
  assert.equal(parseCacheControlMaxAge('no-cache'), 300);
});

test('FirebaseTokenVerifierService verifies RS256 tokens, caches certs, and rejects invalid claims', async () => {
  const fixedNow = new Date('2026-12-05T12:00:00.000Z');
  const nowSec = Math.floor(fixedNow.getTime() / 1000);
  let certFetchCount = 0;

  const verifier = new FirebaseTokenVerifierService({
    projectId: 'docscano-app-2026',
    clock: () => fixedNow,
    certFetcher: async () => {
      certFetchCount += 1;
      return {
        certs: { 'kid-1': rsaPublicKey },
        maxAgeSeconds: 600,
      };
    },
  });

  const signToken = (
    payloadOverrides: Record<string, unknown> = {},
    headerOverrides: Record<string, unknown> = {},
  ) =>
    jwt.sign(
      {
        iss: 'https://securetoken.google.com/docscano-app-2026',
        aud: 'docscano-app-2026',
        sub: 'firebase-uid-1',
        auth_time: nowSec - 30,
        iat: nowSec - 30,
        exp: nowSec + 3600,
        email: 'Alice@Example.com',
        email_verified: true,
        name: 'Alice Wonder',
        firebase: {
          sign_in_provider: 'google.com',
          identities: { 'google.com': ['google-sub-999'] },
        },
        ...payloadOverrides,
      },
      rsaPrivateKey,
      {
        algorithm: 'RS256',
        keyid: 'kid-1',
        ...headerOverrides,
      },
    );

  const identity1 = await verifier.verifyGoogleIdToken(signToken());
  assert.deepEqual(identity1, {
    googleId: 'google-sub-999',
    firebaseUid: 'firebase-uid-1',
    email: 'alice@example.com',
    name: 'Alice Wonder',
    emailVerified: true,
  });

  // Uses cached cert on second call
  const identity2 = await verifier.verifyGoogleIdToken(signToken({ name: '' }));
  assert.equal(certFetchCount, 1);
  assert.equal(identity2.name, 'alice');

  // Unverified email rejected
  await assert.rejects(
    () => verifier.verifyGoogleIdToken(signToken({ email_verified: false })),
    (err: unknown) => err instanceof UnauthorizedError && err.code === 'GOOGLE_EMAIL_UNVERIFIED',
  );

  // Wrong audience rejected
  await assert.rejects(
    () => verifier.verifyGoogleIdToken(signToken({ aud: 'other-project' })),
    (err: unknown) => err instanceof UnauthorizedError,
  );

  // Non-google provider rejected
  await assert.rejects(
    () =>
      verifier.verifyGoogleIdToken(
        signToken({ firebase: { sign_in_provider: 'password' } }),
      ),
    (err: unknown) => err instanceof UnauthorizedError,
  );

  // Unknown kid triggers refresh once then rejects
  await assert.rejects(
    () => verifier.verifyGoogleIdToken(signToken({}, { keyid: 'unknown-kid' })),
    (err: unknown) => err instanceof UnauthorizedError,
  );
  assert.equal(certFetchCount, 2);
});

test('AuthService.loginWithGoogle handles creation, existing login, safe email linking, and account guards', async () => {
  const repo = new InMemoryGoogleAuthRepo();
  let mockIdentity = {
    googleId: 'google-101',
    firebaseUid: 'fb-101',
    email: 'newuser@example.com',
    name: 'New Google User',
    emailVerified: true,
  };
  const service = new AuthService(
    repo,
    { sendOtpEmail: async () => {} },
    { verifyGoogleIdToken: async () => mockIdentity },
  );

  // 1. Creates new Google user
  const created = await service.loginWithGoogle({ idToken: 'valid-token' });
  assert.equal(created.user.email, 'newuser@example.com');
  assert.equal(created.user.name, 'New Google User');
  assert.ok(created.tokens.accessToken);
  assert.ok(created.tokens.refreshToken);
  const createdRecord = await repo.findUserByGoogleId('google-101');
  assert.equal(createdRecord?.passwordHash, null);
  assert.equal(createdRecord?.authProvider, AuthProvider.GOOGLE);

  // 2. Rejects password login cleanly on passwordless Google account (no bcrypt crash)
  await assert.rejects(
    () => service.login({ email: 'newuser@example.com', password: 'any-password' }),
    (err: unknown) => err instanceof UnauthorizedError && err.code === 'GOOGLE_SIGN_IN_REQUIRED',
  );

  // 3. Returning Google login reuses the same user row
  const returning = await service.loginWithGoogle({ idToken: 'valid-token' });
  assert.equal(returning.user.id, created.user.id);
  assert.equal(repo.users.size, 1);

  // 4. Links existing verified email/password user while preserving passwordHash
  const emailUser = repo.seedUser({
    id: 'email-user-1',
    name: 'Verified User',
    email: 'verified@example.com',
    passwordHash: 'bcrypt-hash-preserved',
    emailVerified: true,
  });
  mockIdentity = {
    googleId: 'google-202',
    firebaseUid: 'fb-202',
    email: 'verified@example.com',
    name: 'Verified User',
    emailVerified: true,
  };
  const linked = await service.loginWithGoogle({ idToken: 'valid-token' });
  assert.equal(linked.user.id, 'email-user-1');
  assert.equal(emailUser.googleId, 'google-202');
  assert.equal(emailUser.passwordHash, 'bcrypt-hash-preserved');

  // 5. Rejects different googleId trying to claim same email
  mockIdentity = {
    googleId: 'google-other',
    firebaseUid: 'fb-other',
    email: 'verified@example.com',
    name: 'Other',
    emailVerified: true,
  };
  await assert.rejects(
    () => service.loginWithGoogle({ idToken: 'valid-token' }),
    (err: unknown) => err instanceof ConflictError && err.code === 'GOOGLE_ACCOUNT_MISMATCH',
  );

  // 6. Replaces unverified pending signup row and clears untrusted passwordHash
  const unverifiedPending = repo.seedUser({
    id: 'pending-user-1',
    name: 'Attacker Placeholder',
    email: 'victim@example.com',
    passwordHash: 'untrusted-hash',
    emailVerified: false,
  });
  mockIdentity = {
    googleId: 'google-303',
    firebaseUid: 'fb-303',
    email: 'victim@example.com',
    name: 'Real Owner',
    emailVerified: true,
  };
  const claimed = await service.loginWithGoogle({ idToken: 'valid-token' });
  assert.equal(claimed.user.id, 'pending-user-1');
  assert.equal(unverifiedPending.passwordHash, null);
  assert.equal(unverifiedPending.name, 'Real Owner');
  assert.equal(unverifiedPending.emailVerified, true);
  assert.equal(unverifiedPending.tokenVersion, 1);

  // 7. Rejects suspended account
  repo.seedUser({
    id: 'suspended-1',
    name: 'Suspended',
    email: 'suspended@example.com',
    googleId: 'google-404',
    isSuspended: true,
  });
  mockIdentity = {
    googleId: 'google-404',
    firebaseUid: 'fb-404',
    email: 'suspended@example.com',
    name: 'Suspended',
    emailVerified: true,
  };
  await assert.rejects(
    () => service.loginWithGoogle({ idToken: 'valid-token' }),
    (err: unknown) => err instanceof ForbiddenError && err.code === 'ACCOUNT_SUSPENDED',
  );
});

test('UsersService.changePassword rejects passwordless Google accounts cleanly', async () => {
  const usersService = new UsersService(
    {
      findActiveById: async () => ({
        id: 'google-user-1',
        name: 'Google User',
        email: 'google@example.com',
        passwordHash: null,
        emailVerified: true,
        isSuspended: false,
        lifecycleStatus: 'ACTIVE',
        tokenVersion: 0,
        createdAt: new Date(),
        updatedAt: new Date(),
        googleId: 'google-1',
        authProvider: AuthProvider.GOOGLE,
        quotaBytes: null,
        subscriptionPlan: 'FREE',
        lastLoginAt: null,
      }),
      updateProfileIfActive: async () => {
        throw new Error('Should not update');
      },
    } as never,
    { deleteAllUserRefreshTokens: async () => {} } as never,
  );

  await assert.rejects(
    () =>
      usersService.changePassword('google-user-1', {
        currentPassword: 'Password123!',
        newPassword: 'NewPassword456!',
      }),
    (err: unknown) => err instanceof BadRequestError && err.code === 'PASSWORD_NOT_SET',
  );
});
