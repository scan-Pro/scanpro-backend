-- AlterTable: Track monotonic session token version per user for immediate Force Logout revocation
ALTER TABLE `users` ADD COLUMN `token_version` INTEGER NOT NULL DEFAULT 0;
