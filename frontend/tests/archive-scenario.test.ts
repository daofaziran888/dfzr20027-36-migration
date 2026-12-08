/**
 * 版本化离线存档迁移与 A/B 归还对账验收测试。
 * 完整复现题述场景：
 *  旧 A 领 20、旧窗确认实退 8（保存后断网）；新版独立办 B 领 6 退 2；
 *  过时整表随后回写不得覆盖 B；A 扫原调用凭证最多结清 8；滞后 4 件使 A 实物 12；
 *  B 余额恒为 4、仓库不重复登记 B 的 2；A/B 各对账一次幂等；旧明细与历史可回查；
 *  中断可续跑、高版本存档回退旧账可读、草稿不计结算、编号重用不串批。
 */
import { describe, expect, it } from 'vitest'
import { createArchiveStore } from '../src/archive/store'
import { MemoryKV } from '../src/archive/storage'
import {
  migrateLegacy,
  resumeMigration,
} from '../src/archive/migration'
import { buildCallIndex, resolveCallRef } from '../src/archive/identity'
import {
  ARCHIVE_STORAGE_KEY,
  JOURNAL_STORAGE_KEY,
  LEGACY_BACKUP_KEY,
  LEGACY_STORAGE_KEY,
  MigrationInterruptedError,
} from '../src/archive/types'
import {
  A_LATE_VOUCHER_4,
  A_RECEIPT_12,
  A_VOUCHER_8,
  B_CALL,
  B_VOUCHER,
  MATERIAL_AB,
  draftOnlyLegacyMap,
  legacyRawOf,
  scenarioLegacyMap,
  staleWholeTableMap,
  SCENARIO_NOW,
} from '../src/archive/scenario-fixture'
import type { EntryRow } from '../src/data/types'

const clock = () => SCENARIO_NOW

function storeWithLegacy(map: Record<string, EntryRow[]>) {
  const kv = new MemoryKV()
  kv.setItem(LEGACY_STORAGE_KEY, legacyRawOf(map))
  const store = createArchiveStore(kv, clock)
  store.load()
  return { kv, store }
}

