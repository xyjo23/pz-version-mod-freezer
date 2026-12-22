import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { nativeImage } from 'electron'

// Run in the hidden renderer. Capture a second frame without text to sample
// the actual background, including translucent surfaces and gradients.
function textSamples(primary) {
  const rows = []
  const walker = document.createTreeWalker(document.querySelector('.app-shell'), NodeFilter.SHOW_TEXT)
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = 1
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const el = node.parentElement
    const text = node.data.trim()
    if (!text || el.closest('svg,option,:disabled,[inert],[aria-hidden=true]')) continue
    const style = getComputedStyle(el)
    if (style.visibility !== 'visible') continue
    const range = document.createRange()
    range.selectNodeContents(node)
    const box = range.getClientRects()[0]
    if (!box?.width || !box.height) continue
    const x = box.x + box.width / 2
    const y = box.y + box.height / 2
    const top = document.elementFromPoint(x, y)
    // Transparent radio inputs deliberately cover the entire swatch label.
    if (!top || (!el.contains(top) && !top.contains(el) && !el.closest('label')?.contains(top))) continue
    let opacity = 1
    for (let p = el; p; p = p.parentElement) opacity *= Number(getComputedStyle(p).opacity)
    if (!opacity) continue
    ctx.clearRect(0, 0, 1, 1)
    ctx.fillStyle = style.webkitTextFillColor || style.color
    ctx.fillRect(0, 0, 1, 1)
    const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data
    const size = parseFloat(style.fontSize)
    const large = size >= 24 || (size >= 18.67 && Number(style.fontWeight) >= 700)
    rows.push({ text: text.slice(0, 48), element: el.className || el.parentElement.className || el.tagName,
      x: x / innerWidth, y: y / innerHeight, foreground: [r, g, b], alpha: a / 255 * opacity,
      primary: el.matches(primary), min: large ? 3 : 4.5 })
  }
  const mask = document.createElement('style')
  mask.id = 'qa-theme-background'
  mask.textContent = '.app-shell, .app-shell * { -webkit-text-fill-color: transparent !important; text-shadow: none !important }'
  document.head.append(mask)
  return rows
}

