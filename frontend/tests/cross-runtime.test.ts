/**
 * 跨运行时兼容性：手机 /desk/migrate.html 的原生 JS 核心与 Vue 工作台的 TS 核心
 * 操作同一份 localStorage 存档格式，必须能互相读取并继续幂等办理。
 */
import { describe, expect, it } from 'vitest'
import { ArchiveStore as JsStore, KEYS as JKEYS, MemoryKV as JsKV } from '../public/desk/archive.js'
import { createArchiveStore } from '../src/archive/store'
import { MemoryKV as TsKV } from '../src/archive/storage'
import {
  A_LATE_VOUCHER_4,
  A_VOUCHER_8,
  B_CALL,
  B_VOUCHER,
  legacyRawOf,
  scenarioLegacyMap,
  staleWholeTableMap,
} from '../src/archive/scenario-fixture'

const CLOCK = () => '2026-12-08T09:30:00.000Z'

function copyKV(from: { keys(): string[]; getItem(k: string): string | null }, to: { setItem(k: string, v: string): void }) {
  for (const key of from.keys()) {
    const value = from.getItem(key)
    if (value !== null) to.setItem(key, value)
  }
}

describe('JS 迁移核心 <-> TS 工作台核心 存档互通', () => {
  it('JS 页面跑完 A/B 链路后，TS 控制台能读余额并幂等续办', () => {
    const jsKv = new JsKV()
    jsKv.setItem(JKEYS.legacy, legacyRawOf(scenarioLegacyMap()))
    const js = new JsStore(jsKv, CLOCK)
    js.load()
    js.createCall(B_CALL)
    js.reconcileVoucher(B_VOUCHER)
    jsKv.setItem(JKEYS.legacy, legacyRawOf(staleWholeTableMap()))
    js.syncLegacy()
    js.reconcileVoucher(A_VOUCHER_8)
    js.reconcileVoucher(A_LATE_VOUCHER_4)

    const tsKv = new TsKV()
    copyKV(jsKv, tsKv)
    const ts = createArchiveStore(tsKv, CLOCK)
    ts.load()

    expect(ts.balance('CALL-A').outstanding).toBe(8)
    expect(ts.balance('CALL-B').outstanding).toBe(4)
    expect(ts.warehouseEntries().filter((w) => w.kind === 'inbound')).toHaveLength(3)
    expect(ts.conflicts().some((c) => c.kind === 'stale-full-table')).toBe(true)

    const dup = ts.reconcileVoucher(B_VOUCHER)
    expect(dup.action).toBe('duplicate')
    expect(ts.warehouseEntries().filter((w) => w.kind === 'inbound')).toHaveLength(3)
  })

  it('TS 控制台迁移并对账后，JS 手机页能读取同一存档', () => {
    const tsKv = new TsKV()
    tsKv.setItem('flood-control-patrol:entries', legacyRawOf(scenarioLegacyMap()))
    const ts = createArchiveStore(tsKv, CLOCK)
    ts.load()
    ts.createCall(B_CALL)
    ts.reconcileVoucher(B_VOUCHER)
    ts.reconcileVoucher(A_VOUCHER_8)
    ts.reconcileVoucher(A_LATE_VOUCHER_4)

    const jsKv = new JsKV()
    copyKV(tsKv, jsKv)
    const js = new JsStore(jsKv, CLOCK)
    const loaded = js.load()
    expect(loaded.mode).toBe('versioned')
    expect(js.balance('CALL-A').outstanding).toBe(8)
    expect(js.balance('CALL-B').outstanding).toBe(4)
    expect(js.warehouse().filter((w) => w.kind === 'inbound')).toHaveLength(3)

    const dup = js.reconcileVoucher(A_VOUCHER_8)
    expect(dup.action).toBe('duplicate')
    expect(js.warehouse().filter((w) => w.kind === 'inbound')).toHaveLength(3)
  })
})
