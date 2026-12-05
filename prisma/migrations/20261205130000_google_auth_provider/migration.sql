-- AlterTable: Support Google/Firebase authentication and passwordless Google accounts
ALTER TABLE `users`
  MODIFY COLUMN `password_hash` VARCHAR(191) NULL,
  ADD COLUMN `google_id` VARCHAR(191) NULL,
  ADD COLUMN `auth_provider` ENUM('EMAIL', 'GOOGLE') NOT NULL DEFAULT 'EMAIL',
  ADD UNIQUE INDEX `users_google_id_key` (`google_id`);
