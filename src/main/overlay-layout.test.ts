import { test } from 'node:test'
import assert from 'node:assert/strict'
import { needsOverlayMove, overlayLayout } from './overlay-layout'

const primary = { id: 10, scaleFactor: 1, workArea: { x: 0, y: 40, width: 1920, height: 1040 } }
const left = { id: 20, scaleFactor: 1.5, workArea: { x: -1280, y: -100, width: 1280, height: 700 } }
test('副屏使用工作区的逻辑坐标，负坐标和上置任务栏不会二次缩放', () => {
  const other = overlayLayout(primary, [primary, left], true)!
  assert.deepEqual(other.bounds, { x: -264, y: -78, width: 244, height: 54 })
  assert.equal(overlayLayout(primary, [left], false)?.bounds.y, 62)
  assert.equal(overlayLayout(primary, [primary], true)?.displayId, 10)
  assert(!needsOverlayMove(other.bounds, { ...other.bounds, x: -265 }))
  assert(needsOverlayMove(other.bounds, { ...other.bounds, width: 366 }))
})
test('显示模式变化后回到可用屏幕，工作区不足时避免屏外预览', () => {
  const narrow = { ...left, workArea: { x: 100, y: 50, width: 244, height: 60 } }
  assert.deepEqual(overlayLayout(primary, [narrow], true)?.bounds, { x: 100, y: 56, width: 244, height: 54 })
  const offline = { ...left, scaleFactor: 0 }
  assert.equal(overlayLayout(primary, [offline], true)?.displayId, 10)
  assert.equal(overlayLayout(offline, [], true), null)
})
