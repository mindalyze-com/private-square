// Close Chrome completely and reopen the same disposable profile.
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { chooseRoomCredentials, joinRoom, openPanel, roomCredentials, roomId, selectJoin, submitRoom } from './room-ui.mjs'
import { signIn } from './site-access.mjs'
import { saveScreenshot } from './webp.mjs'

const origin = new URL(process.env.PS_TEST_URL)
assert.equal(origin.hostname, '127.0.0.1')
const options = { executablePath: process.env.CHROME_BIN, channel: process.env.CHROME_BIN ? undefined : 'chrome' }
const profile = await mkdtemp(join(tmpdir(), 'saved-rooms-'))
const name = 'family-' + Math.random().toString(36).slice(2, 8)
const label = 'Weekend plans'
const renamed = 'Summer trip'
const faults = []
const list = page => page.getByRole('region', { name: 'Saved rooms' })
const confirmation = page => page.getByRole('dialog', { name: 'Forget room access?' })
const entry = (page, id) => list(page).getByRole('listitem').filter({ hasText: id })
const joinSaved = (page, id) => entry(page, id).getByRole('button', { name: /^Join saved room / }).tap()
const remember = page => page.getByLabel('Remember this room on this device')
const labelField = page => page.getByLabel('Saved room name (optional)')
const live = page => page.locator('.room-title h1').waitFor()
let device, browser

async function launch(mobile = true) {
  device = await chromium.launchPersistentContext(profile, {
    ...options, ignoreHTTPSErrors: true, isMobile: mobile, hasTouch: mobile,
    viewport: mobile ? { width: 390, height: 844 } : { width: 1200, height: 860 },
  })
  const page = device.pages()[0]
  page.on('pageerror', error => faults.push(error.message))
  device.on('request', request => {
    const sent = [request.url(), JSON.stringify(request.headers()), request.postData()].join(' ')
    if ([label, renamed].some(text => sent.includes(text) || sent.includes(encodeURIComponent(text)))) {
      faults.push('A saved room label was sent to the server.')
    }
  })
  await page.goto(origin.href)
  return page
}

async function leave(page) {
  const panel = await openPanel(page, 'Room settings')
  const left = page.waitForResponse(r => r.url().endsWith('/session') && r.request().method() === 'DELETE')
  await panel.getByRole('button', { name: 'Leave room' }).click()
  assert.equal((await left).status(), 204)
  await page.getByText('Room access is saved on this device.').waitFor()
}

