import { getArchiveStore } from '@/archive/store'
import { LEGACY_STORAGE_KEY } from '@/archive/types'
import { SEED_ROWS } from './seed'
import type { EntryRow } from './types'

/**
 * 本地持久化兼容层。
 *
 * 历史实现直接读写无版本整表键 `flood-control-patrol:entries`，旧界面每次保存都回写全张表。
 * 现在所有读写统一走 `@/archive/store` 的带版本离线存档（首次打开自动识别并迁移旧台账，
 * 迁移分阶段记日志、可中断续跑；旧键保留为迁移来源与回退备份，不再被新代码整表覆盖）。
 *
 * 本文件保留原有导出函数签名，Workbench / local-service 无需改动即可获得版本化能力。
 */
function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

export function allRows(): Record<string, EntryRow[]> {
  return getArchiveStore().readableModuleMap()
}

export function listRows(key: string): EntryRow[] {
  return getArchiveStore().listRows(key)
}

export function saveRows(key: string, rows: EntryRow[]): void {
  getArchiveStore().saveModuleRows(key, rows, { source: 'vue' })
}

export function resetRows(key: string): EntryRow[] {
  const rows = clone(SEED_ROWS[key] ?? [])
  getArchiveStore().saveModuleRows(key, rows, { source: 'reset' })
  return rows
}

/** 旧无版本台账键名：清数据/排障文档仍指向它，迁移代码也持续识别它。 */
export function storageKey(): string {
  return LEGACY_STORAGE_KEY
}
