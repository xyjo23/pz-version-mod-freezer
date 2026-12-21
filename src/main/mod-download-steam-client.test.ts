import assert from 'node:assert/strict'
import test from 'node:test'
import { clientContext } from './mod-download-steam-client'

test('仅当前进程的用户和规范十进制 subscribedby 完全相等才匹配，不序列化账号', () => {
  const raw = 'pid REG_DWORD 0x21\nActiveUser REG_DWORD 0x40000001'
  const active = clientContext([33], raw)
  assert.equal(active.client, 'assigned')
  assert.equal(active.matchesSubscriber?.('1073741825'), true)
  for (const invalid of ['01073741825', '0x40000001', '1073741825 ', '1073741826', '0', '']) {
    assert.equal(active.matchesSubscriber?.(invalid), false)
  }
  assert.equal(JSON.stringify(active), '{"client":"assigned"}')
  for (const other of [clientContext([], raw), clientContext([1], raw), clientContext([33], raw + '\n' + raw),
    clientContext([33], raw.replace('0x40000001', '0')), clientContext([33], raw.replace('0x40000001', '4294967296'))]) {
    assert.equal(other.matchesSubscriber, undefined)
  }
})
