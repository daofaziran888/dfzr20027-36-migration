import { createRouter, createWebHistory } from 'vue-router'

import Overview from '@/views/Overview.vue'
import WorkbenchView from '@/views/WorkbenchView.vue'
import ReconcileView from '@/views/ReconcileView.vue'

const router = createRouter({
  history: createWebHistory(),
  routes: [
    { path: '/', name: 'overview', component: Overview },
    // 静态路由优先于下面的 :moduleKey，承载版本存档迁移与 A/B 归还对账控制台。
    { path: '/reconcile', name: 'reconcile', component: ReconcileView },
    { path: '/:moduleKey', name: 'module', component: WorkbenchView, props: true },
  ],
})

export default router
