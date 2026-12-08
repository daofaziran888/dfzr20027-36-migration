import type { EntryRow } from '@/data/types'
import { deriveId, positiveInt, uid } from './hash'
import { batchIdForRow, buildCallIndex, normalizeMaterial, resolveCallRef, rowIdentityKey, statusRank } from './identity'
import { rowToBatch } from './migration'
import type {
  ArchiveEnvelope,
  CallBalance,
  CallInput,
  ConflictRecord,
  LegacySyncReport,
  ReconcileResult,
  ReturnBatch,
  VoucherInput,
  WarehouseEntry,
} from './types'

export function cloneEnvelope(env: ArchiveEnvelope): ArchiveEnvelope {
  return JSON.parse(JSON.stringify(env)) as ArchiveEnvelope
}

export function addConflict(env: ArchiveEnvelope, conflict: Omit<ConflictRecord, 'conflictId' | 'at'> & { at?: string }, now: string): ConflictRecord {
  const record: ConflictRecord = {
    conflictId: deriveId('conflict', conflict.kind, conflict.identity ?? '', env.conflicts.length, now),
    at: conflict.at ?? now,
    ...conflict,
  }
  env.conflicts.push(record)
  return record
}

/** 计算一份调用的可查余额：领用数 - 已到达且非草稿的实退批次。 */
export function balanceOf(env: ArchiveEnvelope, callCode: string): CallBalance {
  const call = env.callIndex[callCode]
  const batches = env.batches.filter((b) => b.callCode === callCode)
  const returnedAccepted = batches
    .filter((b) => b.state !== 'draft' && b.arrived)
    .reduce((sum, b) => sum + b.quantity, 0)
  const returnedReconciled = batches
    .filter((b) => b.state === 'reconciled')
    .reduce((sum, b) => sum + b.quantity, 0)
  const warehouseInbound = env.warehouse
    .filter((w) => w.kind === 'inbound' && w.callCode === callCode)
    .reduce((sum, w) => sum + w.quantity, 0)
  const applied = call?.applied ?? 0
  return {
    callCode,
    material: call?.material ?? batches[0]?.material ?? '',
    applied,
    returnedAccepted,
    returnedReconciled,
    warehouseInbound,
    outstanding: applied - returnedAccepted,
    batches: [...batches].sort((a, b) => a.createdAt.localeCompare(b.createdAt)),
  }
}

export function listBalances(env: ArchiveEnvelope): CallBalance[] {
  return Object.keys(env.callIndex)
    .map((code) => balanceOf(env, code))
    .sort((a, b) => a.callCode.localeCompare(b.callCode))
}

