<template>
  <section class="page reconcile-page" data-testid="reconcile-page">
    <header class="page-head">
      <div>
        <h2>归还对账与版本存档迁移</h2>
        <p class="page-desc">
          识别旧台账 <code>flood-control-patrol:entries</code>，迁入带版本离线存档；按原调用单与对账凭据办理归还，
          结算结果幂等同步仓库台账，同名物资的 A/B 两份调用独立办理。
        </p>
      </div>
      <div class="page-actions">
        <button class="btn" data-testid="export-archive" type="button" @click="exportArchive">导出带版本存档</button>
      </div>
    </header>

    <div v-if="mode === 'legacy-fallback'" class="banner error" data-testid="fallback-banner">
      <strong>旧账只读模式：</strong>{{ reason }}
      <button class="btn primary" data-testid="btn-rebuild" type="button" @click="rebuildFromLegacy">从旧台账重新迁移</button>
    </div>
    <div v-else class="banner ok" data-testid="mode-banner">
      <strong>存档状态：</strong>{{ modeLabel }}（format {{ envelope?.format }} · v{{ envelope?.version ?? 1 }} · revision {{ envelope?.revision ?? 0 }}）
      <span v-if="syncInfo" class="sync-info">{{ syncInfo }}</span>
    </div>

    <div v-if="notice" class="banner" :class="notice.ok ? 'ok' : 'error'" data-testid="notice">{{ notice.text }}</div>

    <section class="panel" data-testid="journal-panel">
      <div class="panel-head">
        <h3>迁移日志与升级中断恢复</h3>
        <div class="page-actions">
          <button class="btn" data-testid="btn-resume" type="button" @click="resume">续跑未完成迁移</button>
          <button class="btn" data-testid="btn-sync-legacy" type="button" @click="syncLegacy(false)">合并旧窗整表写入</button>
          <button class="btn ghost" data-testid="btn-force-sync" type="button" @click="syncLegacy(true)">强制重新合并</button>
        </div>
      </div>
      <ol class="stage-list" data-testid="journal-stages">
        <li v-for="stage in stages" :key="stage.name" :data-stage="stage.name" :data-state="journal?.stages[stage.name] ?? 'pending'">
          <span class="stage-dot" :class="stageStateClass(stage.name)">{{ stageIcon(stage.name) }}</span>
          <span class="stage-name">{{ stage.label }}</span>
          <span class="stage-state">{{ journal?.stages[stage.name] ?? 'pending' }}</span>
        </li>
      </ol>
      <p class="muted" data-testid="journal-summary">
        {{ journal ? `日志状态：${journal.state}；已完成阶段：${journal.completedStages.join('、') || '无'}；尝试 ${journal.attempts} 次${journal.resumedFrom ? `；本次从 ${journal.resumedFrom} 续跑` : ''}` : '尚无迁移日志（首次打开将自动识别旧台账或播种示例数据）' }}
      </p>
    </section>

    <section class="panel scenario-panel" data-testid="scenario-panel">
      <div class="panel-head">
        <h3>A/B 现场验收演练（标准旧台账）</h3>
        <div class="page-actions">
          <button class="btn" data-testid="scenario-load-fixture" type="button" @click="loadFixture">载入 A/B 旧台账</button>
          <button class="btn primary" data-testid="scenario-run-all" type="button" :disabled="running" @click="runScenarioAll">
            {{ running ? '演练中…' : '一键演练完整链路' }}
          </button>
        </div>
      </div>
      <p class="muted">
        标准剧本：旧 A 领 20、旧窗确认实退 8（VCH-A-08，保存后断网）；新版独立办 B 领 6 退 2（VCH-B-02）；
        过时整表随后回写；扫 A 原凭证最多结清 8；A 滞后到达 4；重进各单对账一次。
      </p>
      <ul class="scenario-log" data-testid="scenario-log">
        <li v-for="(line, index) in scenarioLog" :key="index" :class="line.ok ? 'log-ok' : 'log-fail'">
          {{ line.ok ? '✓' : '✗' }} {{ line.text }}
        </li>
        <li v-if="!scenarioLog.length" class="muted">尚未运行演练。</li>
      </ul>
    </section>

    <section class="panel">
      <h3>调用单可查余额（按稳定调用单号，同名物资不合并）</h3>
      <div class="table-scroll">
        <table class="data-table" data-testid="balance-table">
          <thead>
            <tr>
              <th>调用单号</th><th>物资</th><th>领用</th><th>已受理实退</th><th>可查余额</th><th>已对账/入仓库</th><th>批次</th><th>操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="b in balances" :key="b.callCode" :data-testid="`balance-row-${b.callCode}`" :data-code="b.callCode">
              <td>{{ b.callCode }}</td>
              <td>{{ b.material || '—' }}</td>
              <td>{{ b.applied }}</td>
              <td>{{ b.returnedAccepted }}</td>
              <td><strong data-testid="outstanding">{{ b.outstanding }}</strong></td>
              <td>{{ b.returnedReconciled }} / {{ b.warehouseInbound }}</td>
              <td>{{ b.batches.length }}</td>
              <td class="row-actions">
                <button class="link" :data-testid="`btn-reconcile-call-${b.callCode}`" type="button" @click="reconcileOne(b.callCode)">该单对账一次</button>
              </td>
            </tr>
            <tr v-if="!balances.length"><td colspan="8" class="empty-state">当前存档没有可对账的调用单</td></tr>
          </tbody>
        </table>
      </div>
    </section>

    <section class="panel">
      <h3>扫描领用归还对账凭据</h3>
      <form class="voucher-form" data-testid="voucher-form" @submit.prevent="submitVoucher">
        <label>调用单号
          <select v-model="form.callCode" data-testid="voucher-call">
            <option value="" disabled>选择原调用单</option>
            <option v-for="b in balances" :key="b.callCode" :value="b.callCode">{{ b.callCode }}（{{ b.material }}，余额 {{ b.outstanding }}）</option>
          </select>
        </label>
        <label>凭据编号<input v-model="form.voucherId" data-testid="voucher-id" placeholder="如 VCH-A-08" /></label>
        <label>凭据核定数量<input v-model="form.certified" data-testid="voucher-certified" type="number" min="1" placeholder="以凭据实际数量为准" /></label>
        <label>扫描填报数量（可选）<input v-model="form.scanned" data-testid="voucher-scanned" type="number" min="0" placeholder="超过核定将封顶" /></label>
        <label>实物回执号<input v-model="form.receiptId" data-testid="voucher-receipt" placeholder="如 WH-RCPT-A-08" /></label>
        <label>批次来源
          <select v-model="form.evidence" data-testid="voucher-evidence">
            <option value="legacy-window">旧窗明细/原调用凭证</option>
            <option value="mobile-migration">移动迁移页受理</option>
            <option value="warehouse-receipt">仓库实物回执</option>
            <option value="late-arrival">滞后到达归还</option>
            <option value="manual">手工登记</option>
          </select>
        </label>
        <label class="wide">备注<input v-model="form.note" data-testid="voucher-note" placeholder="对账说明（不覆盖旧明细备注）" /></label>
        <div class="voucher-actions">
          <button class="btn primary" data-testid="voucher-submit" type="submit">凭凭据结算并同步仓库台账</button>
        </div>
      </form>
    </section>

    <section class="panel">
      <h3>仓库台账流水（出库/入库，入库按凭据幂等）</h3>
      <div class="table-scroll">
        <table class="data-table" data-testid="warehouse-table">
          <thead><tr><th>时间</th><th>类型</th><th>调用单</th><th>物资</th><th>数量</th><th>凭据</th><th>来源/回执</th></tr></thead>
          <tbody>
            <tr v-for="w in warehouse" :key="w.entryId" :data-testid="`wh-row-${w.entryId}`">
              <td>{{ w.at }}</td>
              <td><span :class="w.kind === 'inbound' ? 'tag-in' : 'tag-out'">{{ w.kind === 'inbound' ? '归还入库' : '领用出库' }}</span></td>
              <td>{{ w.callCode }}</td><td>{{ w.material }}</td><td>{{ w.quantity }}</td>
              <td>{{ w.voucherId ?? '—' }}</td><td>{{ w.source }} {{ w.ref ? `· ${w.ref}` : '' }}</td>
            </tr>
            <tr v-if="!warehouse.length"><td colspan="7" class="empty-state">暂无仓库流水</td></tr>
          </tbody>
        </table>
      </div>
    </section>

    <section class="panel">
      <h3>归还明细与历史实物细节</h3>
      <div class="table-scroll">
        <table class="data-table" data-testid="giveback-history">
          <thead><tr><th>id</th><th>调用编号</th><th>凭据</th><th>归还数量</th><th>状态</th><th>对账状态</th><th>归还人</th><th>原始备注</th></tr></thead>
          <tbody>
            <tr v-for="row in givebackRows" :key="`${row.id}-${String(row['凭据编号'] ?? '')}`" :data-testid="`gb-row-${row.id}`">
              <td>{{ row.id }}</td>
              <td>{{ row['调用编号'] ?? '—' }}</td>
              <td>{{ row['凭据编号'] ?? '—' }}</td>
              <td>{{ row['归还数量'] ?? '—' }}</td>
              <td>{{ row.status }}</td>
              <td>{{ row['对账状态'] ?? '未对账' }}</td>
              <td>{{ row['归还人'] ?? '—' }}</td>
              <td class="note-cell">{{ row['备注'] ?? '—' }}</td>
            </tr>
            <tr v-if="!givebackRows.length"><td colspan="8" class="empty-state">暂无归还明细</td></tr>
          </tbody>
        </table>
      </div>
    </section>

    <section class="panel">
      <h3>冲突与恢复留痕</h3>
      <ul class="conflict-list" data-testid="conflict-list">
        <li v-for="c in conflicts" :key="c.conflictId" :data-kind="c.kind">
          <span class="conflict-kind">{{ conflictLabel(c.kind) }}</span>
          <span>{{ c.detail }}</span>
          <time>{{ c.at }}</time>
        </li>
        <li v-if="!conflicts.length" class="muted">暂无冲突记录。</li>
      </ul>
    </section>
  </section>
