import { SEED_ROWS } from '@/data/seed'
import type { EntryRow } from '@/data/types'
import { rawHash } from './hash'
import {
  buildSeedEnvelope,
  migrateLegacy,
  parseLegacyMap,
  readLegacyForFallback,
  readJournal,
  resumeMigration,
  verifyEnvelopeRaw,
} from './migration'
import {
  balanceOf,
  createCallInEnvelope,
  ingestLegacyInEnvelope,
  listBalances,
  reconcileCallBatchesInEnvelope,
  reconcileVoucherInEnvelope,
  warehouseTotals,
} from './reconcile'
import { MemoryKV, defaultKV } from './storage'
import {
  ARCHIVE_STAGING_KEY,
  ARCHIVE_STORAGE_KEY,
  JOURNAL_STORAGE_KEY,
  LEGACY_BACKUP_KEY,
  LEGACY_STORAGE_KEY,
  ArchiveReadOnlyError,
  ArchiveVersionTooNewError,
  SUPPORTED_ARCHIVE_VERSION,
  type ArchiveEnvelope,
  type CallBalance,
  type CallInput,
  type ConflictRecord,
  type KVStorage,
  type LoadMode,
  type LoadResult,
  type LegacySyncReport,
  type MigrationJournal,
  type ReconcileResult,
  type VoucherInput,
  type WarehouseEntry,
} from './types'

export interface SaveModuleOptions {
  source?: 'vue' | 'reset' | 'migration'
}

/**
 * 带版本离线存档的统一入口。
 * 浏览器端单例使用 window.localStorage；测试可注入 MemoryKV 与固定时钟。
 */
export class VersionedArchiveStore {
  private kv: KVStorage
  private clock: () => string
  private envelope: ArchiveEnvelope | null = null
  private mode: LoadMode = 'seed'
  private fallbackLegacy: Record<string, EntryRow[]> | null = null
  private fallbackReason: string | undefined

  constructor(kv?: KVStorage, clock?: () => string) {
    this.kv = kv ?? defaultKV()
    this.clock = clock ?? (() => new Date().toISOString())
  }

  private now(): string {
    return this.clock()
  }

  get storage(): KVStorage {
    return this.kv
  }

  /** 打开存档：版本化 -> 中断续跑；高版本 -> 旧账只读回退；无存档有旧台账 -> 迁移；都没有 -> 示例播种。 */
  load(): LoadResult {
    if (this.envelope) {
      return {
        mode: this.mode,
        envelope: this.envelope,
        journal: this.envelope.journal,
        legacy: this.fallbackLegacy ?? undefined,
        reason: this.fallbackReason,
      }
    }

    const activeRaw = this.kv.getItem(ARCHIVE_STORAGE_KEY)
    if (activeRaw !== null) {
      const checked = verifyEnvelopeRaw(activeRaw)
      if (checked.ok && checked.envelope) {
        // 每次重开都走一次续跑判定：已提交则原样返回，中断则从断点收尾。
        const outcome = resumeMigration(this.kv, { clock: this.clock })
        this.envelope = outcome.envelope
        this.mode = 'versioned'
        return { mode: 'versioned', envelope: this.envelope, journal: outcome.journal }
      }

      let tooNew: ArchiveVersionTooNewError | null = null
      try {
        const parsed = JSON.parse(activeRaw) as { format?: string; version?: number }
        if (parsed?.format === 'flood-control-patrol:archive' && typeof parsed.version === 'number' && parsed.version > SUPPORTED_ARCHIVE_VERSION) {
          tooNew = new ArchiveVersionTooNewError(parsed.version, SUPPORTED_ARCHIVE_VERSION)
        }
      } catch {
        // 落到损坏回退
      }
      this.enterLegacyFallback(
        tooNew
          ? tooNew.message
          : `带版本存档无法启用（${checked.reason ?? '格式损坏'}），已保留旧台账可读`,
      )
      return { mode: 'legacy-fallback', legacy: this.fallbackLegacy ?? undefined, reason: this.fallbackReason }
    }

    const legacyRaw = this.kv.getItem(LEGACY_STORAGE_KEY)
    if (legacyRaw !== null && legacyRaw.trim() !== '') {
      const outcome = migrateLegacy(this.kv, { clock: this.clock })
      this.envelope = outcome.envelope
      this.mode = 'versioned'
      return { mode: 'versioned', envelope: this.envelope, journal: outcome.journal }
    }

    const env = buildSeedEnvelope(this.now())
    this.persist(env)
    this.envelope = env
    this.mode = 'seed'
    return { mode: 'seed', envelope: env, journal: env.journal }
  }

