// Takes the screenshots in docs/screenshots: a demo conversation between three people, with
// messages, a pasted screenshot, a slide from a phone, a log file and a download. It plays the
// conversation once in every theme and saves WebP files in one folder per theme.
// PS_TEST_URL: HTTPS origin. PS_SITE_KEY: the site key. PS_SHOTS: absolute output directory.
// PS_THEMES: comma-separated theme IDs to take (default: all themes the app offers).
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { chromium } from 'playwright-core'
import { joinRoom, selectJoin, selectStart, closePanel, openPanel, roomCredentials, withoutSavePicker } from './room-ui.mjs'
import { signIn } from './site-access.mjs'
import { toWebp } from './webp.mjs'

const origin = new URL(process.env.PS_TEST_URL)
const shots = process.env.PS_SHOTS
const browser = await chromium.launch({
  executablePath: process.env.CHROME_BIN,
  channel: process.env.CHROME_BIN ? undefined : 'chrome',
})
const devices = {
  desktop: { viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 },
  phone: { viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true },
}
const faults = []
// Converts screenshots to WebP, apart from the app.
const encoder = await browser.newPage()
const save = async (path, png) => writeFile(path, await toWebp(encoder, png))

/** The themes the app offers, read from its theme menu: ID, name, tagline and swatch colours. */
async function appThemes() {
  const page = await browser.newPage({ ignoreHTTPSErrors: true })
  await page.goto(origin.href)
  await page.locator('.theme-btn').click()
  const options = page.locator('.theme-option')
  const found = []
  for (let i = 0; i < (await options.count()); i++) {
    const option = options.nth(i)
    await option.click()
    await option.and(page.locator('[aria-checked="true"]')).waitFor()
    found.push(await option.evaluate((o) => {
      const swatch = o.querySelector('.theme-swatch').style
      return {
        id: localStorage.getItem('ps-theme'),
        name: o.querySelector('strong').textContent,
        tagline: o.querySelector('small').textContent,
        swatch: ['--s1', '--s2', '--s3'].map((v) => swatch.getPropertyValue(v)),
      }
    }))
  }
  await page.close()
  return found
}

/** Opens the app on a device, in a theme, as if the person had picked it. */
async function open(device, theme, contexts) {
  const context = await browser.newContext({ ...devices[device], ignoreHTTPSErrors: true, acceptDownloads: true })
  contexts.push(context)
  await withoutSavePicker(context)
  await context.addInitScript((id) => localStorage.setItem('ps-theme', id), theme.id)
  const page = await context.newPage()
  page.on('pageerror', (e) => faults.push(theme.id + ' ' + device + ': ' + e.message))
  await page.goto(origin.href)
  await page.waitForFunction((id) => document.documentElement.dataset.theme === id, theme.id)
  return page
}

const textbox = (page) => page.getByRole('textbox', { name: 'Message', exact: true })
async function say(page, text) {
  await textbox(page).fill(text)
  await page.getByRole('button', { name: 'Send', exact: true }).click()
}
const seen = (page, text) => page.getByText(text, { exact: true }).last().waitFor()

