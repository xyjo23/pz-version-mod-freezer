import assert from 'node:assert/strict'
import test from 'node:test'
import type { WorldRow } from '../../shared/world-library'
import { chooseSave, chooseWorld, worldReadiness } from './world-home'

const world: WorldRow = {
  name: '河畔', mode: 'Sandbox', modifiedAt: '', version: '42.23', versionName: '测试',
  buildId: '1', key: 'original', revision: '1', target: 'E:/Original',
  savePath: 'E:/Original/world', contextPath: 'E:/Original/world/mods.txt',
  modCount: 1, binding: 'current', canContinue: true, reason: ''
}
const clear = { status: 'checked' as const, missing: [], ambiguous: [] }

test('同名世界优先当前版本，手选的副本或上次检查的世界保持各自路径', () => {
  const copy = { ...world, key: 'copy', target: 'E:/Copy', contextPath: 'E:/Copy/world/mods.txt' }
  const rows = [copy, world]
  assert.equal(chooseWorld(rows, 'e:/original', ''), world.key)
  assert.equal(chooseWorld(rows, world.target, copy.key, world.contextPath!), copy.key)
  assert.equal(chooseWorld(rows, copy.target, '', world.contextPath!), world.key)
  assert.equal(chooseWorld([], world.target, world.key), '')
})

test('匹配仅允许进入守卫，不能覆盖绑定变化、缺少清单或共享游戏目录等限制', () => {
  const state = worldReadiness(world, clear)
  assert.ok(state.ready)
  assert.match(state.title, /检查/)
  assert.equal(worldReadiness({ ...world, binding: 'changed' }, clear).ready, false)
  assert.equal(worldReadiness({ ...world, contextPath: null }, clear).ready, false)
  const shared = worldReadiness({ ...world, canContinue: false, reason: '共享目录' }, clear)
  assert.equal(shared.ready, false)
  assert.equal(shared.detail, '共享目录')
})

test('未完成、失败、缺失和歧义均不显示可继续', () => {
  assert.equal(worldReadiness(world, { status: 'checking' }).ready, false)
  assert.equal(worldReadiness(world, { status: 'unavailable', message: '已变化' }).ready, false)
  assert.equal(worldReadiness(world, { ...clear, missing: ['foo'] }).ready, false)
  assert.equal(worldReadiness(world, { ...clear, ambiguous: ['bar'] }).ready, false)
})

test('无清单世界按目录身份选档，消失或同路径替换后不会默认选中另一档', () => {
  const saves = [{ id: 'recent', contextPath: world.contextPath! }, { id: 'older' }]
  const copy = { ...world, key: 'unknown', saveId: 'older', contextPath: null }
  assert.equal(chooseWorld([world, copy], world.target, '', undefined, 'older'), copy.key)
  assert.equal(chooseWorld([world, copy], world.target, copy.key, undefined, 'replaced'), '')
  assert.equal(chooseWorld([world], world.target, copy.key), '')
  assert.equal(chooseSave(saves), 'recent')
  assert.equal(chooseSave(saves, undefined, 'older'), 'older')
  assert.equal(chooseSave(saves, 'recent', 'older'), 'recent')
  assert.equal(chooseSave(saves, undefined, 'replaced', world.contextPath!), '')
  const lost = chooseSave(saves.slice(0, 1), 'older')
  assert.equal(lost, '')
  assert.equal(chooseSave(saves, lost, 'older'), '')
  assert.equal(chooseSave(saves, undefined, undefined, 'E:/Missing/mods.txt'), '')
})