  private enterLegacyFallback(reason: string): void {
    this.mode = 'legacy-fallback'
    this.fallbackReason = reason
    this.fallbackLegacy = readLegacyForFallback(this.kv)
  }

  /** 重开时发现迁移日志未提交（升级被中断）：按日志确认已完成阶段并从断点续跑。 */
  resume(): LoadResult {
    const journal = readJournal(this.kv)
    if (journal && journal.state !== 'committed') {
      const outcome = resumeMigration(this.kv, { clock: this.clock })
      this.envelope = outcome.envelope
      this.mode = 'versioned'
      this.fallbackLegacy = null
      this.fallbackReason = undefined
      return { mode: 'versioned', envelope: outcome.envelope, journal: outcome.journal }
    }
    return this.load()
  }

  /**
   * 演练/验收入口：清空版本化存档与迁移日志，写入指定旧台账原文并立即迁移。
   * 真实用户数据不会走这里；移动迁移页的“载入 A/B 标准旧台账”使用。
   */
  replaceWithLegacyRaw(raw: string): LoadResult {
    this.kv.removeItem(ARCHIVE_STORAGE_KEY)
    this.kv.removeItem(ARCHIVE_STAGING_KEY)
    this.kv.removeItem(JOURNAL_STORAGE_KEY)
    this.kv.removeItem(LEGACY_BACKUP_KEY)
    this.kv.setItem(LEGACY_STORAGE_KEY, raw)
    this.envelope = null
    this.mode = 'seed'
    this.fallbackLegacy = null
    this.fallbackReason = undefined
    return this.load()
  }

  /** 回退模式下把损坏/高版本活动存档挪开，从旧台账重新迁移。 */
  rebuildFromLegacy(): LoadResult {
    const activeRaw = this.kv.getItem(ARCHIVE_STORAGE_KEY)
    if (activeRaw !== null) {
      this.kv.setItem(`${ARCHIVE_STORAGE_KEY}:unusable-${rawHash(activeRaw)}`, activeRaw)
    }
    this.kv.removeItem(ARCHIVE_STORAGE_KEY)
    this.envelope = null
    const result = this.load()
    return result
  }

  getMode(): LoadMode {
    this.load()
    return this.mode
  }

  getReason(): string | undefined {
    this.load()
    return this.fallbackReason
  }

  getEnvelope(): ArchiveEnvelope {
    this.load()
    if (!this.envelope) {
      throw new ArchiveReadOnlyError(
        `当前存档处于旧账只读回退模式（${this.fallbackReason ?? '带版本存档无法启用'}），不能写入带版本存档；旧账仍可查看`,
      )
    }
    return this.envelope
  }

  getFallbackLegacy(): Record<string, EntryRow[]> | null {
    this.load()
    return this.fallbackLegacy
  }

  getJournal(): MigrationJournal | null {
    this.load()
    return readJournal(this.kv) ?? this.envelope?.journal ?? null
  }

  /** 业务表读取：版本化存档返回投影；回退模式返回旧账（缺失模块用示例补位以兼容工作台）。 */
  listRows(key: string): EntryRow[] {
    this.load()
    if (this.envelope) return this.envelope.modules[key] ?? []
    if (this.fallbackLegacy) return this.fallbackLegacy[key] ?? []
    return []
  }

  /** 供 local-service 的 allRows() 使用：保持 Record<模块, 行[]> 视图。 */
  readableModuleMap(): Record<string, EntryRow[]> {
    this.load()
    if (this.envelope) return this.envelope.modules
    const merged: Record<string, EntryRow[]> = { ...JSON.parse(JSON.stringify(SEED_ROWS)) }
    if (this.fallbackLegacy) {
      for (const [key, rows] of Object.entries(this.fallbackLegacy)) merged[key] = rows
    }
    return merged
  }

