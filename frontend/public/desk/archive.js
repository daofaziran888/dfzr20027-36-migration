/**
 * 手机端 /desk 迁移页使用的版本化离线存档核心（纯 ESM，无构建依赖）。
 * 与 src/archive 的 TypeScript 实现保持同一套不变量：
 *  - 识别旧无版本键 flood-control-patrol:entries；
 *  - 分阶段迁移 + 日志断点续跑 + 旧原文备份；
 *  - 更高版本存档无法启用时回退旧账只读；
 *  - 旧整表回写按稳定身份合并，绝不整表覆盖；
 *  - 归还凭对账凭据幂等结算，仓库入库按凭据号去重；
 *  - 同名物资按稳定调用单号区分，旧编号重用不串批；草稿不计结算。
 */

export const KEYS = {
  legacy: 'flood-control-patrol:entries',
  archive: 'flood-control-patrol:archive',
  staging: 'flood-control-patrol:archive:staging',
  journal: 'flood-control-patrol:migration-journal',
  backup: 'flood-control-patrol:entries:backup',
}
export const FORMAT = 'flood-control-patrol:archive'
export const SUPPORTED_VERSION = 1
export const STAGES = ['detect', 'backup', 'transform', 'commit', 'verify']

export class MemoryKV {
  constructor() { this.map = new Map() }
  getItem(k) { return this.map.has(k) ? this.map.get(k) : null }
  setItem(k, v) { this.map.set(k, String(v)) }
  removeItem(k) { this.map.delete(k) }
  keys() { return [...this.map.keys()] }
  dump() { return Object.fromEntries(this.map.entries()) }
}

export function browserKV() {
  if (typeof window !== 'undefined' && window.localStorage) return window.localStorage
  return new MemoryKV()
}

export function fnv1aHex(input) {
  let hash = 0x811c9dc5
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}

export function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value ?? null)
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`
}
export const fingerprint = (v) => fnv1aHex(stableStringify(v))
export const rawHash = (raw) => fnv1aHex(raw)
export const deriveId = (prefix, ...parts) => `${prefix}-${fnv1aHex(parts.map((p) => String(p ?? '')).join('|'))}`
export const nowIso = (clock) => (clock ? clock() : new Date().toISOString())
export const posInt = (v) => {
  const n = typeof v === 'number' ? v : parseInt(String(v ?? '').trim(), 10)
  return Number.isFinite(n) ? n : NaN
}
const clone = (v) => JSON.parse(JSON.stringify(v))
const normMaterial = (v) =>
  String(v ?? '').replace(/\s+/g, '').replace(/[（]/g, '(').replace(/[）]/g, ')').trim()
const rowNum = (row, field) => {
  const n = parseInt(String(row[field] ?? '').trim(), 10)
  return Number.isFinite(n) ? n : 0
}
const STATUS_RANK = { 草稿: 0, 已撤回: 1, 待确认: 2, 已确认: 3 }
const statusRank = (s) => STATUS_RANK[String(s ?? '')] ?? 1

export function parseLegacyMap(raw) {
  let parsed = JSON.parse(raw)
  if (typeof parsed === 'string') parsed = JSON.parse(parsed)
  if (Array.isArray(parsed)) return { entries: parsed }
  if (!parsed || typeof parsed !== 'object') throw new Error('旧台账格式无法识别')
  const out = {}
  for (const [k, v] of Object.entries(parsed)) if (Array.isArray(v)) out[k] = v
  return out
}

function ensureCallCode(row, index) {
  for (const field of ['调用单号', 'callCode', '单据编号']) {
    const v = String(row[field] ?? '').trim()
    if (v) return v
  }
  const legacyRef = String(row['调用编号'] ?? '').trim()
  if (legacyRef && !normMaterial(legacyRef).includes(normMaterial(row['调用装备']))) return legacyRef
  const material = normMaterial(row['调用装备']) || 'call'
  return `AUTO-${fingerprint(`${row.id ?? index}|${material}|${rowNum(row, '调用数量')}`).slice(0, 10)}`
}

export function buildCallIndex(applyRows, now) {
  const index = {}
  applyRows.forEach((row, i) => {
    const callCode = ensureCallCode(row, i)
    const material = String(row['调用装备'] ?? '').trim()
    const group = normMaterial(material)
    const aliases = new Set([callCode])
    for (const field of ['调用单号', 'callCode', '单据编号', '调用编号']) {
      const v = String(row[field] ?? '').trim()
      if (v) aliases.add(v)
    }
    if (material) aliases.add(material)
    if (row.id !== undefined) aliases.add(`row:${row.id}`)
    let code = callCode
    if (index[code]) code = `${callCode}#${i + 1}`
    index[code] = {
      callCode: code, rowId: Number(row.id) || i + 1, material,
      applied: rowNum(row, '调用数量'), status: String(row.status ?? ''),
      origin: 'legacy', aliases: [...aliases], sameNameGroup: group || code, createdAt: now,
    }
  })
  return index
}

