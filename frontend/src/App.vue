<template>
  <div class="app-shell">
    <aside class="app-side">
      <h1 class="app-title">防汛装备检查记录助手</h1>
      <nav class="nav-list">
        <RouterLink v-for="item in navItems" :key="item.path" :to="item.path" class="nav-item">
          {{ item.label }}
        </RouterLink>
      </nav>
    </aside>
    <main class="app-main">
      <header class="app-head">
        <span class="head-desc">检查员在现场记录防汛装备存储状态、缺损情况与调用记录，支持离线数据恢复。</span>
      </header>
      <RouterView :key="$route.path" />
    </main>
  </div>
</template>

<script setup lang="ts">
const navItems = [{ label: "运营概览", path: "/" }, { label: "装备仓库", path: "/warehouse" }, { label: "沙袋登记", path: "/sandbag" }, { label: "水泵管理", path: "/pump" }, { label: "救生衣管理", path: "/lifejacket" }, { label: "发电机组", path: "/generator" }, { label: "照明设备", path: "/light" }, { label: "帐篷物资", path: "/tent" }, { label: "检查点位", path: "/point" }, { label: "巡检记录", path: "/patrol" }, { label: "缺损登记", path: "/damage" }, { label: "装备调用", path: "/apply" }, { label: "归还登记", path: "/giveback" }, { label: "迁移对账", path: "/reconcile" }, { label: "气象预警", path: "/warn" }, { label: "演练记录", path: "/drill" }, { label: "应急通讯", path: "/contact" }, { label: "车辆管理", path: "/vehicle" }, { label: "医疗装备", path: "/medicine" }, { label: "值班安排", path: "/duty" }, { label: "离线草稿", path: "/draft" }, { label: "导出报告", path: "/export" }]
</script>
