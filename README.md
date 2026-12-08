# 防汛装备检查记录助手

检查员在现场记录防汛装备存储状态、缺损情况与调用记录，支持离线数据恢复。

界面使用 Vue 3 + Vite + TypeScript。业务数据由
`frontend/src/data/` 下的本地数据层提供：首次打开用示例数据播种，之后的登记、筛选与状态流转
结果都持久化在浏览器 `localStorage` 里，刷新或重开浏览器都还在。dev server 已关掉自动打开页面，
启动后按终端打印的地址手工打开。

## 目录结构

```text
.
├── frontend/                 Vue 3 + Vite + TypeScript 前端（唯一运行单元）
│   ├── src/views/WorkbenchView.vue|tsx  全部模块共享工作台
│   ├── src/views/ReconcileView.vue       版本存档迁移与 A/B 归还对账控制台（/reconcile）
│   ├── src/domain/           每个模块独立数据计算与状态逻辑
│   ├── src/archive/         带版本存档：迁移日志、稳定身份、整表合并、凭据对账、仓库流水
│   ├── src/api/local-service.ts   本地数据服务：列表、筛选、动作流转、导出
│   ├── src/data/             模块元数据 / 示例数据 / localStorage 持久化兼容层
│   ├── public/desk/          手机移动入口（index.html 现场观察 + migrate.html 迁移对账）
│   └── vite.config.ts        dev server 配置（open: false，无 /api 代理）
├── .gitignore
└── docker-compose.yml
```

## 启动

```bash
cd frontend
npm ci
npm run dev
```

前端默认监听 `http://127.0.0.1:5173/`，dev server 不会自动打开浏览器，需要自己访问。

生产构建：

```bash
cd frontend
npm run build
```

## 业务模块

| 模块 | 目录 | 业务对象 | 主要字段 |
| --- | --- | --- | --- |
| 装备仓库 | `warehouse` | 仓库 | 仓库名称、所在地址、负责人 |
| 沙袋登记 | `sandbag` | 沙袋 | 仓库编号、规格、总数 |
| 水泵管理 | `pump` | 水泵 | 设备编号、型号、功率 |
| 救生衣管理 | `lifejacket` | 救生衣 | 仓库编号、规格型号、现有数量 |
| 发电机组 | `generator` | 发电机组 | 设备编号、功率、存放位置 |
| 照明设备 | `light` | 照明设备 | 设备编号、类型、存放位置 |
| 帐篷物资 | `tent` | 帐篷 | 仓库编号、帐篷类型、现有数量 |
| 检查点位 | `point` | 检查点 | 点位编号、点位名称、所属河段 |
| 巡检记录 | `patrol` | 巡检日志 | 点位编号、检查日期、检查员 |
| 缺损登记 | `damage` | 缺损记录 | 装备类型、缺损数量、缺损原因 |
| 装备调用 | `apply` | 调用申请 | 调用装备、调用数量、调用目的 |
| 归还登记 | `giveback` | 归还记录 | 调用编号、归还数量、损耗数量 |
| 气象预警 | `warn` | 预警信息 | 预警类型、预警等级、发布时间 |
| 演练记录 | `drill` | 演练记录 | 演练日期、演练地点、参与人员 |
| 应急通讯 | `contact` | 通讯录 | 姓名、单位、职务 |
| 车辆管理 | `vehicle` | 应急车辆 | 车牌号、车辆类型、载重 |
| 医疗装备 | `medicine` | 医疗装备 | 装备名称、规格、现有数量 |
| 值班安排 | `duty` | 值班表 | 值班日期、班次、值班人员 |
| 离线草稿 | `draft` | 草稿记录 | 点位编号、创建时间、数据内容 |
| 导出报告 | `export` | 巡检报告 | 报告名称、报告周期、生成日期 |

## 约定

- 所有模块共享 `frontend/src/views/WorkbenchView.vue|tsx`，读写统一走
  `frontend/src/api/local-service.ts`。
- 字段、状态、动作与流转目标集中在 `frontend/src/data/modules.ts`；示例数据在
  `frontend/src/data/seed.ts`。
- 状态流转由 `local-service.ts` 统一落盘，模块级字段校验和动作规则在
  `frontend/src/domain/<模块>.ts`，共享页面不写业务判断。
- 想回到初始数据：清掉浏览器里 `flood-control-patrol:archive`（带版本存档）后重开，
  或调用 `resetModule(模块)` 只重置单个模块；旧无版本键 `flood-control-patrol:entries`
  保留为迁移来源与回退备份，不要手动删除（迁移与旧版回退都要识别它）。