export function resolveCallRef(ref, callIndex) {
  const raw = String(ref ?? '').trim()
  if (!raw) return { candidates: [], reason: '归还记录缺少调用编号' }
  if (callIndex[raw]) return { callCode: raw, candidates: [raw] }
  const exact = Object.values(callIndex).filter((r) => r.aliases.some((a) => a === raw)).map((r) => r.callCode)
  if (exact.length === 1) return { callCode: exact[0], candidates: exact }
  if (exact.length > 1) return { ambiguous: true, candidates: exact, reason: `调用编号「${raw}」匹配多份独立调用，必须用原调用单号办理` }
  const n = normMaterial(raw)
  const nameHits = Object.values(callIndex).filter((r) => normMaterial(r.material) === n || r.sameNameGroup === n)
  if (nameHits.length === 1) return { callCode: nameHits[0].callCode, candidates: [nameHits[0].callCode] }
  if (nameHits.length > 1) return { ambiguous: true, candidates: nameHits.map((r) => r.callCode), reason: '同名物资对应多份调用，不能按物资名核销' }
  const fuzzy = Object.values(callIndex).filter((r) => raw.includes(r.material) || r.material.includes(raw))
  if (fuzzy.length === 1) return { callCode: fuzzy[0].callCode, candidates: [fuzzy[0].callCode] }
  if (fuzzy.length > 1) return { ambiguous: true, candidates: fuzzy.map((r) => r.callCode), reason: '旧引用模糊匹配多份调用' }
  return { candidates: [], reason: `找不到调用「${raw}」对应的原调用单` }
}

export function rowIdentityKey(moduleKey, row, callIndex) {
  if (moduleKey === 'apply') {
    const code = String(row['调用单号'] ?? row.callCode ?? '').trim()
    if (code) return `apply:call:${code}`
    return `apply:id:${row.id ?? fingerprint(row)}`
  }
  if (moduleKey === 'giveback') {
    const voucher = String(row['凭据编号'] ?? row['对账凭据'] ?? '').trim()
    if (voucher) return `giveback:voucher:${voucher}`
    const ref = String(row['调用编号'] ?? '').trim()
    if (ref && callIndex) {
      const r = resolveCallRef(ref, callIndex)
      if (r.callCode) return `giveback:call:${r.callCode}:qty:${String(row['归还数量'] ?? '')}:date:${String(row['归还日期'] ?? '')}`
    }
    if (ref) return `giveback:ref:${fingerprint(ref)}:qty:${String(row['归还数量'] ?? '')}`
    return `giveback:id:${row.id ?? fingerprint(row)}`
  }
  return `${moduleKey}:id:${row.id ?? fingerprint(row)}`
}

const batchIdForRow = (row) => {
  const voucher = String(row['凭据编号'] ?? row['对账凭据'] ?? '').trim()
  return voucher ? `batch:voucher:${voucher}` : `batch:row:${fingerprint(row)}`
}

function emptyStages() {
  return { detect: 'pending', backup: 'pending', transform: 'pending', commit: 'pending', verify: 'pending' }
}
function newJournal(now, present) {
  return {
    journalId: deriveId('journal', now, Math.random().toString(36).slice(2, 8)),
    state: 'running', mode: 'migrate', startedAt: now, updatedAt: now, attempts: 1,
    sourceKey: KEYS.legacy, archiveKey: KEYS.archive, legacyPresent: present,
    stages: emptyStages(), completedStages: [],
  }
}
function persistJournal(kv, j) { kv.setItem(KEYS.journal, JSON.stringify(j)) }
function readJournal(kv) {
  const raw = kv.getItem(KEYS.journal)
  if (!raw) return null
  try { return JSON.parse(raw) } catch { return null }
}
function markStage(j, stage, state, at) {
  j.stages[stage] = state
  j.updatedAt = at
  if (state === 'done' && !j.completedStages.includes(stage)) j.completedStages.push(stage)
}

export function rowToBatch(row, callIndex, now, evidence = 'legacy-window') {
  const quantity = parseInt(String(row['归还数量'] ?? '').trim(), 10)
  if (!Number.isFinite(quantity) || quantity <= 0) return null
  const resolution = resolveCallRef(row['调用编号'], callIndex)
  const callCode = resolution.callCode || '__unlinked__'
  const voucherId = String(row['凭据编号'] ?? row['对账凭据'] ?? '').trim() || undefined
  const isDraft =
    String(row.status ?? '') === '草稿' ||
    String(row['提交状态'] ?? '').trim() === '未提交' ||
    String(row['写入到达'] ?? '').trim() === '未到达'
  const withdrawn = String(row.status ?? '') === '已撤回'
  const draft = isDraft || withdrawn
  return {
    batchId: batchIdForRow(row), callCode,
    material: String(callIndex[callCode]?.material ?? row['调用装备'] ?? '同名物资').trim(),
    quantity, lossQuantity: parseInt(String(row['损耗数量'] ?? '0'), 10) || 0,
    voucherId, evidence, state: draft ? 'draft' : 'recorded', arrived: !draft,
    sourceModule: 'giveback', sourceRowIdentity: `giveback:id:${row.id ?? fingerprint(row)}`,
    fingerprint: fingerprint(row), note: String(row['备注'] ?? '') || undefined,
    createdAt: now, updatedAt: now,
    history: [{ at: now, action: 'migrated-from-legacy', detail: `迁入旧归还明细 ${quantity} 件${voucherId ? `（凭据 ${voucherId}）` : ''}${draft ? '；草稿/未提交，不计结算' : ''}` }],
  }
}