/** Draws a dashboard in the page and pastes it into the message field as a screenshot. */
function pasteDashboard(page) {
  return textbox(page).evaluate(async (field) => {
    const w = 1600, h = 1000
    const canvas = new OffscreenCanvas(w, h)
    const c = canvas.getContext('2d')
    c.fillStyle = '#f6f7f9'
    c.fillRect(0, 0, w, h)
    c.fillStyle = '#1f2933'
    c.fillRect(0, 0, w, 90)
    c.fillStyle = '#ffffff'
    c.font = '600 34px sans-serif'
    c.fillText('Staging · Overview', 48, 58)
    c.font = '24px sans-serif'
    c.fillStyle = '#9aa5b1'
    c.fillText('Last 24 hours', w - 220, 56)
    const card = (x, y, cw, ch) => {
      c.fillStyle = '#ffffff'
      c.beginPath()
      c.roundRect(x, y, cw, ch, 18)
      c.fill()
    }
    const stats = [['Requests / min', '12,480', '+8%'], ['p95 latency', '84 ms', '−41%'], ['Error rate', '0.02 %', '−0.3'], ['Uptime', '99.99 %', '30 days']]
    stats.forEach(([label, value, delta], i) => {
      const x = 48 + i * 383
      card(x, 130, 355, 170)
      c.fillStyle = '#616e7c'
      c.font = '24px sans-serif'
      c.fillText(label, x + 30, 180)
      c.fillStyle = '#1f2933'
      c.font = '600 54px sans-serif'
      c.fillText(value, x + 30, 252)
      c.fillStyle = '#2f8a5b'
      c.font = '600 24px sans-serif'
      c.fillText(delta, x + 30, 284)
    })
    card(48, 340, 1000, 610)
    c.fillStyle = '#1f2933'
    c.font = '600 28px sans-serif'
    c.fillText('p95 latency (ms)', 84, 395)
    c.strokeStyle = '#e4e7eb'
    c.lineWidth = 2
    for (let i = 0; i < 5; i++) {
      c.beginPath()
      c.moveTo(84, 450 + i * 110)
      c.lineTo(1010, 450 + i * 110)
      c.stroke()
    }
    const line = (points, color, width) => {
      c.strokeStyle = color
      c.lineWidth = width
      c.beginPath()
      points.forEach((y, i) => (i ? c.lineTo : c.moveTo).call(c, 84 + i * (926 / (points.length - 1)), y))
      c.stroke()
    }
    const before = [600, 590, 610, 580, 600, 620, 595, 605, 590, 600, 610, 598]
    const after = [598, 602, 588, 640, 700, 760, 772, 780, 776, 782, 778, 784]
    line(before, '#cbd2d9', 5)
    line(after, '#2f8a5b', 7)
    c.fillStyle = '#d64545'
    c.fillRect(84 + 3 * (926 / 11) - 2, 430, 4, 470)
    c.font = '22px sans-serif'
    c.fillText('deploy v1.4', 84 + 3 * (926 / 11) + 12, 450)
    card(1088, 340, 464, 610)
    c.fillStyle = '#1f2933'
    c.font = '600 28px sans-serif'
    c.fillText('Traffic by region', 1124, 395)
    const regions = [['Europe', 0.92], ['North America', 0.71], ['Asia', 0.46], ['South America', 0.22], ['Oceania', 0.12]]
    regions.forEach(([name, share], i) => {
      const y = 450 + i * 96
      c.fillStyle = '#616e7c'
      c.font = '22px sans-serif'
      c.fillText(name, 1124, y)
      c.fillStyle = '#e4e7eb'
      c.fillRect(1124, y + 16, 392, 22)
      c.fillStyle = '#3e7c6a'
      c.fillRect(1124, y + 16, 392 * share, 22)
    })
    const blob = await canvas.convertToBlob({ type: 'image/png' })
    const data = new DataTransfer()
    data.items.add(new File([blob], 'image.png', { type: 'image/png' }))
    field.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }))
  })
}

/** A sample title slide shared from the phone. */
async function attachSlide(page, name) {
  const bytes = await page.evaluate(async () => {
    const canvas = new OffscreenCanvas(1600, 1000)
    const c = canvas.getContext('2d')
    const ink = '#132c35', paper = '#fff5dd', red = '#fa593e', gold = '#ffba37', blue = '#4273ef'
    c.fillStyle = paper
    c.fillRect(0, 0, 1600, 1000)
    c.fillStyle = ink
    c.font = 'bold 240px Arial'
    c.letterSpacing = '-14px'
    c.fillText('Team', 72, 290)
    c.fillText('offsite', 72, 495)
    c.letterSpacing = '0px'
    c.font = 'bold 64px Arial'
    c.fillText('Zürich  /  12 June', 82, 895)
    c.fillRect(82, 758, 610, 6)

    // Turn a quarter circle around each corner of a tile.
    const tile = (x, y, turn, base, accent) => {
      c.save()
      c.translate(x + 200, y + 200)
      c.rotate(turn * Math.PI / 2)
      c.fillStyle = base
      c.fillRect(-200, -200, 400, 400)
      c.fillStyle = accent
      c.beginPath()
      c.moveTo(-200, -200)
      c.arc(-200, -200, 400, 0, Math.PI / 2)
      c.fill()
      c.restore()
    }
    tile(800, -200, 2, ink, gold)
    tile(1200, -200, 3, ink, gold)
    tile(800, 200, 1, blue, red)
    tile(1200, 200, 0, paper, red)
    tile(800, 600, 2, blue, ink)
    tile(1200, 600, 3, gold, ink)
    const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.9 })
    return Array.from(new Uint8Array(await blob.arrayBuffer()))
  })
  await page.locator('input[type=file]').setInputFiles({ name, mimeType: 'image/jpeg', buffer: Buffer.from(bytes) })
}