</template>

<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue'
import { getArchiveStore } from '@/archive/store'
import { LEGACY_STORAGE_KEY } from '@/archive/types'
import type {
  ArchiveEnvelope,
  BatchEvidence,
  CallBalance,
  ConflictRecord,
  LoadMode,
  MigrationJournal,
  VoucherInput,
  WarehouseEntry,
} from '@/archive/types'
import type { EntryRow } from '@/data/types'
import {
  A_LATE_VOUCHER_4,
  A_VOUCHER_8,
  B_CALL,
  B_VOUCHER,
  legacyRawOf,
  scenarioLegacyMap,
  staleWholeTableMap,
} from '@/archive/scenario-fixture'

const store = getArchiveStore()

const stages = [
  { name: 'detect' as const, label: '识别旧台账' },
  { name: 'backup' as const, label: '备份旧原文' },
  { name: 'transform' as const, label: '转换版本存档' },
  { name: 'commit' as const, label: '提交活动存档' },
  { name: 'verify' as const, label: '回读校验' },
]

const mode = ref<LoadMode>('seed')
const reason = ref('')
const envelope = ref<ArchiveEnvelope | null>(null)
const journal = ref<MigrationJournal | null>(null)
const balances = ref<CallBalance[]>([])
const warehouse = ref<WarehouseEntry[]>([])
const conflicts = ref<ConflictRecord[]>([])
const givebackRows = ref<EntryRow[]>([])
const syncInfo = ref('')
const notice = ref<{ ok: boolean; text: string } | null>(null)
const scenarioLog = ref<Array<{ ok: boolean; text: string }>>([])
const running = ref(false)

