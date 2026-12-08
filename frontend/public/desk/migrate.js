import { $, action, notify } from './client.js'
import { ArchiveStore, KEYS, FORMAT, browserKV, migrateLegacy } from './archive.js'

/* 与 src/archive/scenario-fixture.ts 一致的 A/B 标准剧本（手机页自包含，构建后也可用）。 */
const FIXTURE = {
  legacy: {
    apply: [
      {
        id: 1, status: '已确认', pending: false, abnormal: false,
        调用单号: 'CALL-A', 调用装备: '防汛编织沙袋 50kg', 调用数量: 20,
        调用目的: '北江大堤 A 段加固（A 单）', 调用单位: '市应急管理局', 申请人: '张主任',
        审批人: '刘建国', 调用日期: '2026-11-20',
      },
      {
        id: 2, status: '已确认', pending: false, abnormal: false,
        调用单号: 'CALL-C', 调用装备: '救生衣 HYJ-01', 调用数量: 10,
        调用目的: '东湖抢险（迁移前已结清）', 调用单位: '东湖街道办事处', 申请人: '周小军',
        审批人: '刘建国', 调用日期: '2026-11-10',
      },
    ],
    giveback: [
      {
        id: 1, status: '已确认', pending: false, abnormal: false,
        调用编号: 'CALL-A', 归还数量: 8, 损耗数量: 0, 归还日期: '2026-11-28',
        归还人: 'A 段抢险队 李队', 接收人: '仓库 王强',
        备注: '旧归还窗口首批实退 8 件，保存到本机后马上断网；原调用凭证 VCH-A-08',
        凭据编号: 'VCH-A-08', 对账状态: '待对账', 写入到达: '已到达',
      },
      {
        id: 2, status: '已确认', pending: false, abnormal: false,
        调用编号: 'CALL-C', 归还数量: 10, 损耗数量: 0, 归还日期: '2026-11-25',
        归还人: '周小军', 接收人: '仓库 王强',
        备注: '迁移前已按原件数结清', 凭据编号: 'VCH-C-10', 对账状态: '已结清', 写入到达: '已到达',
      },
    ],
    patrol: [
      { id: 1, status: '已确认', pending: false, abnormal: false, 点位编号: 'PT-A-01', 检查日期: '2026-11-28', 检查员: '何涛', 装备状态: 'A 段现场核对', 缺损登记: '', 现场照片: '已上传2张', 备注: '旧台账现场明细' },
    ],
  },
  stale: {
    apply: null, // 运行时从 legacy 复制
    giveback: null,
    patrol: null,
    warehouse: [
      { id: 1, status: '已确认', pending: false, abnormal: false, 仓库名称: '市防汛物资储备中心', 所在地址: '市区沿江路88号', 负责人: '刘建国' },
    ],
  },
  B_CALL: { callCode: 'CALL-B', material: '防汛编织沙袋 50kg', quantity: 6, purpose: '北江大堤 B 段抢险（B 单）', unit: '市应急管理局', applicant: '陈科长', approver: '刘建国', date: '2026-11-29' },
  B_VOUCHER: { voucherId: 'VCH-B-02', callCode: 'CALL-B', material: '防汛编织沙袋 50kg', certifiedQuantity: 2, scannedQuantity: 2, evidence: 'mobile-migration', receiptId: 'WH-RCPT-B-02', returnedBy: 'B 段抢险队 陈科', receivedBy: '仓库 王强', note: '移动迁移页独立受理的 B 单归还 2 件', issuedAt: '2026-11-30T10:00:00.000Z' },
  A8: { voucherId: 'VCH-A-08', callCode: 'CALL-A', material: '防汛编织沙袋 50kg', certifiedQuantity: 8, scannedQuantity: 8, evidence: 'legacy-window', receiptId: 'WH-RCPT-A-08', receivedBy: '仓库 王强', note: '扫描 A 原调用凭证，结清旧窗首批实际 8 件', issuedAt: '2026-11-28T16:00:00.000Z' },
  A4: { voucherId: 'VCH-A-LATE-04', callCode: 'CALL-A', material: '防汛编织沙袋 50kg', certifiedQuantity: 4, scannedQuantity: 4, evidence: 'late-arrival', receiptId: 'WH-RCPT-A-LATE-04', returnedBy: 'A 段抢险队 李队', receivedBy: '仓库 王强', note: '滞后到达的 A 第二批 4 件', issuedAt: '2026-12-01T09:00:00.000Z' },
}
FIXTURE.stale.apply = FIXTURE.legacy.apply.map((r) => ({ ...r }))
FIXTURE.stale.giveback = FIXTURE.legacy.giveback.map((r) => ({ ...r }))
FIXTURE.stale.patrol = FIXTURE.legacy.patrol.map((r) => ({ ...r }))

