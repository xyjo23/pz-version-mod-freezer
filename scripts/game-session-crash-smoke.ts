// No game or Steam startup. Use --replay to feed archived QA evidence instead
// of the controlled Node process. Use --replay-real session-real-XXXXXX
// for only the console.txt of a specific isolated menu and tutorial run.
// Each run has its own report and history.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { GameSessionTracker, isSessionRunning, listGameSessions } from '../src/main/game-session'
import { monitorSpawnedLaunch, snapshotConsole } from '../src/main/launch-monitor'

const workspace = path.resolve(process.env.PZ_QA_ROOT || path.join(import.meta.dirname, '../../_qa'))
const qa = path.join(workspace, '0.11.0-preview.2')
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

async function simulate(root: string) {
  const cachePath = path.join(root, 'cache')
  const directory = path.join(root, 'game-sessions')
  await fs.mkdir(cachePath)
  const profile = path.join(root, 'fixture-mods.txt')
  const modIds = ['DemoLua', 'DemoLibrary']
  await fs.writeFile(profile, modIds.join('\n'))
  const log = path.join(cachePath, 'console.txt')
  await fs.writeFile(log, 'FATAL: stale error\njava.lang.OutOfMemoryError: stale\n')
  const before = await snapshotConsole(cachePath)
  const args = ['--input-type=module', '-']
  // Read the script through stdin so that the child waits until the normal
  // survival window ends. The process exits itself; no signals are sent.
  const child = spawn(process.execPath, args, { cwd: cachePath, stdio: ['pipe', 'ignore', 'inherit'], windowsHide: true })
  let code: number | null = null
  child.once('exit', value => { code = value })
  try {
    const result = await monitorSpawnedLaunch(child, {
      source: 'Frozen', executable: process.execPath, args, cachePath,
      expectedVersion: 'synthetic', expectedBuildId: 'fixture',
      reportRoot: path.join(root, 'reports', 'launch'),
      session: { directory, context: 'save', contextPath: profile, modIds }
    }, before)
    assert.equal(result.status, 'running')
    assert.equal(result.pid, child.pid)
    const [live] = await listGameSessions(directory)
    assert.equal(live.status, 'running')
    assert.deepEqual(live.evidence, [])
    const lines = [
      'ERROR: Lua: scripts/broken.lua [DemoLua] token=redaction-sentinel',
      'ERROR: Lua: scripts/broken.lua [DemoLua] token=redaction-sentinel',
      'ERROR: java.lang.IllegalStateException: [DemoLibrary] secret=redaction-sentinel'
    ]
    child.stdin.end("import { appendFileSync } from 'node:fs'\nappendFileSync('console.txt', " +
      JSON.stringify(lines.join('\n') + '\n') + ")\nprocess.exitCode = 29\n")
    for (let i = 0; isSessionRunning() && i < 300; i++) await wait(50)
    assert.equal(isSessionRunning(), false)
    const [saved] = await listGameSessions(directory)
    assert.equal(code, 29)
    assert.equal(saved.id, live.id)
    assert.equal(saved.pid, child.pid)
    assert.equal(saved.status, 'crash')
    assert.equal(saved.exitCode, code)
    assert.deepEqual(saved.evidence.map(e => [e.kind, e.modId, e.count]), [['lua', 'DemoLua', 2], ['java', 'DemoLibrary', 1]])
    const serialized = await fs.readFile(path.join(directory, saved.id + '.json'), 'utf8')
    assert.doesNotMatch(serialized, /redaction-sentinel|broken\.lua|fixture-mods|stale/)
    return { mode: 'controlled-node-exit', pid: saved.pid, launch: result.status, status: saved.status,
      code, evidence: saved.evidence, receipt: result.receiptPath, sessionId: saved.id }
  } finally {
    if (!child.stdin.writableEnded) child.stdin.end()
  }
}