const form = reactive<{
  callCode: string
  voucherId: string
  certified: string
  scanned: string
  receiptId: string
  evidence: BatchEvidence
  note: string
}>({
  callCode: '',
  voucherId: '',
  certified: '',
  scanned: '',
  receiptId: '',
  evidence: 'warehouse-receipt',
  note: '',
})

const modeLabel = computed(
  () =>
    ({ versioned: '带版本存档已启用', 'legacy-fallback': '旧账只读回退', seed: '示例数据播种的新存档' })[mode.value],
)

function notify(ok: boolean, text: string) {
  notice.value = { ok, text }
}

function reload() {
  mode.value = store.getMode()
  reason.value = store.getReason() ?? ''
  journal.value = store.getJournal()
  try {
    envelope.value = store.getEnvelope()
    balances.value = store.balances()
    warehouse.value = store.warehouseEntries().slice().reverse()
    conflicts.value = store.conflicts().slice().reverse()
    givebackRows.value = store.listRows('giveback')
  } catch {
    envelope.value = null
    balances.value = []
    warehouse.value = []
    conflicts.value = []
    const legacy = store.getFallbackLegacy()
    givebackRows.value = legacy?.giveback ?? []
  }
}

function stageStateClass(name: string) {
  const state = journal.value?.stages[name as keyof MigrationJournal['stages']] ?? 'pending'
  return `dot-${state}`
}
function stageIcon(name: string) {
  const state = journal.value?.stages[name as keyof MigrationJournal['stages']] ?? 'pending'
  return state === 'done' ? '✓' : state === 'failed' ? '!' : state === 'skipped' ? '–' : '·'
}
function conflictLabel(kind: ConflictRecord['kind']) {
  return {
    'stale-full-table': '过时整表回写',
    'downgrade-blocked': '事实回退拦截',
    'id-reuse-remap': '编号重用改挂',
    'duplicate-voucher': '重复凭据',
    'version-guard': '版本保护',
    'unresolved-link': '调用归属待确认',
  }[kind]
}

