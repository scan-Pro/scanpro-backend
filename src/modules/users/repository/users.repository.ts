import { prisma } from '../../../config/database.js';
import { User } from '@prisma/client';
import { assertUserActive } from '../../../common/utils/account-lifecycle.util.js';

export class UsersRepository {
  async findById(id: string): Promise<User | null> {
    return prisma.user.findUnique({ where: { id } });
  }

  async findActiveById(id: string): Promise<User | null> {
    return prisma.user.findFirst({ where: { id, lifecycleStatus: 'ACTIVE' } });
  }

  async updateProfileIfActive(
    id: string,
    data: { name?: string; passwordHash?: string; bumpTokenVersion?: boolean },
  ): Promise<User> {
    return prisma.$transaction(async (tx) => {
      await assertUserActive(tx, id);
      return tx.user.update({
        where: { id },
        data: {
          ...(data.name !== undefined ? { name: data.name } : {}),
          ...(data.passwordHash !== undefined ? { passwordHash: data.passwordHash } : {}),
          ...(data.bumpTokenVersion ? { tokenVersion: { increment: 1 } } : {}),
        },
      });
    });
  }
}
