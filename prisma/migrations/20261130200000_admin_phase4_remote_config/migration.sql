-- CreateTable
CREATE TABLE `remote_app_configs` (
  `id` VARCHAR(64) NOT NULL DEFAULT 'default',
  `android_min_version` VARCHAR(32) NOT NULL DEFAULT '1.4.0',
  `android_latest_version` VARCHAR(32) NOT NULL DEFAULT '1.6.2',
  `android_force_update` BOOLEAN NOT NULL DEFAULT false,
  `play_store_url` VARCHAR(500) NOT NULL DEFAULT 'https://play.google.com/store/apps/details?id=com.scanpro.app',
  `ios_min_version` VARCHAR(32) NOT NULL DEFAULT '1.4.0',
  `ios_latest_version` VARCHAR(32) NOT NULL DEFAULT '1.6.2',
  `ios_force_update` BOOLEAN NOT NULL DEFAULT false,
  `app_store_url` VARCHAR(500) NOT NULL DEFAULT 'https://apps.apple.com/app/scanpro-scanner/id6449821045',
  `maintenance_enabled` BOOLEAN NOT NULL DEFAULT false,
  `maintenance_title` VARCHAR(160) NOT NULL DEFAULT 'Scheduled Cloud Sync Maintenance',
  `maintenance_message` VARCHAR(1000) NOT NULL DEFAULT 'Encrypted cloud sync is temporarily paused while we upgrade our storage cluster. Local document scanning remains fully available.',
  `max_single_file_size_mb` INTEGER NOT NULL DEFAULT 25,
  `max_pages_per_document` INTEGER NOT NULL DEFAULT 100,
  `default_free_storage_quota_mb` INTEGER NOT NULL DEFAULT 500,
  `updated_by` VARCHAR(191) NOT NULL DEFAULT 'system',
  `updated_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

  PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