function resume() {
  const result = store.resume()
  mode.value = result.mode
  reason.value = result.reason ?? ''
  journal.value = result.journal ?? null
  reload()
  notify(true, '迁移续跑完成，已确认各阶段结果')
}

function syncLegacy(force: boolean) {
  try {
    const report = force ? store.forceSyncLegacy() : store.syncLegacy()
    if (!report) {
      syncInfo.value = '旧台账指纹未变化，无需合并'
      notify(true, syncInfo.value)
    } else {
      syncInfo.value = `旧整表合并：${report.incomingModules} 模块，新增 ${report.inserted}、合并 ${report.updated}、拦截回退 ${report.blocked}、改挂 ${report.remapped}`
      notify(true, syncInfo.value)
    }
    reload()
  } catch (error) {
    notify(false, error instanceof Error ? error.message : '旧台账合并失败')
  }
}

function rebuildFromLegacy() {
  const result = store.rebuildFromLegacy()
  mode.value = result.mode
  reason.value = result.reason ?? ''
  reload()
  notify(result.mode === 'versioned', result.mode === 'versioned' ? '已从旧台账重新迁移' : '仍无法启用版本存档，旧账保持可读')
}

function submitVoucher() {
  if (!form.callCode || !form.voucherId.trim() || !form.certified) {
    notify(false, '请选择原调用单并填写凭据号与核定数量')
    return
  }
  const result = store.reconcileVoucher({
    voucherId: form.voucherId.trim(),
    callCode: form.callCode,
    certifiedQuantity: Number(form.certified),
    scannedQuantity: form.scanned ? Number(form.scanned) : undefined,
    receiptId: form.receiptId.trim() || undefined,
    evidence: form.evidence,
    note: form.note.trim() || undefined,
  } satisfies VoucherInput)
  notify(result.ok, result.message)
  if (result.ok) {
    form.voucherId = ''
    form.certified = ''
    form.scanned = ''
    form.receiptId = ''
    form.note = ''
  }
  reload()
}

function reconcileOne(code: string) {
  const results = store.reconcileCalls([code])[0] ?? []
  if (!results.length) {
    notify(true, `调用 ${code} 没有待对账批次（此前已对账或无凭据）`)
  } else {
    notify(results.every((r) => r.ok), results.map((r) => r.message).join('；'))
  }
  reload()
}

