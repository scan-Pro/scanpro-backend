import jwt, { type JwtPayload } from 'jsonwebtoken';
import { UnauthorizedError } from '../../../common/errors/app-error.js';
import { env } from '../../../config/env.js';

const GOOGLE_SECURETOKEN_CERTS_URL =
  'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com';
const DEFAULT_CLOCK_SKEW_SECONDS = 60;
const DEFAULT_CACHE_MAX_AGE_SECONDS = 300;
const FETCH_TIMEOUT_MS = 8000;

export interface VerifiedGoogleIdentity {
  googleId: string;
  firebaseUid: string;
  email: string;
  name: string;
  emailVerified: boolean;
}

export interface FirebaseCertFetchResult {
  certs: Record<string, string>;
  maxAgeSeconds?: number;
}

interface FirebasePayload extends JwtPayload {
  auth_time?: unknown;
  email?: unknown;
  email_verified?: unknown;
  name?: unknown;
  firebase?: {
    sign_in_provider?: unknown;
    identities?: Record<string, unknown>;
  };
}

export class FirebaseTokenVerifierService {
  private cachedCerts: Record<string, string> | null = null;
  private cacheExpiresAtMs = 0;
  private inflightCertFetch: Promise<Record<string, string>> | null = null;

  constructor(
    private readonly options: {
      projectId?: string;
      clock?: () => Date;
      certFetcher?: () => Promise<FirebaseCertFetchResult>;
    } = {},
  ) {}

  async verifyGoogleIdToken(idToken: string): Promise<VerifiedGoogleIdentity> {
    const trimmedToken = idToken.trim();
    if (!trimmedToken) {
      throw new UnauthorizedError('Invalid Google ID token', 'INVALID_GOOGLE_TOKEN');
    }

    const decoded = jwt.decode(trimmedToken, { complete: true });
    if (
      !decoded ||
      typeof decoded !== 'object' ||
      !decoded.header ||
      decoded.header.alg !== 'RS256' ||
      typeof decoded.header.kid !== 'string' ||
      decoded.header.kid.trim().length === 0
    ) {
      throw new UnauthorizedError('Invalid Google ID token header', 'INVALID_GOOGLE_TOKEN');
    }

    const kid = decoded.header.kid;
    const cert = await this.getCertificate(kid);
    const projectId = (this.options.projectId ?? env.FIREBASE_PROJECT_ID).trim();
    const nowSeconds = Math.floor(this.now().getTime() / 1000);

    let payload: FirebasePayload;
    try {
      const verified = jwt.verify(trimmedToken, cert, {
        algorithms: ['RS256'],
        audience: projectId,
        issuer: `https://securetoken.google.com/${projectId}`,
        clockTimestamp: nowSeconds,
        clockTolerance: DEFAULT_CLOCK_SKEW_SECONDS,
      });
      if (!verified || typeof verified === 'string') {
        throw new Error('Token payload must be an object');
      }
      payload = verified as FirebasePayload;
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'unknown error';
      console.warn('[FirebaseTokenVerifier] ID token verification failed:', reason);
      throw new UnauthorizedError('Invalid or expired Google sign-in token', 'INVALID_GOOGLE_TOKEN');
    }

    return this.extractVerifiedIdentity(payload, nowSeconds);
  }

