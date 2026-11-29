import 'dotenv/config';
import { PrismaClient } from '@prisma/client';
import bcrypt from 'bcrypt';
import { z } from 'zod';

const seedConfig = z
  .object({
    ADMIN_EMAIL: z.string().email(),
    ADMIN_PASSWORD: z.string().min(8),
  })
  .parse(process.env);

const prisma = new PrismaClient();

try {
  const email = seedConfig.ADMIN_EMAIL.trim().toLowerCase();
  const passwordHash = await bcrypt.hash(seedConfig.ADMIN_PASSWORD, 12);

  await prisma.adminAccount.upsert({
    where: { email },
    update: { passwordHash, isActive: true },
    create: { email, passwordHash },
  });

  await prisma.remoteAppConfig.upsert({
    where: { id: 'default' },
    update: {},
    create: { id: 'default', updatedBy: email },
  });

  console.log('Admin account and default remote config seeded successfully.');
} catch (error) {
  console.error('Failed to seed admin account:', error);
  process.exitCode = 1;
} finally {
  await prisma.$disconnect();
}
