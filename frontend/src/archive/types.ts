/**
 * 带版本的离线存档核心类型。
 *
 * 旧台账：localStorage 键 `flood-control-patrol:entries`
 *   —— 无版本、整表 Map<模块键, EntryRow[]>，旧界面每次写入都回写整张表。
 * 新存档：`flood-control-patrol:archive`
 *   —— 带 format/version 的信封，内含业务表投影、稳定调用索引、
 *      归还批次事实（append-only 语义）、仓库台账流水、迁移日志与冲突记录。
 */
import type { EntryRow } from '@/data/types'

export const ARCHIVE_FORMAT = 'flood-control-patrol:archive'
/** 当前代码能够启用的存档版本；读到更高版本时只保留旧账可读，绝不降级改写。 */
export const SUPPORTED_ARCHIVE_VERSION = 1

export const LEGACY_STORAGE_KEY = 'flood-control-patrol:entries'
export const ARCHIVE_STORAGE_KEY = 'flood-control-patrol:archive'
export const ARCHIVE_STAGING_KEY = 'flood-control-patrol:archive:staging'
export const JOURNAL_STORAGE_KEY = 'flood-control-patrol:migration-journal'
/** 迁移前对旧台账原文的稳定备份键（回退/中断恢复都依赖它）。 */
export const LEGACY_BACKUP_KEY = 'flood-control-patrol:entries:backup'

/** 可替换的键值存储：浏览器用 localStorage，测试用内存实现。 */
export interface KVStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

export type StageName = 'detect' | 'backup' | 'transform' | 'commit' | 'verify'
export const MIGRATION_STAGES: StageName[] = ['detect', 'backup', 'transform', 'commit', 'verify']

export type StageState = 'pending' | 'done' | 'failed' | 'skipped'
export type MigrationState = 'idle' | 'running' | 'committed' | 'failed'

export interface MigrationJournal {
  journalId: string
  state: MigrationState
  /** migrate=首次迁移；resume=中断后续跑；sync=旧整表增量合并 */
  mode: 'migrate' | 'resume' | 'sync'
  startedAt: string
  updatedAt: string
  attempts: number
  sourceKey: string
  archiveKey: string
  legacyPresent: boolean
  legacyHash?: string
  legacyBytes?: number
  backupKey?: string
  stagingKey?: string
  stages: Record<StageName, StageState>
  completedStages: StageName[]
  error?: string
  /** 中断恢复时从哪个阶段续跑 */
  resumedFrom?: StageName
}

/** 归还批次的权威事实状态：draft=旧窗未提交草稿，不计结算；recorded=已到达待对账；reconciled=已凭凭据结算并同步仓库。 */
export type BatchState = 'draft' | 'recorded' | 'reconciled'
export type BatchEvidence =
  | 'legacy-window' // 旧无版本台账里的归还明细
  | 'mobile-migration' // 移动迁移页独立受理
  | 'warehouse-receipt' // 仓库实物回执/现场事实
  | 'late-arrival' // 滞后到达的归还批次
  | 'manual' // 新工作台手工登记

export interface BatchHistoryEvent {
  at: string
  action: string
  detail?: string
}

export interface ReturnBatch {
  /** 稳定批次号：优先用凭据号派生，否则用旧明细指纹派生，绝不使用会重用的行 id。 */
  batchId: string
  /** 所属调用的稳定单号（A/B 同名物资也靠它区分）。 */
  callCode: string
  material: string
  /** 凭据/现场可核对的实际数量（结算上限）。 */
  quantity: number
  lossQuantity: number
  /** 领用归还对账凭据号；同一凭据只允许结算一次。 */
  voucherId?: string
  evidence: BatchEvidence
  state: BatchState
  /** 该写入是否有持久到达依据（旧窗保存是否真正落到本机存档）。 */
  arrived: boolean
  sourceModule?: string
  sourceRowIdentity?: string
  fingerprint?: string
  note?: string
  createdAt: string
  updatedAt: string
  reconciledAt?: string
  warehouseEntryId?: string
  history: BatchHistoryEvent[]
}

export interface WarehouseEntry {
  entryId: string
  /** outbound=领用出库；inbound=凭对账凭据的归还入库。 */
  kind: 'outbound' | 'inbound'
  callCode: string
  material: string
  quantity: number
  voucherId?: string
  batchId?: string
  at: string
  source: string
  ref?: string
}

export type ConflictKind =
  | 'stale-full-table' // 旧界面过时整表回写
  | 'downgrade-blocked' // 旧快照试图把已确认事实改回草稿/更小数量
  | 'id-reuse-remap' // 旧编号/行 id 重用，已改挂稳定身份
  | 'duplicate-voucher' // 同一凭据重复对账
  | 'version-guard' // 更高版本存档无法启用
  | 'unresolved-link' // 归还明细无法唯一归属调用