export function buildEnvelopeFromLegacy({ now, legacy, legacyHash, journal, seed }) {
  const modules = {}
  const seedMap = seed ?? {}
  for (const key of Object.keys(seedMap)) modules[key] = legacy[key] !== undefined ? clone(legacy[key]) : clone(seedMap[key])
  for (const [key, rows] of Object.entries(legacy)) if (modules[key] === undefined) modules[key] = clone(rows)

  modules.apply = (modules.apply ?? []).map((row, i) => {
    const next = { ...row }
    if (!String(next['调用单号'] ?? '').trim() && !String(next.callCode ?? '').trim()) next['调用单号'] = ensureCallCode(row, i)
    return next
  })
  const callIndex = buildCallIndex(modules.apply ?? [], now)
  const batches = []
  const conflicts = []
  for (const row of modules.giveback ?? []) {
    const b = rowToBatch(row, callIndex, now)
    if (b) {
      batches.push(b)
      if (b.callCode === '__unlinked__') {
        conflicts.push({ conflictId: deriveId('conflict', 'unlinked', b.batchId), at: now, kind: 'unresolved-link', module: 'giveback', identity: b.batchId, detail: `旧归还明细（${b.quantity} 件）调用编号无法唯一归属，已保留待确认` })
      }
    }
  }
  const warehouse = []
  for (const call of Object.values(callIndex)) {
    if (call.status !== '已确认') continue
    warehouse.push({ entryId: deriveId('wh-out', call.callCode), kind: 'outbound', callCode: call.callCode, material: call.material, quantity: call.applied, at: now, source: 'legacy-migration', ref: '旧台账调用申请' })
  }
  const identityIndex = {}
  const rowRevisions = {}
  for (const [mk, rows] of Object.entries(modules)) {
    for (const row of rows) {
      const key = rowIdentityKey(mk, row, callIndex)
      identityIndex[key] = { module: mk, id: row.id }
      rowRevisions[key] = [{ at: now, source: 'migration', identityKey: key, row: clone(row) }]
    }
  }
  return {
    format: FORMAT, version: SUPPORTED_VERSION, createdAt: now, updatedAt: now, migratedAt: now,
    legacyHash, journal, modules, callIndex, batches, warehouse, conflicts, rowRevisions, identityIndex, revision: 1,
  }
}

export function buildSeedEnvelope(now, seed) {
  const journal = {
    journalId: deriveId('journal', 'seed', now), state: 'committed', mode: 'migrate',
    startedAt: now, updatedAt: now, attempts: 0, sourceKey: KEYS.legacy, archiveKey: KEYS.archive,
    legacyPresent: false, stages: { detect: 'skipped', backup: 'skipped', transform: 'done', commit: 'done', verify: 'done' },
    completedStages: ['transform', 'commit', 'verify'],
  }
  return buildEnvelopeFromLegacy({ now, legacy: {}, legacyHash: '', journal, seed })
}

export class MigrationInterrupted extends Error {
  constructor(stage) { super(`迁移在 ${stage} 阶段被中断，日志已保存`); this.name = 'MigrationInterrupted'; this.stage = stage }
}

export function migrateLegacy(kv, options = {}) {
  const clock = options.clock ?? (() => new Date().toISOString())
  const raw = kv.getItem(KEYS.legacy)
  if (raw === null || raw.trim() === '') throw new Error('本机没有旧台账')
  const journal = newJournal(clock(), true)
  let legacy
  try { legacy = parseLegacyMap(raw) } catch (e) {
    journal.state = 'failed'; journal.stages.detect = 'failed'; journal.error = e.message; journal.updatedAt = clock(); persistJournal(kv, journal); throw e
  }
  journal.legacyHash = rawHash(raw); journal.legacyBytes = raw.length
  markStage(journal, 'detect', 'done', clock(), `识别 ${Object.keys(legacy).length} 个模块`)
  persistJournal(kv, journal)
  if (options.failAfterStage === 'detect') { persistJournal(kv, journal); throw new MigrationInterrupted('detect') }

  kv.setItem(KEYS.backup, raw)
  journal.backupKey = KEYS.backup
  markStage(journal, 'backup', 'done', clock(), '旧原文已备份')
  persistJournal(kv, journal)
  if (options.failAfterStage === 'backup') { persistJournal(kv, journal); throw new MigrationInterrupted('backup') }

  const now = clock()
  const envelope = buildEnvelopeFromLegacy({ now, legacy, legacyHash: journal.legacyHash, journal, seed: options.seed })
  kv.setItem(KEYS.staging, JSON.stringify(envelope))
  journal.stagingKey = KEYS.staging
  markStage(journal, 'transform', 'done', clock(), `转换 ${Object.keys(envelope.modules).length} 模块、${envelope.batches.length} 批次`)
  envelope.journal = journal
  kv.setItem(KEYS.staging, JSON.stringify(envelope))
  persistJournal(kv, journal)
  if (options.failAfterStage === 'transform') { persistJournal(kv, journal); throw new MigrationInterrupted('transform') }

  kv.setItem(KEYS.archive, JSON.stringify(envelope))
  markStage(journal, 'commit', 'done', clock(), '版本存档已写入')
  persistJournal(kv, journal)
  if (options.failAfterStage === 'commit') { persistJournal(kv, journal); throw new MigrationInterrupted('commit') }

  const checked = verifyRaw(kv.getItem(KEYS.archive))
  if (!checked.ok) { journal.state = 'failed'; journal.stages.verify = 'failed'; journal.error = checked.reason; persistJournal(kv, journal); throw new Error(`迁移校验失败：${checked.reason}`) }
  journal.state = 'committed'
  markStage(journal, 'verify', 'done', clock(), '回读校验通过')
  journal.updatedAt = clock()
  envelope.journal = journal; envelope.updatedAt = journal.updatedAt
  kv.setItem(KEYS.archive, JSON.stringify(envelope))
  persistJournal(kv, journal)
  kv.removeItem(KEYS.staging)
  return { envelope, journal }
}

