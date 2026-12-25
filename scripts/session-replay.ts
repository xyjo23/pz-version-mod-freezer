// Read-only, offline log replay. Never launch a game or import any plugins.
import assert from 'node:assert/strict'
import path from 'node:path'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import { SessionLog, snapshotConsole } from '../src/main/game-session-log'
import { sessionEvidence } from '../src/shared/session-evidence'
import type { GameSession } from '../src/shared/game-session'

const [record, log, context] = process.argv.slice(2)
if (![record, log, context].every(file => file && path.isAbsolute(file))) {
  throw Error('请提供三个绝对路径，依次为已结束的会话 JSON、配套日志副本和原世界 mods.txt。')
}
const saved = JSON.parse(await fs.readFile(record, 'utf8')).session as GameSession
assert.ok(saved.context === 'save' && saved.endedAt && saved.loads?.length)
assert.ok(saved.modIds.length > 0 && saved.modIds.every(id => typeof id === 'string'))
// Construct a fresh record so the parser cannot reuse positive observations.
const replay: GameSession = {
  id: 'replay', context: 'save', source: saved.source, version: saved.version, buildId: saved.buildId,
  modIds: saved.modIds, loads: [], comparison: null, evidence: [], limitations: [], startedAt: saved.startedAt,
  updatedAt: saved.updatedAt, endedAt: null, pid: null, exitCode: null, status: 'unknown',
  menuSeen: false, worldSeen: false, summary: '', suggestion: ''
}
const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'pz-session-replay-'))
const file = path.join(folder, 'console.txt')
try {
  const before = await snapshotConsole(folder)
  const parser = new SessionLog(before, replay, replay.modIds, context)
  const out = await fs.open(file, 'wx')
  try {
    for await (const bytes of (await fs.open(log, 'r')).createReadStream({ highWaterMark: 512 * 1024 })) {
      await out.writeFile(bytes)
      await parser.sample()
    }
    await parser.sample(true)
  } finally { await out.close() }
  const comparable = ({ enteredMs, savedMs, ...row }: NonNullable<GameSession['loads']>[number]) => row
  assert.deepEqual(replay.loads, saved.loads.map(comparable))
  assert.equal(replay.worldSeen, saved.worldSeen)
  const { entered, reloaded, saves, local } = sessionEvidence(replay)
  console.log(JSON.stringify({ version: saved.version, mods: saved.modIds.length, entered, saves, reloaded,
    local, gameSeconds: replay.loads!.map(r => r.seconds), cleanExitLog: parser.cleanExit,
    recordedExitCode: saved.exitCode, limitations: replay.limitations }))
} finally {
  await fs.unlink(file).catch(() => undefined)
  await fs.rmdir(folder)
}
