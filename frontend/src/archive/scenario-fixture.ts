import type { EntryRow } from '@/data/types'
import { LEGACY_STORAGE_KEY } from './types'

/**
 * 题述 A/B 验收场景的标准旧台账（无版本 flood-control-patrol:entries 原文）。
 *
 *  A：同名物资「防汛编织沙袋 50kg」，原领 20；旧归还窗口已确认首批实退 8
 *     （凭据 VCH-A-08，旧明细含归还人/备注等历史实物细节），保存后断网。
 *  C：迁移前已结清的另一调用（领 10 退 10），用于证明恢复不重置已结清状态。
 *  B 不在旧台账里：它由新版移动迁移页独立办理（领 6、实退 2，凭据 VCH-B-02）。
 *
 *  后续还有 A 的滞后到达批次 4 件（VCH-A-LATE-04），合计 A 实物 12。
 */
export const SCENARIO_NOW = '2026-12-08T09:30:00.000Z'

export const MATERIAL_AB = '防汛编织沙袋 50kg'

export function scenarioLegacyMap(): Record<string, EntryRow[]> {
  return {
    apply: [
      {
        id: 1,
        status: '已确认',
        pending: false,
        abnormal: false,
        调用单号: 'CALL-A',
        调用装备: MATERIAL_AB,
        调用数量: 20,
        调用目的: '北江大堤 A 段加固（A 单）',
        调用单位: '市应急管理局',
        申请人: '张主任',
        审批人: '刘建国',
        调用日期: '2026-11-20',
        备注: 'A、B 为同名物资的两份独立调用，编号不得混用',
      },
      {
        id: 2,
        status: '已确认',
        pending: false,
        abnormal: false,
        调用单号: 'CALL-C',
        调用装备: '救生衣 HYJ-01',
        调用数量: 10,
        调用目的: '东湖抢险（迁移前已结清）',
        调用单位: '东湖街道办事处',
        申请人: '周小军',
        审批人: '刘建国',
        调用日期: '2026-11-10',
      },
    ],
    giveback: [
      {
        id: 1,
        status: '已确认',
        pending: false,
        abnormal: false,
        调用编号: 'CALL-A',
        归还数量: 8,
        损耗数量: 0,
        归还日期: '2026-11-28',
        归还人: 'A 段抢险队 李队',
        接收人: '仓库 王强',
        备注: '旧归还窗口首批实退 8 件，保存到本机后马上断网；原调用凭证 VCH-A-08',
        凭据编号: 'VCH-A-08',
        对账状态: '待对账',
        写入到达: '已到达',
      },
      {
        id: 2,
        status: '已确认',
        pending: false,
        abnormal: false,
        调用编号: 'CALL-C',
        归还数量: 10,
        损耗数量: 0,
        归还日期: '2026-11-25',
        归还人: '周小军',
        接收人: '仓库 王强',
        备注: '迁移前已按原件数结清',
        凭据编号: 'VCH-C-10',
        对账状态: '已结清',
        写入到达: '已到达',
      },
    ],
    // 旧窗口整表中还带着一个与本场景无关的旧模块，证明迁移整表保留。
    patrol: [
      {
        id: 1,
        status: '已确认',
        pending: false,
        abnormal: false,
        点位编号: 'PT-A-01',
        检查日期: '2026-11-28',
        检查员: '何涛',
        装备状态: 'A 段沙袋调用与首批归还现场核对',
        缺损登记: '',
        现场照片: '已上传2张',
        备注: '旧台账现场明细',
      },
    ],
  }
}

/** 旧界面随后写到手机上的“过时整表记录”：旧窗口视角的全量表，没有新版才受理的 B。 */
export function staleWholeTableMap(): Record<string, EntryRow[]> {
  const legacy = scenarioLegacyMap()
  return {
    // 旧窗口缓存里的 A 仍是它保存的 8（含旧明细），C 已结清；它从不知道 B。
    apply: legacy.apply.map((row) => ({ ...row })),
    giveback: legacy.giveback.map((row) => ({ ...row })),
    patrol: legacy.patrol.map((row) => ({ ...row })),
    // 旧整表还可能携带它自己视图里的其它模块全量数据。
    warehouse: [
      {
        id: 1,
        status: '已确认',
        pending: false,
        abnormal: false,
        仓库名称: '市防汛物资储备中心',
        所在地址: '市区沿江路88号',
        负责人: '刘建国',
      },
    ],
  }
}

