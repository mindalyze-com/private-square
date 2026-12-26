// Invites: a new room opens its invite, a link or QR code holds what the switches say, and a
// full invite opened, pasted or scanned with the camera needs one click to enter.
import assert from 'node:assert/strict'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { closePanel, joinRoom, openPanel } from './room-ui.mjs'
import { signIn } from './site-access.mjs'
import { chromium } from 'playwright-core'

const origin = new URL(process.env.PS_TEST_URL || 'https://127.0.0.1:8787')
const launch = (args = []) => chromium.launch({
  executablePath: process.env.CHROME_BIN,
  channel: process.env.CHROME_BIN ? undefined : 'chrome',
  args,
})
const browsers = [await launch()]
const faults = []
const words = /^[a-z]+(-[a-z]+){6}$/

/** A camera picture in the YUV4MPEG2 format Chrome plays as a fake camera: a QR code on white. */
function cameraFile(path, size) {
  const width = 640, height = 480, scale = Math.floor(400 / size)
  const left = (width - size * scale) >> 1, top = (height - size * scale) >> 1
  const dark = new Set()
  for (const [, x, y] of path.matchAll(/M(\d+) (\d+)/g)) dark.add(+x + ',' + +y)
  const luma = Buffer.alloc(width * height, 235)
  for (let y = 0; y < size * scale; y++)
    for (let x = 0; x < size * scale; x++)
      if (dark.has(Math.floor(x / scale) + ',' + Math.floor(y / scale))) luma[(top + y) * width + left + x] = 16
  const chroma = Buffer.alloc((width / 2) * (height / 2) * 2, 128)
  const frame = Buffer.concat([Buffer.from('FRAME\n'), luma, chroma])
  return Buffer.concat([Buffer.from(`YUV4MPEG2 W${width} H${height} F10:1 Ip A1:1 C420jpeg\n`), frame, frame])
}