export function verifyRaw(raw) {
  if (!raw) return { ok: false, reason: '活动存档不存在' }
  try {
    const p = JSON.parse(raw)
    if (p.format !== FORMAT) return { ok: false, reason: '格式标识不符' }
    if (typeof p.version !== 'number') return { ok: false, reason: '缺少版本号' }
    if (p.version > SUPPORTED_VERSION) return { ok: false, reason: `版本 v${p.version} 高于支持 v${SUPPORTED_VERSION}` }
    if (!p.modules) return { ok: false, reason: '缺少 modules' }
    return { ok: true, envelope: p }
  } catch (e) { return { ok: false, reason: e.message } }
}

export function resumeMigration(kv, options = {}) {
  const clock = options.clock ?? (() => new Date().toISOString())
  const journal = readJournal(kv)
  if (journal?.state === 'committed') {
    const checked = verifyRaw(kv.getItem(KEYS.archive))
    if (checked.ok) return { envelope: checked.envelope, journal, recoveredFrom: 'already-committed' }
  }
  const incomplete = STAGES.find((s) => journal?.stages[s] !== 'done')
  const active = verifyRaw(kv.getItem(KEYS.archive))
  if (active.ok) {
    const j = journal ?? newJournal(clock(), true)
    j.state = 'committed'
    for (const s of STAGES) { if (j.stages[s] !== 'done') j.stages[s] = 'done'; if (!j.completedStages.includes(s)) j.completedStages.push(s) }
    j.resumedFrom = incomplete; j.updatedAt = clock()
    active.envelope.journal = j; active.envelope.updatedAt = j.updatedAt
    kv.setItem(KEYS.archive, JSON.stringify(active.envelope)); persistJournal(kv, j); kv.removeItem(KEYS.staging)
    return { envelope: active.envelope, journal: j, recoveredFrom: 'active', resumedFrom: incomplete }
  }
  const staging = verifyRaw(kv.getItem(KEYS.staging))
  if (staging.ok) {
    kv.setItem(KEYS.archive, kv.getItem(KEYS.staging))
    const j = journal ?? newJournal(clock(), true)
    j.state = 'committed'
    for (const s of STAGES) { if (j.stages[s] !== 'done') j.stages[s] = 'done'; if (!j.completedStages.includes(s)) j.completedStages.push(s) }
    j.resumedFrom = incomplete ?? 'commit'; j.updatedAt = clock()
    staging.envelope.journal = j; staging.envelope.updatedAt = j.updatedAt
    kv.setItem(KEYS.archive, JSON.stringify(staging.envelope)); persistJournal(kv, j); kv.removeItem(KEYS.staging)
    return { envelope: staging.envelope, journal: j, recoveredFrom: 'staging', resumedFrom: j.resumedFrom }
  }
  const outcome = migrateLegacy(kv, options)
  return { envelope: outcome.envelope, journal: outcome.journal, recoveredFrom: 'remigrate', resumedFrom: incomplete ?? 'detect' }
}

export function readLegacyFallback(kv) {
  for (const key of [KEYS.legacy, KEYS.backup]) {
    const raw = kv.getItem(key)
    if (!raw) continue
    try { return parseLegacyMap(raw) } catch { /* next */ }
  }
  return null
}

/* ---------------- 对账与合并（纯函数，操作信封副本） ---------------- */

export function cloneEnv(env) { return clone(env) }

export function addConflict(env, c, now) {
  const record = { conflictId: deriveId('conflict', c.kind, c.identity ?? '', env.conflicts.length, now), at: now, ...c }
  env.conflicts.push(record)
  return record
}

export function balanceOf(env, callCode) {
  const call = env.callIndex[callCode]
  const batches = env.batches.filter((b) => b.callCode === callCode)
  const returnedAccepted = batches.filter((b) => b.state !== 'draft' && b.arrived).reduce((s, b) => s + b.quantity, 0)
  const returnedReconciled = batches.filter((b) => b.state === 'reconciled').reduce((s, b) => s + b.quantity, 0)
  const warehouseInbound = env.warehouse.filter((w) => w.kind === 'inbound' && w.callCode === callCode).reduce((s, w) => s + w.quantity, 0)
  const applied = call?.applied ?? 0
  return { callCode, material: call?.material ?? batches[0]?.material ?? '', applied, returnedAccepted, returnedReconciled, warehouseInbound, outstanding: applied - returnedAccepted, batches: [...batches].sort((a, b) => a.createdAt.localeCompare(b.createdAt)) }
}

export function listBalances(env) {
  return Object.keys(env.callIndex).map((c) => balanceOf(env, c)).sort((a, b) => a.callCode.localeCompare(b.callCode))
}