try {
  browser = await chromium.launch(options)
  const host = await browser.newPage({ ignoreHTTPSErrors: true, viewport: { width: 1200, height: 860 } })
  await host.goto(origin.href)
  await signIn(host)
  await chooseRoomCredentials(host)
  await host.locator('#room').fill(name.toUpperCase())
  await submitRoom(host)
  const { secret } = await roomCredentials(host)

  const first = await launch()
  await signIn(first)
  await selectJoin(first)
  assert.equal(await remember(first).isChecked(), false)
  assert.equal(await labelField(first).count(), 0)
  await remember(first).check()
  await first.getByText(/join without its secret/).waitFor()
  await labelField(first).fill('  ' + label + '  ')
  if (process.env.PS_GUI_SHOTS) await saveScreenshot(first, join(process.env.PS_GUI_SHOTS, 'save-name.webp'))
  await joinRoom(first, name.toUpperCase(), secret)
  await live(first)
  assert.equal(await first.title(), name)
  assert.equal(await host.title(), name)
  await leave(first)
  await first.getByRole('button', { name: 'Start a room' }).tap()
  await remember(first).check()
  assert.equal(await labelField(first).inputValue(), '')
  await labelField(first).fill(label)
  await submitRoom(first)
  const id = await roomId(first)
  assert.equal(await first.title(), 'Room ' + id.slice(0, 6))
  await leave(first)
  await list(first).getByText(id).waitFor()
  await device.close()

  const page = await launch()
  const requests = []
  page.on('request', request => {
    if (request.url().includes('/api/rooms/')) requests.push(request.url())
  })
  await page.getByLabel('Site key', { exact: true }).waitFor()
  assert.equal(await list(page).count(), 0)
  await signIn(page, true)
  await list(page).getByText(name).waitFor()
  assert.deepEqual(await list(page).locator('bdi').allTextContents(), [id, name])
  assert.deepEqual(await list(page).locator('strong').allTextContents(), [label, label])
  assert.deepEqual(requests, [])
  assert.ok(!(await list(page).innerText()).includes(secret))
  for (const [width, height] of [[667, 320], [320, 568], [390, 844]]) {
    await page.setViewportSize({ width, height })
    assert.ok(await list(page).evaluate(el => el.scrollWidth === el.clientWidth && document.documentElement.scrollWidth <= innerWidth))
    if (process.env.PS_GUI_SHOTS) await saveScreenshot(list(page), join(process.env.PS_GUI_SHOTS, `saved-${width}.webp`))
  }
  const edit = entry(page, name).getByRole('button', { name: /^Rename / })
  const editor = page.getByRole('dialog', { name: 'Rename saved room' })
  await edit.tap()
  assert.equal(await labelField(editor).inputValue(), label)
  if (process.env.PS_GUI_SHOTS) await saveScreenshot(page, join(process.env.PS_GUI_SHOTS, 'rename.webp'))
  await labelField(editor).fill(renamed)
  await editor.getByRole('button', { name: 'Cancel' }).tap()
  await entry(page, name).getByText(label).waitFor()
  await edit.tap()
  await labelField(editor).fill(renamed)
  await editor.getByRole('button', { name: 'Save name' }).tap()
  await entry(page, name).getByText(renamed).waitFor()
  await entry(page, id).getByText(label).waitFor()
  assert.deepEqual(requests, [])
  await joinSaved(page, name)
  await live(page)
  assert.equal(await page.title(), name)
  await host.getByText('2 people', { exact: true }).waitFor()
  await leave(page)
  await list(page).getByText(id).waitFor()
  assert.deepEqual(await list(page).locator('bdi').allTextContents(), [name, id])

  const missing = page.waitForResponse(r => r.url().endsWith('/join'))
  await joinSaved(page, id)
  assert.equal((await missing).status(), 404)
  assert.ok(!requests.some(url => url.endsWith('/create')))
  await page.getByRole('button', { name: 'Open it again' }).tap()
  await live(page)
  assert.equal(await roomId(page), id)
  await leave(page)

  const other = await device.newPage()
  await other.goto(origin.href)
  const forgetNamed = list(other).getByRole('button', { name: `Forget ${label} (${id})` })
  await forgetNamed.tap()
  await confirmation(other).getByText(`${label} (${id})`, { exact: true }).waitFor()
  await confirmation(other).getByRole('button', { name: 'Cancel' }).tap()
  await forgetNamed.waitFor()
  await entry(other, id).getByRole('button', { name: /^Rename / }).tap()
  await labelField(other.getByRole('dialog')).fill('')
  await other.getByRole('button', { name: 'Save name' }).tap()
  await entry(page, id).getByText(label).waitFor({ state: 'detached' })
  await entry(page, name).getByText(renamed).waitFor()
  const forget = list(other).getByRole('button', { name: 'Forget ' + id })
  await forget.tap()
  await confirmation(other).getByText(id, { exact: true }).waitFor()
  await confirmation(other).getByRole('button', { name: 'Forget access' }).tap()
  await page.locator('#secret').waitFor()
  await list(page).getByText(id).waitFor({ state: 'detached' })
  await device.close()

  // With persistent site sign-in the list appears immediately. Forget survives the restart too.
  const restored = await launch()
  await list(restored).getByText(name).waitFor()
  assert.deepEqual(await list(restored).locator('bdi').allTextContents(), [name])
  await entry(restored, name).getByText(renamed).waitFor()

  // Simulate the original v2 record, which had no name or timestamp.
  const fallback = await restored.evaluate(() => new Promise((resolve, reject) => {
    const open = indexedDB.open('private-square-room-access')
    open.onerror = () => reject(open.error)
    open.onsuccess = () => {
      const db = open.result
      const tx = db.transaction('rooms', 'readwrite')
      const request = tx.objectStore('rooms').openCursor()
      request.onsuccess = () => {
        const cursor = request.result
        const { device, sealed, version } = cursor.value
        cursor.update({ device, sealed, version })
      }
      tx.oncomplete = () => { db.close(); resolve(request.result.key) }
      tx.onabort = () => reject(tx.error)
    }
  }))
  await restored.reload()
  await joinSaved(restored, fallback)
  await live(restored)
  await host.getByText('2 people', { exact: true }).waitFor()
  await device.close()

  // Closing the browser from inside a live room also returns to the list.
  const desktop = await launch(false)
  await list(desktop).getByText(fallback).waitFor()
  if (process.env.PS_GUI_SHOTS) await saveScreenshot(desktop, join(process.env.PS_GUI_SHOTS, 'saved-1200.webp'))
  const forgetDesktop = list(desktop).getByRole('button', { name: 'Forget ' + fallback })
  await forgetDesktop.press('Enter')
  await confirmation(desktop).waitFor()
  await desktop.keyboard.press('Escape')
  await confirmation(desktop).waitFor({ state: 'hidden' })
  assert.ok(await forgetDesktop.evaluate(button => button === document.activeElement))
  await forgetDesktop.click()
  await confirmation(desktop).getByRole('button', { name: 'Forget access' }).click()
  await list(desktop).waitFor({ state: 'detached' })
  assert.deepEqual(faults, [])
  console.log('PASS: private labels, saved rooms across restarts, rejoin, reopen and forget across tabs.', browser.version())
} finally {
  await device?.close()
  await browser?.close()
  await rm(profile, { recursive: true, force: true })
}
