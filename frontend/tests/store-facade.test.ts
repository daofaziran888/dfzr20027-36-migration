/**
 * 兼容层集成测试：Workbench 与 local-service 仍通过原签名读写数据，
 * 底层已经切换到带版本存档；首次访问用示例播种，登记/动作流转正常落盘。
 */
import { describe, expect, it } from 'vitest'
import { allRows, listRows, storageKey } from '../src/data/local-store'
import { createEntry, runAction } from '../src/api/local-service'
import { LEGACY_STORAGE_KEY, ARCHIVE_STORAGE_KEY } from '../src/archive/types'

describe('local-store 兼容层（版本化存档后端）', () => {
  it('storageKey 仍指向旧台账键，保持排障/清数据文档兼容', () => {
    expect(storageKey()).toBe(LEGACY_STORAGE_KEY)
    expect(ARCHIVE_STORAGE_KEY).toBe('flood-control-patrol:archive')
  })

  it('首次读取用示例数据播种版本存档，所有模块可读', () => {
    const rows = allRows()
    expect(rows.apply.length).toBeGreaterThan(0)
    expect(rows.giveback.length).toBeGreaterThan(0)
    expect(listRows('warehouse').length).toBe(3)
  })

  it('createEntry + runAction 经兼容层写入版本存档并流转状态', () => {
    const before = listRows('giveback').length
    const created = createEntry('giveback', {
      调用编号: 'CALL-FACADE',
      归还数量: '3',
      损耗数量: '0',
      归还日期: '2026-12-08',
      归还人: '测试员',
      接收人: '仓库',
      备注: '兼容层登记',
    })
    expect(created.ok).toBe(true)
    const rows = listRows('giveback')
    expect(rows).toHaveLength(before + 1)
    const entry = rows.find((r) => r['调用编号'] === 'CALL-FACADE')!
    expect(entry.status).toBe('草稿')

    const acted = runAction('giveback', Number(entry.id), '提交归还记录')
    expect(acted.ok).toBe(true)
    const updated = listRows('giveback').find((r) => Number(r.id) === Number(entry.id))!
    expect(updated.status).toBe('已确认')
  })

  it('非法归还数量仍被领域校验拒绝', () => {
    const result = createEntry('giveback', {
      调用编号: 'CALL-BAD',
      归还数量: '-5',
      归还日期: '2026-12-08',
    })
    expect(result.ok).toBe(false)
    expect(result.message).toContain('必填')
  })
})