describe('旧无版本台账 -> 带版本离线存档', () => {
  it('识别旧键、分阶段迁移、备份原文，且旧归还明细不被示例数据覆盖', () => {
    const legacy = scenarioLegacyMap()
    const raw = legacyRawOf(legacy)
    const { kv, store } = storeWithLegacy(legacy)
    const env = store.getEnvelope()

    expect(env.format).toBe('flood-control-patrol:archive')
    expect(env.version).toBe(1)
    expect(env.journal.state).toBe('committed')
    expect(env.journal.completedStages).toEqual(['detect', 'backup', 'transform', 'commit', 'verify'])

    // 旧键原样保留（回退到旧构建仍可读），备份键存在且与原文一致。
    expect(kv.getItem(LEGACY_STORAGE_KEY)).toBe(raw)
    expect(kv.getItem(LEGACY_BACKUP_KEY)).toBe(raw)
    expect(kv.getItem(JOURNAL_STORAGE_KEY)).toContain('"committed"')

    // 旧台账中的 apply 整表采用：A=20、CALL-A 稳定单号，而不是 seed 里的示例调用。
    const applies = env.modules.apply
    expect(applies).toHaveLength(2)
    const aApply = applies.find((r) => r['调用单号'] === 'CALL-A')!
    expect(Number(aApply['调用数量'])).toBe(20)
    expect(aApply['调用装备']).toBe(MATERIAL_AB)
    expect(applies.find((r) => r['调用单号'] === 'CALL-C')?.status).toBe('已确认')

    // 旧 patrol 模块只有 1 条现场明细，证明 legacy 模块整表优先、seed 不盖旧数据。
    expect(env.modules.patrol).toHaveLength(1)
    expect(env.modules.patrol[0]['点位编号']).toBe('PT-A-01')
    // 旧台账缺失的模块仍由示例补齐，工作台所有模块可用。
    expect(env.modules.warn.length).toBeGreaterThan(0)

    // A 的旧 8 件明细字段完整保留。
    const oldA = env.modules.giveback.find((r) => r['凭据编号'] === 'VCH-A-08')!
    expect(Number(oldA['归还数量'])).toBe(8)
    expect(oldA['归还人']).toBe('A 段抢险队 李队')
    expect(String(oldA['备注'])).toContain('断网')

    const aBatch = env.batches.find((b) => b.voucherId === 'VCH-A-08')!
    expect(aBatch.callCode).toBe('CALL-A')
    expect(aBatch.quantity).toBe(8)
    expect(aBatch.state).toBe('recorded')
    expect(aBatch.arrived).toBe(true)
    expect(aBatch.evidence).toBe('legacy-window')

    // 迁移只登记领用出库，不凭空产生归还入库（入库必须走凭据对账）。
    expect(env.warehouse.filter((w) => w.kind === 'outbound').map((w) => `${w.callCode}:${w.quantity}`)).toEqual([
      'CALL-A:20',
      'CALL-C:10',
    ])
    expect(env.warehouse.filter((w) => w.kind === 'inbound')).toHaveLength(0)

    // 稳定调用索引建立，A/C 可查。
    expect(env.callIndex['CALL-A'].applied).toBe(20)
    expect(env.callIndex['CALL-C'].applied).toBe(10)
  })

  it('用新 store 重开同一存档是幂等的，不重复批次与流水', () => {
    const kv = new MemoryKV()
    kv.setItem(LEGACY_STORAGE_KEY, legacyRawOf(scenarioLegacyMap()))
    const first = createArchiveStore(kv, clock)
    first.load()
    const firstEnv = first.getEnvelope()
    const batchCount = firstEnv.batches.length
    const whCount = firstEnv.warehouse.length

    const second = createArchiveStore(kv, clock)
    const result = second.load()
    expect(result.mode).toBe('versioned')
    expect(second.getEnvelope().batches).toHaveLength(batchCount)
    expect(second.getEnvelope().warehouse).toHaveLength(whCount)
  })

  it.each([
    ['backup'],
    ['transform'],
    ['commit'],
  ] as const)('升级在 %s 阶段被中断后，重开能确认已完成阶段并续跑成功', (stage) => {
    const kv = new MemoryKV()
    kv.setItem(LEGACY_STORAGE_KEY, legacyRawOf(scenarioLegacyMap()))

    expect(() => migrateLegacy(kv, { clock, failAfterStage: stage })).toThrow(MigrationInterruptedError)
    const journalRaw = kv.getItem(JOURNAL_STORAGE_KEY)
    expect(journalRaw).toBeTruthy()
    const journal = JSON.parse(journalRaw!)
    expect(journal.state).toBe('running')
    expect(journal.completedStages).toContain('detect')
    expect(journal.completedStages).toContain('backup')
    expect(journal.stages[stage]).toBe('done')

    if (stage === 'transform') {
      expect(kv.getItem('flood-control-patrol:archive:staging')).toBeTruthy()
      expect(kv.getItem(ARCHIVE_STORAGE_KEY)).toBeNull()
    }
    if (stage === 'commit') expect(kv.getItem(ARCHIVE_STORAGE_KEY)).toBeTruthy()
    if (stage === 'backup') expect(kv.getItem(ARCHIVE_STORAGE_KEY)).toBeNull()

    const resume = resumeMigration(kv, { clock })
    expect(resume.journal.state).toBe('committed')
    expect(resume.journal.completedStages).toHaveLength(5)
    expect(resume.envelope.modules.apply.find((r) => r['调用单号'] === 'CALL-A')!).toBeTruthy()
    expect(resume.envelope.batches.some((b) => b.voucherId === 'VCH-A-08' && b.quantity === 8)).toBe(true)

    // 再重开一次直接确认已提交。
    const again = resumeMigration(kv, { clock })
    expect(again.recoveredFrom).toBe('already-committed')
  })

  it('读到更高版本存档无法启用时，保留旧账可读且禁止写入', () => {
    const kv = new MemoryKV()
    const newer = { format: 'flood-control-patrol:archive', version: 99, modules: {} }
    kv.setItem(ARCHIVE_STORAGE_KEY, JSON.stringify(newer))
    const legacyRaw = legacyRawOf(scenarioLegacyMap())
    kv.setItem(LEGACY_STORAGE_KEY, legacyRaw)

    const store = createArchiveStore(kv, clock)
    const result = store.load()
    expect(result.mode).toBe('legacy-fallback')
    expect(result.reason).toContain('v99')
    // 旧账可读：A 的 20 件调用与 8 件明细都在。
    expect(store.listRows('apply').find((r) => r['调用单号'] === 'CALL-A')?.['调用数量']).toBe(20)
    expect(store.listRows('giveback').some((r) => r['凭据编号'] === 'VCH-A-08')).toBe(true)

    expect(() => store.reconcileVoucher(B_VOUCHER)).toThrow(/只读|不能写入/)
    expect(kv.getItem(ARCHIVE_STORAGE_KEY)).toBe(JSON.stringify(newer))
  })

  it('活动存档损坏时回退旧台账可读', () => {
    const kv = new MemoryKV()
    kv.setItem(ARCHIVE_STORAGE_KEY, '{broken-json')
    kv.setItem(LEGACY_STORAGE_KEY, legacyRawOf(scenarioLegacyMap()))
    const store = createArchiveStore(kv, clock)
    expect(store.load().mode).toBe('legacy-fallback')
    expect(store.listRows('apply')).toHaveLength(2)
  })
})

