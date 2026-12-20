// Manual, offline QA only. Run pnpm exec tsx scripts/game-session-real-smoke.ts --launch
// after staging a private copy of the 42.21.0 game folder. Quit via the menu.
// This intentionally bypasses Steam startup but uses the production process monitor.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { isSessionRunning, listGameSessions } from '../src/main/game-session'
import { listProcessIds, monitorSpawnedLaunch, snapshotConsole } from '../src/main/launch-monitor'
import { atomicWriteFileIfChanged } from '../src/main/safe-write'

// PZ_QA_ROOT points at the parent of the versioned QA directories.
const workspace = path.resolve(process.env.PZ_QA_ROOT || path.join(import.meta.dirname, '../../_qa'))
const qa = path.join(workspace, '0.11.0-preview.2')
const previous = path.join(workspace, '0.9.2/single/frozen/qa421')
const game = path.join(qa, 'game')
const image = 'ProjectZomboid64.exe'
const executable = path.join(game, image)
const config = path.join(game, 'ProjectZomboid64.json')
const check = async (item: string, directory = false) => {
  const stat = await fs.lstat(item)
  assert.equal(path.relative(item, await fs.realpath(item)), '', 'Refusing redirected QA path: ' + item)
  assert.ok(!stat.isSymbolicLink() && (directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1),
    'Expected a private QA copy: ' + item)
}

