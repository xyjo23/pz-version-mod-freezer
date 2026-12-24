import assert from 'node:assert/strict'
import test from 'node:test'

import { frozenLaunchArguments, frozenModLaunch } from './launch-arguments.ts'

test('新冻结版只追加独立缓存目录，不再关闭 Steam', () => {
  assert.deepEqual(frozenLaunchArguments(undefined, 'E:\\Vault\\cache'), ['-cachedir=E:\\Vault\\cache'])
})

test('旧配置会移除 nosteam、更新缓存目录并保留其他参数', () => {
  assert.deepEqual(
    frozenLaunchArguments(['-nosteam', '-cachedir=E:\\Old\\cache', '-debug'], 'E:\\Vault\\cache'),
    ['-cachedir=E:\\Vault\\cache', '-debug']
  )
})

test('重复缓存参数只保留一个受管路径', () => {
  assert.deepEqual(
    frozenLaunchArguments(['-CACHEdir=E:\\One', '-cachedir=E:\\Two'], 'E:\\Vault\\cache'),
    ['-cachedir=E:\\Vault\\cache']
  )
})

const cache = 'D:\\QA copy\\cache'
const local = ['-cachedir=' + cache, '-modfolders', 'mods']

test('单人和未指定世界的冻结版只从本地查找 MOD，旧来源参数不能覆盖选择', () => {
  const supplied = ['-ModFolders', 'workshop,steam,mods', '-debug', '-modfolders=steam', '-modfolders mods,steam',
    '-cachedir=old', '-modfolders', '-nosound', '-modfolders', 'steam', '-modfolders']
  const original = [...supplied]
  const planned = frozenModLaunch(supplied, cache)
  assert.deepEqual(planned, { args: [...local, '-debug', '-nosound'], localModsOnly: true })
  assert.deepEqual(frozenModLaunch(planned.args, cache), planned)
  assert.deepEqual(frozenModLaunch([], cache).args, local)
  assert.deepEqual(supplied, original)
})

test('JVM 参数和游戏参数分开，缓存与来源紧邻分隔符之后', () => {
  const args = ['-Xmx2048m', '-Dkeep=steam', '-cachedir=old', '-modfolders', 'workshop', '--', '-debug']
  assert.deepEqual(frozenModLaunch(args, cache).args, ['-Xmx2048m', '-Dkeep=steam', '--', ...local, '-debug'])
  assert.throws(() => frozenModLaunch(['--', '--'], cache), /分隔符/)
})

test('服务器与显式联机参数保持原样，不根据包含 connect 的路径误判', () => {
  const server = ['-modfolders', 'steam,mods', '-cachedir=' + cache]
  assert.deepEqual(frozenModLaunch(server, cache), { args: local, localModsOnly: true })
  for (const flag of ['-connect', '+connect', '-connect=host', '-Coop', '-server']) {
    const args = ['-Xmx1G', '--', flag, ...server]
    assert.deepEqual(frozenModLaunch(args, cache), { args, localModsOnly: false })
  }
  assert.equal(frozenModLaunch(['-cachedir=D:\\test-connect=old'], cache).localModsOnly, true)
})