/** 新版独立办理一份调用出库（A/B 两份独立调用各自建档，同名物资不合并）。 */
export function createCallInEnvelope(
  source: ArchiveEnvelope,
  input: CallInput,
  now: string,
): { envelope: ArchiveEnvelope; callCode: string; created: boolean; result: ReconcileResult } {
  const env = cloneEnvelope(source)
  const callCode = input.callCode.trim()
  const quantity = positiveInt(input.quantity)
  if (!callCode) {
    return {
      envelope: source,
      callCode: '',
      created: false,
      result: { ok: false, action: 'rejected', message: '调用单号不能为空', settledQuantity: 0, capped: false },
    }
  }
  if (!quantity || quantity <= 0) {
    return {
      envelope: source,
      callCode,
      created: false,
      result: { ok: false, action: 'rejected', message: '调用数量必须大于 0', settledQuantity: 0, capped: false },
    }
  }

  if (env.callIndex[callCode]) {
    return {
      envelope: source,
      callCode,
      created: false,
      result: {
        ok: true,
        action: 'duplicate',
        message: `调用单 ${callCode} 已存在，两份调用保持独立，不重复建档`,
        settledQuantity: 0,
        capped: false,
        balance: balanceOf(env, callCode),
      },
    }
  }

  const applyRows = env.modules.apply ?? (env.modules.apply = [])
  const nextId = applyRows.reduce((max, row) => Math.max(max, Number(row.id) || 0), 0) + 1
  const row: EntryRow = {
    id: nextId,
    status: '已确认',
    pending: false,
    abnormal: false,
    调用单号: callCode,
    调用装备: input.material,
    调用数量: String(quantity),
    调用目的: input.purpose ?? '',
    调用单位: input.unit ?? '',
    申请人: input.applicant ?? '',
    审批人: input.approver ?? '',
    调用日期: input.date ?? now.slice(0, 10),
  }
  applyRows.push(row)

  const group = normalizeMaterial(input.material)
  env.callIndex[callCode] = {
    callCode,
    rowId: nextId,
    material: input.material,
    applied: quantity,
    status: '已确认',
    origin: input.origin ?? 'new',
    aliases: [callCode, input.material],
    sameNameGroup: group || callCode,
    createdAt: now,
  }
  const identityKey = rowIdentityKey('apply', row, env.callIndex)
  env.identityIndex[identityKey] = { module: 'apply', id: nextId }
  env.rowRevisions[identityKey] = [
    { at: now, source: 'vue', identityKey, row: JSON.parse(JSON.stringify(row)) as EntryRow },
  ]

  const outboundId = deriveId('wh-out', callCode)
  if (!env.warehouse.some((w) => w.entryId === outboundId)) {
    const outbound: WarehouseEntry = {
      entryId: outboundId,
      kind: 'outbound',
      callCode,
      material: input.material,
      quantity,
      at: now,
      source: 'new-call',
      ref: input.purpose || '新增出库',
    }
    env.warehouse.push(outbound)
  }

  env.revision += 1
  env.updatedAt = now
  return {
    envelope: env,
    callCode,
    created: true,
    result: {
      ok: true,
      action: 'reconciled',
      message: `调用 ${callCode} 已建档：领用 ${quantity} 件（${input.material}），出库流水已入仓库台账`,
      settledQuantity: quantity,
      capped: false,
      balance: balanceOf(env, callCode),
    },
  }
}

function upsertGivebackProjection(
  env: ArchiveEnvelope,
  batch: ReturnBatch,
  voucher: VoucherInput,
  now: string,
): EntryRow {
  const rows = env.modules.giveback ?? (env.modules.giveback = [])
  const voucherKey = batch.voucherId ? `giveback:voucher:${batch.voucherId}` : undefined
  let target: EntryRow | undefined
  if (voucherKey) {
    const mapping = env.identityIndex[voucherKey]
    if (mapping) target = rows.find((r) => Number(r.id) === Number(mapping.id))
    if (!target) target = rows.find((r) => String(r['凭据编号'] ?? '') === batch.voucherId)
  }
  if (!target && batch.sourceRowIdentity) {
    const idMatch = batch.sourceRowIdentity.startsWith('giveback:id:')
      ? Number(batch.sourceRowIdentity.slice('giveback:id:'.length))
      : NaN
    if (Number.isFinite(idMatch)) target = rows.find((r) => Number(r.id) === idMatch)
  }
  if (!target) {
    target = rows.find(
      (r) => String(r['调用编号'] ?? '') === batch.callCode && Number(r['归还数量']) === batch.quantity,
    )
  }

  if (target) {
    const identityKey = rowIdentityKey('giveback', target, env.callIndex)
    target.status = '已确认'
    target.pending = false
    target.abnormal = false
    target['调用编号'] = batch.callCode
    target['调用单号'] = batch.callCode
    target['归还数量'] = String(batch.quantity)
    target['损耗数量'] = String(batch.lossQuantity || voucher.lossQuantity || 0)
    target['归还日期'] = voucher.issuedAt?.slice(0, 10) ?? now.slice(0, 10)
    if (voucher.returnedBy) target['归还人'] = voucher.returnedBy
    if (voucher.receivedBy) target['接收人'] = voucher.receivedBy
    target['凭据编号'] = batch.voucherId ?? target['凭据编号'] ?? ''
    target['对账状态'] = '已对账'
    // 旧明细的原始备注属于历史实物细节，绝不被对账说明覆盖；对账说明另存字段。
    if (voucher.note && !String(target['对账备注'] ?? '').trim()) {
      target['对账备注'] = voucher.note
    }
    env.rowRevisions[identityKey] ??= []
    env.rowRevisions[identityKey].push({ at: now, source: 'reconcile', identityKey, row: JSON.parse(JSON.stringify(target)) })
    env.identityIndex[identityKey] = { module: 'giveback', id: target.id }
    return target
  }

  const nextId = rows.reduce((max, row) => Math.max(max, Number(row.id) || 0), 0) + 1
  const row: EntryRow = {
    id: nextId,
    status: '已确认',
    pending: false,
    abnormal: false,
    调用编号: batch.callCode,
    调用单号: batch.callCode,
    归还数量: String(batch.quantity),
    损耗数量: String(batch.lossQuantity || voucher.lossQuantity || 0),
    归还日期: voucher.issuedAt?.slice(0, 10) ?? now.slice(0, 10),
    归还人: voucher.returnedBy ?? '',
    接收人: voucher.receivedBy ?? '仓库台账',
    备注: voucher.note ?? `凭对账凭据 ${batch.voucherId ?? batch.batchId} 结算`,
    凭据编号: batch.voucherId ?? '',
    对账状态: '已对账',
  }
  rows.push(row)
  const identityKey = rowIdentityKey('giveback', row, env.callIndex)
  env.identityIndex[identityKey] = { module: 'giveback', id: nextId }
  env.rowRevisions[identityKey] = [{ at: now, source: 'reconcile', identityKey, row: JSON.parse(JSON.stringify(row)) }]
  return row
}