try {
  async function tab(browser = browsers[0], admitted = true, { permissions = [], ...options } = {}) {
    const context = await browser.newContext({
      ignoreHTTPSErrors: true,
      permissions: ['clipboard-read', 'clipboard-write', ...permissions],
      ...options,
    })
    const p = await context.newPage()
    p.on('pageerror', (e) => faults.push(e.message))
    await p.goto(origin.href)
    if (admitted) await signIn(p)
    return p
  }
  const submit = (p) => p.locator('button[type=submit]').click()
  const live = (p) => p.locator('.room-title h1').waitFor()
  const card = (p) => p.getByRole('status').filter({ hasText: 'This invite has everything you need' })
  const waitForTheme = (p, id) => p.waitForFunction(id => document.documentElement.dataset.theme === id, id)
  async function chooseTheme(p, id, name) {
    await p.getByRole('button', { name: /^Theme: / }).click()
    await p.getByRole('radio', { name: new RegExp('^' + name) }).click()
    await waitForTheme(p, id)
    await p.keyboard.press('Escape')
  }

  // A reusable link survives the sender signing out, the last person leaving and a fresh browser.
  const sender = await tab()
  await submit(sender)
  const panel = await openPanel(sender, 'Invite someone')
  const reusable = panel.getByRole('switch', { name: 'Reusable link' })
  assert.equal(await reusable.isChecked(), true)
  await panel.getByRole('note').filter({ hasText: 'gets your site key' }).waitFor()
  assert.equal(await panel.getByLabel('Include site pass').count(), 0)
  const copyReusable = async (p) => {
    await p.getByRole('button', { name: 'Copy reusable link' }).click()
    await p.getByRole('status').filter({ hasText: 'Invite link copied' }).waitFor()
    return p.evaluate(() => navigator.clipboard.readText())
  }
  const stable = await copyReusable(sender)
  const stableUrl = new URL(stable)
  const fields = new URLSearchParams(stableUrl.hash.slice(1))
  assert.equal(stableUrl.search, '')
  assert.deepEqual([...fields.keys()], ['room', 'site-key', 'secret'])
  assert.equal(fields.get('site-key'), process.env.PS_SITE_KEY)
  assert.match(fields.get('secret'), words)
  assert.match(await panel.locator('#invite-link').innerText(), /site-key=••••••••&secret=••••••••$/)
  await panel.getByRole('button', { name: 'Show keys in link' }).click()
  assert.equal(await panel.locator('#invite-link').innerText(), stable)
  await panel.getByLabel('Include room secret').uncheck()
  assert.equal(new URLSearchParams(new URL(await copyReusable(sender)).hash.slice(1)).has('secret'), false)
  await panel.getByLabel('Include room secret').check()
  await panel.getByRole('tab', { name: 'QR code' }).click()
  assert.equal(await reusable.count(), 0)
  assert.equal(await panel.getByLabel('Include site pass').isChecked(), true)
  await panel.getByRole('tab', { name: 'Link' }).click()
  assert.equal(await copyReusable(sender), stable)
  await closePanel(sender)
  const visitor = await tab(browsers[0], false, { viewport: { width: 375, height: 667 }, hasTouch: true, isMobile: true })
  const login = visitor.waitForRequest(r => r.url().endsWith('/api/access/password'))
  await visitor.goto(stable)
  await card(visitor).waitFor()
  assert.equal((await login).postData(), process.env.PS_SITE_KEY)
  assert.equal(new URL(visitor.url()).hash, '')
  const keyStored = await visitor.evaluate(key => [localStorage, sessionStorage].some(storage =>
    Object.values(storage).some(value => value.includes(key))), process.env.PS_SITE_KEY)
  assert.equal(keyStored, false)
  await visitor.locator('button[type=submit]').tap()
  await live(visitor)
  await sender.getByText('2 people', { exact: true }).waitFor()
  await visitor.getByRole('button', { name: 'Room settings', exact: true }).tap()
  await visitor.getByRole('button', { name: 'Sign out of site' }).tap()
  await visitor.getByLabel('Site key', { exact: true }).waitFor()
  await visitor.context().close()

  // A session restored by cookie can check the typed key without replacing the session.
  const cookie = async p => (await p.context().cookies()).find(c => c.name === '__Host-private-square').value
  const before = await cookie(sender)
  const restored = await sender.context().newPage()
  await restored.goto(stableUrl.origin)
  await joinRoom(restored, fields.get('room'), fields.get('secret'))
  await live(restored)
  const restoredPanel = await openPanel(restored, 'Invite someone')
  assert.equal(await restoredPanel.getByLabel('Reusable link').isChecked(), true)
  const retype = restoredPanel.getByLabel('Re-enter the site key')
  await retype.fill('wrong-key')
  await restoredPanel.getByRole('button', { name: 'Copy reusable link' }).click()
  await restoredPanel.getByRole('alert').filter({ hasText: 'Incorrect site key' }).waitFor()
  await retype.fill(process.env.PS_SITE_KEY)
  assert.equal(await copyReusable(restored), stable)
  assert.equal(await cookie(restored), before)
  await closePanel(restored)
  const settings = await openPanel(restored, 'Room settings')
  await settings.getByRole('button', { name: 'Sign out of site' }).click()
  await restored.getByLabel('Site key', { exact: true }).waitFor()
  await sender.context().close()

  const returning = await tab(browsers[0], false)
  await returning.goto(stable)
  await card(returning).waitFor()
  await submit(returning)
  await returning.getByRole('button', { name: 'Open it again' }).click()
  await returning.locator('.reopen-note').waitFor()
  const again = await openPanel(returning, 'Invite someone')
  assert.equal(await again.getByLabel('Reusable link').isChecked(), true)
  assert.equal(await copyReusable(returning), stable)
  await returning.context().close()
  console.log('PASS: a reusable link signs in fresh browsers, reopens an empty room and stays the same across copies.')

  // A new room starts in one click, with a word secret and the creator's theme.
  const host = await tab(browsers[0], true, { viewport: { width: 1440, height: 900 } })
  // Intercept Web Share so no invite leaves the test browser.
  await host.evaluate(() => Object.defineProperty(navigator, 'share', { value: async ({ url }) => {
    if (!window.blockedOnce) {
      window.blockedOnce = true
      throw Error(url)
    }
    window.shared = url
  } }))
  const siteTheme = await host.locator('html').getAttribute('data-theme')
  const [roomTheme, roomThemeName] = siteTheme === 'evergreen-dark' ? ['amber-84', 'Amber 84'] : ['evergreen-dark', 'Evergreen Dark']
  await chooseTheme(host, roomTheme, roomThemeName)
  assert.equal((await host.locator('button[type=submit]').textContent()).trim(), 'Start room')
  assert.equal(await host.locator('#secret').getAttribute('required'), null)
  await submit(host)
  await live(host)
  const invite = host.getByRole('dialog', { name: 'Invite someone', exact: true })
  await invite.waitFor()

  // Turn off reusable links for a single-use pass. Each format keeps its own settings.
  const reuse = invite.getByLabel('Reusable link')
  await reuse.uncheck()
  const includePass = invite.getByLabel('Include site pass')
  const includeSecret = invite.getByLabel('Include room secret')
  assert.equal(await includePass.isChecked(), true)
  assert.equal(await includeSecret.isChecked(), true)
  const warning = invite.getByRole('note').filter({ hasText: 'Anyone who gets this link can enter the room' })
  await warning.waitFor()
  const copyLink = async () => {
    await invite.getByRole('button', { name: 'Copy room link' }).click()
    await invite.getByRole('status').filter({ hasText: 'Invite link copied' }).waitFor()
    return await host.evaluate(() => navigator.clipboard.readText())
  }
  const link = await copyLink()
  const parts = new URLSearchParams(new URL(link).hash.slice(1))
  assert.deepEqual([...parts.keys()], ['room', 'invite', 'secret'])
  assert.notEqual(parts.get('invite'), process.env.PS_SITE_KEY)
  const secret = parts.get('secret')
  assert.match(secret, words)
  const share = invite.getByRole('button', { name: 'Share', exact: true })
  await share.click()
  await invite.getByRole('alert').filter({ hasText: 'Could not share the link' }).waitFor()
  assert.ok(!(await invite.textContent()).includes(secret))
  await share.click()
  await host.waitForFunction(() => !!window.shared)
  const shared = new URLSearchParams(new URL(await host.evaluate(() => window.shared)).hash.slice(1))
  assert.equal(shared.get('secret'), secret)
  assert.notEqual(shared.get('invite'), parts.get('invite'))
  assert.equal(shared.has('site-key'), false)
  await reuse.check()
  await share.click()
  await host.waitForFunction(() => window.shared.includes('site-key='))
  const reusableShare = await host.evaluate(() => window.shared)
  assert.equal(new URLSearchParams(new URL(reusableShare).hash.slice(1)).get('site-key'), process.env.PS_SITE_KEY)
  await reuse.uncheck()
  assert.equal(await includePass.isChecked(), true)
  assert.equal((await invite.locator('#invite-link').innerText()).includes('site-key='), false)

  // Opting out leaves the secret available to send separately. The QR code keeps its own choice.
  await includeSecret.uncheck()
  await warning.waitFor({ state: 'detached' })
  await invite.getByRole('button', { name: 'Show secret' }).click()
  assert.equal(await invite.locator('#room-secret').innerText(), secret)
  const partial = await copyLink()
  assert.deepEqual([...new URLSearchParams(new URL(partial).hash.slice(1)).keys()], ['room', 'invite'])
  await includePass.uncheck()
  await invite.getByRole('tab', { name: 'Link' }).press('ArrowRight')
  assert.ok(await invite.getByRole('tab', { name: 'QR code' }).evaluate(el => el === document.activeElement))
  assert.equal(await includePass.isChecked(), true)
  assert.equal(await includeSecret.isChecked(), true)
  await invite.getByRole('note').filter({ hasText: 'Show this code in person' }).waitFor()
  await invite.getByText('They scan it and select Join room.', { exact: true }).waitFor()
  const code = invite.getByRole('img', { name: 'QR code of the invite' })
  assert.equal(await code.count(), 0)
  await invite.getByRole('button', { name: 'Show code' }).click()
  await code.waitFor()
  const qrPath = await code.locator('path').getAttribute('d')
  const qrSize = Number((await code.getAttribute('viewBox')).split(' ')[2])
  await invite.getByRole('button', { name: 'Show larger' }).click()
  const large = host.getByRole('dialog', { name: 'Large QR code' })
  await large.waitFor()
  await large.getByRole('button', { name: 'Done' }).click()
  await large.waitFor({ state: 'hidden' })
  await invite.getByRole('button', { name: 'Hide now' }).click()
  await code.waitFor({ state: 'detached' })
  await includePass.uncheck()
  await invite.getByText('They scan it, sign in to the site and select Join room.', { exact: true }).waitFor()
  await includeSecret.uncheck()
  await invite.getByText('They scan it, sign in to the site and type the room secret.', { exact: true }).waitFor()
  await invite.getByRole('tab', { name: 'Link' }).click()
  assert.equal(await includePass.isChecked(), false)
  assert.equal(await includeSecret.isChecked(), false)

  // A full link signs a new visitor in and needs one click to enter.
  await closePanel(host)
  const guest = await tab(browsers[0], false)
  await guest.goto(link)
  await card(guest).waitFor()
  await card(guest).getByText('Signed in to the site').waitFor()
  await guest.waitForFunction(() => !location.hash)
  await submit(guest)
  await live(guest)
  await waitForTheme(guest, roomTheme)
  assert.equal(await guest.evaluate(() => localStorage.getItem('ps-theme')), null)
  await host.getByText('2 people', { exact: true }).waitFor()
  const guestInvite = await openPanel(guest, 'Invite someone')
  assert.equal(await guestInvite.getByLabel('Reusable link').count(), 0)
  await closePanel(guest)

  // A guest's choice survives another join and only changes that browser.
  await chooseTheme(guest, 'case-file', 'Case File')
  await waitForTheme(host, roomTheme)
  await guest.reload()
  await guest.goto(link)
  await card(guest).waitFor()
  await submit(guest)
  await live(guest)
  await waitForTheme(guest, 'case-file')

  // A pasted link fills the form. A link to another site is refused, and an invite without the
  // secret waits for it.
  const paster = await tab()
  await paster.evaluate((text) => {
    const clipboardData = new DataTransfer()
    clipboardData.setData('text/plain', text)
    document.body.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true }))
  }, link)
  await card(paster).waitFor()
  await paster.getByRole('button', { name: 'Use another room instead' }).click()
  assert.equal(await paster.locator('#room').inputValue(), '')
  assert.equal(await paster.locator('#secret').inputValue(), '')
  await paster.locator('#room').fill('https://elsewhere.invalid/#room=11111111111111111111&secret=x')
  await paster.getByRole('alert').filter({ hasText: 'for another site' }).waitFor()
  await paster.locator('#room').fill(partial)
  await paster.getByText('From your invite', { exact: true }).waitFor()
  await paster.waitForFunction(() => document.activeElement?.id === 'secret')
  await paster.locator('#secret').fill(secret)
  await submit(paster)
  await live(paster)
  await waitForTheme(paster, roomTheme)
  await host.getByText('3 people', { exact: true }).waitFor()

  // Changing the creator's own theme leaves the room default in place for manual joins.
  await chooseTheme(host, 'evergreen', 'Evergreen Light')
  const details = await openPanel(paster, 'Room settings')
  await details.getByRole('button', { name: 'Leave room' }).click()
  await waitForTheme(paster, siteTheme)
  await joinRoom(paster, parts.get('room'), secret)
  await live(paster)
  await waitForTheme(paster, roomTheme)

  // Scan QR reads the code with the camera and enters with one click.
  const folder = await mkdtemp(join(tmpdir(), 'ps-camera-'))
  const video = join(folder, 'qr.y4m')
  await writeFile(video, cameraFile(qrPath, qrSize))
  browsers.push(await launch(['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream',
    '--use-file-for-fake-video-capture=' + video]))
  const scanner = await tab(browsers[1], true, {
    viewport: { width: 375, height: 667 }, hasTouch: true, isMobile: true, permissions: ['camera'],
  })
  await scanner.getByRole('button', { name: 'Join a room', exact: true }).tap()
  await scanner.getByRole('button', { name: 'Scan QR' }).tap()
  await scanner.getByRole('dialog', { name: 'Scan a QR code' }).waitFor()
  await card(scanner).waitFor({ timeout: 15000 })
  await card(scanner).getByText('Signed in to the site').waitFor()
  // A native detector that stops responding must not block the local decoder.
  await scanner.getByRole('button', { name: 'Use another room instead' }).tap()
  await scanner.evaluate(() => {
    window.BarcodeDetector = class {
      static async getSupportedFormats() { return ['qr_code'] }
      detect() { return new Promise(() => {}) }
    }
  })
  await scanner.getByRole('button', { name: 'Scan QR' }).tap()
  await card(scanner).waitFor({ timeout: 15000 })
  await scanner.locator('button[type=submit]').tap()
  await live(scanner)
  await waitForTheme(scanner, roomTheme)
  await host.getByText('4 people', { exact: true }).waitFor()

  // A revealed code covers itself after a minute, including when enlarged.
  await host.bringToFront()
  await host.clock.install()
  await openPanel(host, 'Invite someone')
  assert.equal(await reuse.isChecked(), true)
  await invite.getByRole('tab', { name: 'QR code' }).click()
  assert.equal(await includePass.isChecked(), true)
  assert.equal(await includeSecret.isChecked(), true)
  await invite.getByRole('button', { name: 'Show code' }).click()
  await code.waitFor()
  await invite.getByRole('button', { name: 'Show larger' }).click()
  await large.waitFor()
  await host.clock.runFor(61000)
  await large.waitFor({ state: 'hidden' })
  await code.waitFor({ state: 'detached' })

  assert.deepEqual(faults, [])
  console.log('PASS: links and QR codes open, paste and scan. Link, QR and manual joins use the room theme unless a personal theme is saved.')
} finally {
  await Promise.all(browsers.map((b) => b.close()))
}
