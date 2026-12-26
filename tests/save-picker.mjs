// Large downloads go straight to a file the person picks, where the browser offers a save picker.
// Headless Chrome has no picker, so this test supplies one backed by origin-private storage.
// PS_TEST_URL: HTTPS origin. PS_SITE_KEY: site key when the relay requires one.
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { chromium } from 'playwright-core'
import { selectJoin, startRoom, roomCredentials } from './room-ui.mjs'
import { signIn } from './site-access.mjs'

const origin = new URL(process.env.PS_TEST_URL)
const browser = await chromium.launch({
  channel: process.env.CHROME_BIN ? undefined : 'chrome',
  executablePath: process.env.CHROME_BIN,
})
const faults = []
try {
  async function page() {
    const ctx = await browser.newContext({ ignoreHTTPSErrors: true, acceptDownloads: true })
    const p = await ctx.newPage()
    p.on('pageerror', (e) => faults.push(e.message))
    await p.goto(origin.href)
    if (process.env.PS_SITE_KEY) await signIn(p)
    else await p.getByRole('heading', { name: 'Room access' }).waitFor()
    return p
  }
  const [host, guest] = [await page(), await page()]
  await guest.evaluate(() => {
    window.showSaveFilePicker = async ({ suggestedName }) => {
      if (window.cancelPicker) throw new DOMException('The user aborted a request.', 'AbortError')
      if (window.refusePicker) throw new DOMException('The request is not allowed by the user agent or the platform in the current context.', 'NotAllowedError')
      window.pickedName = suggestedName
      const root = await navigator.storage.getDirectory()
      return root.getFileHandle('picked-' + suggestedName, { create: true })
    }
  })
  await startRoom(host)
  const { id, secret: key } = await roomCredentials(host)
  await selectJoin(guest)
  await guest.locator('#room').fill(id)
  await guest.locator('#secret').fill(key)
  await guest.locator('button[type=submit]').click()
  await guest.locator('.room-title h1').waitFor()
  await host.getByText('2 people', { exact: true }).waitFor()

  const name = 'picked.bin'
  const payload = randomBytes(12 * 2 ** 20 + 5)
  const expected = createHash('sha256').update(payload).digest('hex')
  await host.locator('input[type=file]').setInputFiles({ name, mimeType: 'application/octet-stream', buffer: payload })
  await host.getByRole('button', { name: 'Send', exact: true }).click()
  const offer = guest.locator('article').filter({ hasText: name })
  const button = offer.getByRole('button', { name: 'Download', exact: true })
  let anchorDownloads = 0
  guest.on('download', () => anchorDownloads++)
  const picked = () => guest.evaluate(async (file) => {
    const root = await navigator.storage.getDirectory()
    const bytes = await (await (await root.getFileHandle(file)).getFile()).arrayBuffer()
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
    return { size: bytes.byteLength, sha256: Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('') }
  }, 'picked-' + name)

  // Cancelling the picker starts nothing and reports nothing.
  await guest.evaluate(() => { window.cancelPicker = true })
  await button.click()
  await guest.waitForTimeout(300)
  assert.ok(await button.isEnabled())
  assert.equal(await guest.getByRole('alert').count(), 0)
  assert.equal(await offer.getByRole('progressbar').count(), 0)
  await guest.evaluate(() => { window.cancelPicker = false })

  await button.click()
  await offer.getByText('SHA-256 verified', { exact: true }).waitFor({ timeout: 120000 })
  assert.equal(await guest.evaluate(() => window.pickedName), name)
  assert.deepEqual(await picked(), { size: payload.length, sha256: expected })
  assert.equal(anchorDownloads, 0)

  // A chunk that stays damaged, also when fetched fresh, discards the new data. The picked
  // file keeps its previous content.
  const chunk3 = /\/chunks\/3(?:\/fresh)?$/
  await guest.route(chunk3, async (route) => {
    const upstream = await route.fetch()
    const bytes = await upstream.body()
    bytes[bytes.length - 1] ^= 1
    await route.fulfill({ response: upstream, body: bytes })
  })
  await button.click()
  await guest.getByRole('alert').filter({ hasText: 'authentication failed' }).waitFor()
  await guest.unroute(chunk3)
  assert.deepEqual(await picked(), { size: payload.length, sha256: expected })
  assert.equal(anchorDownloads, 0)

  // A browser that refuses the dialog, such as with file editing blocked, saves to its downloads.
  await guest.evaluate(() => { window.refusePicker = true })
  const fallback = guest.waitForEvent('download', { timeout: 120000 })
  await button.click()
  const saved = await readFile(await (await fallback).path())
  assert.equal(createHash('sha256').update(saved).digest('hex'), expected)
  assert.equal(await guest.getByRole('alert').count(), 0)
  assert.deepEqual(faults, [])
  console.log('PASS: save picker download written in place, verified, kept on cancel and on a rejected chunk, and saved to downloads when the dialog is refused.')
} finally {
  await browser.close()
}