/**
 * 凭「领用归还对账凭据」办理一笔归还结算。
 * 硬规则：
 *  1) 必须解析到唯一原调用单（同名物资/旧编号重用不猜）；
 *  2) 结算量 ≤ 凭据核定数量（扫描填报更大时封顶并记录）；
 *  3) 同一 voucherId 幂等：重复扫描只返回原结果，仓库入库不重复登记；
 *  4) 只有这里会向仓库台账写 inbound 流水；旧整表导入绝不直接入库。
 */
export function reconcileVoucherInEnvelope(
  source: ArchiveEnvelope,
  input: VoucherInput,
  now: string,
): { envelope: ArchiveEnvelope; result: ReconcileResult } {
  const env = cloneEnvelope(source)
  const voucherId = String(input.voucherId ?? '').trim()
  const requestedCode = String(input.callCode ?? '').trim()

  const resolution = env.callIndex[requestedCode]
    ? { callCode: requestedCode, candidates: [requestedCode] }
    : resolveCallRef(requestedCode, env.callIndex)
  const callCode = resolution.callCode
  if (!voucherId) {
    return { envelope: source, result: { ok: false, action: 'rejected', message: '缺少对账凭据号，不能办理结算', settledQuantity: 0, capped: false } }
  }
  if (!callCode) {
    const detail = resolution.ambiguous
      ? resolution.reason ?? '调用归属歧义'
      : resolution.reason ?? `找不到原调用单「${requestedCode}」`
    addConflict(env, { kind: 'unresolved-link', identity: voucherId, detail: `凭据 ${voucherId} 对账被拒绝：${detail}` }, now)
    return { envelope: env, result: { ok: false, action: 'rejected', message: detail, settledQuantity: 0, capped: false } }
  }

  const certified = positiveInt(input.certifiedQuantity)
  if (!certified || certified <= 0) {
    return { envelope: source, result: { ok: false, action: 'rejected', message: '凭据核定数量无效，必须以凭据记载的实际数量为准', settledQuantity: 0, capped: false } }
  }
  const scannedRaw = input.scannedQuantity === undefined ? certified : positiveInt(input.scannedQuantity)
  const scanned = Number.isFinite(scannedRaw) && scannedRaw > 0 ? scannedRaw : certified
  const settledQuantity = Math.min(scanned, certified)
  const capped = scanned > certified

  const existingBatch = env.batches.find((b) => b.voucherId === voucherId)
  const existingEntry = env.warehouse.find((w) => w.kind === 'inbound' && w.voucherId === voucherId)
  if ((existingBatch?.state === 'reconciled') || existingEntry) {
    addConflict(env, {
      kind: 'duplicate-voucher',
      identity: voucherId,
      detail: `凭据 ${voucherId}（调用 ${callCode}）已对账结算 ${existingBatch?.quantity ?? existingEntry?.quantity ?? 0} 件，重复扫描不再登记仓库`,
    }, now)
    env.revision += 1
    env.updatedAt = now
    return {
      envelope: env,
      result: {
        ok: true,
        action: 'duplicate',
        message: `凭据 ${voucherId} 已办理过结算（${existingBatch?.quantity ?? existingEntry?.quantity} 件），本次不重复登记`,
        batch: existingBatch,
        warehouseEntry: existingEntry,
        settledQuantity: existingBatch?.quantity ?? existingEntry?.quantity ?? 0,
        capped: false,
        balance: balanceOf(env, callCode),
      },
    }
  }

  const balanceBefore = balanceOf(env, callCode)
  let batch: ReturnBatch | undefined = existingBatch
  if (!batch) {
    if (settledQuantity > balanceBefore.outstanding) {
      return {
        envelope: source,
        result: {
          ok: false,
          action: 'rejected',
          message: `凭据数量 ${settledQuantity} 超过调用 ${callCode} 当前可结余额 ${balanceBefore.outstanding} 件，不能核销其他批次`,
          settledQuantity: 0,
          capped,
          balance: balanceBefore,
        },
      }
    }
    batch = {
      batchId: deriveId('batch', voucherId),
      callCode,
      material: input.material?.trim() || env.callIndex[callCode]?.material || '',
      quantity: settledQuantity,
      lossQuantity: positiveInt(input.lossQuantity) || 0,
      voucherId,
      evidence: input.evidence ?? 'warehouse-receipt',
      state: 'recorded',
      arrived: true,
      note: input.note,
      createdAt: now,
      updatedAt: now,
      history: [{ at: now, action: 'voucher-scanned', detail: `扫描原调用凭据 ${voucherId}，核定 ${certified}${capped ? `，填报 ${scanned} 已封顶为 ${settledQuantity}` : ''}` }],
    }
    env.batches.push(batch)
  } else {
    // 旧台账迁入的同凭据批次：凭据数量是结算上限，不一致时以凭据为准并记冲突。
    if (settledQuantity !== batch.quantity) {
      addConflict(env, {
        kind: 'downgrade-blocked',
        module: 'giveback',
        identity: `giveback:voucher:${voucherId}`,
        detail: `旧明细数量 ${batch.quantity} 与凭据核定 ${certified} 不一致，按凭据实际 ${settledQuantity} 结算`,
        kept: { quantity: batch.quantity },
        incoming: { certified, scanned },
      }, now)
      batch.quantity = settledQuantity
    }
    if (capped) {
      batch.history.push({ at: now, action: 'capped-by-voucher', detail: `填报 ${scanned} 超过凭据核定 ${certified}，最多结清实际 ${settledQuantity}` })
    }
    batch.evidence = input.evidence ?? batch.evidence
    batch.updatedAt = now
  }

  batch.state = 'reconciled'
  batch.reconciledAt = now
  batch.updatedAt = now
  batch.history.push({
    at: now,
    action: 'reconciled-sync-warehouse',
    detail: `对账成立，${batch.quantity} 件同步仓库台账入库（凭据 ${voucherId}${input.receiptId ? `，回执 ${input.receiptId}` : ''}）`,
  })

  const entry: WarehouseEntry = {
    entryId: deriveId('wh-in', voucherId),
    kind: 'inbound',
    callCode,
    material: batch.material,
    quantity: batch.quantity,
    voucherId,
    batchId: batch.batchId,
    at: now,
    source: 'return-reconciliation',
    ref: input.receiptId ?? input.note ?? '领用归还对账凭据',
  }
  env.warehouse.push(entry)
  batch.warehouseEntryId = entry.entryId

  upsertGivebackProjection(env, batch, input, now)

  env.revision += 1
  env.updatedAt = now
  return {
    envelope: env,
    result: {
      ok: true,
      action: existingBatch ? 'reconciled' : 'created-and-reconciled',
      message: capped
        ? `凭据 ${voucherId} 对账完成：填报 ${scanned} 超过核定 ${certified}，最多结清实际 ${settledQuantity} 件并已同步仓库`
        : `凭据 ${voucherId} 对账完成：${batch.quantity} 件已结算并同步仓库台账（调用 ${callCode}）`,
      batch,
      warehouseEntry: entry,
      settledQuantity: batch.quantity,
      capped,
      balance: balanceOf(env, callCode),
    },
  }
}