async function replay(root: string, run?: string) {
  const legacy = path.join(workspace, '0.9.2/single/frozen/qa421')
  const archived = path.resolve(import.meta.dirname, '../.qa/0.9.2')
  const inputs = run ? [
    { name: run, file: path.join(qa, run, 'cache', 'console.txt'), expected: 'normal' }
  ] : [
    { name: 'world-1', file: path.join(archived, 'world-1', 'console.txt'), expected: 'unknown' },
    { name: 'world-2', file: path.join(archived, 'world-2', 'console.txt'), expected: 'normal' },
    { name: 'jvm', file: path.join(legacy, 'game', 'hs_err_pid12176.log'), expected: 'crash' }
  ]
  const observations = []
  for (const { name, file, expected } of inputs) {
    const stat = await fs.lstat(file)
    assert.ok(stat.isFile() && !stat.isSymbolicLink() && stat.size < 4 * 1024 * 1024)
    assert.equal(path.relative(file, await fs.realpath(file)), '')
    const bytes = await fs.readFile(file)
    const fingerprint = hash(bytes)
    const cachePath = path.join(root, name, 'cache')
    const directory = path.join(root, name, 'game-sessions')
    await fs.mkdir(cachePath, { recursive: true })
    const target = path.join(cachePath, path.basename(file))
    // The historical PID is used only to pair a copied JVM header with its
    // filename. There is no OS process lookup and no exit code is invented.
    const pid = name === 'jvm' ? Number(path.basename(file).match(/^hs_err_pid(\d+)\.log$/)?.[1]) : null
    const tracker = new GameSessionTracker({
      source: 'Frozen', cachePath, expectedVersion: '42.21.0', expectedBuildId: '25485521',
      session: { directory, context: 'installed', modIds: [] }
    }, await snapshotConsole(cachePath), pid)
    await tracker.running()
    // Omit the JVM report body, which can contain environment details.
    const fixture = pid ? bytes.toString('utf8').split(/^-{3,}/m)[0] : bytes
    await fs.writeFile(target, fixture, { flag: 'wx' })
    try {
      await tracker.finish('exit', null)
    } finally {
      // Remove only the temporary copy, retaining the categorized session.
      await fs.unlink(target)
    }
    const [saved] = await listGameSessions(directory)
    assert.equal(saved.status, expected)
    assert.equal(saved.exitCode, null)
    if (name === 'jvm') {
      assert.equal(saved.pid, pid)
      assert.ok(saved.evidence.some(item => item.kind === 'memory'))
      assert.match(saved.summary, /JVM/)
    } else {
      assert.ok(saved.menuSeen && saved.worldSeen)
      if (!run) assert.ok(saved.evidence.some(item => item.kind === 'java'))
    }
    assert.equal(hash(await fs.readFile(file)), fingerprint)
    observations.push({ name, sha256: fingerprint, sessionId: saved.id, status: saved.status, menuSeen: saved.menuSeen,
      worldSeen: saved.worldSeen, evidence: saved.evidence, summary: saved.summary, suggestion: saved.suggestion })
  }
  return { mode: 'archived-evidence-only', observations }
}

// Run the bundled JVM with an empty class path. This reproduces a real
// startup failure without removing a game file or running any game logic.
async function jvmEarlyExit(root: string) {
  const executable = path.join(qa, 'game', 'jre64', 'bin', 'java.exe')
  assert.equal(path.relative(executable, await fs.realpath(executable)), '')
  const directory = path.join(root, 'game-sessions')
  const cachePath = path.join(root, 'cache')
  const classes = path.join(root, 'empty')
  await fs.mkdir(classes)
  await fs.mkdir(cachePath)
  const before = await snapshotConsole(cachePath)
  const output = await fs.open(before.path, 'wx')
  const args = ['-Duser.home=' + root, '-Djava.io.tmpdir=' + root, '-Dzomboid.steam=0', '-cp', classes, 'zombie.gameStates.MainScreenState']
  const env = { ...process.env, HOME: root, USERPROFILE: root, TMP: root, TEMP: root }
  for (const key of Object.keys(env)) if (/^(?:steam.*|_java_options|java_tool_options|jdk_java_options|classpath)$/i.test(key)) {
    Reflect.deleteProperty(env, key)
  }
  try {
    const child = spawn(executable, args, { cwd: root, env, windowsHide: true, stdio: ['ignore', output.fd, output.fd] })
    const receipt = await monitorSpawnedLaunch(child, {
      source: 'Frozen', executable, args, cachePath, expectedVersion: '42.21.0', expectedBuildId: '25485521',
      reportRoot: path.join(root, 'reports'), session: { directory, context: 'installed', modIds: [] }
    }, before)
    const [saved] = await listGameSessions(directory)
    assert.equal(receipt.status, 'early-exit')
    assert.equal(saved.status, 'early-exit')
    assert.equal(saved.exitCode, 1)
    assert.ok(saved.evidence.some(item => item.kind === 'java'))
    assert.equal(saved.worldSeen || saved.menuSeen, false)
    return { mode: 'bundled-jvm-missing-class', status: saved.status, code: saved.exitCode, evidence: saved.evidence }
  } finally { await output.close() }
}

async function main() {
  assert.equal(process.platform, 'win32')
  const [mode, run] = process.argv.slice(2)
  assert.ok(process.argv.length === 2 || (process.argv.length === 3 && (mode === '--replay' || mode === '--jvm-early')) ||
    (process.argv.length === 4 && mode === '--replay-real' && /^session-real-[A-Za-z0-9]{6}$/.test(run)))
  assert.equal(path.relative(qa, await fs.realpath(qa)), '')
  const root = await fs.mkdtemp(path.join(qa, mode === '--jvm-early' ? 'session-early-' : mode ? 'session-replay-' : 'session-node-'))
  const result = mode === '--jvm-early' ? await jvmEarlyExit(root) : mode ? await replay(root, run) : await simulate(root)
  await fs.writeFile(path.join(root, 'observation.json'), JSON.stringify(result, null, 2))
  console.log('SESSION_SMOKE_PASS', JSON.stringify({ root, ...result }))
}

main().catch(error => { console.error(error); process.exitCode = 1 })
