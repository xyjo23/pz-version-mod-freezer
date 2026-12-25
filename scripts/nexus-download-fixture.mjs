// Runs inside the hidden queue fixture, without preload, network or OS clipboard.
import assert from 'node:assert/strict'

function installNexus() {
  const api = window.vault.downloads
  const qa = window.nexusQA = { reads: [], opens: [], starts: [], controls: [], queries: [], connected: false }
  const file = {
    source: 'Nexus', title: 'Nexus 测试项目 · 选中的本体', detail: '测试文件', version: '2.1',
    bytes: 2048, repositoryId: '77', assetId: '100', page: '', canDownload: false
  }
  const paused = {
    id: 'nexus-task', status: 'paused', repository: 'projectzomboid', repositoryId: '77', assetId: '100',
    name: 'Fixture.zip', source: 'Nexus', version: '2.1', received: 125, total: 2048,
    sha256: null, createdAt: '2026-01-01T00:00:00Z', error: null
  }
  api.list = async () => [{ ...paused, nexusRequired: paused.status !== 'paused' ? undefined
    : !qa.connected ? 'connect' : qa.reads.length < 2 ? 'confirm' : undefined }]
  qa.revoke = () => { qa.connected = false; paused.status = 'paused' }
  qa.complete = () => { paused.status = 'completed'; paused.sha256 = 'D'.repeat(64); paused.received = paused.total }
  qa.checks = []
  api.nexusPackage = async (taskId, gameVersion) => {
    qa.checks.push(taskId)
    if (qa.checks.length === 1) throw Error('未发现 mod.info，请核对所选标准包。')
    return { taskId, gameVersion: gameVersion ?? null, sha256: paused.sha256, roots: 1, luaFiles: 2,
      candidates: gameVersion ? [{ modId: 'FixtureDemo', layer: '42', issue: null }] : [] }
  }
  api.nexusStatus = async () => qa.connected ? 'standard' : 'unconfigured'
  api.nexusSsoStatus = async () => 'unavailable'
  api.connectNexus = async value => {
    if (value !== 'fixture') throw Error('模拟连接失败')
    qa.connected = true
    return 'standard'
  }
  api.disconnectNexus = async () => { qa.connected = false }
  api.search = async (source, text) => {
    qa.queries.push([source, text])
    const step = qa.connected ? 'confirm' : 'connect'
    return [{ ...file, id: step, nexusDownload: step }]
  }
  api.open = async id => { qa.opens.push(id) }
  api.nexusLink = async id => {
    qa.reads.push(id)
    if (qa.reads.length === 1) throw new Error('NXM 与所选项目号或文件号不同')
    return [{ ...file, id: 'grant-' + qa.reads.length, canDownload: true, nexusDownload: 'granted',
      nexusExpiresAt: Math.floor(Date.now() / 1000) + (qa.reads.length === 2 ? 2 : 300) }]
  }
  api.start = async id => { qa.starts.push(id); return { ...paused } }
  api.control = async (id, action) => {
    qa.controls.push([id, action])
    paused.status = 'queued'
    return { ...paused }
  }
}

export async function exerciseNexus({ js, until, count, press, click, capture }) {
  await js('(' + installNexus.toString() + ')()')
  await press('refresh-queue')
  await until("document.querySelector('[data-download=nexus-recover]')?.textContent.includes('连接 Nexus')")
  await click('[data-source=Nexus]')
  await count('[data-download=sso][data-state=unavailable]', 1)
  await count('[data-download=start-sso]', 0)
  await js("qa.set(document.querySelector('.dl-form input[type=search]').getAttribute('aria-label'), '77')")
  await press('search')
  await press('nexus-select')
  await count('.dl-nexus details[open]', 1)
  await js("document.querySelector('.dl-nexus input').value='fixture'")
  await press('nexus-connect')
  await count('[data-download=nexus-guide]', 1)
  await until("document.querySelector('[data-download=nexus-recover]')?.textContent.includes('重新确认此文件')")
  assert.deepEqual(await js('nexusQA.queries'), [['Nexus', '77'],
    ['Nexus', 'https://www.nexusmods.com/projectzomboid/mods/77?tab=files&file_id=100']])
  await click('[data-source=GitHub]')
  await count('[data-download=nexus-guide]', 0)
  await press('nexus-recover')
  await count('[data-download=nexus-guide]', 1)
  assert.deepEqual(await js('nexusQA.queries[2]'), await js('nexusQA.queries[1]'))
  await press('nexus-open')
  assert.deepEqual(await js('nexusQA.opens'), ['confirm'])
  assert.deepEqual(await js('nexusQA.reads'), [])
  await press('nexus-read')
  await until("document.querySelector('[data-download=nexus-error]')?.textContent.includes('文件号')")
  await count('[data-download=start]', 0)
  await capture('[data-download=nexus]', 'nexus-wrong-file')
  await press('nexus-read')
  await count('[data-download=start]', 1)
  await count('[data-download=nexus-error]', 0)
  await until("document.querySelector('[data-download=nexus-time]')?.textContent.includes('已过期')")
  await count('[data-download=start]', 0)
  assert.deepEqual(await js('nexusQA.starts'), [])
  await press('nexus-confirm')
  await press('nexus-read')
  await until("document.querySelector('[data-download=start]')?.textContent.includes('从头继续')")
  assert.deepEqual(await js('nexusQA.reads'), ['confirm', 'confirm', 'grant-2'])
  await capture('[data-download=nexus]', 'nexus-valid')
  await press('start')
  await until('nexusQA.controls.length === 1')
  assert.deepEqual(await js('nexusQA.starts'), ['grant-3'])
  assert.deepEqual(await js('nexusQA.controls'), [['nexus-task', 'resume']])
  await js('nexusQA.revoke()')
  await press('refresh-queue')
  await count('[data-download=sso]', 1)
  await count('[data-download=start]', 0)
  await count('[data-download=nexus-file]', 0)
  await until("document.querySelector('[data-download=nexus-recover]')?.textContent.includes('连接 Nexus')")
  await press('nexus-recover')
  await count('.dl-nexus details[open]', 1)
  await js("document.querySelector('.dl-nexus input').value='fixture'")
  await press('nexus-connect')
  await count('[data-download=nexus-guide]', 1)
  assert.deepEqual(await js('nexusQA.controls'), [['nexus-task', 'resume']])
  await press('nexus-disconnect')
  await count('[data-download=nexus-file]', 0)
  await count('[data-download=nexus-read]', 0)
  await count('[data-download=start]', 0)
  assert.equal(await js('nexusQA.connected'), false)
  await js('nexusQA.complete()')
  await press('refresh-queue')
  await press('nexus-check-package')
  await until("document.querySelector('.dl-target [role=alert]')?.textContent.includes('mod.info')")
  await count('[data-download=nexus-report]', 0)
  await press('nexus-check-package')
  await until("document.querySelector('[data-download=nexus-report]')?.textContent.includes('2 个 Lua 文件')")
  await capture('[data-download=nexus-report]', 'nexus-offline-check')
  assert.deepEqual(await js('nexusQA.checks'), ['nexus-task', 'nexus-task'])
  assert.deepEqual(await js('nexusQA.reads'), ['confirm', 'confirm', 'grant-2'])
  assert.deepEqual(await js('nexusQA.controls'), [['nexus-task', 'resume']])
  assert.equal(await js('nexusQA.connected'), false)
  console.log('NEXUS_FILE_AUTHORIZATION_RENDERER_PASS')
}