export function createCallInEnv(source, input, now) {
  const env = cloneEnv(source)
  const callCode = String(input.callCode ?? '').trim()
  const quantity = posInt(input.quantity)
  if (!callCode || !quantity || quantity <= 0) return { envelope: source, result: { ok: false, action: 'rejected', message: '调用单号/数量无效', settledQuantity: 0, capped: false } }
  if (env.callIndex[callCode]) return { envelope: source, created: false, result: { ok: true, action: 'duplicate', message: `调用单 ${callCode} 已存在`, settledQuantity: 0, capped: false, balance: balanceOf(env, callCode) } }
  const rows = env.modules.apply ?? (env.modules.apply = [])
  const nextId = rows.reduce((m, r) => Math.max(m, Number(r.id) || 0), 0) + 1
  const row = { id: nextId, status: '已确认', pending: false, abnormal: false, '调用单号': callCode, '调用装备': input.material, '调用数量': String(quantity), '调用目的': input.purpose ?? '', '调用单位': input.unit ?? '', '申请人': input.applicant ?? '', '审批人': input.approver ?? '', '调用日期': input.date ?? now.slice(0, 10) }
  rows.push(row)
  env.callIndex[callCode] = { callCode, rowId: nextId, material: input.material, applied: quantity, status: '已确认', origin: input.origin ?? 'new', aliases: [callCode, input.material], sameNameGroup: normMaterial(input.material) || callCode, createdAt: now }
  const key = rowIdentityKey('apply', row, env.callIndex)
  env.identityIndex[key] = { module: 'apply', id: nextId }
  env.rowRevisions[key] = [{ at: now, source: 'vue', identityKey: key, row: clone(row) }]
  const outId = deriveId('wh-out', callCode)
  if (!env.warehouse.some((w) => w.entryId === outId)) env.warehouse.push({ entryId: outId, kind: 'outbound', callCode, material: input.material, quantity, at: now, source: 'new-call', ref: input.purpose || '新增出库' })
  env.revision += 1; env.updatedAt = now
  return { envelope: env, created: true, result: { ok: true, action: 'reconciled', message: `调用 ${callCode} 已建档：领用 ${quantity} 件`, settledQuantity: quantity, capped: false, balance: balanceOf(env, callCode) } }
}

function upsertGiveback(env, batch, voucher, now) {
  const rows = env.modules.giveback ?? (env.modules.giveback = [])
  const voucherKey = batch.voucherId ? `giveback:voucher:${batch.voucherId}` : undefined
  let target
  if (voucherKey) {
    const m = env.identityIndex[voucherKey]
    if (m) target = rows.find((r) => Number(r.id) === Number(m.id))
    if (!target) target = rows.find((r) => String(r['凭据编号'] ?? '') === batch.voucherId)
  }
  if (!target && batch.sourceRowIdentity?.startsWith('giveback:id:')) {
    const id = Number(batch.sourceRowIdentity.slice('giveback:id:'.length))
    if (Number.isFinite(id)) target = rows.find((r) => Number(r.id) === id)
  }
  if (!target) target = rows.find((r) => String(r['调用编号'] ?? '') === batch.callCode && Number(r['归还数量']) === batch.quantity)
  if (target) {
    const key = rowIdentityKey('giveback', target, env.callIndex)
    target.status = '已确认'; target.pending = false; target.abnormal = false
    target['调用编号'] = batch.callCode; target['调用单号'] = batch.callCode
    target['归还数量'] = String(batch.quantity); target['损耗数量'] = String(batch.lossQuantity || voucher.lossQuantity || 0)
    target['归还日期'] = voucher.issuedAt?.slice(0, 10) ?? now.slice(0, 10)
    if (voucher.returnedBy) target['归还人'] = voucher.returnedBy
    if (voucher.receivedBy) target['接收人'] = voucher.receivedBy
    target['凭据编号'] = batch.voucherId ?? target['凭据编号'] ?? ''
    target['对账状态'] = '已对账'
    if (voucher.note && !String(target['对账备注'] ?? '').trim()) target['对账备注'] = voucher.note
    env.rowRevisions[key] ??= []
    env.rowRevisions[key].push({ at: now, source: 'reconcile', identityKey: key, row: clone(target) })
    env.identityIndex[key] = { module: 'giveback', id: target.id }
    return target
  }
  const nextId = rows.reduce((m, r) => Math.max(m, Number(r.id) || 0), 0) + 1
  const row = { id: nextId, status: '已确认', pending: false, abnormal: false, '调用编号': batch.callCode, '调用单号': batch.callCode, '归还数量': String(batch.quantity), '损耗数量': String(batch.lossQuantity || voucher.lossQuantity || 0), '归还日期': voucher.issuedAt?.slice(0, 10) ?? now.slice(0, 10), '归还人': voucher.returnedBy ?? '', '接收人': voucher.receivedBy ?? '仓库台账', '备注': voucher.note ?? `凭对账凭据 ${batch.voucherId ?? batch.batchId} 结算`, '凭据编号': batch.voucherId ?? '', '对账状态': '已对账' }
  rows.push(row)
  const key = rowIdentityKey('giveback', row, env.callIndex)
  env.identityIndex[key] = { module: 'giveback', id: nextId }
  env.rowRevisions[key] = [{ at: now, source: 'reconcile', identityKey: key, row: clone(row) }]
  return row
}

