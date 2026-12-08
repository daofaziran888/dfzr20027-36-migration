import type { EntryRow } from '@/data/types'
import { fingerprint } from './hash'
import type { CallRecord } from './types'

/** 同名物资归一化：去空白、统一括号，便于发现“A/B 同名”但绝不据此合并。 */
export function normalizeMaterial(value: unknown): string {
  return String(value ?? '')
    .replace(/\s+/g, '')
    .replace(/[（]/g, '(')
    .replace(/[）]/g, ')')
    .trim()
}

export function rowNumber(row: EntryRow, field: string): number {
  const n = parseInt(String(row[field] ?? '').trim(), 10)
  return Number.isFinite(n) ? n : 0
}

const CALL_CODE_FIELDS = ['调用单号', 'callCode', '单据编号', '调用编号'] as const

/**
 * 为一条调用申请确定稳定单号。
 * 显式单号优先；旧台账只有装备名/数字 id 时派生确定性单号，
 * 派生结果写回行内「调用单号」，之后所有归还批次都挂这个稳定身份。
 */
export function ensureCallCode(row: EntryRow, rowIndex: number): string {
  for (const field of ['调用单号', 'callCode', '单据编号'] as const) {
    const explicit = String(row[field] ?? '').trim()
    if (explicit) return explicit
  }
  const legacyRef = String(row['调用编号'] ?? '').trim()
  // 旧 apply 行偶尔把业务编号放在「调用编号」（与归还表同名字段），且不是纯装备名时采用。
  if (legacyRef && !normalizeMaterial(legacyRef).includes(normalizeMaterial(row['调用装备']))) {
    return legacyRef
  }
  const material = normalizeMaterial(row['调用装备']) || 'call'
  return `AUTO-${fingerprint(`${row.id ?? rowIndex}|${material}|${rowNumber(row, '调用数量')}`).slice(0, 10)}`
}

/** 构建稳定调用索引；同名物资分组只用于提示，不参与身份合并。 */
export function buildCallIndex(applyRows: EntryRow[], now?: string): Record<string, CallRecord> {
  const index: Record<string, CallRecord> = {}
  const nameGroups = new Map<string, string[]>()

  applyRows.forEach((row, i) => {
    const callCode = ensureCallCode(row, i)
    const material = String(row['调用装备'] ?? '').trim()
    const group = normalizeMaterial(material)
    const aliases = new Set<string>()
    if (callCode) aliases.add(callCode)
    for (const field of CALL_CODE_FIELDS) {
      const v = String(row[field] ?? '').trim()
      if (v) aliases.add(v)
    }
    if (material) aliases.add(material)
    // 旧数字行 id 也作为可核对别名，但解析时仅在无歧义时使用。
    if (row.id !== undefined) aliases.add(`row:${row.id}`)

    const record: CallRecord = {
      callCode,
      rowId: Number(row.id) || i + 1,
      material,
      applied: rowNumber(row, '调用数量'),
      status: String(row.status ?? ''),
      origin: 'legacy',
      aliases: [...aliases],
      sameNameGroup: group || callCode,
      createdAt: now,
    }
    // 显式同单号冲突：保留第一条，第二条加后缀，避免静默并单。
    if (index[callCode]) {
      const suffix = `#${i + 1}`
      record.callCode = `${callCode}${suffix}`
      record.aliases.push(callCode)
    }
    index[record.callCode] = record
    const groupList = nameGroups.get(group) ?? []
    groupList.push(record.callCode)
    nameGroups.set(group, groupList)
  })

  // 把同名分组信息写回（sameNameGroup 已存归一化名；这里无需额外结构）。
  return index
}

export interface CallResolveResult {
  callCode?: string
  ambiguous?: boolean
  candidates: string[]
  reason?: string
}

/**
 * 把归还记录里的「调用编号」引用解析到唯一稳定调用单。
 * 顺序：稳定单号精确命中 -> 别名精确命中（同名/重用编号导致多候选时判歧义，绝不猜）
 * -> 归一化装备名唯一命中 -> 包含式旧规则唯一命中。
 */