describe('A/B 两份独立调用的归还对账（题述主链路）', () => {
  it('完整走通：B 独立受理、过时整表回写、A 凭证封顶 8、滞后 4、各单对账幂等、余额与仓库正确', () => {
    const { kv, store } = storeWithLegacy(scenarioLegacyMap())

    // 1) 新版移动迁移页独立办理同名 B：领 6、实退 2，凭据对账同步仓库一次。
    const callB = store.createCall(B_CALL)
    expect(callB.ok).toBe(true)
    const bSettle = store.reconcileVoucher(B_VOUCHER)
    expect(bSettle.ok).toBe(true)
    expect(bSettle.action).toBe('created-and-reconciled')
    expect(bSettle.settledQuantity).toBe(2)

    let b = store.balance('CALL-B')
    expect(b.applied).toBe(6)
    expect(b.returnedAccepted).toBe(2)
    expect(b.outstanding).toBe(4) // B 的可查余额始终为 4

    const bInboundOnce = store.warehouseEntries().filter((w) => w.kind === 'inbound' && w.voucherId === 'VCH-B-02')
    expect(bInboundOnce).toHaveLength(1)
    expect(bInboundOnce[0].quantity).toBe(2)
    expect(store.warehouseEntries().filter((w) => w.kind === 'outbound' && w.callCode === 'CALL-B')).toHaveLength(1)

    // 2) 旧界面的过时整表记录随后写到手机（旧窗口视角全量表，不含新版 B）。
    const staleRaw = legacyRawOf(staleWholeTableMap())
    kv.setItem(LEGACY_STORAGE_KEY, staleRaw)
    const report = store.syncLegacy()
    expect(report).not.toBeNull()
    expect(report!.inserted).toBe(0)
    expect(report!.blocked).toBe(0)
    expect(report!.conflicts.some((c) => c.kind === 'stale-full-table')).toBe(true)
    // 新存档独有 B 行未被整表覆盖。
    expect(store.listRows('apply').some((r) => r['调用单号'] === 'CALL-B')).toBe(true)
    expect(kv.getItem(LEGACY_STORAGE_KEY)).toBe(staleRaw) // 新代码不改写旧键证据

    // 3) B 的余额与仓库入库在整表冲击后保持不变，仓库没有多登记 B 的 2 件。
    b = store.balance('CALL-B')
    expect(b.outstanding).toBe(4)
    expect(b.returnedAccepted).toBe(2)
    expect(store.warehouseEntries().filter((w) => w.kind === 'inbound' && w.callCode === 'CALL-B')).toHaveLength(1)

    // 4) A 实物签收，扫描 A 原调用的归还凭证 VCH-A-08：最多结清实际 8。
    const aSettle = store.reconcileVoucher(A_VOUCHER_8)
    expect(aSettle.ok).toBe(true)
    expect(aSettle.action).toBe('reconciled')
    expect(aSettle.settledQuantity).toBe(8)
    expect(aSettle.capped).toBe(false)
    const aAfter8 = store.balance('CALL-A')
    expect(aAfter8.applied).toBe(20)
    expect(aAfter8.returnedAccepted).toBe(8)
    expect(aAfter8.outstanding).toBe(12)
    const a8Entry = store.warehouseEntries().filter((w) => w.kind === 'inbound' && w.voucherId === 'VCH-A-08')
    expect(a8Entry).toHaveLength(1)
    expect(a8Entry[0].quantity).toBe(8)

    // 5) A 滞后到达的第二批 4 件，单独归属 CALL-A。
    const late = store.reconcileVoucher(A_LATE_VOUCHER_4)
    expect(late.ok).toBe(true)
    expect(late.settledQuantity).toBe(4)
    const a = store.balance('CALL-A')
    expect(a.returnedAccepted).toBe(12) // A 原 12 件
    expect(a.outstanding).toBe(8) // 20 - 12

    // 6) 重进归还登记，按 A、B 两单各做一次对账：都已结清，不产生新流水。
    const perCall = store.reconcileCalls(['CALL-A', 'CALL-B'])
    expect(perCall[0]).toEqual([])
    expect(perCall[1]).toEqual([])

    // 7) 重复扫描同一凭据：幂等返回，仓库绝不重复登记。
    const aDup = store.reconcileVoucher(A_VOUCHER_8)
    expect(aDup.action).toBe('duplicate')
    expect(aDup.settledQuantity).toBe(8)
    const bDup = store.reconcileVoucher(B_VOUCHER)
    expect(bDup.action).toBe('duplicate')
    expect(bDup.settledQuantity).toBe(2)

    const inbound = store.warehouseEntries().filter((w) => w.kind === 'inbound')
    expect(inbound.map((w) => `${w.voucherId}=${w.quantity}`).sort()).toEqual([
      'VCH-A-08=8',
      'VCH-A-LATE-04=4',
      'VCH-B-02=2',
    ])
    expect(inbound.reduce((sum, w) => sum + w.quantity, 0)).toBe(14)

    // 8) 同名物资 A/B 同一名但两份独立调用，余额各自正确。
    const sameName = store.balances().filter((x) => x.material === MATERIAL_AB)
    expect(sameName.map((x) => x.callCode).sort()).toEqual(['CALL-A', 'CALL-B'])
    expect(sameName.find((x) => x.callCode === 'CALL-A')!.outstanding).toBe(8)
    expect(sameName.find((x) => x.callCode === 'CALL-B')!.outstanding).toBe(4)

    // 9) A 的旧 8 件明细与历史实物细节仍可回查，状态没有被重置。
    const givebackRows = store.listRows('giveback')
    const oldA = givebackRows.find((r) => String(r['凭据编号']) === 'VCH-A-08')!
    expect(oldA).toBeTruthy()
    expect(Number(oldA['归还数量'])).toBe(8)
    expect(oldA['归还人']).toBe('A 段抢险队 李队')
    expect(String(oldA['备注'])).toContain('断网')
    expect(oldA.status).toBe('已确认')
    const lateRow = givebackRows.find((r) => String(r['凭据编号']) === 'VCH-A-LATE-04')
    expect(lateRow).toBeTruthy()
    expect(Number(lateRow!['归还数量'])).toBe(4)
    const historyKeys = Object.keys(store.getEnvelope().rowRevisions)
    expect(historyKeys.some((key) => key.includes('VCH-A-08'))).toBe(true)
    const aBatchHistory = store.getEnvelope().batches.find((b) => b.voucherId === 'VCH-A-08')!.history
    expect(aBatchHistory.some((h) => h.action === 'migrated-from-legacy')).toBe(true)
    expect(aBatchHistory.some((h) => h.action === 'reconciled-sync-warehouse')).toBe(true)

    // 10) 迁移前已结清的 C 仍按原件数追查，状态仍是已确认，没有变回未领或示例数据。
    const c = store.balance('CALL-C')
    expect(c.applied).toBe(10)
    expect(c.returnedAccepted).toBe(10)
    expect(c.outstanding).toBe(0)
    const cApply = store.listRows('apply').find((r) => r['调用单号'] === 'CALL-C')!
    expect(cApply.status).toBe('已确认')
    expect(Number(cApply['调用数量'])).toBe(10)

    // 冲突留痕：整表吸收 + 两次重复凭据。
    const kinds = store.conflicts().map((c) => c.kind)
    expect(kinds).toContain('stale-full-table')
    expect(kinds.filter((k) => k === 'duplicate-voucher')).toHaveLength(2)

    // 存档已持久化，新实例重开结论一致。
    const reopened = createArchiveStore(kv, clock)
    reopened.load()
    expect(reopened.balance('CALL-B').outstanding).toBe(4)
    expect(reopened.balance('CALL-A').outstanding).toBe(8)
    expect(reopened.warehouseEntries().filter((w) => w.kind === 'inbound')).toHaveLength(3)
  })

  it('旧窗 A 的 8 只是未提交草稿时不计结算；按仓库实物回执 12 办理后 A 仍欠 8', () => {
    const { store } = storeWithLegacy(draftOnlyLegacyMap())

    const draftBatch = store.getEnvelope().batches.find((b) => b.voucherId === 'VCH-A-DRAFT-8')!
    expect(draftBatch.state).toBe('draft')
    expect(draftBatch.arrived).toBe(false)
    expect(store.balance('CALL-A').returnedAccepted).toBe(0)
    expect(store.balance('CALL-A').outstanding).toBe(20)
    // 草稿明细本身保留可查。
    const draftRow = store.listRows('giveback').find((r) => r['凭据编号'] === 'VCH-A-DRAFT-8')!
    expect(draftRow.status).toBe('草稿')
    // 草稿不触发仓库入库。
    expect(store.warehouseEntries().filter((w) => w.kind === 'inbound')).toHaveLength(0)

    const receipt = store.reconcileVoucher(A_RECEIPT_12)
    expect(receipt.ok).toBe(true)
    expect(receipt.settledQuantity).toBe(12)
    const balance = store.balance('CALL-A')
    expect(balance.returnedAccepted).toBe(12)
    expect(balance.outstanding).toBe(8) // 领 20、实物退 12，仍欠 8

    // 草稿 8 与回执 12 是两条独立历史，不能相加。
    const aBatches = store.getEnvelope().batches.filter((b) => b.callCode === 'CALL-A')
    const counted = aBatches.filter((b) => b.state !== 'draft' && b.arrived)
    expect(counted.reduce((s, b) => s + b.quantity, 0)).toBe(12)

    const dup = store.reconcileVoucher(A_RECEIPT_12)
    expect(dup.action).toBe('duplicate')
    expect(store.warehouseEntries().filter((w) => w.kind === 'inbound')).toHaveLength(1)
  })

  it('扫描填报数量超过凭据核定时，归还登记最多结清凭据实际数量（8）', () => {
    const kv = new MemoryKV()
    const store = createArchiveStore(kv, clock)
    store.load() // 空机播种
    const created = store.createCall({ callCode: 'CALL-CAP', material: '防汛编织沙袋 50kg', quantity: 20 })
    expect(created.ok).toBe(true)

    const result = store.reconcileVoucher({
      voucherId: 'VCH-CAP-8',
      callCode: 'CALL-CAP',
      certifiedQuantity: 8,
      scannedQuantity: 12,
      evidence: 'warehouse-receipt',
    })
    expect(result.ok).toBe(true)
    expect(result.capped).toBe(true)
    expect(result.settledQuantity).toBe(8)
    expect(store.balance('CALL-CAP').outstanding).toBe(12)
    const entry = store.warehouseEntries().find((w) => w.voucherId === 'VCH-CAP-8')!
    expect(entry.quantity).toBe(8)
  })

  it('旧行 id 重用撞号时改挂稳定身份，不会核销另一批次', () => {
    const { kv, store } = storeWithLegacy(scenarioLegacyMap())
    store.createCall(B_CALL) // B 的 apply 分到 id=3

    const reusedDump = {
      apply: [
        {
          id: 3,
          status: '已确认',
          pending: false,
          abnormal: false,
          调用单号: 'CALL-OLD-X',
          调用装备: '旧批次编织袋',
          调用数量: 7,
        } as EntryRow,
      ],
      giveback: [],
    }
    kv.setItem(LEGACY_STORAGE_KEY, legacyRawOf(reusedDump))
    const report = store.syncLegacy()
    expect(report?.remapped).toBe(1)

    const applies = store.listRows('apply')
    const bRow = applies.find((r) => r['调用单号'] === 'CALL-B')!
    const oldXRow = applies.find((r) => r['调用单号'] === 'CALL-OLD-X')!
    expect(Number(bRow.id)).toBe(3)
    expect(Number(oldXRow.id)).not.toBe(3)
    expect(store.balance('CALL-B').applied).toBe(6)
    expect(store.balance('CALL-OLD-X').applied).toBe(7)
    expect(store.conflicts().some((c) => c.kind === 'id-reuse-remap')).toBe(true)
  })

  it('同名物资或旧编号被多份调用复用时，引用解析判歧义并拒绝按名核销', () => {
    const index = buildCallIndex([
      {
        id: 1, status: '已确认', pending: false, abnormal: false,
        调用单号: 'CALL-A', 调用编号: 'AP-007', 调用装备: MATERIAL_AB, 调用数量: 20,
      } as EntryRow,
      {
        id: 2, status: '已确认', pending: false, abnormal: false,
        调用单号: 'CALL-D', 调用编号: 'AP-007', 调用装备: '防滑手套', 调用数量: 5,
      } as EntryRow,
    ])
    const ambiguous = resolveCallRef('AP-007', index)
    expect(ambiguous.ambiguous).toBe(true)
    expect(ambiguous.candidates.sort()).toEqual(['CALL-A', 'CALL-D'])

    const sameName = resolveCallRef(MATERIAL_AB, index)
    // MATERIAL_AB 只属于 CALL-A（CALL-D 是手套），应唯一命中。
    expect(sameName.callCode).toBe('CALL-A')

    const twoSameName = buildCallIndex([
      { id: 1, status: '已确认', pending: false, abnormal: false, 调用单号: 'CALL-A', 调用装备: MATERIAL_AB, 调用数量: 20 } as EntryRow,
      { id: 2, status: '已确认', pending: false, abnormal: false, 调用单号: 'CALL-B', 调用装备: MATERIAL_AB, 调用数量: 6 } as EntryRow,
    ])
    const byName = resolveCallRef(MATERIAL_AB, twoSameName)
    expect(byName.ambiguous).toBe(true)
    expect(byName.candidates.sort()).toEqual(['CALL-A', 'CALL-B'])
  })

  it('过时整表试图把已对账的 A 事实改回草稿/小数量时被拦截', () => {
    const { kv, store } = storeWithLegacy(scenarioLegacyMap())
    store.reconcileVoucher(A_VOUCHER_8)

    const downgradeDump = {
      apply: scenarioLegacyMap().apply,
      giveback: [
        {
          id: 1,
          status: '草稿',
          pending: true,
          abnormal: false,
          调用编号: 'CALL-A',
          归还数量: 0,
          损耗数量: 0,
          归还日期: '2026-11-28',
          归还人: 'A 段抢险队 李队',
          接收人: '',
          备注: '旧窗陈旧内存表回写',
          凭据编号: 'VCH-A-08',
        } as EntryRow,
      ],
    }
    kv.setItem(LEGACY_STORAGE_KEY, legacyRawOf(downgradeDump))
    const report = store.syncLegacy()
    expect(report?.blocked).toBeGreaterThanOrEqual(1)
    const a = store.balance('CALL-A')
    expect(a.returnedReconciled).toBe(8)
    expect(a.returnedAccepted).toBe(8)
    const row = store.listRows('giveback').find((r) => r['凭据编号'] === 'VCH-A-08')!
    expect(row.status).toBe('已确认')
    expect(Number(row['归还数量'])).toBe(8)
    expect(store.warehouseEntries().filter((w) => w.voucherId === 'VCH-A-08')).toHaveLength(1)
  })
})