export function reconcileVoucherInEnv(source, input, now) {
  const env = cloneEnv(source)
  const voucherId = String(input.voucherId ?? '').trim()
  const requested = String(input.callCode ?? '').trim()
  const resolution = env.callIndex[requested] ? { callCode: requested, candidates: [requested] } : resolveCallRef(requested, env.callIndex)
  const callCode = resolution.callCode
  if (!voucherId) return { envelope: source, result: { ok: false, action: 'rejected', message: '缺少对账凭据号', settledQuantity: 0, capped: false } }
  if (!callCode) {
    addConflict(env, { kind: 'unresolved-link', identity: voucherId, detail: `凭据 ${voucherId} 对账被拒绝：${resolution.reason ?? '找不到原调用单'}` }, now)
    return { envelope: env, result: { ok: false, action: 'rejected', message: resolution.reason ?? '找不到原调用单', settledQuantity: 0, capped: false } }
  }
  const certified = posInt(input.certifiedQuantity)
  if (!certified || certified <= 0) return { envelope: source, result: { ok: false, action: 'rejected', message: '凭据核定数量无效', settledQuantity: 0, capped: false } }
  const scannedRaw = input.scannedQuantity === undefined ? certified : posInt(input.scannedQuantity)
  const scanned = Number.isFinite(scannedRaw) && scannedRaw > 0 ? scannedRaw : certified
  const qty = Math.min(scanned, certified)
  const capped = scanned > certified

  const existingBatch = env.batches.find((b) => b.voucherId === voucherId)
  const existingEntry = env.warehouse.find((w) => w.kind === 'inbound' && w.voucherId === voucherId)
  if (existingBatch?.state === 'reconciled' || existingEntry) {
    addConflict(env, { kind: 'duplicate-voucher', identity: voucherId, detail: `凭据 ${voucherId}（调用 ${callCode}）已结算 ${existingBatch?.quantity ?? existingEntry?.quantity ?? 0} 件，重复扫描不登记` }, now)
    env.revision += 1; env.updatedAt = now
    return { envelope: env, result: { ok: true, action: 'duplicate', message: `凭据 ${voucherId} 已办理过结算，本次不重复登记`, batch: existingBatch, warehouseEntry: existingEntry, settledQuantity: existingBatch?.quantity ?? existingEntry?.quantity ?? 0, capped: false, balance: balanceOf(env, callCode) } }
  }

  const before = balanceOf(env, callCode)
  let batch = existingBatch
  if (!batch) {
    if (qty > before.outstanding) return { envelope: source, result: { ok: false, action: 'rejected', message: `凭据数量 ${qty} 超过可结余额 ${before.outstanding}`, settledQuantity: 0, capped, balance: before } }
    batch = { batchId: deriveId('batch', voucherId), callCode, material: input.material?.trim() || env.callIndex[callCode]?.material || '', quantity: qty, lossQuantity: posInt(input.lossQuantity) || 0, voucherId, evidence: input.evidence ?? 'warehouse-receipt', state: 'recorded', arrived: true, note: input.note, createdAt: now, updatedAt: now, history: [{ at: now, action: 'voucher-scanned', detail: `扫描凭据 ${voucherId}，核定 ${certified}${capped ? `，填报 ${scanned} 封顶为 ${qty}` : ''}` }] }
    env.batches.push(batch)
  } else {
    if (qty !== batch.quantity) {
      addConflict(env, { kind: 'downgrade-blocked', module: 'giveback', identity: `giveback:voucher:${voucherId}`, detail: `旧明细 ${batch.quantity} 与凭据核定 ${certified} 不一致，按凭据 ${qty} 结算` }, now)
      batch.quantity = qty
    }
    if (capped) batch.history.push({ at: now, action: 'capped-by-voucher', detail: `填报 ${scanned} 超过核定 ${certified}，最多结清 ${qty}` })
    batch.evidence = input.evidence ?? batch.evidence
    batch.updatedAt = now
  }
  batch.state = 'reconciled'; batch.reconciledAt = now; batch.updatedAt = now
  batch.history.push({ at: now, action: 'reconciled-sync-warehouse', detail: `${batch.quantity} 件同步仓库入库（凭据 ${voucherId}${input.receiptId ? `，回执 ${input.receiptId}` : ''}）` })
  const entry = { entryId: deriveId('wh-in', voucherId), kind: 'inbound', callCode, material: batch.material, quantity: batch.quantity, voucherId, batchId: batch.batchId, at: now, source: 'return-reconciliation', ref: input.receiptId ?? input.note ?? '领用归还对账凭据' }
  env.warehouse.push(entry)
  batch.warehouseEntryId = entry.entryId
  upsertGiveback(env, batch, input, now)
  env.revision += 1; env.updatedAt = now
  return { envelope: env, result: { ok: true, action: existingBatch ? 'reconciled' : 'created-and-reconciled', message: capped ? `超过核定已封顶，实际结清 ${qty} 件并同步仓库` : `凭据 ${voucherId} 对账完成：${batch.quantity} 件已同步仓库（${callCode}）`, batch, warehouseEntry: entry, settledQuantity: batch.quantity, capped, balance: balanceOf(env, callCode) } }
}

