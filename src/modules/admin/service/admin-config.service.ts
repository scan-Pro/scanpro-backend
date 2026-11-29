import type { RemoteAppConfig } from '@prisma/client';
import { prisma } from '../../../config/database.js';
import type {
  AdminActor,
  PublicAppConfigDto,
  RemoteAppConfigDto,
  RemoteAppConfigInputDto,
} from '../dto/admin.dto.js';
import { AdminAuditService } from './admin-audit.service.js';

const DEFAULT_CONFIG_ID = 'default';

function toConfigDto(row: RemoteAppConfig): RemoteAppConfigDto {
  return {
    android: {
      minSupportedVersion: row.androidMinVersion,
      latestVersion: row.androidLatestVersion,
      forceUpdate: row.androidForceUpdate,
      playStoreUrl: row.playStoreUrl,
    },
    ios: {
      minSupportedVersion: row.iosMinVersion,
      latestVersion: row.iosLatestVersion,
      forceUpdate: row.iosForceUpdate,
      appStoreUrl: row.appStoreUrl,
    },
    maintenance: {
      enabled: row.maintenanceEnabled,
      title: row.maintenanceTitle,
      message: row.maintenanceMessage,
    },
    limits: {
      maxSingleFileSizeMb: row.maxSingleFileSizeMb,
      maxPagesPerDocument: row.maxPagesPerDocument,
      defaultFreeStorageQuotaMb: row.defaultFreeStorageQuotaMb,
    },
    updatedAt: row.updatedAt.toISOString(),
    updatedBy: row.updatedBy,
  };
}

function toSnapshot(dto: RemoteAppConfigInputDto): Record<string, unknown> {
  return {
    android: { ...dto.android },
    ios: { ...dto.ios },
    maintenance: { ...dto.maintenance },
    limits: { ...dto.limits },
  };
}

export class AdminConfigService {
  constructor(
    private readonly db: typeof prisma = prisma,
    private readonly auditService: AdminAuditService = new AdminAuditService(),
  ) {}

  async getConfig(): Promise<RemoteAppConfigDto> {
    const row = await this.db.remoteAppConfig.upsert({
      where: { id: DEFAULT_CONFIG_ID },
      update: {},
      create: { id: DEFAULT_CONFIG_ID },
    });
    return toConfigDto(row);
  }

  async getPublicConfig(): Promise<PublicAppConfigDto> {
    const full = await this.getConfig();
    return {
      android: full.android,
      ios: full.ios,
      maintenance: full.maintenance,
      limits: full.limits,
      updatedAt: full.updatedAt,
    };
  }

  async saveConfig(
    input: RemoteAppConfigInputDto,
    reason: string,
    actor: AdminActor,
  ): Promise<RemoteAppConfigDto> {
    return this.db.$transaction(async (tx) => {
      const existing = await tx.remoteAppConfig.upsert({
        where: { id: DEFAULT_CONFIG_ID },
        update: {},
        create: { id: DEFAULT_CONFIG_ID },
      });
      const beforeSnapshot = toSnapshot(toConfigDto(existing));

      const data = {
        androidMinVersion: input.android.minSupportedVersion.trim(),
        androidLatestVersion: input.android.latestVersion.trim(),
        androidForceUpdate: input.android.forceUpdate,
        playStoreUrl: input.android.playStoreUrl.trim(),
        iosMinVersion: input.ios.minSupportedVersion.trim(),
        iosLatestVersion: input.ios.latestVersion.trim(),
        iosForceUpdate: input.ios.forceUpdate,
        appStoreUrl: input.ios.appStoreUrl.trim(),
        maintenanceEnabled: input.maintenance.enabled,
        maintenanceTitle: input.maintenance.title.trim(),
        maintenanceMessage: input.maintenance.message.trim(),
        maxSingleFileSizeMb: input.limits.maxSingleFileSizeMb,
        maxPagesPerDocument: input.limits.maxPagesPerDocument,
        defaultFreeStorageQuotaMb: input.limits.defaultFreeStorageQuotaMb,
        updatedBy: actor.email,
      };

      const saved = await tx.remoteAppConfig.update({
        where: { id: DEFAULT_CONFIG_ID },
        data,
      });

      const dto = toConfigDto(saved);
      await this.auditService.record(
        {
          actor,
          action: 'CONFIG_UPDATE',
          targetId: 'cfg_mobile_policy',
          targetType: 'CONFIG',
          reason,
          before: beforeSnapshot,
          after: toSnapshot(dto),
        },
        tx,
      );

      return dto;
    });
  }
}