function luminance(rgb) {
  const [r, g, b] = rgb.map(c => c / 255).map(c => c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

function measure(image, samples) {
  const { width, height } = image.getSize()
  const pixels = image.toBitmap()
  assert.ok(width > 0 && pixels.length === width * height * 4)
  return samples.map(({ x, y, foreground, alpha, ...row }) => {
    const offset = 4 * (Math.floor(y * height) * width + Math.floor(x * width))
    // Electron on Windows uses BGRA for the native bitmap.
    const background = [pixels[offset + 2], pixels[offset + 1], pixels[offset]]
    const ink = luminance(foreground.map((c, i) => c * alpha + background[i] * (1 - alpha)))
    const paper = luminance(background)
    const ratio = (Math.max(ink, paper) + 0.05) / (Math.min(ink, paper) + 0.05)
    return { ...row, foreground, alpha, background, ratio: Number(ratio.toFixed(3)) }
  })
}

export async function exerciseThemes({ js, click, until, capture, root, target, write, resize, reload }) {
  const rel = path.relative(path.join(import.meta.dirname, '../.qa'), root)
  assert.ok(!rel.startsWith('..') && !path.isAbsolute(rel) && rel.split(path.sep).length === 2)
  assert.match(path.basename(root), /^native-/)
  assert.equal(target, path.join(root, 'frozen', 'home'))
  assert.equal((await js('window.vault.getSnapshot()')).config.FreezeRoot, target)
  const list = path.join(target, 'cache', 'mods', 'default.txt')
  assert.ok(!fs.existsSync(list))
  write(list, 'VERSION = 1,\nmods\n{\n    mod = MissingSample,\n}\n')
  const report = {}
  const settings = '.sidebar-foot button[aria-label="设置"]'
  const stored = () => js("JSON.parse(localStorage.getItem('pz-vault-appearance-v1'))")
  async function choose(theme) {
    await click('[name=theme][value=' + theme + ']')
    const resolved = theme === 'system' ? await js("matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'") : theme
    await until("document.documentElement.dataset.theme === " + JSON.stringify(resolved))
    assert.equal(await js("document.querySelector('[name=theme]:checked').value"), theme)
    assert.equal(await js('getComputedStyle(document.documentElement).colorScheme'),
      ['linen', 'light'].includes(resolved) ? 'light' : 'dark')
    assert.equal((await stored()).theme, theme)
  }
  async function sample(name, focus, primary) {
    await until('!!document.querySelector(' + JSON.stringify(primary) + ')')
    await js("document.querySelector(" + JSON.stringify(focus) + ").scrollIntoView({behavior:'instant', block:'center'})")
    await capture('theme-' + name)
    const mask = 'theme-' + name + '-background'
    const file = path.join(root, mask + '.png')
    assert.ok(!fs.existsSync(file))
    const samples = await js('(' + textSamples.toString() + ')(' + JSON.stringify(primary) + ')')
    try {
      await capture(mask)
      report[name] = measure(nativeImage.createFromPath(file), samples)
    } finally {
      await js("document.getElementById('qa-theme-background')?.remove()")
      if (fs.existsSync(file)) fs.unlinkSync(file)
    }
  }

  await click(settings)
  await until("!!document.querySelector('.appearance-panel')")
  assert.equal(await js("document.documentElement.dataset.theme"), 'dark')
  await click('[name=motion][value=off]')
  await resize(980, 640)
  for (const theme of ['light', 'system', 'dark', 'linen', 'ocean']) {
    await choose(theme)
    assert.ok(await js("Array.from(document.querySelectorAll('.appearance-themes label')).every(el => el.scrollWidth <= el.clientWidth + 1)"))
  }
  await capture('themes-minimum')
  await resize(1440, 980)
  for (const theme of ['linen', 'ocean']) {
    await choose(theme)
    await reload()
    await until("document.documentElement.dataset.theme === " + JSON.stringify(theme))
    await click(settings)
    await until("document.querySelector('[name=theme]:checked')?.value === " + JSON.stringify(theme))
    await click('[data-appearance=compact]')
    await click('[name=motion][value=reduced]')
    await until("document.documentElement.dataset.density==='compact' && document.documentElement.dataset.motion==='reduced'")
    assert.deepEqual(await stored(), { theme, motion: 'reduced', compact: true })
    await click('[name=motion][value=off]')
    await click('[data-appearance=compact]')
    await until("document.documentElement.dataset.density==='comfortable' && document.documentElement.dataset.motion==='off'")
    await sample(theme + '-settings', '.appearance-panel', '.appearance-panel h2')
    await click('.sidebar nav:first-of-type .nav-item:first-child')
    await until("!!document.querySelector('[data-world-select]:enabled')")
    await sample(theme + '-console', '.page-heading', '.hero-actions .launch-button b')
    for (const [page, label] of [['versions', '版本管理'], ['help', '帮助'], ['tasks', '任务中心'], ['mods', 'MOD 中心']]) {
      await js("Array.from(document.querySelectorAll('.sidebar .nav-item')).find(b => b.querySelector('span').textContent === " + JSON.stringify(label) + ").click()")
      await until("document.querySelector('.app-shell').dataset.view === " + JSON.stringify(page))
      if (page === 'mods') await until("!!document.querySelector('.mod-center-layout')")
      await sample(theme + '-' + page, '.page-heading', '.page-heading h1')
    }
    await click('[data-nav=maintenance]')
    await click('[data-utility=mod-repair]')
    await until("!!document.querySelector('[data-mod-repair=issue][data-mod=MissingSample]')")
    await sample(theme + '-repair', '.mod-repair form', '[data-mod-repair=scan]')
    await click(settings)
    await until("!!document.querySelector('.appearance-panel')")
    assert.equal(await js("document.documentElement.dataset.theme"), theme)
    assert.deepEqual(await stored(), { theme, motion: 'off', compact: false })
  }
  const output = path.join(root, 'theme-contrast.json')
  write(output, JSON.stringify(report, null, 2))
  const summary = {}
  for (const [name, rows] of Object.entries(report)) {
    const primary = rows.find(row => row.primary)
    summary[name] = { checked: rows.length, review: rows.filter(row => row.ratio < row.min).length, primary: primary?.ratio }
    assert.ok(primary && primary.ratio >= 4.5, name + ' ' + JSON.stringify(primary) + ' ' + output)
  }
  const panel = theme => luminance(report[theme + '-settings'].find(row => row.primary).background)
  assert.ok(panel('linen') > 0.5 && panel('ocean') < 0.25, 'The two theme choices should render distinct light and dark panels')
  assert.equal((await js('window.vault.sessions()')).length, 0)
  console.log('THEMES_PACKAGED_PASS', JSON.stringify(summary), output)
}
