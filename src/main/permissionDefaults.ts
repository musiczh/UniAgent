import { existsSync } from 'node:fs'
import { atomicWrite } from './projectStore'

export class PermissionDefaultsMigrationError extends Error {}

/** Array stores keep their format; each file gets one persisted migration receipt. */
export function migrateStoredPermissionDefaults<T>(file: string, value: T, migrate: (value: T) => void): T {
  const receipt = `${file}.permission-defaults-v1`
  if (existsSync(receipt)) return value
  try {
    migrate(value)
    if (existsSync(file)) atomicWrite(file, JSON.stringify(value, null, 2))
    atomicWrite(receipt, '1')
  } catch (cause) {
    throw new PermissionDefaultsMigrationError('默认权限迁移保存失败：' + file, { cause })
  }
  return value
}