/** 对一份调用名下所有已到达、待对账且带凭据的批次执行一次对账（重进页面时“各单对账一次”）。 */
export function reconcileCallBatchesInEnvelope(
  source: ArchiveEnvelope,
  callCode: string,
  now: string,
): { envelope: ArchiveEnvelope; results: ReconcileResult[] } {
  let env = source
  const results: ReconcileResult[] = []
  const pending = env.batches.filter((b) => b.callCode === callCode && b.state === 'recorded' && b.arrived && b.voucherId)
  for (const batch of pending) {
    const outcome = reconcileVoucherInEnvelope(env, {
      voucherId: batch.voucherId as string,
      callCode,
      material: batch.material,
      certifiedQuantity: batch.quantity,
      scannedQuantity: batch.quantity,
      lossQuantity: batch.lossQuantity,
      evidence: batch.evidence,
      note: batch.note,
    }, now)
    env = outcome.envelope
    results.push(outcome.result)
  }
  return { envelope: env, results }
}

/**
 * 吸收旧界面随后写到手机上的「过时整表记录」。
 * 关键：逐行按稳定身份 upsert 合并，绝不用旧整表替换新存档；
 * 已确认的归还事实不会被旧快照改回草稿/小数量；仓库流水不受旧表直接影响。
 */