export function resolveCallRef(ref: unknown, callIndex: Record<string, CallRecord>): CallResolveResult {
  const raw = String(ref ?? '').trim()
  if (!raw) return { candidates: [], reason: '归还记录缺少调用编号' }

  if (callIndex[raw]) return { callCode: raw, candidates: [raw] }

  const exactAlias: string[] = []
  for (const record of Object.values(callIndex)) {
    if (record.aliases.some((alias) => alias === raw)) exactAlias.push(record.callCode)
  }
  if (exactAlias.length === 1) return { callCode: exactAlias[0], candidates: exactAlias }
  if (exactAlias.length > 1) {
    return {
      ambiguous: true,
      candidates: exactAlias,
      reason: `调用编号「${raw}」同时匹配 ${exactAlias.length} 份独立调用（可能是同名物资或旧编号重用），必须用原调用单号办理`,
    }
  }

  const normalized = normalizeMaterial(raw)
  const nameHits = Object.values(callIndex).filter(
    (record) => normalizeMaterial(record.material) === normalized || record.sameNameGroup === normalized,
  )
  if (nameHits.length === 1) return { callCode: nameHits[0].callCode, candidates: [nameHits[0].callCode] }
  if (nameHits.length > 1) {
    return {
      ambiguous: true,
      candidates: nameHits.map((r) => r.callCode),
      reason: `同名物资对应多份调用：${nameHits.map((r) => r.callCode).join('、')}，不能按物资名核销`,
    }
  }

  // 旧界面的 includes 关联（调用编号字段里包含装备名），仅在唯一时兜底。
  const fuzzy = Object.values(callIndex).filter(
    (record) => raw.includes(record.material) || record.material.includes(raw),
  )
  if (fuzzy.length === 1) return { callCode: fuzzy[0].callCode, candidates: [fuzzy[0].callCode] }
  if (fuzzy.length > 1) {
    return {
      ambiguous: true,
      candidates: fuzzy.map((r) => r.callCode),
      reason: '旧引用模糊匹配到多份调用，需要稳定调用单号',
    }
  }
  return { candidates: [], reason: `找不到调用「${raw}」对应的原调用单` }
}

/** 业务表行的稳定身份键：跨整表回写/编号重用时用来认出行的同一业务对象。 */
export function rowIdentityKey(moduleKey: string, row: EntryRow, callIndex?: Record<string, CallRecord>): string {
  if (moduleKey === 'apply') {
    const code = String(row['调用单号'] ?? row['callCode'] ?? '').trim()
    if (code) return `apply:call:${code}`
    return `apply:id:${row.id ?? fingerprint(row)}`
  }
  if (moduleKey === 'giveback') {
    const voucher = String(row['凭据编号'] ?? row['对账凭据'] ?? '').trim()
    if (voucher) return `giveback:voucher:${voucher}`
    const ref = String(row['调用编号'] ?? '').trim()
    if (ref && callIndex) {
      const resolved = resolveCallRef(ref, callIndex)
      if (resolved.callCode) {
        const qty = String(row['归还数量'] ?? '').trim()
        const date = String(row['归还日期'] ?? '').trim()
        return `giveback:call:${resolved.callCode}:qty:${qty}:date:${date}`
      }
    }
    if (ref) return `giveback:ref:${fingerprint(ref)}:qty:${String(row['归还数量'] ?? '')}`
    return `giveback:id:${row.id ?? fingerprint(row)}`
  }
  return `${moduleKey}:id:${row.id ?? fingerprint(row)}`
}

/** 归还行 -> 批次确定性 id（与凭据号/行指纹绑定，不与可重用行 id 绑定）。 */
export function batchIdForRow(row: EntryRow): string {
  const voucher = String(row['凭据编号'] ?? row['对账凭据'] ?? '').trim()
  if (voucher) return `batch:voucher:${voucher}`
  return `batch:row:${fingerprint(row)}`
}

const STATUS_RANK: Record<string, number> = {
  草稿: 0,
  已撤回: 1,
  待确认: 2,
  已确认: 3,
}

export function statusRank(status: unknown): number {
  return STATUS_RANK[String(status ?? '')] ?? 1
}
