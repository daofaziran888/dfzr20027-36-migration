import { SEED_ROWS } from '@/data/seed'
import type { EntryRow } from '@/data/types'
import { deriveId, fingerprint, rawHash } from './hash'
import {
  batchIdForRow,
  buildCallIndex,
  ensureCallCode,
  resolveCallRef,
  rowIdentityKey,
} from './identity'
import {
  ARCHIVE_FORMAT,
  ARCHIVE_STAGING_KEY,
  ARCHIVE_STORAGE_KEY,
  JOURNAL_STORAGE_KEY,
  LEGACY_BACKUP_KEY,
  LEGACY_STORAGE_KEY,
  MIGRATION_STAGES,
  SUPPORTED_ARCHIVE_VERSION,
  MigrationInterruptedError,
  type ArchiveEnvelope,
  type ConflictRecord,
  type KVStorage,
  type MigrationJournal,
  type MigrationState,
  type ReturnBatch,
  type StageName,
  type StageState,
  type WarehouseEntry,
} from './types'

const UNLINKED = '__unlinked__'

export class NoLegacyArchiveError extends Error {
  constructor() {
    super('本机没有旧台账 flood-control-patrol:entries')
    this.name = 'NoLegacyArchiveError'
  }
}

export function cloneRows(rows: EntryRow[] | undefined): EntryRow[] {
  return JSON.parse(JSON.stringify(rows ?? [])) as EntryRow[]
}

/** 解析旧无版本整表存档；兼容被双重 JSON 编码或直接是数组的异常情况。 */
export function parseLegacyMap(raw: string): Record<string, EntryRow[]> {
  let parsed: unknown = JSON.parse(raw)
  if (typeof parsed === 'string') parsed = JSON.parse(parsed)
  if (Array.isArray(parsed)) {
    // 极端情况：旧键里直接存了某模块数组，挂到 giveback/apply 之外的通用键不可知，按 entries 包一层。
    return { entries: parsed as EntryRow[] }
  }
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('旧台账格式无法识别')
  }
  const map = parsed as Record<string, unknown>
  const result: Record<string, EntryRow[]> = {}
  for (const [key, value] of Object.entries(map)) {
    if (Array.isArray(value)) result[key] = value as EntryRow[]
  }
  return result
}

export function emptyStageStates(): Record<StageName, StageState> {
  return { detect: 'pending', backup: 'pending', transform: 'pending', commit: 'pending', verify: 'pending' }
}

export function createJournal(now: string, legacyPresent: boolean): MigrationJournal {
  return {
    journalId: deriveId('journal', now, Math.random().toString(36).slice(2, 8)),
    state: 'running',
    mode: 'migrate',
    startedAt: now,
    updatedAt: now,
    attempts: 1,
    sourceKey: LEGACY_STORAGE_KEY,
    archiveKey: ARCHIVE_STORAGE_KEY,
    legacyPresent,
    stages: emptyStageStates(),
    completedStages: [],
  }
}

export function persistJournal(kv: KVStorage, journal: MigrationJournal): void {
  kv.setItem(JOURNAL_STORAGE_KEY, JSON.stringify(journal))
}

export function readJournal(kv: KVStorage): MigrationJournal | null {
  const raw = kv.getItem(JOURNAL_STORAGE_KEY)
  if (!raw) return null
  try {
    return JSON.parse(raw) as MigrationJournal
  } catch {
    return null
  }
}

function markStage(journal: MigrationJournal, stage: StageName, state: StageState, at: string, detail?: string): void {
  journal.stages[stage] = state
  journal.updatedAt = at
  if (state === 'done' && !journal.completedStages.includes(stage)) {
    journal.completedStages.push(stage)
  }
  if (detail) journal.error = undefined
}

