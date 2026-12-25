import { test } from 'node:test'
import assert from 'node:assert/strict'
import { affectedWorlds, compareLoadout, updateLabel, type UpdateSafety } from '../shared/update-safety'
import type { WorldRow } from '../shared/world-library'

test('更新保护按明确命中的版本根目录匹配，保留同版本的多个世界，排除相邻目录与同名版本', () => {
  const report: UpdateSafety = { workshopId: '123', incomplete: ['其他库'], modIds: [],
    versions: [{ target: 'D:\\库\\A', reasons: ['间接依赖'], name: '同名', version: '42' }] }
  const worlds = ['D:/库/a/', 'D:/库/ab', 'E:/库/a', 'd:/库/a'].map((target, i) =>
    ({ target, key: String(i), versionName: '同名' } as WorldRow))
  assert.deepEqual(affectedWorlds(report, worlds).map(w => w.key), ['0', '3'])
  assert.deepEqual(affectedWorlds({ ...report, versions: [] }, worlds), [])
})

test('更新前标签保留完整清单号，拒绝异常项目号和来自元数据的控制字符', () => {
  assert.equal(updateLabel('123', '12345678912345678901'), '工坊 #123 · 更新前 · 清单 12345678912345678901')
  assert.equal(updateLabel('123', 'bad\nid'), '工坊 #123 · 更新前')
  assert.throws(() => updateLabel('12/3'))
})

test('比较历史环境与当前清单时区分增加、移除和已有项目顺序变化', () => {
  assert.deepEqual(compareLoadout(['a','b','c'], ['c','d','b']), { added: ['d'], removed: ['a'], reordered: true })
  assert.equal(compareLoadout(['a','b','c'], ['d','b','c']).reordered, false)
})
