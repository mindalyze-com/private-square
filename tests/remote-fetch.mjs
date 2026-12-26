// /remote-fetch between two browsers and a controlled HTTPS origin: consent before any
// request, one GET per transfer, privacy from other members, every connection mode, damaged
// and incomplete records, cancellation and cleanup after leaving, signing out, reloading or
// losing the connection, blocked destinations, the save dialog and the confirmation on a phone.
// PS_TEST_URL: relay origin. PS_SITE_KEY: site key. PS_FETCH_TLS: directory with cert.pem and
// key.pem for the origin. PS_FETCH_HOST: the origin's name as the relay reaches it.
// PS_TEST_CONTAINER: the relay container, whose log must not contain a URL token.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createCipheriv, createHash, randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:https'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { joinRoom as submitJoin, startRoom, openPanel, roomCredentials, useConnection, withoutSavePicker } from './room-ui.mjs'
import { signIn } from './site-access.mjs'
import { saveScreenshot } from './webp.mjs'

const origin = new URL(process.env.PS_TEST_URL)
const tls = process.env.PS_FETCH_TLS
const fetchHost = process.env.PS_FETCH_HOST || 'host.docker.internal'
const SHEET = 'Download through the server?'
const MiB = 2 ** 20
const secret = 'SECRET-' + randomBytes(9).toString('hex')

// The origin: deterministic files, a slow file, an endless one, redirects and broken answers.
const hits = []
const open = new Set()
let release = () => {}
const content = (size, seed = 7) => {
  const bytes = Buffer.alloc(size)
  for (let i = 0; i < size; i++) bytes[i] = (i * 31 + seed + (i >> 9)) & 255
  return bytes
}
const server = createServer({
  cert: await readFile(join(tls, 'cert.pem')), key: await readFile(join(tls, 'key.pem')),
}, (req, res) => {
  const url = new URL(req.url, 'https://origin')
  hits.push({ method: req.method, path: url.pathname, headers: req.headers })
  open.add(res)
  res.on('close', () => open.delete(res))
  const [, route, arg] = url.pathname.split('/')
  if (route === 'file') {
    const body = content(Number(arg))
    res.writeHead(200, { 'Content-Length': body.length, 'Content-Type': 'application/octet-stream' })
    res.end(body)
  } else if (route === 'chunked') {
    const body = content(Number(arg), 3)
    res.writeHead(200, { 'Content-Disposition': 'attachment; filename="unknown-length.bin"' })
    let at = 0
    const pump = () => {
      while (at < body.length) {
        const part = body.subarray(at, at += 64 * 1024)
        if (!res.write(part)) return res.once('drain', pump)
      }
      res.end()
    }
    pump()
  } else if (route === 'slow') {
    const body = content(Number(arg), 5)
    res.writeHead(200, { 'Content-Length': body.length })
    res.write(body.subarray(0, 300 * 1024))
    release = () => res.end(body.subarray(300 * 1024))
  } else if (route === 'hang') {
    res.writeHead(200)
    const timer = setInterval(() => res.write('x'), 200)
    res.on('close', () => clearInterval(timer))
  } else if (route === 'redirect-blocked') {
    res.writeHead(302, { Location: 'https://127.0.0.1:' + server.address().port + '/file/10' })
    res.end()
  } else if (route === 'short') {
    res.writeHead(200, { 'Content-Length': 100 })
    res.write(Buffer.alloc(50))
    setTimeout(() => res.destroy(), 100)
  } else if (route === 'huge') {
    res.writeHead(200, { 'Content-Length': '1000000000000' })
    res.flushHeaders()
    setTimeout(() => res.destroy(), 100)
  } else {
    res.writeHead(404)
    res.end('missing')
  }
})
await new Promise((resolve) => server.listen(0, '0.0.0.0', resolve))
const port = server.address().port
const at = (path) => 'https://' + fetchHost + ':' + port + path
const originHits = (path) => hits.filter((h) => h.path === path).length

