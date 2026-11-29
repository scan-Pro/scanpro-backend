-- AlterTable
ALTER TABLE `admin_accounts`
  ADD COLUMN `name` VARCHAR(120) NOT NULL DEFAULT 'Administrator',
  ADD COLUMN `role` ENUM('SUPER_ADMIN', 'OPS', 'SUPPORT') NOT NULL DEFAULT 'SUPER_ADMIN';

-- AlterTable
ALTER TABLE `users`
  ADD COLUMN `is_suspended` BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN `suspension_reason` VARCHAR(500) NULL,
  ADD COLUMN `plan` ENUM('FREE', 'PRO') NOT NULL DEFAULT 'FREE',
  ADD COLUMN `storage_quota_bytes` BIGINT NOT NULL DEFAULT 524288000,
  ADD COLUMN `last_active_at` DATETIME(3) NULL,
  ADD COLUMN `last_platform` VARCHAR(20) NULL,
  ADD COLUMN `last_app_version` VARCHAR(32) NULL;

-- AlterTable
ALTER TABLE `document_pages`
  ADD COLUMN `size_bytes` BIGINT NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE `pending_deletions`
  ADD COLUMN `size_bytes` BIGINT NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE `admin_audit_logs` (
  `id` VARCHAR(191) NOT NULL,
  `admin_id` VARCHAR(191) NOT NULL,
  `admin_email` VARCHAR(191) NOT NULL,
  `admin_name` VARCHAR(120) NOT NULL,
  `admin_role` ENUM('SUPER_ADMIN', 'OPS', 'SUPPORT') NOT NULL DEFAULT 'SUPER_ADMIN',
  `action` ENUM('FORCE_LOGOUT', 'USER_SUSPEND', 'USER_UNSUSPEND', 'QUOTA_UPDATE', 'CONFIG_UPDATE', 'RETRY_DELETION', 'ORPHAN_CLEANUP') NOT NULL,
  `target_id` VARCHAR(191) NOT NULL,
  `target_type` ENUM('USER', 'CONFIG', 'ACCOUNT_PURGE', 'S3_OBJECT', 'SYSTEM') NOT NULL,
  `reason` VARCHAR(500) NOT NULL,
  `ip_address` VARCHAR(64) NOT NULL,
  `before_json` JSON NULL,
  `after_json` JSON NULL,
  `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

  INDEX `admin_audit_logs_created_at_idx`(`created_at`),
  INDEX `admin_audit_logs_action_created_idx`(`action`, `created_at`),
  PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