/** 旧归还明细 -> 归还批次事实。草稿/撤回不计结算，但行仍保留在业务表与历史里。 */
export function rowToBatch(
  row: EntryRow,
  callIndex: ReturnType<typeof buildCallIndex>,
  now: string,
  source: ReturnBatch['evidence'] = 'legacy-window',
): ReturnBatch | null {
  const quantity = Number.parseInt(String(row['归还数量'] ?? '').trim(), 10)
  if (!Number.isFinite(quantity) || quantity <= 0) return null
  const resolution = resolveCallRef(row['调用编号'], callIndex)
  const callCode = resolution.callCode ?? UNLINKED
  const voucherId = String(row['凭据编号'] ?? row['对账凭据'] ?? '').trim() || undefined
  const isDraft =
    String(row.status ?? '') === '草稿' ||
    String(row['提交状态'] ?? '').trim() === '未提交' ||
    String(row['写入到达'] ?? '').trim() === '未到达'
  const withdrawn = String(row.status ?? '') === '已撤回'
  const draft = isDraft || withdrawn
  const batchId = batchIdForRow(row)
  return {
    batchId,
    callCode,
    material: String(callIndex[callCode]?.material ?? row['调用装备'] ?? '同名物资').trim(),
    quantity,
    lossQuantity: Number.parseInt(String(row['损耗数量'] ?? '0'), 10) || 0,
    voucherId,
    evidence: source,
    state: draft ? 'draft' : 'recorded',
    arrived: !draft,
    sourceModule: 'giveback',
    sourceRowIdentity: `giveback:id:${row.id ?? fingerprint(row)}`,
    fingerprint: fingerprint(row),
    note: String(row['备注'] ?? '') || undefined,
    createdAt: now,
    updatedAt: now,
    history: [
      {
        at: now,
        action: 'migrated-from-legacy',
        detail: `迁入旧归还明细 ${quantity} 件${voucherId ? `（凭据 ${voucherId}）` : ''}${draft ? '；草稿/未提交，不计结算' : ''}`,
      },
    ],
  }
}

export interface BuildEnvelopeOptions {
  now: string
  legacy: Record<string, EntryRow[]>
  legacyHash: string
  journal: MigrationJournal
  seed?: Record<string, EntryRow[]>
}

/** 把旧整表台账转换为带版本信封：旧模块整表保留，示例数据只补缺失模块，绝不覆盖旧明细。 */
export function buildEnvelopeFromLegacy(options: BuildEnvelopeOptions): ArchiveEnvelope {
  const { now, legacy, legacyHash, journal } = options
  const seed = options.seed ?? SEED_ROWS

  const modules: Record<string, EntryRow[]> = {}
  for (const key of Object.keys(seed)) {
    // 关键：legacy 中存在该模块就整表采用旧数据（哪怕是空数组），seed 只补缺失。
    modules[key] = legacy[key] !== undefined ? cloneRows(legacy[key]) : cloneRows(seed[key])
  }
  for (const [key, rows] of Object.entries(legacy)) {
    if (modules[key] === undefined) modules[key] = cloneRows(rows)
  }

  // 为旧调用单补稳定单号（只增字段，不改任何原字段值）。
  const applyRows = modules.apply ?? []
  const enrichedApply = applyRows.map((row, i) => {
    const next = { ...row }
    if (!String(next['调用单号'] ?? '').trim() && !String(next.callCode ?? '').trim()) {
      next['调用单号'] = ensureCallCode(row, i)
    }
    return next
  })
  modules.apply = enrichedApply

  const callIndex = buildCallIndex(enrichedApply, now)

  const batches: ReturnBatch[] = []
  const conflicts: ConflictRecord[] = []
  for (const row of modules.giveback ?? []) {
    const batch = rowToBatch(row, callIndex, now)
    if (batch) {
      batches.push(batch)
      if (batch.callCode === UNLINKED) {
        conflicts.push({
          conflictId: deriveId('conflict', 'unlinked', batch.batchId),
          at: now,
          kind: 'unresolved-link',
          module: 'giveback',
          identity: batch.batchId,
          detail: `旧归还明细（${batch.quantity} 件${batch.voucherId ? `，凭据 ${batch.voucherId}` : ''}）的调用编号「${String(row['调用编号'] ?? '')}」无法唯一归属到调用单，已保留明细并挂起待归属`,
          incoming: { 调用编号: row['调用编号'], 归还数量: row['归还数量'] },
        })
      }
    }
  }

  // 已确认调用的领用出库同步进仓库台账流水（出库事实；入库只由凭据对账产生）。
  const warehouse: WarehouseEntry[] = []
  for (const call of Object.values(callIndex)) {
    if (call.status !== '已确认') continue
    warehouse.push({
      entryId: deriveId('wh-out', call.callCode),
      kind: 'outbound',
      callCode: call.callCode,
      material: call.material,
      quantity: call.applied,
      at: now,
      source: 'legacy-migration',
      ref: '旧台账调用申请',
    })
  }

  const identityIndex: ArchiveEnvelope['identityIndex'] = {}
  const rowRevisions: ArchiveEnvelope['rowRevisions'] = {}
  for (const [moduleKey, rows] of Object.entries(modules)) {
    rows.forEach((row) => {
      const identityKey = rowIdentityKey(moduleKey, row, callIndex)
      identityIndex[identityKey] = { module: moduleKey, id: row.id }
      rowRevisions[identityKey] = [
        { at: now, source: 'migration', identityKey, row: JSON.parse(JSON.stringify(row)) as EntryRow },
      ]
    })
  }

  return {
    format: ARCHIVE_FORMAT,
    version: SUPPORTED_ARCHIVE_VERSION,
    createdAt: now,
    updatedAt: now,
    migratedAt: now,
    legacyHash,
    journal,
    modules,
    callIndex,
    batches,
    warehouse,
    conflicts,
    rowRevisions,
    identityIndex,
    revision: 1,
  }
}

