/**
 * HETTETY v4 — Shared Platform System Settings Repository
 */

import type { SystemSettings } from '../../src/core/domain/entities.js';
import {
  DEFAULT_SYSTEM_SETTINGS,
  devMemoryStore,
  ensureNeonSchema,
  getNeonSql,
  isNeonConfigured,
} from './neon.js';

export async function readSystemSettings(): Promise<SystemSettings> {
  if (isNeonConfigured()) {
    await ensureNeonSchema();
    const sql = getNeonSql();
    const rows = (await sql`
      SELECT value, updated_by, updated_at
      FROM system_settings
      WHERE setting_key = 'platform_config'
      LIMIT 1
    `) as Record<string, any>[];
    if (rows[0]?.value && typeof rows[0].value === 'object') {
      return {
        ...DEFAULT_SYSTEM_SETTINGS,
        ...rows[0].value,
        updatedBy: rows[0].updated_by || rows[0].value.updatedBy,
        updatedAt: rows[0].updated_at
          ? new Date(rows[0].updated_at).toISOString()
          : rows[0].value.updatedAt,
      };
    }
  }
  return { ...DEFAULT_SYSTEM_SETTINGS, ...devMemoryStore.settings };
}

export async function isPublicRegistrationEnabled(): Promise<boolean> {
  try {
    const settings = await readSystemSettings();
    if (typeof settings.allowPublicRegistration === 'boolean') {
      return settings.allowPublicRegistration;
    }
  } catch {
    return DEFAULT_SYSTEM_SETTINGS.allowPublicRegistration;
  }
  return DEFAULT_SYSTEM_SETTINGS.allowPublicRegistration;
}