async function main() {
  assert.equal(process.platform, 'win32')
  assert.deepEqual(process.argv.slice(2), ['--launch'], 'Manual offline test requires --launch')
  for (const folder of [qa, game, path.join(game, 'media'), path.join(game, 'jre64')]) await check(folder, true)
  for (const file of [executable, config, path.join(game, 'projectzomboid.jar'), path.join(game, 'ZNetNoSteam64.dll')]) await check(file)
  const oldJson = path.join(previous, 'game', path.basename(config))
  const oldOptions = path.join(previous, 'cache', 'options.ini')
  const identity = path.join(previous, 'metadata', 'freeze.json')
  for (const file of [oldJson, oldOptions, identity]) await check(file)
  const original = await fs.readFile(config)
  assert.ok(original.equals(await fs.readFile(oldJson)), 'QA launcher JSON changed, refusing to overwrite it')
  const info = JSON.parse(await fs.readFile(identity, 'utf8'))
  assert.equal(info.Version, '42.21.0')
  assert.equal(String(info.BuildID), '25485521')
  const settings = JSON.parse(original.toString()) as { mainClass: string; vmArgs: string[] }
  assert.equal(settings.mainClass, 'zombie/gameStates/MainScreenState')
  assert.deepEqual(settings.vmArgs.filter(arg => /^-Dzomboid\.steam=/.test(arg)), ['-Dzomboid.steam=1'])
  assert.equal((await listProcessIds(image)).length, 0, 'A game process is already running')

  const root = await fs.mkdtemp(path.join(qa, 'session-real-'))
  const cachePath = path.join(root, 'cache')
  const home = path.join(root, 'home')
  const temp = path.join(root, 'temp')
  const local = path.join(home, 'AppData', 'Local')
  const roaming = path.join(home, 'AppData', 'Roaming')
  const directory = path.join(root, 'game-sessions')
  for (const folder of [cachePath, home, temp, local, roaming]) await fs.mkdir(folder, { recursive: true })
  // Preserve the tester's existing choices verbatim. Never add, increase or
  // synthesize a terms acceptance value. No profiles, saves or MODs are copied.
  const options = (await fs.readFile(oldOptions, 'utf8')).split(/\r?\n/).filter(line =>
    /^(?:version|language|soundVolume|ambientVolume|musicVolume|voiceEnable|termsOfServiceVersion)=/.test(line))
  options.push('fullScreen=false', 'borderless=false', 'width=1280', 'height=720')
  await fs.writeFile(path.join(cachePath, 'options.ini'), options.join('\r\n') + '\r\n', { flag: 'wx' })
  settings.vmArgs = settings.vmArgs.filter(arg => !/^-D(?:zomboid\.(?:steam|znetlog)|user\.home|java\.io\.tmpdir)=/.test(arg))
  settings.vmArgs.push('-Dzomboid.steam=0', '-Dzomboid.znetlog=0', '-Duser.home=' + home, '-Djava.io.tmpdir=' + temp)
  const isolated = Buffer.from(JSON.stringify(settings, null, 2))
  await fs.writeFile(path.join(root, 'launcher-original.json'), original, { flag: 'wx' })
  const env = { ...process.env }
  for (const key of Object.keys(env)) {
    if (/^(?:steam.*|_java_options|java_tool_options|jdk_java_options|classpath)$/i.test(key)) delete env[key]
  }
  Object.assign(env, {
    HOME: home, USERPROFILE: home, HOMEDRIVE: path.parse(home).root.slice(0, 2), HOMEPATH: home.slice(2),
    APPDATA: roaming, LOCALAPPDATA: local, TEMP: temp, TMP: temp
  })
  const args = ['-nosteam', '-cachedir=' + cachePath]
  const before = await snapshotConsole(cachePath)
  assert.equal(before.modifiedAt, null)
  assert.ok(!before.unavailable)
  console.log('REAL_SESSION_ROOT', JSON.stringify({ root, executable, args }))
  const output = path.join(root, 'observation.json')
  await atomicWriteFileIfChanged(config, isolated)
  try {
    assert.ok((await fs.readFile(config)).equals(isolated))
    const child = spawn(executable, args, { cwd: game, env, detached: true, stdio: 'ignore', windowsHide: false })
    console.log('REAL_SESSION_PID', child.pid)
    let exit: { code: number | null; signal: NodeJS.Signals | null } | undefined
    child.once('exit', (code, signal) => { exit = { code, signal } })
    const result = await monitorSpawnedLaunch(child, {
      source: 'Frozen', executable, args, cachePath, reportRoot: path.join(root, 'reports', 'launch'),
      expectedVersion: info.Version, expectedBuildId: String(info.BuildID),
      session: { directory, context: 'installed', modIds: [] }
    }, before)
    child.unref()
    console.log('REAL_SESSION_LAUNCH', result.status, result.receiptPath)
    const deadline = Date.now() + 15 * 60 * 1000
    let menu = false
    let hinted = false
    while (isSessionRunning()) {
      if (Date.now() > deadline) throw new Error('Timed out; no process was terminated. Check QA PID ' + child.pid)
      const [current] = await listGameSessions(directory)
      if (current?.menuSeen && !menu) {
        menu = true
        console.log('REAL_SESSION_MENU_SEEN', 'Confirm the menu visually and use Quit to Desktop.')
      }
      if (!menu && !hinted) {
        const raw = await fs.readFile(before.path, 'utf8').catch(() => '')
        if (/STATE:\s*exit\s+zombie\.gameStates\.TermsOfServiceState\b/.test(raw)) {
          hinted = true
          console.log('REAL_SESSION_CHECK_WINDOW', 'Pre-menu state ended. Check the menu visually before quitting; this is not a menu marker.')
        }
      }
      await wait(750)
    }
    const [session] = await listGameSessions(directory)
    assert.ok(session, 'No persisted session')
    const raw = await fs.readFile(before.path, 'utf8').catch(() => '')
    const observation = {
      id: session.id, pid: session.pid, launch: result.status, status: session.status, exit, exitCode: session.exitCode,
      menuSeen: session.menuSeen, worldSeen: session.worldSeen,
      expectedVersionSeen: /\bversion=42\.21\.0\b/.test(raw),
      noSteam: /\bzomboid\.steam=0\b/.test(raw) && !/SteamUtils initialised successfully|Loading steam_api64/i.test(raw),
      gameThreadExited: /\bGameThread exited\.?\s*$/im.test(raw),
      evidence: session.evidence, limitations: session.limitations
    }
    await fs.writeFile(output, JSON.stringify(observation, null, 2))
    console.log('REAL_SESSION_OBSERVATION', JSON.stringify(observation))
    assert.equal(result.status, 'running')
    assert.equal(session.pid, child.pid)
    assert.equal(session.status, 'normal')
    assert.equal(session.exitCode, 0)
    assert.deepEqual(exit, { code: 0, signal: null })
    assert.ok(observation.expectedVersionSeen && observation.noSteam, 'Check version and offline mode in the isolated console.txt')
    if (!session.menuSeen) console.log('REAL_SESSION_MENU_UNCONFIRMED', 'Keep separate visual evidence. No explicit menu event was logged.')
    console.log('REAL_SESSION_EXIT_VERIFIED', output)
  } finally {
    await check(config)
    assert.ok((await fs.readFile(config)).equals(isolated), 'QA JSON was edited externally. Original kept in ' + root)
    await atomicWriteFileIfChanged(config, original)
    assert.ok((await fs.readFile(config)).equals(original))
    console.log('REAL_SESSION_JSON_RESTORED')
  }
}

main().catch(error => { console.error(error); process.exitCode = 1 })
