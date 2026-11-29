import { AdminRole } from '@prisma/client';
import bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';
import { env } from '../../../config/env.js';
import { UnauthorizedError } from '../../../common/errors/app-error.js';
import { prisma } from '../../../config/database.js';

const ADMIN_SESSION_AUDIENCE = 'scaniro-admin-panel';
const ADMIN_SESSION_TTL = '8h';

type AdminAccount = {
  id: string;
  email: string;
  name?: string;
  role?: AdminRole;
  passwordHash: string;
  isActive: boolean;
};

export interface AdminLoginResult {
  id: string;
  name: string;
  role: AdminRole;
  email: string;
  token: string;
}

export class AdminAuthService {
  private readonly dummyPasswordHash = bcrypt.hash(env.ADMIN_PASSWORD, 12);

  constructor(
    private readonly findAdmin: (email: string) => Promise<AdminAccount | null> =
      (email) => prisma.adminAccount.findUnique({ where: { email } }),
  ) {}

  async login(email: string, password: string): Promise<AdminLoginResult> {
    const account = await this.findAdmin(email.trim().toLowerCase());
    const passwordHash = account?.passwordHash ?? (await this.dummyPasswordHash);
    const passwordMatches = await bcrypt.compare(password, passwordHash);

    if (!account || !account.isActive || !passwordMatches) {
      throw new UnauthorizedError('Invalid admin email or password', 'INVALID_CREDENTIALS');
    }

    const token = jwt.sign(
      { email: account.email, role: 'ADMIN' },
      env.JWT_ACCESS_SECRET,
      {
        algorithm: 'HS256',
        audience: ADMIN_SESSION_AUDIENCE,
        expiresIn: ADMIN_SESSION_TTL,
        issuer: env.JWT_ISSUER,
        subject: account.id,
      },
    );

    return {
      id: account.id,
      name: account.name ?? 'Administrator',
      role: account.role ?? 'SUPER_ADMIN',
      email: account.email,
      token,
    };
  }
}

export { ADMIN_SESSION_AUDIENCE, ADMIN_SESSION_TTL };