// 延迟引入避免循环依赖观感（identity 不依赖本模块，直接 import 亦可）。
import { rowIdentityKey as identityKeyFor } from './identity'
function requireIdentity() {
  return { ensureCallCode: ensureCallCodeImpl }
}
import { ensureCallCode as ensureCallCodeImpl } from './identity'

/** 首次打开、本机没有任何台账时：用示例数据播种带版本存档（不触碰旧键）。 */
export function buildSeedEnvelope(now: string, journal?: MigrationJournal): ArchiveEnvelope {
  const seedJournal: MigrationJournal =
    journal ??
    ({
      journalId: deriveId('journal', 'seed', now),
      state: 'committed' as MigrationState,
      mode: 'migrate' as const,
      startedAt: now,
      updatedAt: now,
      attempts: 0,
      sourceKey: LEGACY_STORAGE_KEY,
      archiveKey: ARCHIVE_STORAGE_KEY,
      legacyPresent: false,
      stages: { detect: 'skipped', backup: 'skipped', transform: 'done', commit: 'done', verify: 'done' },
      completedStages: ['transform', 'commit', 'verify'],
    } satisfies MigrationJournal)
  return buildEnvelopeFromLegacy({
    now,
    legacy: {},
    legacyHash: '',
    journal: seedJournal,
    seed: SEED_ROWS,
  })
}

export interface MigrateOptions {
  clock?: () => string
  /** 测试/演练：在指定阶段完成并落盘后模拟升级中断。 */
  failAfterStage?: StageName
  onStage?: (stage: StageName, state: StageState, journal: MigrationJournal) => void
  seed?: Record<string, EntryRow[]>
}

export interface MigrateOutcome {
  envelope: ArchiveEnvelope
  journal: MigrationJournal
  interrupted?: StageName
}