export interface ConflictRecord {
  conflictId: string
  at: string
  kind: ConflictKind
  module?: string
  identity?: string
  detail: string
  incoming?: unknown
  kept?: unknown
}

export interface CallRecord {
  callCode: string
  rowId: number
  material: string
  applied: number
  status: string
  origin: 'legacy' | 'new'
  /** 可核对别名：旧调用编号、旧界面里的装备名等，解析时只在唯一时命中。 */
  aliases: string[]
  sameNameGroup: string
  createdAt?: string
}

/** 行级历史快照：恢复时保持历史实物明细可回查。 */
export interface RowRevision {
  at: string
  source: 'migration' | 'legacy-dump' | 'legacy-dump-stale' | 'vue' | 'reconcile' | 'reset'
  identityKey: string
  row: EntryRow
}

export interface ArchiveEnvelope {
  format: typeof ARCHIVE_FORMAT
  version: number
  createdAt: string
  updatedAt: string
  migratedAt?: string
  /** 最近一次迁移/合并时观察到的旧台账原文指纹。 */
  legacyHash?: string
  journal: MigrationJournal
  /** 与旧结构兼容的业务表投影，Workbench 各模块仍直接读写它。 */
  modules: Record<string, EntryRow[]>
  /** 稳定调用索引：callCode -> 调用单。 */
  callIndex: Record<string, CallRecord>
  /** 归还批次事实（结算依据）。 */
  batches: ReturnBatch[]
  /** 仓库台账流水：出库/入库，append-only，入库按凭据幂等。 */
  warehouse: WarehouseEntry[]
  conflicts: ConflictRecord[]
  /** 行历史快照，键为稳定身份键。 */
  rowRevisions: Record<string, RowRevision[]>
  /** 稳定身份键 -> 模块内当前行 id（处理 id 重用）。 */
  identityIndex: Record<string, { module: string; id: number | string }>
  revision: number
}

export interface VoucherInput {
  voucherId: string
  callCode: string
  material?: string
  /** 凭据记载的核定数量；结算永远不能超过它。 */
  certifiedQuantity: number
  /** 扫描/登记时填报的数量；超过核定值时按核定值封顶。 */
  scannedQuantity?: number
  lossQuantity?: number
  receiptId?: string
  issuedAt?: string
  evidence?: BatchEvidence
  note?: string
  returnedBy?: string
  receivedBy?: string
}

export interface CallInput {
  callCode: string
  material: string
  quantity: number
  purpose?: string
  unit?: string
  applicant?: string
  approver?: string
  date?: string
  origin?: 'legacy' | 'new'
}

export interface CallBalance {
  callCode: string
  material: string
  applied: number
  /** 已到达、非草稿的归还批次合计（页面“可查余额”的归还侧）。 */
  returnedAccepted: number
  /** 已凭凭据对账并同步仓库的数量。 */
  returnedReconciled: number
  /** 可查余额 = 领用 - 已受理实退。 */
  outstanding: number
  /** 仓库台账中该单入库合计。 */
  warehouseInbound: number
  batches: ReturnBatch[]
}

export interface ReconcileResult {
  ok: boolean
  action: 'reconciled' | 'duplicate' | 'created-and-reconciled' | 'rejected'
  message: string
  batch?: ReturnBatch
  warehouseEntry?: WarehouseEntry
  settledQuantity: number
  capped: boolean
  balance?: CallBalance
}

export interface LegacySyncReport {
  changed: boolean
  hash?: string
  incomingModules: number
  inserted: number
  updated: number
  blocked: number
  remapped: number
  conflicts: ConflictRecord[]
}

export type LoadMode = 'versioned' | 'legacy-fallback' | 'seed'

export interface LoadResult {
  mode: LoadMode
  envelope?: ArchiveEnvelope
  legacy?: Record<string, EntryRow[]>
  journal?: MigrationJournal
  reason?: string
}

/** 存档版本比本程序新、无法启用时抛出；调用方应转入旧账只读。 */
export class ArchiveVersionTooNewError extends Error {
  constructor(
    public readonly actualVersion: number,
    public readonly supportedVersion: number,
  ) {
    super(`存档版本 v${actualVersion} 高于当前版本支持的 v${supportedVersion}，已保留旧账可读`)
    this.name = 'ArchiveVersionTooNewError'
  }
}

/** 新版存档当前不可写（例如处于旧账回退模式）。 */
export class ArchiveReadOnlyError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ArchiveReadOnlyError'
  }
}

/** 迁移在指定阶段被中断（模拟移动系统升级中断），续跑入口可恢复。 */
export class MigrationInterruptedError extends Error {
  constructor(public readonly stage: StageName) {
    super(`迁移在 ${stage} 阶段被中断，日志已保存，下次重开可从该阶段续跑`)
    this.name = 'MigrationInterruptedError'
  }
}