const browser = await chromium.launch({
  executablePath: process.env.CHROME_BIN,
  channel: process.env.CHROME_BIN ? undefined : 'chrome',
})
const faults = []
const pages = []

async function participant(mode, { picker = false, phone = false } = {}) {
  const ctx = await browser.newContext({
    ignoreHTTPSErrors: true, acceptDownloads: true,
    ...(phone ? { viewport: { width: 375, height: 740 }, isMobile: true, hasTouch: true } : {}),
  })
  if (!picker) await withoutSavePicker(ctx)
  if (mode) await useConnection(ctx, mode)
  const page = await ctx.newPage()
  page.on('pageerror', (e) => faults.push(e.message))
  pages.push(page)
  page.requests = []
  page.frames = []
  page.on('request', (r) => page.requests.push(r))
  page.on('websocket', (ws) => ws.on('framesent', (f) => page.frames.push(Buffer.from(f.payload))))
  await page.goto(origin.href)
  await signIn(page)
  return page
}

async function createRoom(page) {
  await startRoom(page)
  const { id, secret: key } = await roomCredentials(page)
  return { id, key }
}

async function joinRoom(page, room) {
  const joined = page.waitForResponse((r) => r.url().endsWith('/join') && r.ok())
  await submitJoin(page, room.id, room.key)
  await page.locator('.room-title h1').waitFor()
  return (await joined).json()
}

const textbox = (page) => page.getByRole('textbox', { name: 'Message', exact: true })
async function type(page, text) {
  await textbox(page).fill(text)
  await page.getByRole('button', { name: 'Send', exact: true }).click()
}
const sheet = (page) => page.getByRole('dialog', { name: SHEET, exact: true })