  private extractVerifiedIdentity(
    payload: FirebasePayload,
    nowSeconds: number,
  ): VerifiedGoogleIdentity {
    const sub = typeof payload.sub === 'string' ? payload.sub.trim() : '';
    if (!sub || sub.length > 128) {
      throw new UnauthorizedError('Invalid Google token subject', 'INVALID_GOOGLE_TOKEN');
    }

    if (
      typeof payload.auth_time !== 'number' ||
      !Number.isFinite(payload.auth_time) ||
      payload.auth_time > nowSeconds + DEFAULT_CLOCK_SKEW_SECONDS
    ) {
      throw new UnauthorizedError('Invalid Google token authentication time', 'INVALID_GOOGLE_TOKEN');
    }

    if (
      typeof payload.iat !== 'number' ||
      !Number.isFinite(payload.iat) ||
      payload.iat > nowSeconds + DEFAULT_CLOCK_SKEW_SECONDS
    ) {
      throw new UnauthorizedError('Invalid Google token issued-at time', 'INVALID_GOOGLE_TOKEN');
    }

    const rawProvider = payload.firebase?.sign_in_provider;
    if (rawProvider !== undefined && rawProvider !== 'google.com') {
      throw new UnauthorizedError(
        'Token was not issued via Google sign-in',
        'INVALID_GOOGLE_TOKEN',
      );
    }

    const rawEmail = typeof payload.email === 'string' ? payload.email.trim().toLowerCase() : '';
    if (!rawEmail || !rawEmail.includes('@')) {
      throw new UnauthorizedError(
        'Google account email is unavailable',
        'INVALID_GOOGLE_TOKEN',
      );
    }

    if (payload.email_verified !== true) {
      throw new UnauthorizedError(
        'Google account email must be verified',
        'GOOGLE_EMAIL_UNVERIFIED',
      );
    }

    const googleIdentities = payload.firebase?.identities?.['google.com'];
    const providerSub =
      Array.isArray(googleIdentities) &&
      typeof googleIdentities[0] === 'string' &&
      googleIdentities[0].trim().length > 0
        ? googleIdentities[0].trim()
        : sub;

    const rawName = typeof payload.name === 'string' ? payload.name.trim() : '';
    const emailPrefix = rawEmail.split('@')[0]?.trim() || '';
    const resolvedName =
      rawName.length >= 2
        ? rawName
        : emailPrefix.length >= 2
          ? emailPrefix
          : 'DocScano User';

    return {
      googleId: providerSub.slice(0, 191),
      firebaseUid: sub,
      email: rawEmail,
      name: resolvedName.slice(0, 100),
      emailVerified: true,
    };
  }

  private async getCertificate(kid: string): Promise<string> {
    const nowMs = this.now().getTime();
    if (this.cachedCerts && nowMs < this.cacheExpiresAtMs && this.cachedCerts[kid]) {
      return this.cachedCerts[kid];
    }

    const certs = await this.refreshCertificates();
    const cert = certs[kid];
    if (!cert) {
      throw new UnauthorizedError('Unrecognized Google signing key', 'INVALID_GOOGLE_TOKEN');
    }
    return cert;
  }

  private async refreshCertificates(): Promise<Record<string, string>> {
    if (this.inflightCertFetch) {
      return this.inflightCertFetch;
    }

    this.inflightCertFetch = (async () => {
      const result = this.options.certFetcher
        ? await this.options.certFetcher()
        : await this.fetchGooglePublicCerts();
      const maxAge = Math.max(30, result.maxAgeSeconds ?? DEFAULT_CACHE_MAX_AGE_SECONDS);
      this.cachedCerts = result.certs;
      this.cacheExpiresAtMs = this.now().getTime() + maxAge * 1000;
      return result.certs;
    })();

    try {
      return await this.inflightCertFetch;
    } finally {
      this.inflightCertFetch = null;
    }
  }

  private async fetchGooglePublicCerts(): Promise<FirebaseCertFetchResult> {
    const response = await fetch(GOOGLE_SECURETOKEN_CERTS_URL, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });

    if (!response.ok) {
      throw new UnauthorizedError(
        'Unable to verify Google sign-in token right now',
        'GOOGLE_CERT_UNAVAILABLE',
      );
    }

    const certs = (await response.json()) as Record<string, string>;
    const maxAgeSeconds = parseCacheControlMaxAge(response.headers.get('cache-control'));
    return { certs, maxAgeSeconds };
  }

  private now(): Date {
    return this.options.clock ? this.options.clock() : new Date();
  }
}

export function parseCacheControlMaxAge(header: string | null): number {
  if (!header) return DEFAULT_CACHE_MAX_AGE_SECONDS;
  const match = header.match(/max-age=(\d+)/i);
  if (!match) return DEFAULT_CACHE_MAX_AGE_SECONDS;
  const parsed = Number.parseInt(match[1], 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_CACHE_MAX_AGE_SECONDS;
}