## 版本化离线存档与旧台账迁移

手机业务台账原来只有一个无版本整表键 `flood-control-patrol:entries`
（`Record<模块键, EntryRow[]>`，旧界面每次保存都回写整张表）。现在的数据层升级为
带版本信封的离线存档，核心代码在 `frontend/src/archive/`：

| 键 | 作用 |
| --- | --- |
| `flood-control-patrol:entries` | 旧无版本台账（迁移来源，新代码只读/合并，不整表覆盖） |
| `flood-control-patrol:entries:backup` | 迁移前旧台账原文备份，回退/中断恢复用 |
| `flood-control-patrol:migration-journal` | 分阶段迁移日志（detect/backup/transform/commit/verify） |
| `flood-control-patrol:archive:staging` | 转换后的暂存信封，提交前中断可提升续跑 |
| `flood-control-patrol:archive` | 带版本活动存档（`format` + `version`，当前 v1） |

关键保证（均有 `frontend/tests/archive-scenario.test.ts`、`tests/desk-archive.test.ts`、
`tests/store-facade.test.ts` 覆盖）：

- **构建/部署/回退都识别旧台账**：新代码首次打开自动迁移旧键；旧键与备份原样保留，
  回退到旧构建仍可读旧账；读到高于本版支持的 `version` 时进入旧账只读回退，绝不降级改写。
- **示例数据不盖旧明细**：旧台账中存在的模块整表采用旧行，种子只补齐缺失模块；
  迁移幂等，中断后重开按日志确认已完成阶段并从断点续跑。
- **整表回写冲突安全**：旧窗口随后写入的过时整表按稳定身份（调用单号/凭据号/行指纹）
  逐行 upsert 合并，绝不替换新存档；已确认归还事实不会被旧快照改回草稿或更小数量，
  行级历史快照保留旧明细。
- **A/B 同名物资独立办理**：调用以稳定 `callCode` 区分（显式单号优先，旧行派生确定性
  单号），物资名相同或旧编号重用导致多候选时判歧义、拒绝按名核销；行 id 撞号改挂稳定身份。
- **凭据对账同步仓库**：归还登记凭「领用归还对账凭据」结算，结算量不超过凭据核定数量
  （扫描填报更大时封顶），同一凭据幂等；只有对账成功才向仓库台账写 `inbound` 流水，
  旧整表导入不直接入库，重复扫描不会重复登记。
- **草稿不计结算**：旧窗未提交的草稿（`status=草稿`/`提交状态=未提交`）明细保留可查，
  但不计入已受理实退；已结清调用（如 C 单领 10 退 10）迁移后状态与原件数不变。

两个操作入口：

- 移动迁移页（手机端）：`/desk/migrate.html`（静态页 `public/desk/migrate.html` +
  `migrate.js` + 自包含核心 `archive.js`，已加入 Service Worker 预缓存）。页面自动识别/
  续跑迁移、合并旧窗整表、扫描凭据对账，并内置「A/B 完整链路一键演练」与中断/高版本
  演示按钮，每步给出通过/失败断言。
- 工作台对账控制台：Vue 路由 `/reconcile`（侧边栏「迁移对账」，`src/views/ReconcileView.vue`），
  可查看迁移日志、调用余额、凭据结算表单、仓库流水、归还历史与冲突留痕，也可载入同一套
  A/B 验收剧本。

验收剧本数字：旧 A 领 20、旧窗确认实退 8（`VCH-A-08`，保存后断网）；新版独立办
B 领 6、实退 2（`VCH-B-02`）；过时整表回写后 B 余额仍为 4、仓库 B 入库仅 2 一件；
扫 A 原凭证最多结清 8，A 滞后到达 4（`VCH-A-LATE-04`）后 A 实物 12、仍欠 8；
A/B 重进各对账一次幂等，A 旧 8 件明细（含“断网”备注）与历史全程可回查。

## 测试与构建

```bash
cd frontend
npm test          # vitest 全量（业务规则 + 迁移/A-B 场景 + desk 核心 + 兼容层）
npm run typecheck # vue-tsc 严格类型检查
npm run build     # 类型检查 + 生产构建（public/desk 原样拷入 dist/desk）
```

## 工作台使用

移动入口 /desk/index.html。使用 HTTPS 或 localhost 首次在线打开。草稿存于 localStorage，确认的日志存于 IndexedDB。支持定位、离线重开及 JSON 导出，数据按设备及站点保留。台账迁移与归还对账入口为 /desk/migrate.html。