function exportArchive() {
  const content = store.exportJSON()
  const blob = new Blob([content], { type: 'application/json;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = 'flood-control-patrol-archive-v1.json'
  document.body.appendChild(anchor)
  anchor.click()
  document.body.removeChild(anchor)
  URL.revokeObjectURL(url)
}

function loadFixture() {
  store.replaceWithLegacyRaw(legacyRawOf(scenarioLegacyMap()))
  scenarioLog.value = []
  reload()
  notify(true, '已载入 A/B 标准旧台账并完成分阶段迁移')
}

function logStep(ok: boolean, text: string) {
  scenarioLog.value.push({ ok, text })
}

function assert(condition: unknown, text: string) {
  if (!condition) throw new Error(text)
  logStep(true, text)
}

/** 浏览器内一键验收：与 tests/archive-scenario.test.ts 同一套不变量。 */
function runScenarioAll() {
  running.value = true
  scenarioLog.value = []
  try {
    store.replaceWithLegacyRaw(legacyRawOf(scenarioLegacyMap()))
    logStep(true, '旧台账（A 领20/旧窗退8，C 已结清）已识别并迁移')

    const callB = store.createCall(B_CALL)
    assert(callB.ok, '新版独立建立 B 调用：领 6')
    const b1 = store.reconcileVoucher(B_VOUCHER)
    assert(b1.ok && b1.settledQuantity === 2, 'B 凭据 VCH-B-02 对账结算实退 2，仓库入库一次')
    assert(store.balance('CALL-B').outstanding === 4, 'B 可查余额 = 6 - 2 = 4')

    store.storage.setItem(LEGACY_STORAGE_KEY, legacyRawOf(staleWholeTableMap()))
    const report = store.syncLegacy()
    assert(!!report && report.blocked === 0, '过时整表回写被按稳定身份合并，未触发错误回退')
    assert(store.balance('CALL-B').outstanding === 4, '整表冲击后 B 余额仍为 4')
    const bInbound = store.warehouseEntries().filter((w) => w.kind === 'inbound' && w.voucherId === 'VCH-B-02')
    assert(bInbound.length === 1 && bInbound[0].quantity === 2, '仓库没有重新多登记 B 已回库的 2 件')

    const a1 = store.reconcileVoucher(A_VOUCHER_8)
    assert(a1.ok && a1.action === 'reconciled' && a1.settledQuantity === 8, '扫描 A 原调用凭证，最多结清实际 8')
    const a2 = store.reconcileVoucher(A_LATE_VOUCHER_4)
    assert(a2.ok && a2.settledQuantity === 4, 'A 滞后到达的第二批 4 件独立归属 CALL-A')
    assert(store.balance('CALL-A').returnedAccepted === 12 && store.balance('CALL-A').outstanding === 8, 'A 实物合计 12（旧8+滞后4），仍欠 8')

    store.reconcileCalls(['CALL-A', 'CALL-B'])
    const aDup = store.reconcileVoucher(A_VOUCHER_8)
    const bDup = store.reconcileVoucher(B_VOUCHER)
    assert(aDup.action === 'duplicate' && bDup.action === 'duplicate', '重进归还登记 A/B 各对账一次，重复扫描幂等')
    const inbound = store.warehouseEntries().filter((w) => w.kind === 'inbound')
    assert(inbound.length === 3 && inbound.reduce((s, w) => s + w.quantity, 0) === 14, '仓库入库流水仅 A8+A4+B2 三条')

    const oldA = store.listRows('giveback').find((r) => String(r['凭据编号']) === 'VCH-A-08')
    assert(!!oldA && Number(oldA['归还数量']) === 8 && String(oldA['备注']).includes('断网'), 'A 旧 8 件明细与“断网”历史备注仍可回查')
    assert(store.balance('CALL-C').outstanding === 0 && store.listRows('apply').find((r) => r['调用单号'] === 'CALL-C')?.status === '已确认', '迁移前已结清 C 仍按原件数结清，状态未重置为示例/未领')

    logStep(true, '全部验收断言通过 ✓')
    notify(true, 'A/B 完整链路验收通过')
  } catch (error) {
    const text = error instanceof Error ? error.message : '演练失败'
    logStep(false, `演练中断：${text}`)
    notify(false, text)
  } finally {
    running.value = false
    reload()
  }
}

onMounted(() => {
  const result = store.resume()
  mode.value = result.mode
  reason.value = result.reason ?? ''
  journal.value = result.journal ?? null
  try {
    const report = store.syncLegacy()
    if (report) syncInfo.value = `已自动合并迁移后到达的旧窗整表写入：新增 ${report.inserted}、合并 ${report.updated}、拦截 ${report.blocked}`
  } catch {
    // 回退模式下没有可合并的版本存档，界面显示旧账只读。
  }
  reload()
  if (!form.callCode && balances.value.length) form.callCode = balances.value[0].callCode
})
</script>

<style scoped>
.reconcile-page code { background: #eef2f0; padding: 1px 6px; border-radius: 4px; font-size: 12px; }
.banner { border-radius: 8px; padding: 10px 14px; margin: 10px 0; font-size: 13px; display: flex; flex-wrap: wrap; gap: 10px; align-items: center; }
.banner.ok { background: #e8f5ee; border: 1px solid #9bd3b4; color: #14532d; }
.banner.error { background: #fdecec; border: 1px solid #f3b4b4; color: #991b1b; }
.sync-info { color: #166534; }
.panel { background: #fff; border: 1px solid var(--border); border-radius: 10px; padding: 16px; margin: 14px 0; }
.panel-head { display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; }
.panel h3 { margin: 0 0 10px; font-size: 15px; }
.muted { color: var(--muted); font-size: 12px; }
.stage-list { list-style: none; display: flex; flex-wrap: wrap; gap: 8px; padding: 0; margin: 8px 0; }
.stage-list li { display: flex; align-items: center; gap: 6px; border: 1px solid var(--border); border-radius: 999px; padding: 4px 12px; font-size: 12px; background: #fafbfc; }
.stage-dot { width: 20px; height: 20px; border-radius: 50%; display: inline-grid; place-items: center; font-size: 12px; font-weight: 700; background: #e2e8f0; color: #475569; }
.dot-done { background: #16a34a; color: #fff; }
.dot-failed { background: #dc2626; color: #fff; }
.dot-pending { background: #e2e8f0; color: #94a3b8; }
.dot-skipped { background: #e2e8f0; color: #94a3b8; }
.stage-state { color: var(--muted); font-size: 11px; }
.scenario-log { list-style: none; padding: 0; margin: 10px 0 0; max-height: 260px; overflow: auto; font-size: 12px; font-family: ui-monospace, monospace; }
.scenario-log li { padding: 3px 0; }
.log-ok { color: #166534; }
.log-fail { color: #b91c1c; font-weight: 700; }
.voucher-form { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 10px; }
.voucher-form label { display: grid; gap: 4px; font-size: 12px; color: var(--muted); }
.voucher-form input, .voucher-form select { border: 1px solid var(--border); border-radius: 6px; padding: 7px 9px; font-size: 13px; }
.voucher-form .wide { grid-column: 1 / -1; }
.voucher-actions { grid-column: 1 / -1; }
.tag-in { background: #e8f5ee; color: #14532d; border-radius: 4px; padding: 1px 8px; font-size: 12px; }
.tag-out { background: #e8eefc; color: #1e40af; border-radius: 4px; padding: 1px 8px; font-size: 12px; }
.note-cell { max-width: 260px; color: var(--muted); font-size: 12px; }
.conflict-list { list-style: none; padding: 0; margin: 0; display: grid; gap: 8px; }
.conflict-list li { display: grid; grid-template-columns: 130px 1fr auto; gap: 10px; font-size: 12px; border: 1px solid var(--border); border-radius: 8px; padding: 8px 10px; background: #fafbfc; }
.conflict-kind { font-weight: 700; color: #92400e; }
.conflict-list time { color: var(--muted); white-space: nowrap; }
@media (max-width: 720px) { .conflict-list li { grid-template-columns: 1fr; } }
</style>