const STAGE_LABELS = { detect: '识别旧台账', backup: '备份原文', transform: '转换存档', commit: '提交存档', verify: '回读校验' }
const CONFLICT_LABELS = {
  'stale-full-table': '过时整表回写',
  'downgrade-blocked': '事实回退拦截',
  'id-reuse-remap': '编号重用改挂',
  'duplicate-voucher': '重复凭据',
  'version-guard': '版本保护',
  'unresolved-link': '归属待确认',
}

let store = new ArchiveStore(browserKV())
let scenarioLines = []

function el(tag, text, className) {
  const node = document.createElement(tag)
  if (text !== undefined && text !== null) node.textContent = String(text)
  if (className) node.className = className
  return node
}

function renderLog() {
  const box = $('scenario-log')
  box.replaceChildren()
  if (!scenarioLines.length) {
    box.append(el('li', '尚未运行。可先“载入标准旧台账”查看真实迁移，或直接“一键演练”。', 'muted'))
    return
  }
  for (const line of scenarioLines) {
    const li = el('li', `${line.ok ? '✓' : '✗'} ${line.text}`, line.ok ? 'log-ok' : 'log-fail')
    box.append(li)
  }
  box.scrollTop = box.scrollHeight
}

function renderStatus(result) {
  const mode = result?.mode ?? store.mode
  const badge = $('mode-badge')
  badge.className = `badge ${mode}`
  badge.textContent = mode === 'versioned' ? `版本存档 v${store.env?.version ?? 1}` : mode === 'fallback' || mode === 'legacy-fallback' ? '旧账只读回退' : '示例播种'
  $('mode-reason').textContent = store.reason || (mode === 'versioned' ? '已识别并启用带版本离线存档，旧台账原文与备份保留。' : '')

  const journal = store.journal()
  const list = $('stage-list')
  list.replaceChildren()
  for (const [name, label] of Object.entries(STAGE_LABELS)) {
    const state = journal?.stages?.[name] ?? 'pending'
    const li = el('li')
    li.dataset.stage = name
    li.dataset.state = state
    const dot = el('span', state === 'done' ? '✓' : state === 'failed' ? '!' : state === 'skipped' ? '–' : '·', 'stage-dot')
    li.append(dot, el('span', label), el('span', state, 'stage-state'))
    list.append(li)
  }
  $('journal-summary').textContent = journal
    ? `日志：${journal.state}；已完成：${(journal.completedStages ?? []).join('、') || '无'}；尝试 ${journal.attempts ?? 1} 次${journal.resumedFrom ? `；从 ${journal.resumedFrom} 续跑` : ''}`
    : '尚无迁移日志。'
}