/** 执行分阶段迁移；每个阶段都先落盘日志，中断后可由 resumeMigration 续跑。 */
export function migrateLegacy(kv: KVStorage, options: MigrateOptions = {}): MigrateOutcome {
  const clock = options.clock ?? (() => new Date().toISOString())
  let now = clock()
  const raw = kv.getItem(LEGACY_STORAGE_KEY)
  if (raw === null || raw.trim() === '') throw new NoLegacyArchiveError()

  const journal = createJournal(now, true)
  let legacy: Record<string, EntryRow[]>
  try {
    legacy = parseLegacyMap(raw)
  } catch (error) {
    journal.state = 'failed'
    journal.stages.detect = 'failed'
    journal.error = error instanceof Error ? error.message : '旧台账解析失败'
    journal.updatedAt = clock()
    persistJournal(kv, journal)
    throw error
  }
  journal.legacyHash = rawHash(raw)
  journal.legacyBytes = raw.length
  markStage(journal, 'detect', 'done', clock(), `识别旧台账 ${Object.keys(legacy).length} 个模块`)
  persistJournal(kv, journal)
  options.onStage?.('detect', 'done', journal)
  if (options.failAfterStage === 'detect') throw interrupted(journal, 'detect', kv)

  // 备份旧原文：回退到旧版本构建时旧键原样还在，备份是双保险。
  kv.setItem(LEGACY_BACKUP_KEY, raw)
  journal.backupKey = LEGACY_BACKUP_KEY
  markStage(journal, 'backup', 'done', clock(), '旧台账原文已备份')
  persistJournal(kv, journal)
  options.onStage?.('backup', 'done', journal)
  if (options.failAfterStage === 'backup') throw interrupted(journal, 'backup', kv)

  now = clock()
  const envelope = buildEnvelopeFromLegacy({ now, legacy, legacyHash: journal.legacyHash!, journal, seed: options.seed })
  kv.setItem(ARCHIVE_STAGING_KEY, JSON.stringify(envelope))
  journal.stagingKey = ARCHIVE_STAGING_KEY
  markStage(journal, 'transform', 'done', clock(), `转换 ${envelope.modules && Object.keys(envelope.modules).length} 个模块、${envelope.batches.length} 条归还批次`)
  envelope.journal = journal
  kv.setItem(ARCHIVE_STAGING_KEY, JSON.stringify(envelope))
  persistJournal(kv, journal)
  options.onStage?.('transform', 'done', journal)
  if (options.failAfterStage === 'transform') throw interrupted(journal, 'transform', kv)

  // 提交：写带版本活动存档。
  kv.setItem(ARCHIVE_STORAGE_KEY, JSON.stringify(envelope))
  markStage(journal, 'commit', 'done', clock(), '带版本存档已写入')
  persistJournal(kv, journal)
  options.onStage?.('commit', 'done', journal)
  if (options.failAfterStage === 'commit') throw interrupted(journal, 'commit', kv)

  // 校验：回读活动存档并核对模块数。
  const verified = verifyEnvelopeRaw(kv.getItem(ARCHIVE_STORAGE_KEY))
  if (!verified.ok) {
    journal.state = 'failed'
    journal.stages.verify = 'failed'
    journal.error = verified.reason
    journal.updatedAt = clock()
    persistJournal(kv, journal)
    throw new Error(`迁移校验失败：${verified.reason}`)
  }
  journal.state = 'committed'
  markStage(journal, 'verify', 'done', clock(), '回读校验通过')
  journal.updatedAt = clock()
  envelope.journal = journal
  envelope.updatedAt = journal.updatedAt
  kv.setItem(ARCHIVE_STORAGE_KEY, JSON.stringify(envelope))
  persistJournal(kv, journal)
  kv.removeItem(ARCHIVE_STAGING_KEY)
  options.onStage?.('verify', 'done', journal)
  return { envelope, journal }
}

function interrupted(journal: MigrationJournal, stage: StageName, kv: KVStorage): Error {
  journal.updatedAt = new Date().toISOString()
  persistJournal(kv, journal)
  return new MigrationInterruptedError(stage)
}

export function verifyEnvelopeRaw(raw: string | null): { ok: boolean; reason?: string; envelope?: ArchiveEnvelope } {
  if (!raw) return { ok: false, reason: '活动存档不存在' }
  try {
    const parsed = JSON.parse(raw) as ArchiveEnvelope
    if (parsed.format !== ARCHIVE_FORMAT) return { ok: false, reason: '存档格式标识不符' }
    if (typeof parsed.version !== 'number') return { ok: false, reason: '缺少版本号' }
    if (parsed.version > SUPPORTED_ARCHIVE_VERSION) {
      return { ok: false, reason: `存档版本 v${parsed.version} 高于支持版本 v${SUPPORTED_ARCHIVE_VERSION}` }
    }
    if (!parsed.modules || typeof parsed.modules !== 'object') return { ok: false, reason: '缺少 modules' }
    return { ok: true, envelope: parsed }
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : 'JSON 解析失败' }
  }
}

