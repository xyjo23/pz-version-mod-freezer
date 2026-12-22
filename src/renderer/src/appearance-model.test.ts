import test from 'node:test'
import assert from 'node:assert/strict'
import { readAppearance, resolveAppearance } from './appearance-model.ts'

test('新安装保持原深色和标准间距，旧版关闭动效的设置继续生效', () => {
  assert.deepEqual(readAppearance(null, null), { theme: 'dark', motion: 'system', compact: false })
  assert.deepEqual(readAppearance(null, 'false'), { theme: 'dark', motion: 'off', compact: false })
  assert.equal(readAppearance('{"motion":"reduced"}', 'false').motion, 'reduced')
})

test('忽略无效偏好，保留其余合法字段并可持久化', () => {
  assert.deepEqual(readAppearance('broken', 'false'), readAppearance(null, 'false'))
  assert.deepEqual(readAppearance('null', null), readAppearance(null, null))
  const checked = readAppearance('{"theme":"custom","motion":"reduced","compact":"yes","extra":"x"}', null)
  assert.deepEqual(checked, { theme: 'dark', motion: 'reduced', compact: false })
  assert.deepEqual(readAppearance(JSON.stringify(checked), null), checked)
})

test('系统主题与减少动态效果独立联动，更新不改写用户选择', () => {
  const preferences = { theme: 'system', motion: 'system', compact: true } as const
  assert.deepEqual(resolveAppearance(preferences, true, false), { theme: 'dark', motion: 'full', density: 'compact' })
  assert.deepEqual(resolveAppearance(preferences, false, true), { theme: 'light', motion: 'reduced', density: 'compact' })
  assert.deepEqual(resolveAppearance({ ...preferences, theme: 'dark', motion: 'off' }, false, true),
    { theme: 'dark', motion: 'off', density: 'compact' })
  assert.deepEqual(resolveAppearance({ ...preferences, theme: 'light', motion: 'reduced' }, true, false),
    { theme: 'light', motion: 'reduced', density: 'compact' })
})

test('暖纸和深海可持久化，切换系统明暗不覆盖手选配色或紧凑模式', () => {
  for (const theme of ['linen', 'ocean'] as const) {
    const saved = { theme, compact: true, motion: 'off' } as const
    const restored = readAppearance(JSON.stringify(saved), 'true')
    assert.deepEqual(restored, saved)
    for (const dark of [true, false]) {
      assert.deepEqual(resolveAppearance(restored, dark, !dark), { theme, density: 'compact', motion: 'off' })
    }
  }
  for (const theme of ['toString', '__proto__', ['ocean'], null, 1]) {
    assert.equal(readAppearance(JSON.stringify({ theme }), null).theme, 'dark')
  }
})