/** Types the command and confirms it. Resolves with the saved download. */
async function fetchFile(page, url) {
  await type(page, '/remote-fetch ' + url)
  await sheet(page).waitFor()
  const download = page.waitForEvent('download', { timeout: 60000 })
  await sheet(page).getByRole('button', { name: 'Fetch file', exact: true }).click()
  await sheet(page).waitFor({ state: 'hidden' })
  return download
}
const saved = async (download) => readFile(await download.path())
const alert = (page, text) => page.getByRole('alert').filter({ hasText: text }).waitFor({ timeout: 60000 })
const remoteRequests = (page) => page.requests.filter((r) => r.url().includes('/remote-fetch/'))
/** The start command of a Raw page: its route and the transfer key it carried. */
function lastStart(page) {
  const start = remoteRequests(page).filter((r) => r.method() === 'PUT').at(-1)
  const [key, url] = start.postDataBuffer().toString().split('\n')
  return { url: start.url(), key: Buffer.from(key, 'base64'), address: url }
}
async function until(check, seconds, label) {
  const deadline = Date.now() + seconds * 1000
  while (!check()) {
    if (Date.now() > deadline) throw Error('Timed out: ' + label)
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}

try {
  // Every connection mode: empty, multi-record and unknown-length files, a slow origin and
  // chat during the transfer.
  for (const mode of ['raw', 'png', 'websocket']) {
    const host = await participant(mode), observer = await participant('raw')
    const room = await createRoom(host)
    const joined = await joinRoom(observer, room)
    assert.equal(joined.remoteFetch, true)
    await host.getByText('2 people', { exact: true }).waitFor()
    const empty = await fetchFile(host, at('/file/0'))
    assert.equal((await saved(empty)).length, 0)
    const sized = await fetchFile(host, at('/file/' + (2.5 * MiB + 3)))
    assert.equal(sized.suggestedFilename(), String(2.5 * MiB + 3))
    assert.deepEqual(await saved(sized), content(2.5 * MiB + 3))
    const unknown = await fetchFile(host, at('/chunked/' + (3 * MiB + 5)))
    assert.equal(unknown.suggestedFilename(), 'unknown-length.bin')
    assert.deepEqual(await saved(unknown), content(3 * MiB + 5, 3))
    const slow = fetchFile(host, at('/slow/' + 2 * MiB))
    // The first record arrives while the origin holds back the rest, and chat keeps working.
    await host.getByText(/^300 KiB of 2 MiB$/).waitFor({ timeout: 20000 })
    await type(host, 'Chat during a remote download ' + mode)
    await observer.getByText('Chat during a remote download ' + mode, { exact: true }).waitFor()
    await type(observer, 'Reply during a remote download ' + mode)
    await host.getByText('Reply during a remote download ' + mode, { exact: true }).waitFor()
    release()
    assert.deepEqual(await saved(await slow), content(2 * MiB, 5))
    await host.getByText(/downloaded through the server\. SHA-256 verified\.$/).waitFor()
    // The observer saw none of it.
    const seen = await observer.locator('body').innerText()
    assert.ok(!seen.includes(fetchHost) && !seen.includes('remote-fetch') && !seen.includes('unknown-length'))
    assert.equal(await observer.locator('.fetch-progress').count(), 0)
    if (mode === 'websocket') assert.ok(host.frames.some((f) => f.includes('\nPUT\nremote-fetch/')))
    else if (mode === 'png') assert.ok(host.requests.every((r) => !r.url().includes('remote-fetch')))
    await host.context().close()
    await observer.context().close()
  }

  // Raw HTTP: consent, privacy, integrity and cleanup.
  const host = await participant('raw'), observer = await participant('raw')
  const room = await createRoom(host)
  const watcher = await joinRoom(observer, room)
  await host.getByText('2 people', { exact: true }).waitFor()

  // Typing / suggests the command; Tab, Enter or a click completes it, followed by a usage line.
  assert.equal(await textbox(host).getAttribute('placeholder'), 'Message, or / for commands')
  const option = host.getByRole('button', { name: /^\/remote-fetch https:\/\/… Download a file/ })
  await textbox(host).fill('/')
  await option.waitFor()
  await textbox(host).press('Tab')
  assert.equal(await textbox(host).inputValue(), '/remote-fetch ')
  await host.locator('.command-usage').filter({ hasText: 'confirm before the server downloads it' }).waitFor()
  assert.equal(await option.count(), 0)
  await textbox(host).fill('/REM')
  await textbox(host).press('Enter')
  assert.equal(await textbox(host).inputValue(), '/remote-fetch ')
  await textbox(host).fill('/re')
  await option.click()
  assert.equal(await textbox(host).inputValue(), '/remote-fetch ')
  assert.equal(await host.evaluate(() => document.activeElement?.getAttribute('aria-label')), 'Message')
  await textbox(host).fill('/remx')
  await host.waitForTimeout(200)
  assert.equal(await host.locator('.command-hint').count(), 0)
  await textbox(host).fill('')
  assert.equal(await host.locator('.message').count(), 0)

  // Nothing happens before consent; dismissing keeps the draft.
  const before = hits.length
  const draft = '/remote-fetch ' + at('/file/1000?token=' + secret + '#fragment')
  await textbox(host).fill(draft)
  await host.getByRole('button', { name: 'Send', exact: true }).click()
  await sheet(host).waitFor()
  assert.equal(await sheet(host).locator('code').innerText(), at('/file/1000?token=' + secret))
  assert.ok((await sheet(host).innerText()).includes(fetchHost))
  assert.equal(await sheet(host).locator('a, img, iframe').count(), 0)
  await host.keyboard.press('Escape')
  await sheet(host).waitFor({ state: 'hidden' })
  assert.equal(await textbox(host).inputValue(), draft)
  await host.getByRole('button', { name: 'Send', exact: true }).click()
  await sheet(host).getByRole('button', { name: 'Cancel', exact: true }).click()
  await sheet(host).waitFor({ state: 'hidden' })
  assert.equal(await textbox(host).inputValue(), draft)
  await host.waitForTimeout(500)
  assert.equal(hits.length, before)
  assert.equal(remoteRequests(host).length, 0)
  assert.equal(await host.locator('.message').count(), 0)
  // A mistyped command is reserved too, and a message that only mentions it is plain text.
  await type(host, '/remote-fetch http://' + fetchHost + '/x')
  await alert(host, 'Only https:// addresses can be fetched.')
  await type(host, '/remote-fetch')
  await alert(host, 'Enter one https:// address')
  assert.equal(await host.locator('.message').count(), 0)
  const mention = 'Try ​/remote-fetch ' + at('/file/10')
  await type(observer, mention)
  await host.getByText(mention, { exact: true }).waitFor()
  assert.equal(await sheet(host).count(), 0)
  assert.equal(hits.length, before)

  // A double click starts one transfer and the website sees one GET.
  await textbox(host).fill(draft)
  await host.getByRole('button', { name: 'Send', exact: true }).click()
  const once = host.waitForEvent('download')
  await sheet(host).getByRole('button', { name: 'Fetch file', exact: true }).dblclick()
  assert.deepEqual(await saved(await once), content(1000))
  assert.equal(originHits('/file/1000'), 1)
  assert.equal(remoteRequests(host).filter((r) => r.method() === 'PUT').length, 1)
  assert.equal(await textbox(host).inputValue(), '')
  const first = lastStart(host)
  assert.equal(first.key.length, 32)
  assert.equal(first.address, at('/file/1000?token=' + secret))
  const outgoing = hits.at(-1).headers
  for (const name of ['cookie', 'authorization', 'referer', 'x-forwarded-for', 'forwarded', 'origin'])
    assert.equal(outgoing[name], undefined, name)
  for (const request of host.requests) {
    const url = new URL(request.url())
    assert.ok(url.origin === origin.origin || url.protocol === 'blob:' || url.protocol === 'data:', request.url())
  }
  // The observer's membership cannot read or cancel the transfer, even with its ID.
  const transfer = first.url.replace(/\/api\/rooms\/[^/]+\//, '/api/rooms/' + room.id + '/')
  const auth = { Authorization: 'Bearer ' + watcher.token }
  assert.equal((await observer.request.get(transfer + '/records/0', { headers: auth })).status(), 404)
  assert.equal((await observer.request.delete(transfer, { headers: auth })).status(), 404)

  // Damaged, reordered and incomplete records fail the download and save nothing.
  let downloads = 0
  host.on('download', () => downloads++)
  const records = '**/remote-fetch/*/records/*'
  async function failing(url, change, message) {
    await host.route(records, change)
    await type(host, '/remote-fetch ' + url)
    await sheet(host).getByRole('button', { name: 'Fetch file', exact: true }).click()
    await alert(host, message)
    await host.unroute(records)
    await host.getByRole('textbox', { name: 'Message', exact: true }).fill('')
  }
  const index = (route) => Number(route.request().url().split('/').at(-1))
  await failing(at('/file/' + 3 * MiB), async (route) => {
    const response = await route.fetch(), body = await response.body()
    if (index(route) === 1) body[40] ^= 1
    await route.fulfill({ response, body })
  }, 'authentication failed')
  let held = null
  await failing(at('/file/' + 3 * MiB), async (route) => {
    // Answer record 1 with record 2: the index is authenticated.
    if (index(route) === 1) {
      held = await (await route.fetch()).body()
      const next = await host.request.get(route.request().url().replace(/1$/, '2'), { headers: route.request().headers() })
      return route.fulfill({ status: 200, body: await next.body(), headers: { 'content-type': 'application/octet-stream' } })
    }
    await route.continue()
  }, 'authentication failed')
  assert.ok(held)
  await failing(at('/file/' + 2 * MiB), async (route) => {
    // The end record never arrives: a closed answer is not success.
    if (index(route) === 2) return route.fulfill({ status: 404, body: 'gone' })
    await route.continue()
  }, 'gone')
  await failing(at('/file/' + 2 * MiB), async (route) => {
    // An end record sealed with the right key but a wrong checksum.
    if (index(route) !== 2) return route.continue()
    const { key } = lastStart(host)
    const plain = Buffer.alloc(44)
    plain.writeBigUInt64BE(BigInt(2 * MiB), 0)
    plain.writeUInt32BE(2, 8)
    randomBytes(32).copy(plain, 12)
    const iv = randomBytes(12), aad = Buffer.alloc(35)
    aad.write('private-square remote-fetch end')
    aad.writeUInt32BE(2, 31)
    const cipher = createCipheriv('aes-256-gcm', key, iv).setAAD(aad)
    const sealed = Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()])
    await route.fulfill({ status: 200, body: Buffer.concat([Buffer.from([1]), iv, sealed]) })
  }, 'checksum mismatch')
  await failing(at('/short'), (route) => route.continue(), 'ended the download early')
  await failing(at('/huge'), (route) => route.continue(), 'larger than this server allows')
  assert.equal(downloads, 0)
  // A lost answer is asked for again; the relay repeats the same record.
  let lost = false
  await host.route(records, async (route) => {
    if (lost || index(route) !== 1) return route.continue()
    lost = true
    await route.fetch()
    await route.abort()
  })
  assert.deepEqual(await saved(await fetchFile(host, at('/file/' + (2 * MiB + 9)))), content(2 * MiB + 9))
  assert.ok(lost)
  await host.unroute(records)
  // A download that the relay ended for a slow website is not asked for again.
  let ended = 0
  await failing(at('/file/' + MiB), (route) => {
    ended++
    return route.fulfill({ status: 504, contentType: 'text/plain', body: 'The website stopped sending data.' })
  }, 'stopped sending data')
  assert.equal(ended, 1)
  // Only the file of the lost answer above was saved.
  assert.equal(downloads, 1)
  // A read that the relay answers without a record is asked again, but not at once.
  const waiting = []
  await host.route(records, (route) => {
    if (waiting.length >= 3) return route.continue()
    waiting.push(Date.now())
    return route.fulfill({ status: 204 })
  })
  assert.deepEqual(await saved(await fetchFile(host, at('/file/' + (MiB + 3)))), content(MiB + 3))
  assert.ok(waiting.length === 3 && waiting[2] - waiting[0] >= 1800, 'Reads without a record: ' + waiting)
  await host.unroute(records)

  // Blocked destinations get no connection, also after a redirect.
  const blocked = hits.length
  await type(host, '/remote-fetch https://127.0.0.1:' + port + '/file/10')
  await sheet(host).getByRole('button', { name: 'Fetch file', exact: true }).click()
  await alert(host, 'This address is not allowed.')
  await type(host, '/remote-fetch ' + at('/redirect-blocked'))
  await sheet(host).getByRole('button', { name: 'Fetch file', exact: true }).click()
  await alert(host, 'not allowed')
  assert.equal(hits.length, blocked + 1)

  // Cancel stops the website request; a new attempt asks again with a new key.
  async function hang(page) {
    await type(page, '/remote-fetch ' + at('/hang?token=' + secret))
    await sheet(page).getByRole('button', { name: 'Fetch file', exact: true }).click()
    await page.locator('.fetch-progress').getByText(/received$/).waitFor()
    await until(() => open.size === 1, 10, 'endless download open')
  }
  await hang(host)
  assert.equal(await observer.locator('.fetch-progress').count(), 0)
  await host.getByRole('button', { name: 'Cancel download', exact: true }).click()
  await until(() => open.size === 0, 10, 'canceled download closed')
  assert.equal(await host.getByRole('alert').count(), 0)
  await hang(host)
  assert.ok(!lastStart(host).key.equals(first.key))
  await host.getByRole('button', { name: 'Cancel download', exact: true }).click()
  await until(() => open.size === 0, 10, 'second download closed')

  // Leaving the room or signing out ends the transfer within the cleanup interval.
  await hang(observer)
  await openPanel(observer, 'Room settings')
  await observer.getByRole('button', { name: 'Leave room' }).click()
  await until(() => open.size === 0, 15, 'download closed after leaving')
  await observer.locator('#secret').fill(room.key)
  await observer.locator('button[type=submit]').click()
  await observer.locator('.room-title h1').waitFor()
  await hang(observer)
  await openPanel(observer, 'Room settings')
  await observer.getByRole('button', { name: 'Sign out of site' }).click()
  await observer.getByLabel('Site key', { exact: true }).waitFor()
  await until(() => open.size === 0, 15, 'download closed after signing out')
  // Reloading the tab ends its membership, and with it the transfer.
  await hang(host)
  await host.reload()
  await until(() => open.size === 0, 15, 'download closed after a reload')
  await submitJoin(host, room.id, room.key)
  await host.getByRole('button', { name: 'Open it again', exact: true }).click()
  await host.getByRole('heading', { name: 'Room opened again', exact: true }).waitFor()
  // A lost connection leaves the transfer idle until the relay drops it.
  await hang(host)
  await host.context().setOffline(true)
  await until(() => open.size === 0, 80, 'download closed after the connection was lost')
  await host.context().setOffline(false)
  await host.getByText('Connected', { exact: true }).waitFor({ timeout: 60000 })
  // The slots are free again.
  assert.deepEqual(await saved(await fetchFile(host, at('/file/77'))), content(77))
  await host.context().close()
  await observer.context().close()

  // The save dialog opens from the confirmation; canceling it starts nothing, and a refused
  // dialog falls back to the browser's downloads.
  const picking = await participant('raw', { picker: true })
  await picking.evaluate(() => {
    window.showSaveFilePicker = async ({ suggestedName }) => {
      if (window.cancelPicker) throw new DOMException('The user aborted a request.', 'AbortError')
      if (window.refusePicker) throw new DOMException('The request is not allowed by the user agent or the platform in the current context.', 'NotAllowedError')
      window.pickedName = suggestedName
      const root = await navigator.storage.getDirectory()
      return root.getFileHandle('picked-' + suggestedName, { create: true })
    }
    window.cancelPicker = true
  })
  await createRoom(picking)
  const quiet = hits.length
  const pickDraft = '/remote-fetch ' + at('/file/' + (9 * MiB + 1))
  await type(picking, pickDraft)
  await sheet(picking).getByRole('button', { name: 'Fetch file', exact: true }).click()
  await sheet(picking).waitFor({ state: 'hidden' })
  await picking.waitForTimeout(300)
  assert.equal(hits.length, quiet)
  assert.equal(remoteRequests(picking).length, 0)
  assert.equal(await textbox(picking).inputValue(), pickDraft)
  // A browser that refuses the dialog, such as with file editing blocked, saves the usual way.
  await picking.evaluate(() => { window.cancelPicker = false; window.refusePicker = true })
  await picking.getByRole('button', { name: 'Send', exact: true }).click()
  const fallback = picking.waitForEvent('download', { timeout: 60000 })
  await sheet(picking).getByRole('button', { name: 'Fetch file', exact: true }).click()
  assert.deepEqual(await saved(await fallback), content(9 * MiB + 1))
  assert.equal(await picking.getByRole('alert').count(), 0)
  await picking.evaluate(() => { window.refusePicker = false })
  await type(picking, pickDraft)
  await sheet(picking).getByRole('button', { name: 'Fetch file', exact: true }).click()
  await picking.getByText(/downloaded through the server\. SHA-256 verified\.$/).waitFor({ timeout: 60000 })
  assert.equal(await picking.evaluate(() => window.pickedName), String(9 * MiB + 1))
  const digest = await picking.evaluate(async (file) => {
    const root = await navigator.storage.getDirectory()
    const bytes = await (await (await root.getFileHandle(file)).getFile()).arrayBuffer()
    return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), (b) => b.toString(16).padStart(2, '0')).join('')
  }, 'picked-' + (9 * MiB + 1))
  assert.equal(digest, createHash('sha256').update(content(9 * MiB + 1)).digest('hex'))
  await picking.context().close()

  // The confirmation fits a phone: no sideways scrolling, a wrapped address, usable buttons.
  const phone = await participant('raw', { phone: true })
  await createRoom(phone)
  // The suggestion fits a phone too, and a tap completes it.
  await phone.getByRole('textbox', { name: 'Message', exact: true }).fill('/')
  const suggestion = phone.locator('.command-option')
  await suggestion.waitFor()
  const fits = await suggestion.evaluate((b) => {
    const r = b.getBoundingClientRect()
    return r.left >= 0 && r.right <= innerWidth && r.height >= 32 && document.documentElement.scrollWidth <= innerWidth
  })
  assert.ok(fits)
  assert.equal(await phone.locator('.command-keys').isVisible(), false)
  if (process.env.PS_SCREENSHOTS) await saveScreenshot(phone, process.env.PS_SCREENSHOTS + '/remote-fetch-hint.webp')
  await suggestion.tap()
  assert.equal(await phone.getByRole('textbox', { name: 'Message', exact: true }).inputValue(), '/remote-fetch ')
  const long = at('/file/10?token=' + 'a'.repeat(300))
  await phone.getByRole('textbox', { name: 'Message', exact: true }).fill('/remote-fetch ' + long)
  await phone.getByRole('button', { name: 'Send', exact: true }).tap()
  await sheet(phone).waitFor()
  const layout = await phone.evaluate(() => {
    const dialog = document.querySelector('dialog.sheet'), code = dialog.querySelector('code')
    const buttons = [...dialog.querySelectorAll('.fetch-actions button')].map((b) => b.getBoundingClientRect())
    return {
      sideways: document.documentElement.scrollWidth > document.documentElement.clientWidth ||
        dialog.scrollWidth > dialog.clientWidth,
      wrapped: code.scrollWidth <= code.clientWidth,
      buttons: buttons.map((b) => ({ height: b.height, inside: b.left >= 0 && b.right <= innerWidth })),
    }
  })
  assert.equal(layout.sideways, false)
  assert.ok(layout.wrapped)
  assert.equal(layout.buttons.length, 2)
  for (const b of layout.buttons) assert.ok(b.height >= 32 && b.inside, JSON.stringify(b))
  if (process.env.PS_SCREENSHOTS) await saveScreenshot(phone, process.env.PS_SCREENSHOTS + '/remote-fetch-phone.webp')
  await sheet(phone).getByRole('button', { name: 'Cancel', exact: true }).tap()
  await sheet(phone).waitFor({ state: 'hidden' })
  await phone.context().close()

  // URLs and their tokens stay out of the relay's log.
  if (process.env.PS_TEST_CONTAINER) {
    const log = execFileSync('docker', ['logs', process.env.PS_TEST_CONTAINER], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    assert.ok(!log.includes(secret) && !log.includes(fetchHost), 'relay log mentions a fetched address')
  }
  // Six endless downloads, one website request each.
  assert.equal(originHits('/hang'), 6)
  assert.deepEqual(faults, [])
  console.log('PASS: remote fetch consent, one request, privacy, Raw/PNG/WebSocket transfers, integrity failures, cancel and cleanup, blocked destinations, save dialog and phone layout.')
} catch (error) {
  // Say what the pages showed, which a timeout alone does not.
  for (const page of pages.filter((p) => !p.isClosed())) {
    const shown = await page.getByRole('alert').allInnerTexts().catch(() => [])
    console.error('Page alerts:', shown, 'remote requests:', remoteRequests(page).map((r) => r.method() + ' ' + new URL(r.url()).pathname.replace(/^.*\/remote-fetch/, 'remote-fetch')))
  }
  throw error
} finally {
  await browser.close()
  server.close()
  server.closeAllConnections()
}