function renderBalances() {
  const body = $('balance-body')
  body.replaceChildren()
  let balances = []
  try { balances = store.balances() } catch { balances = [] }

  const select = $('voucher-call')
  const previous = select.value
  select.replaceChildren()
  select.append(el('option', '选择原调用单'))
  select.querySelector('option').value = ''
  for (const b of balances) {
    const opt = el('option', `${b.callCode}｜${b.material || '物资'}｜余额 ${b.outstanding}`)
    opt.value = b.callCode
    select.append(opt)
  }
  if (previous && balances.some((b) => b.callCode === previous)) select.value = previous
  else if (balances.length) select.value = balances[0].callCode

  if (!balances.length) {
    const tr = el('tr')
    const td = el('td', '当前存档没有可对账的调用单（回退模式下请先重新迁移）', 'empty-state')
    td.colSpan = 7
    tr.append(td)
    body.append(tr)
    return
  }
  for (const b of balances) {
    const tr = el('tr')
    tr.dataset.testid = `balance-row-${b.callCode}`
    tr.append(
      el('td', b.callCode),
      el('td', b.material || '—'),
      el('td', b.applied),
      el('td', b.returnedAccepted),
      el('td', b.outstanding, 'strong-balance'),
      el('td', b.warehouseInbound),
    )
    const actionTd = el('td')
    const btn = el('button', '该单对账一次', 'link-btn')
    btn.type = 'button'
    btn.dataset.testid = `btn-reconcile-call-${b.callCode}`
    btn.addEventListener('click', () => {
      const results = store.reconcileCalls([b.callCode])[0] ?? []
      notify(results.length ? results.map((r) => r.message).join('；') : `调用 ${b.callCode} 没有待对账批次`)
      renderAll()
    })
    actionTd.append(btn)
    tr.append(actionTd)
    body.append(tr)
  }
}

function renderWarehouse() {
  const body = $('warehouse-body')
  body.replaceChildren()
  let entries = []
  try { entries = store.warehouse() } catch { entries = [] }
  entries = entries.slice().reverse()
  if (!entries.length) {
    const tr = el('tr'); const td = el('td', '暂无仓库流水', 'empty-state'); td.colSpan = 7; tr.append(td); body.append(tr)
    return
  }
  for (const w of entries) {
    const tr = el('tr')
    const typeTd = el('td')
    typeTd.append(el('span', w.kind === 'inbound' ? '归还入库' : '领用出库', w.kind === 'inbound' ? 'tag tag-in' : 'tag tag-out'))
    tr.append(
      el('td', w.at), typeTd, el('td', w.callCode), el('td', w.material), el('td', w.quantity),
      el('td', w.voucherId ?? '—'), el('td', `${w.source}${w.ref ? ` · ${w.ref}` : ''}`, 'note-cell'),
    )
    body.append(tr)
  }
}

function renderGiveback() {
  const body = $('giveback-body')
  body.replaceChildren()
  let rows = []
  try { rows = store.listRows('giveback') } catch { rows = store.fallbackLegacy?.giveback ?? [] }
  if (!rows.length) {
    const tr = el('tr'); const td = el('td', '暂无归还明细', 'empty-state'); td.colSpan = 8; tr.append(td); body.append(tr)
    return
  }
  for (const row of rows) {
    const tr = el('tr')
    tr.append(
      el('td', row.id),
      el('td', row['调用编号'] ?? '—'),
      el('td', row['凭据编号'] ?? '—'),
      el('td', row['归还数量'] ?? '—'),
      el('td', row.status),
      el('td', row['对账状态'] ?? '未对账'),
      el('td', row['归还人'] ?? '—'),
      el('td', row['备注'] ?? '—', 'note-cell'),
    )
    body.append(tr)
  }
}

function renderConflicts() {
  const list = $('conflict-list')
  list.replaceChildren()
  let conflicts = []
  try { conflicts = store.conflicts() } catch { conflicts = [] }
  conflicts = conflicts.slice().reverse()
  if (!conflicts.length) {
    list.append(el('li', '暂无冲突记录。', 'muted'))
    return
  }
  for (const c of conflicts) {
    const li = el('li')
    li.dataset.kind = c.kind
    li.append(el('span', CONFLICT_LABELS[c.kind] ?? c.kind, 'conflict-kind'), el('span', c.detail), el('time', c.at))
    list.append(li)
  }
}