const log = [
  '2026-12-09 07:58:02 INFO  deploy  Starting rollout of api v1.4.0 to staging',
  '2026-12-09 07:58:02 INFO  deploy  3 replicas, max surge 1, max unavailable 0',
  '2026-12-09 07:58:05 INFO  build   Image api:1.4.0 pulled (212 MB) in 2.8 s',
  '2026-12-09 07:58:11 INFO  db      Running migrations 0041_index_orders_created_at',
  '2026-12-09 07:58:19 INFO  db      Migration finished in 7.6 s',
  '2026-12-09 07:58:20 INFO  deploy  Replica api-7f9c4 ready (health check 200 OK)',
  '2026-12-09 07:58:31 INFO  deploy  Replica api-2b81d ready (health check 200 OK)',
  '2026-12-09 07:58:42 INFO  deploy  Replica api-c03e7 ready (health check 200 OK)',
  '2026-12-09 07:58:43 INFO  cache   Warmed 18,204 keys in 1.1 s',
  '2026-12-09 07:58:44 WARN  http    Slow request GET /v1/orders?limit=500 (412 ms)',
  '2026-12-09 07:59:00 INFO  probe   p95 latency 143 ms → 86 ms',
  '2026-12-09 07:59:30 INFO  probe   p95 latency 84 ms, error rate 0.02 %',
  '2026-12-09 07:59:31 INFO  deploy  Rollout complete in 1 min 29 s',
].join('\n') + '\n'