/** 草稿分支：旧窗 A 的 8 只是未提交草稿（没有形成已确认归还事实）。 */
export function draftOnlyLegacyMap(): Record<string, EntryRow[]> {
  const base = scenarioLegacyMap()
  return {
    apply: base.apply.filter((row) => row['调用单号'] === 'CALL-A').map((row) => ({ ...row })),
    giveback: [
      {
        id: 1,
        status: '草稿',
        pending: true,
        abnormal: false,
        调用编号: 'CALL-A',
        归还数量: 8,
        损耗数量: 0,
        归还日期: '2026-11-28',
        归还人: 'A 段抢险队 李队',
        接收人: '',
        备注: '旧窗里填了 8 但未提交，断网后草稿未形成到达记录',
        凭据编号: 'VCH-A-DRAFT-8',
        提交状态: '未提交',
        写入到达: '未到达',
      },
    ],
  }
}

export function legacyRawOf(map: Record<string, EntryRow[]>): string {
  return JSON.stringify(map)
}

export const SCENARIO_KEYS = {
  legacy: LEGACY_STORAGE_KEY,
}

/** B 单（新版移动迁移页独立办理：领 6、实退 2）。 */
export const B_CALL = {
  callCode: 'CALL-B',
  material: MATERIAL_AB,
  quantity: 6,
  purpose: '北江大堤 B 段抢险（B 单，与 A 同名物资独立）',
  unit: '市应急管理局',
  applicant: '陈科长',
  approver: '刘建国',
  date: '2026-11-29',
} as const

export const B_VOUCHER = {
  voucherId: 'VCH-B-02',
  callCode: 'CALL-B',
  material: MATERIAL_AB,
  certifiedQuantity: 2,
  scannedQuantity: 2,
  evidence: 'mobile-migration' as const,
  receiptId: 'WH-RCPT-B-02',
  returnedBy: 'B 段抢险队 陈科',
  receivedBy: '仓库 王强',
  note: '移动迁移页独立受理的 B 单归还 2 件',
  issuedAt: '2026-11-30T10:00:00.000Z',
}

export const A_VOUCHER_8 = {
  voucherId: 'VCH-A-08',
  callCode: 'CALL-A',
  material: MATERIAL_AB,
  certifiedQuantity: 8,
  scannedQuantity: 8,
  evidence: 'legacy-window' as const,
  receiptId: 'WH-RCPT-A-08',
  receivedBy: '仓库 王强',
  note: '扫描 A 原调用的归还凭证，结清旧窗首批实际 8 件',
  issuedAt: '2026-11-28T16:00:00.000Z',
}

/** A 滞后到达的第二批 4 件（实物回执与原调用可核对）。 */
export const A_LATE_VOUCHER_4 = {
  voucherId: 'VCH-A-LATE-04',
  callCode: 'CALL-A',
  material: MATERIAL_AB,
  certifiedQuantity: 4,
  scannedQuantity: 4,
  evidence: 'late-arrival' as const,
  receiptId: 'WH-RCPT-A-LATE-04',
  returnedBy: 'A 段抢险队 李队',
  receivedBy: '仓库 王强',
  note: '滞后到达的 A 第二批归还 4 件，单独归属 CALL-A',
  issuedAt: '2026-12-01T09:00:00.000Z',
}

/** 草稿分支中仓库实物回执对应的 A 实际总退 12。 */
export const A_RECEIPT_12 = {
  voucherId: 'VCH-A-RCPT-12',
  callCode: 'CALL-A',
  material: MATERIAL_AB,
  certifiedQuantity: 12,
  scannedQuantity: 12,
  evidence: 'warehouse-receipt' as const,
  receiptId: 'WH-RCPT-A-12',
  receivedBy: '仓库 王强',
  note: '仓库 A 实物回执：A 累计实退 12 件；旧窗 8 仅为未提交草稿时按现场事实办理',
  issuedAt: '2026-12-02T09:00:00.000Z',
}