function renderAll(result) {
  renderStatus(result)
  renderBalances()
  renderWarehouse()
  renderGiveback()
  renderConflicts()
}

function runScenario() {
  scenarioLines = []
  renderLog()
  const log = (ok, text) => { scenarioLines.push({ ok, text }); renderLog() }
  const assert = (cond, text) => { if (!cond) throw new Error(text); log(true, text) }
  try {
    store.replaceWithLegacyRaw(JSON.stringify(FIXTURE.legacy))
    log(true, '旧台账（A 领20/旧窗退8，C 已结清）已识别并分阶段迁移')

    assert(store.createCall(FIXTURE.B_CALL).ok, '新版独立建立 B 调用：领 6')
    const b = store.reconcileVoucher(FIXTURE.B_VOUCHER)
    assert(b.ok && b.settledQuantity === 2, 'B 凭据 VCH-B-02 对账结算实退 2，仓库入库一次')
    assert(store.balance('CALL-B').outstanding === 4, 'B 可查余额 = 6 - 2 = 4')

    store.kv.setItem(KEYS.legacy, JSON.stringify(FIXTURE.stale))
    const report = store.syncLegacy()
    assert(!!report && report.blocked === 0, '过时整表记录随后写到手机，已按稳定身份合并')
    assert(store.balance('CALL-B').outstanding === 4, '整表冲击后 B 的可查余额仍为 4')
    const bInbound = store.warehouse().filter((w) => w.kind === 'inbound' && w.voucherId === 'VCH-B-02')
    assert(bInbound.length === 1 && bInbound[0].quantity === 2, '仓库没有重新多登记 B 已回库的 2 件')

    const a8 = store.reconcileVoucher(FIXTURE.A8)
    assert(a8.ok && a8.action === 'reconciled' && a8.settledQuantity === 8, 'A 已签收，扫描原调用凭证，归还登记最多结清实际 8')
    const a4 = store.reconcileVoucher(FIXTURE.A4)
    assert(a4.ok && a4.settledQuantity === 4, 'A 滞后到达的第二批 4 件单独归属 CALL-A')
    const aBal = store.balance('CALL-A')
    assert(aBal.returnedAccepted === 12 && aBal.outstanding === 8, '同名物资 A 原 12 件齐套，A 仍欠 8（20-12）')

    store.reconcileCalls(['CALL-A', 'CALL-B'])
    assert(store.reconcileVoucher(FIXTURE.A8).action === 'duplicate', '重进归还登记 A 再对账：幂等不重复')
    assert(store.reconcileVoucher(FIXTURE.B_VOUCHER).action === 'duplicate', '重进归还登记 B 再对账：幂等不重复')

    const inbound = store.warehouse().filter((w) => w.kind === 'inbound')
    assert(inbound.length === 3 && inbound.reduce((s, w) => s + w.quantity, 0) === 14, '仓库入库流水恰好 A8 + A4 + B2')

    const oldA = store.listRows('giveback').find((r) => String(r['凭据编号']) === 'VCH-A-08')
    assert(!!oldA && Number(oldA['归还数量']) === 8 && String(oldA['备注']).includes('断网'), 'A 旧 8 件明细与断网历史细节仍可回查')
    assert(store.balance('CALL-C').outstanding === 0 && store.listRows('apply').find((r) => r['调用单号'] === 'CALL-C')?.status === '已确认', '迁移前已结清的 C 仍按原件数结清，未变回未领或示例数据')

    log(true, '全部验收断言通过 ✓')
    notify('A/B 完整链路演练通过：A 欠 8、B 余额 4、仓库无重复')
  } catch (error) {
    log(false, `演练中断：${error.message}`)
    notify(error.message, true)
  } finally {
    renderAll()
  }
}

/* ---------------- 事件绑定 ---------------- */

action($('btn-resume'), 'click', () => {
  const result = store.resume()
  renderAll(result)
  notify('已读取迁移日志并确认已完成阶段，中断部分已续跑')
})