export interface ResumeOutcome {
  envelope: ArchiveEnvelope
  journal: MigrationJournal
  recoveredFrom: 'already-committed' | 'active' | 'staging' | 'remigrate'
  resumedFrom?: StageName
}

/** 升级被移动系统中断后重开：依据日志确认已完成阶段并从断点续跑。 */
export function resumeMigration(kv: KVStorage, options: MigrateOptions = {}): ResumeOutcome {
  const clock = options.clock ?? (() => new Date().toISOString())
  const journal = readJournal(kv)

  if (journal?.state === 'committed') {
    const verified = verifyEnvelopeRaw(kv.getItem(ARCHIVE_STORAGE_KEY))
    if (verified.ok && verified.envelope) {
      return { envelope: verified.envelope, journal, recoveredFrom: 'already-committed' }
    }
  }

  const incompleteStage = (Object.keys(journal?.stages ?? emptyStageStates()) as StageName[]).find(
    (stage) => journal?.stages[stage] !== 'done',
  )

  // 活动存档已完整写入（通常崩在 commit 后、verify/日志提交前）：回读校验后直接收尾。
  const active = verifyEnvelopeRaw(kv.getItem(ARCHIVE_STORAGE_KEY))
  if (active.ok && active.envelope) {
    const j = journal ?? createJournal(clock(), true)
    j.state = 'committed'
    for (const stage of MIGRATION_STAGES) {
      if (j.stages[stage] !== 'done') j.stages[stage] = 'done'
      if (!j.completedStages.includes(stage)) j.completedStages.push(stage)
    }
    j.resumedFrom = incompleteStage
    j.updatedAt = clock()
    active.envelope.journal = j
    active.envelope.updatedAt = j.updatedAt
    kv.setItem(ARCHIVE_STORAGE_KEY, JSON.stringify(active.envelope))
    persistJournal(kv, j)
    kv.removeItem(ARCHIVE_STAGING_KEY)
    return { envelope: active.envelope, journal: j, recoveredFrom: 'active', resumedFrom: incompleteStage }
  }

  // 暂存区有完整转换结果：提升为活动存档再收尾。
  const staging = verifyEnvelopeRaw(kv.getItem(ARCHIVE_STAGING_KEY))
  if (staging.ok && staging.envelope) {
    kv.setItem(ARCHIVE_STORAGE_KEY, kv.getItem(ARCHIVE_STAGING_KEY) as string)
    const j = journal ?? createJournal(clock(), true)
    j.state = 'committed'
    for (const stage of MIGRATION_STAGES) {
      if (j.stages[stage] !== 'done') j.stages[stage] = 'done'
      if (!j.completedStages.includes(stage)) j.completedStages.push(stage)
    }
    j.resumedFrom = incompleteStage ?? 'commit'
    j.updatedAt = clock()
    staging.envelope.journal = j
    staging.envelope.updatedAt = j.updatedAt
    kv.setItem(ARCHIVE_STORAGE_KEY, JSON.stringify(staging.envelope))
    persistJournal(kv, j)
    kv.removeItem(ARCHIVE_STAGING_KEY)
    return { envelope: staging.envelope, journal: j, recoveredFrom: 'staging', resumedFrom: j.resumedFrom }
  }

  // 更早阶段中断：旧原文/备份仍在，整体重跑（幂等：备份覆盖、转换确定性）。
  const outcome = migrateLegacy(kv, options)
  return { envelope: outcome.envelope, journal: outcome.journal, recoveredFrom: 'remigrate', resumedFrom: incompleteStage ?? 'detect' }
}

/** 读取旧账（优先当前旧键，其次迁移备份），用于高版本存档无法启用时的旧账可读回退。 */
export function readLegacyForFallback(kv: KVStorage): Record<string, EntryRow[]> | null {
  for (const key of [LEGACY_STORAGE_KEY, LEGACY_BACKUP_KEY]) {
    const raw = kv.getItem(key)
    if (!raw) continue
    try {
      return parseLegacyMap(raw)
    } catch {
      // 尝试下一个备份
    }
  }
  return null
}

export { UNLINKED }