export function ingestLegacyInEnvelope(
  source: ArchiveEnvelope,
  legacy: Record<string, EntryRow[]>,
  hashValue: string,
  now: string,
): { envelope: ArchiveEnvelope; report: LegacySyncReport } {
  const env = cloneEnvelope(source)
  let inserted = 0
  let updated = 0
  let blocked = 0
  let remapped = 0
  const newConflicts: ConflictRecord[] = []

  const findCurrent = (moduleKey: string, identityKey: string): EntryRow | undefined => {
    const mapping = env.identityIndex[identityKey]
    const rows = env.modules[moduleKey] ?? []
    if (mapping && mapping.module === moduleKey) {
      const byId = rows.find((r) => Number(r.id) === Number(mapping.id))
      if (byId) return byId
    }
    return rows.find((r) => rowIdentityKey(moduleKey, r, env.callIndex) === identityKey)
  }

  for (const [moduleKey, incomingRows] of Object.entries(legacy)) {
    const rows = env.modules[moduleKey] ?? (env.modules[moduleKey] = [])
    for (const incomingRaw of incomingRows) {
      const incoming = JSON.parse(JSON.stringify(incomingRaw)) as EntryRow
      const identityKey = rowIdentityKey(moduleKey, incoming, env.callIndex)
      const current = findCurrent(moduleKey, identityKey)

      if (!current) {
        // 旧编号/行 id 可能与另一条新业务撞号：保留稳定身份，给行分配新的表内 id。
        const idCollision = rows.some((r) => Number(r.id) === Number(incoming.id))
        if (idCollision && incoming.id !== undefined) {
          const nextId = rows.reduce((max, r) => Math.max(max, Number(r.id) || 0), 0) + 1
          addConflict(env, {
            kind: 'id-reuse-remap',
            module: moduleKey,
            identity: identityKey,
            detail: `旧整表行 id=${String(incoming.id)} 与另一批次撞号，已按稳定身份 ${identityKey} 挂接并改分配 id=${nextId}，不核销另一批次`,
            incoming: { id: incoming.id, 调用编号: incoming['调用编号'], 调用装备: incoming['调用装备'] },
          }, now)
          remapped += 1
          incoming.id = nextId
        }
        rows.push(incoming)
        env.identityIndex[identityKey] = { module: moduleKey, id: incoming.id }
        env.rowRevisions[identityKey] ??= []
        env.rowRevisions[identityKey].push({ at: now, source: 'legacy-dump', identityKey, row: JSON.parse(JSON.stringify(incoming)) })
        inserted += 1
        continue
      }

      // 归还事实防回退：已确认/已对账批次不得被过时旧快照降级。
      if (moduleKey === 'giveback') {
        const voucher = String(incoming['凭据编号'] ?? '').trim()
        const linkedBatch =
          env.batches.find((b) => (voucher && b.voucherId === voucher) || b.batchId === batchIdForRow(incoming))
        const incomingDraft =
          statusRank(incoming.status) < statusRank(current.status) ||
          String(incoming['提交状态'] ?? '') === '未提交' ||
          String(incoming['写入到达'] ?? '') === '未到达'
        const incomingQty = Number.parseInt(String(incoming['归还数量'] ?? ''), 10) || 0
        const qtyRegression =
          linkedBatch && (linkedBatch.state === 'reconciled' || linkedBatch.state === 'recorded') &&
          Number.isFinite(incomingQty) && incomingQty > 0 && incomingQty < linkedBatch.quantity
        if (incomingDraft || qtyRegression) {
          addConflict(env, {
            kind: 'downgrade-blocked',
            module: 'giveback',
            identity: identityKey,
            detail: `过时整表试图把调用 ${linkedBatch?.callCode ?? current['调用编号']} 的归还事实回退（状态 ${current.status}→${String(incoming.status)}${qtyRegression ? `，数量 ${linkedBatch?.quantity}→${incomingQty}` : ''}），已保留现场已确认事实`,
            kept: { status: current.status, 归还数量: current['归还数量'] },
            incoming: { status: incoming.status, 归还数量: incoming['归还数量'], 提交状态: incoming['提交状态'] },
          }, now)
          blocked += 1
          env.rowRevisions[identityKey] ??= []
          env.rowRevisions[identityKey].push({ at: now, source: 'legacy-dump-stale', identityKey, row: JSON.parse(JSON.stringify(incoming)) })
          continue
        }
      }

      // 普通合并：旧整表的该行字段并入，但绝不删除新存档里旧表没有的行。
      Object.assign(current, incoming)
      env.identityIndex[identityKey] = { module: moduleKey, id: current.id }
      env.rowRevisions[identityKey] ??= []
      env.rowRevisions[identityKey].push({ at: now, source: 'legacy-dump', identityKey, row: JSON.parse(JSON.stringify(current)) })
      updated += 1
    }
  }

  // 整表合并可能带入新的调用行（含撞号改挂的行）：先重建调用索引，并保留新版建档来源标记。
  const rebuiltIndex = buildCallIndex(env.modules.apply ?? [], now)
  for (const [code, record] of Object.entries(rebuiltIndex)) {
    const previous = env.callIndex[code]
    env.callIndex[code] = previous
      ? { ...record, origin: previous.origin, createdAt: previous.createdAt }
      : record
  }

  // 合并后补齐/升级批次事实（同样不覆盖已对账批次）。
  for (const row of env.modules.giveback ?? []) {
    const derived = rowToBatch(row, env.callIndex, now, 'legacy-window')
    if (!derived) continue
    const existing = env.batches.find((b) => b.batchId === derived.batchId || (derived.voucherId && b.voucherId === derived.voucherId))
    if (!existing) {
      env.batches.push(derived)
      continue
    }
    if (existing.state === 'draft' && derived.state === 'recorded') {
      existing.state = 'recorded'
      existing.arrived = true
      existing.quantity = derived.quantity
      existing.updatedAt = now
      existing.history.push({ at: now, action: 'legacy-dump-confirmed', detail: '旧整表再次写入时携带了已确认明细，草稿事实升级为已到达' })
    }
  }

  const summary = addConflict(env, {
    kind: 'stale-full-table',
    detail: `吸收旧界面整表回写：${Object.keys(legacy).length} 个模块，新增 ${inserted} 行、合并 ${updated} 行、拦截回退 ${blocked} 行、编号重用改挂 ${remapped} 行；新存档独有业务（如新版受理的 B 单）未被整表覆盖`,
  }, now)
  newConflicts.push(summary)
  env.legacyHash = hashValue
  env.updatedAt = now
  env.revision += 1

  return {
    envelope: env,
    report: {
      changed: true,
      hash: hashValue,
      incomingModules: Object.keys(legacy).length,
      inserted,
      updated,
      blocked,
      remapped,
      conflicts: newConflicts,
    },
  }
}

export function warehouseTotals(env: ArchiveEnvelope): { outbound: number; inbound: number; count: number } {
  return {
    outbound: env.warehouse.filter((w) => w.kind === 'outbound').reduce((s, w) => s + w.quantity, 0),
    inbound: env.warehouse.filter((w) => w.kind === 'inbound').reduce((s, w) => s + w.quantity, 0),
    count: env.warehouse.length,
  }
}

/** 生成一条带稳定前缀的冲突 id（供外部需要时使用）。 */
export function newConflictId(): string {
  return uid('conflict')
}