action($('btn-sync'), 'click', () => {
  const report = store.syncLegacy()
  if (!report) notify('旧台账指纹未变化，无需合并')
  else notify(`已合并旧窗整表：新增 ${report.inserted}、合并 ${report.updated}、拦截回退 ${report.blocked}、改挂 ${report.remapped}`)
  renderAll()
})

action($('btn-force-sync'), 'click', () => {
  const report = store.syncLegacy(true)
  notify(report ? `强制合并完成：拦截 ${report.blocked} 行回退` : '没有旧台账可合并', !report)
  renderAll()
})

action($('btn-rebuild'), 'click', () => {
  const result = store.rebuildFromLegacy()
  renderAll(result)
  notify(result.mode === 'versioned' ? '已从旧台账重新迁移为带版本存档' : '旧账保持可读，但版本存档仍不可启用', result.mode !== 'versioned')
})

action($('btn-crash-demo'), 'click', () => {
  const raw = store.kv.getItem(KEYS.legacy)
  if (!raw) { notify('请先“载入标准 A/B 旧台账”再演示中断', true); return }
  try {
    migrateLegacy(store.kv, { failAfterStage: 'transform' })
  } catch (error) {
    notify(`已模拟升级中断（${error.stage ?? 'transform'} 阶段），迁移日志与暂存区已保存`, false)
  }
  const result = store.resume()
  renderAll(result)
  notify(`重开后依据日志确认进度并恢复（恢复来源：${result.recoveredFrom ?? 'committed'}）`)
})

action($('btn-future-demo'), 'click', () => {
  store.kv.setItem(KEYS.archive, JSON.stringify({ format: FORMAT, version: 99, modules: {} }))
  store = new ArchiveStore(store.kv)
  const result = store.load()
  renderAll(result)
  notify(store.reason || '已写入更高版本存档', true)
})

action($('btn-load-fixture'), 'click', () => {
  store.replaceWithLegacyRaw(JSON.stringify(FIXTURE.legacy))
  scenarioLines = []
  renderLog()
  renderAll()
  notify('标准 A/B 旧台账已载入并完成迁移，可继续操作或一键演练')
})

action($('btn-run-all'), 'click', runScenario)

action($('voucher-form'), 'submit', () => {
  const callCode = $('voucher-call').value
  const voucherId = $('voucher-id').value.trim()
  const certified = Number($('voucher-certified').value)
  if (!callCode || !voucherId || !certified) {
    notify('请选择原调用单并填写凭据号与核定数量', true)
    return
  }
  const result = store.reconcileVoucher({
    callCode,
    voucherId,
    certifiedQuantity: certified,
    scannedQuantity: $('voucher-scanned').value ? Number($('voucher-scanned').value) : undefined,
    receiptId: $('voucher-receipt').value.trim() || undefined,
    evidence: $('voucher-evidence').value,
    note: $('voucher-note').value.trim() || undefined,
  })
  notify(result.message, !result.ok)
  if (result.ok) {
    $('voucher-id').value = ''
    $('voucher-certified').value = ''
    $('voucher-scanned').value = ''
    $('voucher-receipt').value = ''
    $('voucher-note').value = ''
  }
  renderAll()
})

/* 首次打开：若本机已有旧台账（或上次未完成迁移），自动识别/续跑并吸收旧整表变化。 */
try {
  const bootResult = store.resume()
  renderAll(bootResult)
  try {
    const report = store.syncLegacy()
    if (report) notify(`已自动合并迁移后到达的旧窗整表写入：拦截回退 ${report.blocked} 行`)
    else if (bootResult.mode === 'versioned') notify('版本存档已就绪，旧台账已识别')
  } catch {
    notify(store.reason || '当前为旧账只读模式', true)
  }
} catch (error) {
  notify(error instanceof Error ? error.message : '迁移页初始化失败', true)
}
renderLog()

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('./sw.js').catch(() => { /* 离线缓存未就绪不阻塞页面 */ })
}
