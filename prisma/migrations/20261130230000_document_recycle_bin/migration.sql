-- AlterTable: Persist 30-day Recycle Bin soft-delete timestamp on cloud documents
ALTER TABLE `documents` ADD COLUMN `deleted_at` DATETIME(3) NULL;

-- CreateIndex
CREATE INDEX `documents_user_id_deleted_at_idx` ON `documents`(`user_id`, `deleted_at`);
