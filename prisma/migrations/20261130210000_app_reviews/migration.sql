-- CreateTable
CREATE TABLE `app_reviews` (
  `id` VARCHAR(191) NOT NULL,
  `user_id` VARCHAR(191) NULL,
  `rating` INTEGER NOT NULL,
  `comment` VARCHAR(1000) NULL,
  `category` VARCHAR(40) NOT NULL DEFAULT 'GENERAL',
  `platform` VARCHAR(20) NULL,
  `app_version` VARCHAR(32) NULL,
  `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updated_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

  INDEX `app_reviews_created_at_idx`(`created_at`),
  INDEX `app_reviews_rating_created_idx`(`rating`, `created_at`),
  INDEX `app_reviews_user_id_idx`(`user_id`),
  PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `app_reviews`
  ADD CONSTRAINT `app_reviews_user_id_fkey`
  FOREIGN KEY (`user_id`) REFERENCES `users`(`id`)
  ON DELETE CASCADE ON UPDATE CASCADE;