/** Plays the demo conversation in one theme and saves every screenshot to its folder. */
async function takeTheme(theme) {
  const dir = join(shots, theme.id)
  await mkdir(dir, { recursive: true })
  const contexts = []
  // Let transitions, fonts and image decoding settle.
  const settle = async (page) => {
    await page.evaluate(() => document.fonts.ready)
    await page.waitForTimeout(400)
  }
  const shot = async (page, name) => {
    await settle(page)
    const png = await page.screenshot()
    await save(join(dir, name + '.webp'), png)
    return png
  }
  /**
   * Saves only the part of the page that holds these elements, for the user guide. The crop
   * stays inside the element `within` and the window.
   */
  const crop = async (page, name, selector, { pad = 0, within = 'body' } = {}) => {
    await settle(page)
    const box = await page.evaluate(({ selector, pad, within }) => {
      const boxes = [...document.querySelectorAll(selector)].map((e) => e.getBoundingClientRect()).filter((r) => r.width && r.height)
      const outer = document.querySelector(within).getBoundingClientRect()
      const x = Math.max(0, outer.left, Math.min(...boxes.map((r) => r.left)) - pad)
      const y = Math.max(0, outer.top, Math.min(...boxes.map((r) => r.top)) - pad)
      const right = Math.min(innerWidth, outer.right, Math.max(...boxes.map((r) => r.right)) + pad)
      const bottom = Math.min(innerHeight, outer.bottom, Math.max(...boxes.map((r) => r.bottom)) + pad)
      return { x, y, width: right - x, height: bottom - y }
    }, { selector, pad, within })
    await save(join(dir, name + '.webp'), await page.screenshot({ clip: box }))
  }
  /**
   * Crops a side panel: its header and its first parts, without the empty space below. The
   * window grows so the parts fit.
   */
  const cropSheet = async (page, name, parts = '*') => {
    const tall = await page.locator('.sheet-body').evaluate((b) => b.scrollHeight - b.clientHeight)
    if (tall > 0) await page.setViewportSize({ width: 1280, height: 800 + tall })
    await crop(page, name, `.sheet .sheet-head, .sheet .sheet-body > ${parts}`, { pad: 16, within: '.sheet-shell' })
    await page.setViewportSize(devices.desktop.viewport)
  }

  // Ana starts a room on her laptop.
  const ana = await open('desktop', theme, contexts)
  await ana.getByLabel('Site key', { exact: true }).waitFor()
  await shot(ana, 'sign-in')
  await crop(ana, 'sign-in-form', '.site-entry')
  await ana.locator('#site-name').fill('Ana')
  await signIn(ana)
  // Leave room for the whole card and build info in the lobby screenshots.
  await ana.setViewportSize({ ...devices.desktop.viewport, height: 960 })
  await shot(ana, 'room-access')
  await crop(ana, 'start-form', '.entry')
  await ana.locator('.theme-btn').click()
  await shot(ana, 'theme-chooser')
  await crop(ana, 'theme-menu', '.theme-menu')
  await ana.keyboard.press('Escape')
  await selectJoin(ana)
  await shot(ana, 'room-join')
  await crop(ana, 'join-form', '.entry')
  await selectStart(ana)
  await ana.setViewportSize(devices.desktop.viewport)
  await ana.getByRole('button', { name: 'Privacy and encryption' }).click()
  await ana.locator('.privacy-info').waitFor()
  await cropSheet(ana, 'privacy-panel')
  await closePanel(ana)
  await ana.locator('button[type=submit]').click()
  await ana.locator('.room-title h1').waitFor()
  const { id, secret } = await roomCredentials(ana)
  await openPanel(ana, 'Invite someone')
  await shot(ana, 'invite')
  await cropSheet(ana, 'invite-panel')
  await closePanel(ana)

  // Ben joins from his laptop, Carla from her phone.
  async function enter(device, name) {
    const page = await open(device, theme, contexts)
    await page.locator('#site-name').fill(name)
    await signIn(page)
    await joinRoom(page, id, secret)
    await page.locator('.room-title h1').waitFor()
    return page
  }
  const ben = await enter('desktop', 'Ben')
  const carla = await enter('phone', 'Carla')
  await ana.getByText('3 people', { exact: true }).waitFor()

  await say(ana, 'Morning! v1.4 is on staging. Here is the dashboard after the deploy:')
  await pasteDashboard(ana)
  await ana.getByRole('list', { name: 'Attachments to send' }).waitFor()
  await ana.getByRole('button', { name: 'Send', exact: true }).click()
  await ben.getByRole('button', { name: /^Open image Pasted image/ }).waitFor()
  await say(ben, 'p95 down from 143 to 84 ms. Nice work. Can you send the deploy log?')
  await seen(ana, 'p95 down from 143 to 84 ms. Nice work. Can you send the deploy log?')
  // Show the dashboard and Ben's reply together in the desktop preview.
  const window = await shot(ana, 'window')
  await ana.locator('input[type=file]').setInputFiles({ name: 'deploy-staging-v1.4.log', mimeType: 'text/plain', buffer: Buffer.from(log) })
  await textbox(ana).fill('Here you go, the whole run.')
  await ana.getByRole('button', { name: 'Send', exact: true }).click()
  await seen(ben, 'Here you go, the whole run.')
  await ben.locator('input[type=file]').setInputFiles({ name: 'release-notes-v1.4.pdf', mimeType: 'application/pdf', buffer: Buffer.concat([Buffer.from('%PDF-1.7\n'), randomBytes(1_840_000)]) })
  await textbox(ben).fill('Release notes for review. Comments by Friday, please.')
  await ben.getByRole('button', { name: 'Send', exact: true }).click()
  await seen(carla, 'Release notes for review. Comments by Friday, please.')
  await attachSlide(carla, 'team-offsite.jpg')
  await textbox(carla).fill('Here’s the first slide for our team offsite.')
  await carla.getByRole('button', { name: 'Send', exact: true }).click()
  await ana.getByRole('button', { name: 'Open image team-offsite.jpg' }).waitFor()
  await seen(ana, 'Here’s the first slide for our team offsite.')

  // Ana downloads the release notes; the checksum is verified.
  const notes = ana.locator('article').filter({ hasText: 'release-notes-v1.4.pdf' })
  const saved = ana.waitForEvent('download')
  await notes.getByRole('button', { name: 'Download', exact: true }).click()
  await saved
  await notes.getByText('SHA-256 verified', { exact: true }).waitFor()
  await say(ana, 'Thanks, reading it now.')
  await seen(ben, 'Thanks, reading it now.')
  // A taller window shows the whole conversation.
  const extra = await ana.locator('.stream').evaluate((s) => s.scrollHeight - s.clientHeight)
  await ana.setViewportSize({ width: 1280, height: Math.min(1700, 800 + extra) })
  await ana.locator('.stream').evaluate((s) => s.scrollTo(0, s.scrollHeight))
  await shot(ana, 'conversation')
  await ana.setViewportSize(devices.desktop.viewport)
  await carla.locator('.stream').evaluate((s) => s.scrollTo(0, s.scrollHeight))
  const phone = await shot(carla, 'phone-conversation')

  // Ben opens the dashboard at full size and the log as text.
  await ben.getByRole('button', { name: /^Open image Pasted image/ }).click()
  await ben.waitForFunction(() => {
    const img = document.querySelector('.viewer-stage img')
    return img?.src.startsWith('blob:') && img.complete && img.naturalWidth > 0
  }, null, { timeout: 60000 })
  await shot(ben, 'image-viewer')
  await ben.keyboard.press('Escape')
  await ben.getByRole('button', { name: 'Open deploy-staging-v1.4.log', exact: true }).click()
  await ben.locator('.text-view').waitFor()
  await shot(ben, 'text-viewer')
  await ben.keyboard.press('Escape')

  // Ben shares a larger file and Carla downloads it on a slow connection.
  await ben.locator('input[type=file]').setInputFiles({ name: 'offsite-photos.zip', mimeType: 'application/zip', buffer: randomBytes(48 * 2 ** 20) })
  await textbox(ben).fill('All photos from last year, for the slides.')
  await ben.getByRole('button', { name: 'Send', exact: true }).click()
  const zip = carla.locator('article').filter({ hasText: 'offsite-photos.zip' })
  await zip.getByRole('button', { name: 'Download', exact: true }).waitFor()
  await seen(carla, 'All photos from last year, for the slides.')
  const cdp = await carla.context().newCDPSession(carla)
  await cdp.send('Network.enable')
  await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: 3 * 2 ** 20, uploadThroughput: -1 })
  await zip.getByRole('button', { name: 'Download', exact: true }).tap()
  await zip.locator('progress').waitFor()
  await carla.waitForTimeout(5000)
  await carla.locator('.stream').evaluate((s) => s.scrollTo(0, s.scrollHeight))
  await shot(carla, 'phone-download')
  await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 })

  // Room settings and the /remote-fetch confirmation.
  await openPanel(ana, 'Room settings')
  await shot(ana, 'room-details')
  await cropSheet(ana, 'details-panel')
  await closePanel(ana)
  await say(ana, '/remote-fetch https://downloads.example.org/reports/q4-summary.pdf')
  await ana.getByRole('dialog', { name: 'Download through the server?', exact: true }).waitFor()
  await shot(ana, 'remote-fetch')
  await cropSheet(ana, 'remote-fetch-panel')

  // The desktop and phone conversations side by side, on the theme's colours.
  const [bg, accent] = theme.swatch
  const overview = await browser.newPage({ viewport: { width: 1800, height: 900 }, deviceScaleFactor: 2 })
  await overview.setContent(`<body style="margin:0;height:100vh;display:flex;align-items:center;justify-content:center;gap:48px;
    background:linear-gradient(135deg,${bg},color-mix(in srgb,${accent} 40%,${bg}))">
    <img src="data:image/png;base64,${window.toString('base64')}" style="height:760px;border-radius:14px;box-shadow:0 20px 50px #0004">
    <img src="data:image/png;base64,${phone.toString('base64')}" style="height:760px;border-radius:28px;box-shadow:0 20px 50px #0004">`)
  await overview.waitForFunction(() => [...document.images].every((i) => i.complete))
  await save(join(dir, 'overview.webp'), await overview.screenshot())
  await overview.close()

  // Leave the room, so the next theme starts with a fresh one.
  for (const context of contexts) await context.close()
  console.log(theme.name + ': saved in ' + dir)
}