export function reconcileCallBatchesInEnv(source, callCode, now) {
  let env = source
  const results = []
  const pending = env.batches.filter((b) => b.callCode === callCode && b.state === 'recorded' && b.arrived && b.voucherId)
  for (const batch of pending) {
    const out = reconcileVoucherInEnv(env, { voucherId: batch.voucherId, callCode, material: batch.material, certifiedQuantity: batch.quantity, scannedQuantity: batch.quantity, lossQuantity: batch.lossQuantity, evidence: batch.evidence, note: batch.note }, now)
    env = out.envelope
    results.push(out.result)
  }
  return { envelope: env, results }
}

export function ingestLegacyInEnv(source, legacy, hashValue, now) {
  const env = cloneEnv(source)
  let inserted = 0, updated = 0, blocked = 0, remapped = 0
  const newConflicts = []
  const findCurrent = (mk, key) => {
    const m = env.identityIndex[key]
    const rows = env.modules[mk] ?? []
    if (m && m.module === mk) { const byId = rows.find((r) => Number(r.id) === Number(m.id)); if (byId) return byId }
    return rows.find((r) => rowIdentityKey(mk, r, env.callIndex) === key)
  }
  for (const [mk, incomingRows] of Object.entries(legacy)) {
    const rows = env.modules[mk] ?? (env.modules[mk] = [])
    for (const rawRow of incomingRows) {
      const incoming = clone(rawRow)
      const key = rowIdentityKey(mk, incoming, env.callIndex)
      const current = findCurrent(mk, key)
      if (!current) {
        const idCollision = rows.some((r) => Number(r.id) === Number(incoming.id))
        if (idCollision && incoming.id !== undefined) {
          const nextId = rows.reduce((m, r) => Math.max(m, Number(r.id) || 0), 0) + 1
          addConflict(env, { kind: 'id-reuse-remap', module: mk, identity: key, detail: `旧行 id=${incoming.id} 撞号，按稳定身份挂接并改分配 id=${nextId}，不核销另一批次`, incoming: { id: incoming.id, 调用编号: incoming['调用编号'] } }, now)
          remapped += 1
          incoming.id = nextId
        }
        rows.push(incoming)
        env.identityIndex[key] = { module: mk, id: incoming.id }
        env.rowRevisions[key] ??= []
        env.rowRevisions[key].push({ at: now, source: 'legacy-dump', identityKey: key, row: clone(incoming) })
        inserted += 1
        continue
      }
      if (mk === 'giveback') {
        const voucher = String(incoming['凭据编号'] ?? '').trim()
        const linked = env.batches.find((b) => (voucher && b.voucherId === voucher) || b.batchId === batchIdForRow(incoming))
        const incomingDraft = statusRank(incoming.status) < statusRank(current.status) || String(incoming['提交状态'] ?? '') === '未提交' || String(incoming['写入到达'] ?? '') === '未到达'
        const qty = parseInt(String(incoming['归还数量'] ?? ''), 10) || 0
        const qtyRegression = linked && (linked.state === 'reconciled' || linked.state === 'recorded') && qty > 0 && qty < linked.quantity
        if (incomingDraft || qtyRegression) {
          addConflict(env, { kind: 'downgrade-blocked', module: 'giveback', identity: key, detail: `过时整表试图回退 ${linked?.callCode ?? current['调用编号']} 归还事实，已保留已确认事实`, kept: { status: current.status, 归还数量: current['归还数量'] }, incoming: { status: incoming.status, 归还数量: incoming['归还数量'] } }, now)
          blocked += 1
          env.rowRevisions[key] ??= []
          env.rowRevisions[key].push({ at: now, source: 'legacy-dump-stale', identityKey: key, row: clone(incoming) })
          continue
        }
      }
      Object.assign(current, incoming)
      env.identityIndex[key] = { module: mk, id: current.id }
      env.rowRevisions[key] ??= []
      env.rowRevisions[key].push({ at: now, source: 'legacy-dump', identityKey: key, row: clone(current) })
      updated += 1
    }
  }
  const rebuilt = buildCallIndex(env.modules.apply ?? [], now)
  for (const [code, rec] of Object.entries(rebuilt)) {
    const prev = env.callIndex[code]
    env.callIndex[code] = prev ? { ...rec, origin: prev.origin, createdAt: prev.createdAt } : rec
  }
  for (const row of env.modules.giveback ?? []) {
    const derived = rowToBatch(row, env.callIndex, now, 'legacy-window')
    if (!derived) continue
    const existing = env.batches.find((b) => b.batchId === derived.batchId || (derived.voucherId && b.voucherId === derived.voucherId))
    if (!existing) env.batches.push(derived)
    else if (existing.state === 'draft' && derived.state === 'recorded') {
      existing.state = 'recorded'; existing.arrived = true; existing.quantity = derived.quantity; existing.updatedAt = now
      existing.history.push({ at: now, action: 'legacy-dump-confirmed', detail: '旧整表携带已确认明细，草稿升级为已到达' })
    }
  }
  const summary = addConflict(env, { kind: 'stale-full-table', detail: `吸收旧整表回写：${Object.keys(legacy).length} 模块，新增 ${inserted}、合并 ${updated}、拦截 ${blocked}、改挂 ${remapped}；新存档独有业务未被覆盖` }, now)
  newConflicts.push(summary)
  env.legacyHash = hashValue; env.updatedAt = now; env.revision += 1
  return { envelope: env, report: { changed: true, hash: hashValue, incomingModules: Object.keys(legacy).length, inserted, updated, blocked, remapped, conflicts: newConflicts } }
}