  /** 新版工作台的整模块写入（登记/动作流转/重置），只写带版本存档。 */
  saveModuleRows(key: string, rows: EntryRow[], _options: SaveModuleOptions = {}): void {
    const env = this.getEnvelope()
    env.modules[key] = rows
    env.revision += 1
    env.updatedAt = this.now()
    this.persist(env)
  }

  private persist(env: ArchiveEnvelope): void {
    this.kv.setItem(ARCHIVE_STORAGE_KEY, JSON.stringify(env))
  }

  /** 检查旧键是否在迁移后被旧界面整表回写；有变化则按稳定身份合并。 */
  syncLegacy(): LegacySyncReport | null {
    const env = this.getEnvelope()
    const raw = this.kv.getItem(LEGACY_STORAGE_KEY)
    if (raw === null) return null
    const hash = rawHash(raw)
    if (env.legacyHash === hash) return null
    const legacy = parseLegacyMap(raw)
    const outcome = ingestLegacyInEnvelope(env, legacy, hash, this.now())
    this.envelope = outcome.envelope
    this.persist(outcome.envelope)
    return outcome.report
  }

  /** 强制合并一次（即使指纹相同也可用于演练/排障）。 */
  forceSyncLegacy(): LegacySyncReport | null {
    const env = this.getEnvelope()
    const raw = this.kv.getItem(LEGACY_STORAGE_KEY)
    if (raw === null) return null
    const legacy = parseLegacyMap(raw)
    const outcome = ingestLegacyInEnvelope(env, legacy, rawHash(raw), this.now())
    this.envelope = outcome.envelope
    this.persist(outcome.envelope)
    return outcome.report
  }

  createCall(input: CallInput): ReconcileResult {
    const env = this.getEnvelope()
    const outcome = createCallInEnvelope(env, input, this.now())
    this.envelope = outcome.envelope
    if (outcome.result.ok) this.persist(outcome.envelope)
    return outcome.result
  }

  reconcileVoucher(input: VoucherInput): ReconcileResult {
    const env = this.getEnvelope()
    const outcome = reconcileVoucherInEnvelope(env, input, this.now())
    this.envelope = outcome.envelope
    this.persist(outcome.envelope)
    return outcome.result
  }

  /** 对指定调用各做一次待对账批次结算（重进归还登记时按单对账，幂等）。 */
  reconcileCalls(callCodes: string[]): ReconcileResult[][] {
    let env = this.getEnvelope()
    const perCall: ReconcileResult[][] = []
    for (const code of callCodes) {
      const outcome = reconcileCallBatchesInEnvelope(env, code, this.now())
      env = outcome.envelope
      perCall.push(outcome.results)
    }
    this.envelope = env
    this.persist(env)
    return perCall
  }

  balance(callCode: string): CallBalance {
    return balanceOf(this.getEnvelope(), callCode)
  }

  balances(): CallBalance[] {
    return listBalances(this.getEnvelope())
  }

  warehouseEntries(): WarehouseEntry[] {
    return this.getEnvelope().warehouse
  }

  warehouseSummary() {
    return warehouseTotals(this.getEnvelope())
  }

  conflicts(): ConflictRecord[] {
    return this.getEnvelope().conflicts
  }

  batches() {
    return this.getEnvelope().batches
  }

  rowHistory(identityKey: string) {
    return this.getEnvelope().rowRevisions[identityKey] ?? []
  }

  exportJSON(): string {
    return JSON.stringify(this.getEnvelope(), null, 2)
  }
}

let singleton: VersionedArchiveStore | null = null

/** 浏览器/默认环境单例。 */
export function getArchiveStore(): VersionedArchiveStore {
  if (!singleton) {
    // 延迟引入避免 storage 模块在 SSR 期触碰 window。
    singleton = new VersionedArchiveStore()
  }
  return singleton
}

/** 测试隔离：注入自定义 KV（通常是 MemoryKV）。 */
export function createArchiveStore(kv?: KVStorage, clock?: () => string): VersionedArchiveStore {
  return new VersionedArchiveStore(kv ?? new MemoryKV(), clock)
}

/** 重置进程内单例（测试用）。 */
export function resetArchiveStore(kv?: KVStorage): void {
  singleton = new VersionedArchiveStore(kv ?? defaultKV())
}
