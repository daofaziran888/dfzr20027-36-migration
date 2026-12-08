/**
 * 手机 /desk 迁移页原生 JS 核心（public/desk/archive.js）的验收测试。
 * 与 TS 核心共用同一份 A/B 夹具，保证移动端页面与工作台行为一致。
 */
import { describe, expect, it } from 'vitest'
import {
  ArchiveStore,
  KEYS,
  MemoryKV,
  migrateLegacy,
  resumeMigration,
} from '../public/desk/archive.js'
import {
  A_LATE_VOUCHER_4,
  A_VOUCHER_8,
  B_CALL,
  B_VOUCHER,
  SCENARIO_NOW,
  draftOnlyLegacyMap,
  legacyRawOf,
  scenarioLegacyMap,
  staleWholeTableMap,
} from '../src/archive/scenario-fixture'

const clock = () => SCENARIO_NOW

function storeWith(map) {
  const kv = new MemoryKV()
  kv.setItem(KEYS.legacy, legacyRawOf(map))
  const store = new ArchiveStore(kv, clock)
  store.load()
  return { kv, store }
}

describe('desk/archive.js 移动迁移核心', () => {
  it('A/B 主链路：迁移、B 独立、整表冲击、A 封顶 8、滞后 4、幂等对账、余额与仓库', () => {
    const { kv, store } = storeWith(scenarioLegacyMap())

    expect(store.journal().state).toBe('committed')
    expect(store.listRows('apply').find((r) => r['调用单号'] === 'CALL-A')['调用数量']).toBe(20)

    expect(store.createCall(B_CALL).ok).toBe(true)
    expect(store.reconcileVoucher(B_VOUCHER).settledQuantity).toBe(2)
    expect(store.balance('CALL-B').outstanding).toBe(4)

    kv.setItem(KEYS.legacy, legacyRawOf(staleWholeTableMap()))
    const report = store.syncLegacy()
    expect(report.blocked).toBe(0)
    expect(store.balance('CALL-B').outstanding).toBe(4)
    expect(store.warehouse().filter((w) => w.kind === 'inbound' && w.voucherId === 'VCH-B-02')).toHaveLength(1)

    expect(store.reconcileVoucher(A_VOUCHER_8).settledQuantity).toBe(8)
    expect(store.reconcileVoucher(A_LATE_VOUCHER_4).settledQuantity).toBe(4)
    expect(store.balance('CALL-A').outstanding).toBe(8)
    expect(store.balance('CALL-A').returnedAccepted).toBe(12)

    store.reconcileCalls(['CALL-A', 'CALL-B'])
    expect(store.reconcileVoucher(A_VOUCHER_8).action).toBe('duplicate')
    expect(store.reconcileVoucher(B_VOUCHER).action).toBe('duplicate')

    const inbound = store.warehouse().filter((w) => w.kind === 'inbound')
    expect(inbound).toHaveLength(3)
    expect(inbound.reduce((s, w) => s + w.quantity, 0)).toBe(14)

    const oldA = store.listRows('giveback').find((r) => String(r['凭据编号']) === 'VCH-A-08')
    expect(String(oldA['备注'])).toContain('断网')
    expect(store.balance('CALL-C').outstanding).toBe(0)
  })

  it('草稿分支：未提交的 A 8 不计结算，回执 12 办理后欠 8', () => {
    const { store } = storeWith(draftOnlyLegacyMap())
    expect(store.balance('CALL-A').returnedAccepted).toBe(0)
    expect(store.warehouse().filter((w) => w.kind === 'inbound')).toHaveLength(0)
    const res = store.reconcileVoucher({
      voucherId: 'VCH-A-RCPT-12', callCode: 'CALL-A', certifiedQuantity: 12, scannedQuantity: 12,
      evidence: 'warehouse-receipt', receiptId: 'WH-RCPT-A-12',
    })
    expect(res.settledQuantity).toBe(12)
    expect(store.balance('CALL-A').outstanding).toBe(8)
    expect(store.reconcileVoucher({
      voucherId: 'VCH-A-RCPT-12', callCode: 'CALL-A', certifiedQuantity: 12,
    }).action).toBe('duplicate')
  })

  it('中断续跑与高版本回退', () => {
    const kv = new MemoryKV()
    kv.setItem(KEYS.legacy, legacyRawOf(scenarioLegacyMap()))
    expect(() => migrateLegacy(kv, { clock, failAfterStage: 'transform' })).toThrow()
    const resume = resumeMigration(kv, { clock })
    expect(resume.journal.state).toBe('committed')
    expect(resume.envelope.batches.some((b) => b.voucherId === 'VCH-A-08')).toBe(true)

    const kv2 = new MemoryKV()
    kv2.setItem(KEYS.archive, JSON.stringify({ format: 'flood-control-patrol:archive', version: 77, modules: {} }))
    kv2.setItem(KEYS.legacy, legacyRawOf(scenarioLegacyMap()))
    const store2 = new ArchiveStore(kv2, clock)
    const loaded = store2.load()
    expect(loaded.mode).toBe('legacy-fallback')
    expect(store2.listRows('apply')).toHaveLength(2)
    expect(() => store2.reconcileVoucher(B_VOUCHER)).toThrow(/只读/)
  })
})