/* ---------------- 手机端 Store 门面（同步 localStorage） ---------------- */

export class ArchiveStore {
  constructor(kv, clock) { this.kv = kv ?? browserKV(); this.clock = clock ?? (() => new Date().toISOString()); this.env = null; this.mode = 'seed'; this.fallbackLegacy = null; this.reason = '' }
  now() { return this.clock() }
  load() {
    if (this.env) return { mode: this.mode, envelope: this.env, reason: this.reason || undefined }
    const activeRaw = this.kv.getItem(KEYS.archive)
    if (activeRaw !== null) {
      const checked = verifyRaw(activeRaw)
      if (checked.ok) {
        const r = resumeMigration(this.kv, { clock: this.clock })
        this.env = r.envelope; this.mode = 'versioned'
        return { mode: 'versioned', envelope: this.env, journal: r.journal }
      }
      let tooNew = null
      try { const p = JSON.parse(activeRaw); if (p?.format === FORMAT && p.version > SUPPORTED_VERSION) tooNew = p.version } catch { /* */ }
      this.mode = 'legacy-fallback'
      this.reason = tooNew ? `存档版本 v${tooNew} 高于当前支持 v${SUPPORTED_VERSION}，已保留旧账可读` : `版本存档无法启用（${checked.reason}），已保留旧账可读`
      this.fallbackLegacy = readLegacyFallback(this.kv)
      return { mode: 'legacy-fallback', legacy: this.fallbackLegacy, reason: this.reason }
    }
    const legacyRaw = this.kv.getItem(KEYS.legacy)
    if (legacyRaw !== null && legacyRaw.trim() !== '') {
      const out = migrateLegacy(this.kv, { clock: this.clock })
      this.env = out.envelope; this.mode = 'versioned'
      return { mode: 'versioned', envelope: this.env, journal: out.journal }
    }
    this.env = buildSeedEnvelope(this.now(), this.seed)
    this.persist()
    this.mode = 'seed'
    return { mode: 'seed', envelope: this.env }
  }
  resume() {
    const j = readJournal(this.kv)
    if (j && j.state !== 'committed') {
      const r = resumeMigration(this.kv, { clock: this.clock })
      this.env = r.envelope; this.mode = 'versioned'; this.fallbackLegacy = null; this.reason = ''
      return { mode: 'versioned', envelope: this.env, journal: r.journal, recoveredFrom: r.recoveredFrom, resumedFrom: r.resumedFrom }
    }
    return this.load()
  }
  replaceWithLegacyRaw(raw, seed) {
    this.kv.removeItem(KEYS.archive); this.kv.removeItem(KEYS.staging); this.kv.removeItem(KEYS.journal); this.kv.removeItem(KEYS.backup)
    this.kv.setItem(KEYS.legacy, raw)
    this.env = null; this.mode = 'seed'; this.fallbackLegacy = null; this.reason = ''; this.seed = seed
    return this.load()
  }
  /** 高版本/损坏存档无法启用时：把活动存档挪走留证，从旧台账重新迁移。 */
  rebuildFromLegacy() {
    const active = this.kv.getItem(KEYS.archive)
    if (active !== null) this.kv.setItem(`${KEYS.archive}:unusable-${rawHash(active)}`, active)
    this.kv.removeItem(KEYS.archive)
    this.env = null
    return this.load()
  }
  getEnvelope() {
    this.load()
    if (!this.env) throw new Error(`当前为旧账只读模式（${this.reason}），不能写入`)
    return this.env
  }
  persist() { this.kv.setItem(KEYS.archive, JSON.stringify(this.env)) }
  listRows(key) {
    this.load()
    if (this.env) return this.env.modules[key] ?? []
    return this.fallbackLegacy?.[key] ?? []
  }
  syncLegacy(force = false) {
    const env = this.getEnvelope()
    const raw = this.kv.getItem(KEYS.legacy)
    if (raw === null) return null
    const hash = rawHash(raw)
    if (!force && env.legacyHash === hash) return null
    const legacy = parseLegacyMap(raw)
    const out = ingestLegacyInEnv(env, legacy, hash, this.now())
    this.env = out.envelope; this.persist()
    return out.report
  }
  createCall(input) {
    const env = this.getEnvelope()
    const out = createCallInEnv(env, input, this.now())
    this.env = out.envelope
    if (out.result.ok) this.persist()
    return out.result
  }
  reconcileVoucher(input) {
    const env = this.getEnvelope()
    const out = reconcileVoucherInEnv(env, input, this.now())
    this.env = out.envelope; this.persist()
    return out.result
  }
  reconcileCalls(codes) {
    let env = this.getEnvelope()
    const per = []
    for (const code of codes) { const out = reconcileCallBatchesInEnv(env, code, this.now()); env = out.envelope; per.push(out.results) }
    this.env = env; this.persist()
    return per
  }
  balance(code) { return balanceOf(this.getEnvelope(), code) }
  balances() { return listBalances(this.getEnvelope()) }
  warehouse() { return this.getEnvelope().warehouse }
  conflicts() { return this.getEnvelope().conflicts }
  journal() { return readJournal(this.kv) ?? this.env?.journal ?? null }
}