/** The phone conversation in every theme, side by side, for the README and the themes page. */
async function lineUp(themes) {
  const phones = []
  for (const theme of themes) {
    const file = await readFile(join(shots, theme.id, 'phone-conversation.webp')).catch(() => null)
    if (file) phones.push({ theme, src: 'data:image/webp;base64,' + file.toString('base64') })
  }
  if (phones.length < 2) return
  const page = await browser.newPage({ viewport: { width: 400 * phones.length + 120, height: 940 }, deviceScaleFactor: 2 })
  await page.setContent(`<body style="margin:0;height:100vh;display:flex;align-items:center;justify-content:center;gap:40px;
    background:linear-gradient(135deg,#eef1ee,#c9d3ce);font:600 26px system-ui,sans-serif;color:#26302b">
    ${phones.map(({ theme, src }) => `<figure style="margin:0;text-align:center">
      <img src="${src}" style="height:760px;border-radius:28px;box-shadow:0 20px 50px #0003;display:block">
      <figcaption style="margin-top:22px">${theme.name}</figcaption></figure>`).join('')}`)
  await page.waitForFunction(() => [...document.images].every((i) => i.complete))
  await save(join(shots, 'themes.webp'), await page.screenshot())
  await page.close()
}

try {
  const themes = await appThemes()
  const wanted = process.env.PS_THEMES ? process.env.PS_THEMES.split(',').map((t) => t.trim()).filter(Boolean) : themes.map((t) => t.id)
  const unknown = wanted.filter((id) => !themes.some((t) => t.id === id))
  if (unknown.length) throw new Error('Unknown theme: ' + unknown.join(', ') + '. The app offers ' + themes.map((t) => t.id).join(', '))
  for (const theme of themes.filter((t) => wanted.includes(t.id))) await takeTheme(theme)
  await lineUp(themes)
  if (faults.length) throw new Error(faults.join('\n'))
  console.log('Screenshots saved in ' + shots)
} finally {
  await browser.close()
}
