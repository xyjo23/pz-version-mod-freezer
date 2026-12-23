import assert from 'node:assert/strict'
import test from 'node:test'
import { createVramProbe } from './vram-probe'

type Host = Parameters<typeof createVramProbe>[0]
const system = 'C:\\Windows\\System32\\nvidia-smi.exe'
const legacy = 'C:\\Program Files\\NVIDIA Corporation\\NVSMI\\nvidia-smi.exe'
const env = { SystemRoot: 'C:\\Windows', ProgramFiles: 'C:\\Program Files', PATH: 'D:\\mods', SECRET: 'ignored' }
const output = (stdout = '4096, 3900\r\n') => ({ stdout, stderr: '' })
const missing = () => Promise.reject(Object.assign(new Error(), { code: 'ENOENT' }))

function fixture(overrides: Partial<Host> = {}) {
  const calls: Parameters<Host['execute']>[] = []
  const execute: Host['execute'] = overrides.execute ?? (async () => output())
  const sample = createVramProbe({
    platform: 'win32', env, resolve: async file => file, ...overrides,
    execute: (...args) => { calls.push(args); return execute(...args) }
  })
  return { sample, calls }
}

test('显存采样使用固定的本机只读查询，不搜索工作目录和用户 PATH', async () => {
  const { sample, calls } = fixture({ resolve: async file => file.toUpperCase() })
  assert.deepEqual(await sample(), { totalMiB: 4096, usedMiB: 3900 })
  const [[file, args, options]] = calls
  assert.equal(file, system)
  assert.deepEqual(args, ['--query-gpu=memory.total,memory.used', '--format=csv,noheader,nounits'])
  assert.equal(options.shell, false)
  assert.equal(options.windowsHide, true)
  assert.equal(options.cwd, 'C:\\Windows\\System32')
  assert.equal(options.env?.PATH, options.cwd)
  assert.equal(options.env?.ProgramFiles, env.ProgramFiles)
  assert.equal(options.env?.SECRET, undefined)
  assert.ok(options.timeout && options.timeout > 0 && options.timeout <= 2000)
  assert.ok(options.maxBuffer && options.maxBuffer > 0 && options.maxBuffer <= 8192)
})

test('仅系统目录缺少工具时回退到 NVIDIA 官方旧版目录', async () => {
  const { sample, calls } = fixture({ resolve: async file => file === system ? missing() : file })
  assert.deepEqual(await sample(), { totalMiB: 4096, usedMiB: 3900 })
  assert.deepEqual(calls.map(c => c[0]), [legacy])
})

test('非 Windows、工具缺失、重定向和不可信路径均不执行外部程序', async () => {
  const cases: Partial<Host>[] = [
    { platform: 'linux' },
    { resolve: missing },
    { resolve: async () => 'D:\\mods\\nvidia-smi.exe' },
    { env: { ...env, SystemRoot: 'Windows' } },
    { env: { ...env, SystemRoot: '\\\\host\\share\\Windows' } },
    { env: { ...env, SystemRoot: 'C:\\mods\\..\\Windows' } },
    { env: { ...env, SystemDrive: 'D:' } },
    { env: { ...env, windir: 'D:\\Windows' } },
    { env: { ...env, ProgramFiles: 'D:\\mods' }, resolve: async file => file === system ? missing() : file }
  ]
  for (const params of cases) {
    const { sample, calls } = fixture(params)
    assert.equal(await sample(), null)
    assert.equal(calls.length, 0)
  }
})

test('显存接受零用量和满载，拒绝多卡、缺失、越界、单位错误和额外输出', async () => {
  const sample = (stdout: string) => fixture({ execute: async () => output(stdout) }).sample()
  assert.deepEqual(await sample(' 4096, 0\n'), { totalMiB: 4096, usedMiB: 0 })
  assert.deepEqual(await sample('8192,8192'), { totalMiB: 8192, usedMiB: 8192 })
  for (const text of [
    '', 'N/A, 0', '4096, [N/A]', '0, 0', '4096, 4097', '4096, -1', '4096, 1.5',
    '9007199254740992, 2', '4096 MiB, 3900 MiB', '4096,\n3900', '4096, 3900\n8192, 1234',
    'warning\n4096, 3900', '4096, 3900, 95'
  ]) assert.equal(await sample(text), null, text)
  assert.equal(await fixture({ execute: async () => ({ ...output(), stderr: 'driver error' }) }).sample(), null)
})

test('显存查询复用并发请求，超时和缓冲区异常后可重新采样', async () => {
  const errors = ['ETIMEDOUT', 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER', 'EACCES']
  const { sample, calls } = fixture({ execute: async () => {
    const code = errors.shift()
    if (code) throw Object.assign(new Error(), { code })
    return output()
  } })
  assert.deepEqual(await Promise.all([sample(), sample()]), [null, null])
  assert.equal(calls.length, 1)
  assert.equal(await sample(), null)
  assert.equal(await sample(), null)
  assert.deepEqual(await Promise.all([sample(), sample()]), Array(2).fill({ totalMiB: 4096, usedMiB: 3900 }))
  assert.equal(calls.length, 4)
})
