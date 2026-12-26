// Run against a disposable private-square relay with a test TLS certificate.
import assert from 'node:assert/strict'
import { chooseRoomCredentials, joinRoom, closePanel, openPanel, roomCredentials, roomId, useConnection, submitRoom as submit } from './room-ui.mjs'
import { signIn, checkSecretToggle, checkSiteAccess } from './site-access.mjs'
import { createServer } from 'node:http'
import { connect } from 'node:net'
import { readFile } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { chromium } from 'playwright-core'
import { saveScreenshot } from './webp.mjs'

const origin = new URL(process.env.PS_TEST_URL || 'https://127.0.0.1:8787')
const siteTitle = 'Private Square | Encrypted chat and file sharing'
assert.equal(origin.protocol, 'https:')
assert.equal(origin.hostname, '127.0.0.1')
const proxy = createServer((req, res) => res.writeHead(403).end())
let tunnels = 0
proxy.on('connect', (req, client, head) => {
  if (req.url !== origin.host) {
    client.destroy()
    return
  }
  const upstream = connect(Number(origin.port), '127.0.0.1', () => {
    tunnels++
    client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
    if (head.length) upstream.write(head)
    client.pipe(upstream).pipe(client)
  })
  client.on('error', () => upstream.destroy())
  upstream.on('error', () => client.destroy())
  client.on('close', () => upstream.destroy())
  upstream.on('close', () => client.destroy())
})
await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve))
const browsers = []
let tabs = 0
const traffic = [],
  faults = []
try {
  const launch = () =>
    chromium.launch({
      executablePath: process.env.CHROME_BIN,
      channel: process.env.CHROME_BIN ? undefined : 'chrome',
      args: ['--proxy-bypass-list=<-loopback>'],
      proxy: { server: 'http://127.0.0.1:' + proxy.address().port },
    })
  for (let i = 0; i < 3; i++) browsers.push(await launch())
  async function tab(mobile = false, admitted = true, connection = 'raw') {
    const context = await browsers[tabs++ % browsers.length].newContext({
      ignoreHTTPSErrors: true,
      permissions: ['clipboard-read', 'clipboard-write'],
      isMobile: mobile, hasTouch: mobile,
      viewport: mobile ? { width: 390, height: 844 } : { width: 1200, height: 860 },
    })
    // Raw HTTP, so every relay request passes the request log and the privacy checks below.
    // The WebSocket channel has its own checks in room-transport.mjs.
    if (connection) await useConnection(context, connection)
    const p = await context.newPage()
    p.on('pageerror', (e) => faults.push(e.message))
    p.on('request', (r) => {
      if (r.url().includes('/api/'))
        traffic.push([r.url(), JSON.stringify(r.headers()), r.postDataBuffer() || Buffer.alloc(0)])
    })
    await p.goto(origin.href)
    if (admitted) await signIn(p)
    return p
  }
  const live = (p) => p.locator('.room-title h1').waitFor()
  const text = async (p, value) => {
    await p.getByRole('textbox', { name: 'Message', exact: true }).fill(value)
    await p.getByRole('button', { name: 'Send', exact: true }).click()
  }
  async function roomAccess(p, secret, id) {
    if (id) return joinRoom(p, id, secret)
    await chooseRoomCredentials(p)
    await p.locator('#secret').fill(secret)
    await submit(p)
  }
  const creator = await tab(false, false)
  await creator.getByText('private-square', { exact: true }).waitFor()
  assert.equal(await creator.title(), siteTitle)
  // Previews read the HTML and fetch the image before signing in or running the app.
  const share = await creator.request.get(new URL('/?preview-test=1#room=example&secret=example', origin).href)
  assert.ok(share.ok())
  assert.equal(share.headers()['x-robots-tag'], 'noindex')
  assert.equal(await creator.locator('link[rel="canonical"]').getAttribute('href'), origin.href)
  assert.equal(await creator.locator('meta[name="twitter:card"]').getAttribute('content'), 'summary_large_image')
  assert.equal(await creator.locator('html').getAttribute('itemtype'), 'https://schema.org/WebApplication')
  assert.equal(await creator.locator('meta[itemprop="applicationCategory"]').getAttribute('content'), 'CommunicationApplication')
  const preview = await creator.evaluate((html) => {
    const page = new DOMParser().parseFromString(html, 'text/html')
    return Object.fromEntries(Array.from(page.querySelectorAll('head meta[property]'), (tag) => [tag.getAttribute('property'), tag.content]))
  }, await share.text())
  assert.equal(preview['og:title'], 'Private Square')
  assert.match(preview['og:description'], /encrypted chat and file sharing/)
  assert.equal(preview['og:url'], origin.href)
  const imageUrl = new URL(preview['og:image'])
  assert.equal(imageUrl.origin, origin.origin)
  assert.match(imageUrl.pathname, /^\/assets\/share-preview-[\w-]+\.jpg$/)
  const image = await creator.request.get(imageUrl.href)
  assert.ok(image.ok())
  assert.equal(image.headers()['content-type'], 'image/jpeg')
  assert.ok((await image.body()).length < 600_000)
  const robots = await creator.request.get(new URL('/robots.txt', origin).href)
  assert.ok(robots.ok())
  assert.match(robots.headers()['content-type'], /^text\/plain\b/)
  assert.match(await robots.text(), /Disallow: \/api\/\s+Allow: \/api\/access\/session\$/)
  console.log('PASS: site and invite previews use the home URL. The site key keeps the page out of search.')
  // These pages only sign in; they keep local storage empty for the site access checks.
  await checkSiteAccess(creator, () => tab(false, false, null), origin)
  await creator.getByText('private-square', { exact: true }).waitFor()
  if (process.env.PS_SCREENSHOTS)
    await saveScreenshot(creator, process.env.PS_SCREENSHOTS + '/lobby.webp')
  await chooseRoomCredentials(creator)
  const shownId = await creator.locator('#room').inputValue()
  assert.match(shownId, /^[1-9A-HJ-NP-Za-km-z]{16,22}$/)
  const secretField = creator.locator('#secret')
  assert.equal(await secretField.evaluate(field => field.tagName), 'INPUT')
  assert.match(await secretField.inputValue(), /^[a-z]+(-[a-z]+){6}$/)
  await checkSecretToggle(creator, secretField, 'Show secret')
  assert.equal((await creator.locator('button[type=submit]').textContent()).trim(), 'Start room')
  await submit(creator)
  await live(creator)
  // A room just started opens its invite by itself.
  await creator.getByRole('dialog', { name: 'Invite someone', exact: true }).waitFor()
  await closePanel(creator)
  const reloadDraft = creator.getByRole('textbox', { name: 'Message', exact: true })
  await reloadDraft.fill('A draft to keep')
  const reloadDialog = creator.waitForEvent('dialog', { timeout: 5000 })
  await creator.evaluate(() => { setTimeout(() => location.reload(), 0) })
  const confirmation = await reloadDialog
  assert.equal(confirmation.type(), 'beforeunload')
  await confirmation.dismiss()
  assert.equal(await reloadDraft.inputValue(), 'A draft to keep')
  await reloadDraft.clear()
  console.log('PASS: canceling a reload keeps the room and its draft even without pending sends or downloads.')
  const id = await roomId(creator)
  assert.equal(id, shownId)
  const people = await openPanel(creator, 'People')
  await people.getByRole('button', { name: 'Invite someone', exact: true }).click()
  const invitePanel = creator.getByRole('dialog', { name: 'Invite someone', exact: true })
  await invitePanel.waitFor()
  assert.equal(await invitePanel.getByLabel('Reusable link').isChecked(), true)
  await invitePanel.getByLabel('Reusable link').uncheck()
  const includeSitePass = invitePanel.getByLabel('Include site pass')
  const includeSecret = invitePanel.getByLabel('Include room secret')
  const copyRoomLink = invitePanel.getByRole('button', { name: 'Copy room link' })
  const inviteCopied = invitePanel.getByRole('status').filter({ hasText: 'Invite link copied' })
  assert.equal(await includeSitePass.isChecked(), true)
  assert.equal(await includeSecret.isChecked(), true)
  await includeSecret.uncheck()
  await invitePanel.getByRole('button', { name: 'Show secret' }).click()
  const key = await invitePanel.locator('#room-secret').innerText()
  await invitePanel.getByRole('button', { name: 'Show secret' }).click()
  assert.ok(!(await invitePanel.textContent()).includes(process.env.PS_SITE_KEY))
  await creator.evaluate(() => Object.defineProperty(navigator.clipboard, 'writeText', {
    configurable: true, value: async () => { throw new Error('Clipboard blocked') },
  }))
  await creator.getByRole('button', { name: 'Copy secret' }).click()
  await creator.getByRole('alert').filter({ hasText: 'Show the secret' }).waitFor()
  assert.equal(await creator.getByRole('button', { name: 'Show secret' }).getAttribute('aria-pressed'), 'false')
  await includeSecret.check()
  await copyRoomLink.click()
  await invitePanel.getByRole('alert').filter({ hasText: 'Show the link' }).waitFor()
  const shownLink = invitePanel.locator('.copy-value')
  const linkFields = async () => new URLSearchParams(new URL(await shownLink.innerText()).hash.slice(1))
  assert.equal((await linkFields()).get('invite'), '••••••••')
  assert.equal((await linkFields()).get('secret'), '••••••••')
  assert.ok(!(await invitePanel.textContent()).includes(key))
  const showKeys = invitePanel.getByRole('button', { name: 'Show keys in link' })
  await showKeys.click()
  await shownLink.filter({ hasText: key }).waitFor()
  assert.match((await linkFields()).get('invite'), /^[1-9A-HJ-NP-Za-km-z]{32,44}$/)
  await showKeys.click()
  assert.ok(!(await invitePanel.textContent()).includes(key))
  await includeSitePass.uncheck()
  await includeSecret.uncheck()
  assert.deepEqual([...await linkFields()], [['room', id]])
  await creator.evaluate(() => { delete navigator.clipboard.writeText })
  assert.match(id, /^[1-9A-HJ-NP-Za-km-z]{16,22}$/)
  assert.match(key, /^[a-z]+(-[a-z]+){6}$/)
  const sitePassRequests = () => traffic.filter(([url]) => url.endsWith('/api/access/pass')).length
  const beforeRoomOnly = sitePassRequests()
  await copyRoomLink.click()
  await inviteCopied.waitFor()
  const roomOnly = await creator.evaluate(() => navigator.clipboard.readText())
  assert.deepEqual([...new URLSearchParams(new URL(roomOnly).hash.slice(1))], [['room', id]])
  assert.equal(sitePassRequests(), beforeRoomOnly)
  await includeSitePass.check()
  await copyRoomLink.click()
  await inviteCopied.waitFor()
  const invite = await creator.evaluate(() => navigator.clipboard.readText())
  const inviteFields = new URLSearchParams(new URL(invite).hash.slice(1))
  assert.deepEqual([...inviteFields.keys()], ['room', 'invite'])
  assert.equal(inviteFields.get('room'), id)
  assert.notEqual(inviteFields.get('invite'), process.env.PS_SITE_KEY)
  // Adding the secret back restores the warning and makes a complete invite.
  await includeSecret.check()
  await invitePanel.getByRole('note').filter({ hasText: 'Anyone who gets this link can enter the room' }).waitFor()
  assert.equal(await invitePanel.locator('#room-secret').count(), 0)
  await copyRoomLink.click()
  await inviteCopied.waitFor()
  const fullInvite = await creator.evaluate(() => navigator.clipboard.readText())
  const fullFields = new URLSearchParams(new URL(fullInvite).hash.slice(1))
  assert.deepEqual([...fullFields.keys()], ['room', 'invite', 'secret'])
  assert.equal(fullFields.get('secret'), key)
  assert.notEqual(fullFields.get('invite'), inviteFields.get('invite'))
  await includeSecret.uncheck()
  await closePanel(creator)
  const peer = await tab(true, false)
  await peer.goto(roomOnly)
  await peer.getByLabel('Site key', { exact: true }).waitFor()
  // Saved access from the previous protocol must never be used for a v2 room.
  await peer.evaluate(async room => {
    const root = await crypto.subtle.importKey('raw', new Uint8Array(32), 'HKDF', false, ['deriveKey'])
    await new Promise((resolve, reject) => {
      const open = indexedDB.open('private-square-room-access', 1)
      open.onupgradeneeded = () => open.result.createObjectStore('rooms')
      open.onerror = () => reject(open.error)
      open.onsuccess = () => {
        const db = open.result
        const transaction = db.transaction('rooms', 'readwrite')
        transaction.objectStore('rooms').put({ root }, room)
        transaction.oncomplete = () => { db.close(); resolve() }
        transaction.onabort = () => reject(transaction.error)
      }
    })
  }, id)
  await peer.goto(invite + '&key=' + key + '&access=11111111111111111111111111111111')
  await peer.getByRole('heading', { name: 'Room access', exact: true }).waitFor()
  assert.equal(await peer.locator('#room').inputValue(), id)
  await peer.waitForFunction(() => !location.hash)
  assert.equal(new URL(peer.url()).hash, '')
  const forget = peer.getByRole('button', { name: 'Forget saved room access' })
  async function forgetAccess(action) {
    await forget.tap()
    const dialog = peer.getByRole('dialog', { name: 'Forget room access?' })
    await dialog.getByText(id, { exact: true }).waitFor()
    await dialog.getByText(/room secret/).waitFor()
    assert.ok(await dialog.getByRole('button', { name: 'Cancel' }).evaluate(button => button === document.activeElement))
    if (action === 'Escape') await peer.keyboard.press('Escape')
    else await dialog.getByRole('button', { name: action, exact: true }).tap()
    await dialog.waitFor({ state: 'hidden' })
    if (action !== 'Forget access') assert.ok(await forget.evaluate(button => button === document.activeElement))
  }
  const legacy = peer.getByText(/Encryption has changed/)
  await legacy.waitFor()
  await forgetAccess('Forget access')
  await legacy.waitFor({ state: 'hidden' })
  assert.equal(await peer.locator('#secret').inputValue(), '')
  await peer.locator('#secret').fill(key)
  await peer.getByLabel('Remember this room on this device').check()
  const guestJoin = peer.waitForResponse(r => r.url().endsWith('/join') && r.ok())
  await submit(peer)
  await live(peer)
  const guestSession = await (await guestJoin).json()
  assert.equal(guestSession.policy.remoteFetch, false)
  const denied = await peer.request.put(origin.origin + '/api/rooms/' + id + '/remote-fetch/1111111111111111', {
    headers: { Authorization: 'Bearer ' + guestSession.token },
  })
  assert.equal(denied.status(), 403)
  assert.equal(await peer.getByRole('button', { name: 'Leave room' }).count(), 0)
  const draft = peer.getByRole('textbox', { name: 'Message', exact: true })
  await draft.fill('Keep this draft')
  const details = await openPanel(peer, 'Room settings')
  await details.getByText('Room access', { exact: true }).click()
  assert.ok(!(await details.textContent()).includes(key))
  const showSecret = details.getByRole('button', { name: 'Show secret' })
  await showSecret.click()
  assert.equal(await showSecret.getAttribute('aria-pressed'), 'true')
  assert.equal(await details.locator('#room-secret').innerText(), key)
  await showSecret.press('Enter')
  assert.equal(await showSecret.getAttribute('aria-pressed'), 'false')
  assert.ok(!(await details.textContent()).includes(key))
  await showSecret.click()
  await peer.keyboard.press('Escape')
  await details.waitFor({ state: 'hidden' })
  assert.equal(await draft.inputValue(), 'Keep this draft')
  assert.equal(await peer.getByRole('button', { name: 'Room settings' }).evaluate(el => el === document.activeElement), true)
  await peer.setViewportSize({ width: 320, height: 390 })
  await live(peer)
  await peer.waitForFunction(() => {
    const log = document.querySelector('[role=log]').getBoundingClientRect()
    const composer = document.querySelector('textarea').getBoundingClientRect()
    return document.documentElement.scrollWidth === innerWidth && document.documentElement.scrollHeight === innerHeight &&
      log.height > innerHeight / 2 && composer.top >= log.bottom && composer.bottom <= innerHeight
  })
  await peer.setViewportSize({ width: 390, height: 844 })
  await openPanel(peer, 'Room settings')
  await peer.getByText('Room access', { exact: true }).click()
  assert.ok(!(await peer.getByRole('dialog').textContent()).includes(key))
  await forgetAccess('Escape')
  assert.ok(await peer.evaluate(async (room) => {
    const saved = await new Promise((resolve, reject) => {
      const open = indexedDB.open('private-square-room-access')
      open.onerror = () => reject(open.error)
      open.onsuccess = () => {
        const db = open.result
        const transaction = db.transaction('rooms')
        const get = transaction.objectStore('rooms').get(room)
        get.onsuccess = () => resolve(get.result)
        get.onerror = () => reject(get.error)
        transaction.oncomplete = () => db.close()
      }
    })
    return saved?.version === 2 && saved.device instanceof CryptoKey && !saved.device.extractable &&
      saved.sealed instanceof Uint8Array && saved.sealed.length === 72 &&
      // Local storage holds only the remembered connection mode, never room access.
      Number.isFinite(saved.lastUsed) && Object.keys(saved).sort().join(',') === 'device,lastUsed,sealed,version' &&
      Object.keys(localStorage).join(',') === 'private-square/connection'
  }, id))
  await peer.getByRole('button', { name: 'Leave room' }).click()
  await peer.getByText('Room access is saved on this device.').waitFor()
  await peer.goto('about:blank')
  await peer.goto(roomOnly)
  await peer.getByText('Room access is saved on this device.').waitFor()
  await forgetAccess('Cancel')
  await submit(peer)
  await live(peer)
  const savedInvite = await openPanel(peer, 'Invite someone')
  for (const name of ['Link', 'QR code']) {
    await savedInvite.getByRole('tab', { name }).click()
    assert.equal(await savedInvite.getByLabel('Include site pass').count(), 0)
    assert.equal(await savedInvite.getByLabel('Include room secret').count(), 0)
    await savedInvite.getByText(/cannot share the secret/).waitFor()
  }
  await closePanel(peer)
  await openPanel(peer, 'Room settings')
  await peer.getByText('Room access', { exact: true }).click()
  assert.equal(await peer.getByRole('button', { name: 'Show secret' }).count(), 0)
  const waiting = await peer.context().newPage()
  await waiting.goto(roomOnly)
  await waiting.getByText('Room access is saved on this device.').waitFor()
  const suspended = await peer.context().newPage()
  await suspended.addInitScript(() => { window.BroadcastChannel = undefined })
  await suspended.goto(roomOnly)
  await suspended.getByText('Room access is saved on this device.').waitFor()
  await forgetAccess('Forget access')
  await waiting.locator('#secret').waitFor()
  await submit(suspended)
  await suspended.getByRole('alert').filter({ hasText: 'Enter a room secret.' }).waitFor()
  await suspended.locator('#secret').waitFor()
  await suspended.close()
  await waiting.close()
  await forget.waitFor({ state: 'hidden' })
  await closePanel(peer)
  await creator.getByText('2 people', { exact: true }).waitFor()
  const before = 'Before joining — ' + randomBytes(8).toString('hex')
  await text(creator, before)
  await peer.getByText(before, { exact: true }).waitFor()
  // A lost acknowledgement retries the same encrypted envelope.
  const envelopes = []
  await creator.route('**/messages/*', async route => {
    envelopes.push([route.request().url(), route.request().postDataBuffer()])
    if (envelopes.length === 1) {
      assert.ok((await route.fetch()).ok())
      await route.abort()
    } else await route.continue()
  })
  await peer.evaluate(() => {
    const json = Response.prototype.json
    Response.prototype.json = async function () {
      const value = await json.call(this)
      if (value.events?.length) {
        value.events.push(...value.events)
        Response.prototype.json = json
      }
      return value
    }
  })
  const uncertain = 'Lost acknowledgement'
  await text(creator, uncertain)
  // The composer clears at once; the client still retries until the relay acknowledges.
  await creator.waitForFunction(() => document.querySelector('textarea').value === '')
  for (const deadline = Date.now() + 30000; envelopes.length < 2 && Date.now() < deadline;)
    await creator.waitForTimeout(50)
  assert.equal(envelopes.length, 2)
  assert.deepEqual(envelopes[0], envelopes[1])
  await peer.getByText(uncertain, { exact: true }).waitFor()
  assert.equal(await peer.getByText(uncertain, { exact: true }).count(), 1)
  await creator.unroute('**/messages/*')

  // A message the relay did not accept stays in the conversation and is retried manually.
  envelopes.length = 0
  await creator.route('**/messages/*', async route => {
    envelopes.push([route.request().url(), route.request().postDataBuffer()])
    if (envelopes.length <= 3) await route.fulfill({ status: 504, body: 'Delivery timed out.' })
    else await route.continue()
  })
  await text(creator, 'Manual retry')
  await creator.getByRole('alert').filter({ hasText: 'Delivery timed out' }).waitFor()
  await creator.getByText('Not sent', { exact: true }).waitFor()
  await creator.getByRole('button', { name: 'Retry', exact: true }).click()
  await peer.getByText('Manual retry', { exact: true }).waitFor()
  await creator.getByText('Not sent', { exact: true }).waitFor({ state: 'detached' })
  assert.equal(envelopes.length, 4)
  for (const envelope of envelopes) assert.deepEqual(envelope, envelopes[0])
  await creator.unroute('**/messages/*')

  // Messages are sent in order, one request at a time. Hold the first while the person acts.
  const gated = async () => {
    const requests = []
    let release
    const gate = new Promise(resolve => { release = resolve })
    await creator.route('**/messages/*', async route => {
      requests.push(route.request().url())
      if (requests.length === 1) {
        await gate
        await route.continue()
      } else await route.continue()
    })
    const first = async () => { while (!requests.length) await creator.waitForTimeout(20) }
    return { requests, release, first }
  }

  // Two submissions of the same text are two messages; only retries of one reuse its ID.
  const twin = 'Twin ' + randomBytes(4).toString('hex')
  const twins = await gated()
  await text(creator, twin)
  await twins.first()
  await text(creator, twin)
  await creator.getByText(twin, { exact: true }).nth(1).waitFor()
  twins.release()
  await peer.getByText(twin, { exact: true }).nth(1).waitFor()
  await creator.locator('article.pending').filter({ hasText: twin }).first().waitFor({ state: 'detached' })
  assert.equal(await peer.getByText(twin, { exact: true }).count(), 2)
  assert.equal(await creator.getByText(twin, { exact: true }).count(), 2)
  assert.equal(new Set(twins.requests).size, 2)
  await creator.unroute('**/messages/*')

  // A message the relay refuses stays in the conversation; a newer draft stays in the composer.
  const first = 'Refused first ' + randomBytes(4).toString('hex')
  const second = 'Unsent second ' + randomBytes(4).toString('hex')
  let refuse = true
  await creator.route('**/messages/*', async route => {
    if (!refuse) return route.continue()
    while (await creator.getByRole('textbox', { name: 'Message', exact: true }).inputValue() !== second)
      await new Promise(resolve => setTimeout(resolve, 20))
    await route.fulfill({ status: 400, body: 'Refused for the test.' })
  })
  await text(creator, first)
  await creator.getByRole('textbox', { name: 'Message', exact: true }).fill(second)
  const refused = creator.locator('article').filter({ hasText: first })
  await refused.getByText('Not sent', { exact: true }).waitFor()
  assert.equal(await creator.getByRole('textbox', { name: 'Message', exact: true }).inputValue(), second)
  refuse = false
  await refused.getByRole('button', { name: 'Retry', exact: true }).click()
  await peer.getByText(first, { exact: true }).waitFor()
  await refused.getByText('Not sent', { exact: true }).waitFor({ state: 'detached' })
  assert.equal(await peer.getByText(first, { exact: true }).count(), 1)
  assert.equal(await peer.getByText(second, { exact: true }).count(), 0)
  assert.equal(await creator.getByRole('textbox', { name: 'Message', exact: true }).inputValue(), second)
  await creator.getByRole('textbox', { name: 'Message', exact: true }).fill('')
  await creator.unroute('**/messages/*')
  const fileName = 'private-notes-' + randomBytes(6).toString('hex') + '.bin'
  const marker = 'A confidential test attachment'
  const payload = Buffer.concat([Buffer.from(marker), randomBytes(2 * 1024 * 1024 + 17)])
  await creator
    .locator('input[type=file]')
    .setInputFiles({ name: fileName, mimeType: 'application/octet-stream', buffer: payload })
  await creator.getByRole('button', { name: 'Send', exact: true }).click()
  await peer.getByText(fileName, { exact: true }).waitFor()
  // Keep the room connected while advancing the sender's attachment idle clock.
  await creator.clock.setFixedTime(Date.now() + 5 * 60 * 60 * 1000)
  const fileEvent = traffic.find(([url]) => url.endsWith('/offer'))[0]
  const reads = []
  let writes = 0
  await peer.route('**/chunks/*', async route => {
    const index = Number(route.request().url().split('/').at(-1))
    reads.push(index)
    if (index === 2 && reads.filter(i => i === 2).length <= 4)
      await route.fulfill({ status: 504, body: 'Retry read.' })
    else await route.continue()
  })
  await creator.route('**/chunks/2', async route => {
    // Keep this chunk pending beyond the old uploader's five-attempt budget.
    if (++writes <= 5) await route.fulfill({ status: 429, body: 'Retry write.' })
    else await route.continue()
  })
  const [download] = await Promise.all([
    peer.waitForEvent('download'),
    (async () => {
      await peer.waitForFunction(() => document.querySelector('progress')?.value > 0)
      await peer.getByText('Waiting for sender', { exact: true }).waitFor()
      assert.equal(await peer.getByText(/iB\/s$/).count(), 0)
      assert.equal(await peer.getByText(/(?:sec|min|hr) left$/).count(), 0)
    })(),
    peer.getByRole('button', { name: 'Download', exact: true }).click(),
  ])
  assert.equal(reads.filter(i => i === 0).length, 1)
  assert.equal(reads.filter(i => i === 1).length, 1)
  assert.ok(writes > 5)
  await creator.unroute('**/chunks/2')
  await peer.unroute('**/chunks/*')
  assert.equal(download.suggestedFilename(), fileName)
  assert.deepEqual(await readFile(await download.path()), payload)
  if (process.env.PS_SCREENSHOTS)
    await saveScreenshot(peer, process.env.PS_SCREENSHOTS + '/room-mobile.webp', { fullPage: true })

  const late = await tab()
  await roomAccess(late, '1'.repeat(32), id)
  await late.getByRole('alert').filter({ hasText: 'secret does not match' }).waitFor()
  const joined = late.waitForResponse((r) => r.url().endsWith('/join') && r.status() === 200)
  await late.locator('#secret').fill(key)
  await submit(late)
  const { token, remoteFetch } = await (await joined).json()
  const remoteDisabled = process.env.PS_REMOTE_FETCH === '0'
  assert.equal(remoteFetch, remoteDisabled ? undefined : true)
  await live(late)
  const lateMessage = late.getByRole('textbox', { name: 'Message', exact: true })
  await lateMessage.fill('/')
  if (remoteDisabled) {
    assert.equal(await late.locator('.command-hint').count(), 0)
    await text(late, '/remote-fetch https://example.com/file')
    await late.getByRole('alert').filter({ hasText: 'Remote fetch is not available' }).waitFor()
    const disabledFetch = await late.request.put(origin.origin + '/api/rooms/' + id + '/remote-fetch/1111111111111111', {
      headers: { Authorization: 'Bearer ' + token },
    })
    assert.equal(disabledFetch.status(), 403)
  } else {
    await late.locator('.command-hint').waitFor()
  }
  await lateMessage.fill('')
  await creator.getByText('3 people', { exact: true }).waitFor()
  assert.equal(await late.locator('article').count(), 0)
  const blockedFile = await late.request.get(fileEvent.replace(/offer$/, 'chunks/0'), {
    headers: { Authorization: 'Bearer ' + token },
  })
  assert.equal(blockedFile.status(), 404)
  const history = await late.request.get(origin.origin + '/api/rooms/' + id + '/events', {
    headers: {
      Authorization: 'Bearer ' + token,
      'X-After': '0',
      'X-Presence': '-1',
      'X-Wait': '0',
      'X-Work': '-1',
    },
  })
  assert.equal(history.status(), 400)
  const after = 'Three-way delivery ' + randomBytes(8).toString('hex')
  await text(late, after)
  for (const p of [late, creator, peer]) await p.getByText(after, { exact: true }).waitFor()
  assert.equal(await late.getByText(before, { exact: true }).count(), 0)
  // Simulate an intermediary that closes long polls. The same session must fall back to short polls.
  let failed = 0
  await late.route('**/events', async (route) => {
    if (route.request().headers()['x-wait'] === '20' && failed < 2) {
      failed++
      await route.abort()
    } else await route.continue()
  })
  // Wake the poll that was already open before installing the simulated failure.
  await text(creator, 'Wake the pending poll')
  await late.waitForRequest((r) => r.url().endsWith('/events') && r.headers()['x-wait'] === '0')
  assert.ok(failed >= 2)
  await text(peer, 'Delivered by fallback')
  await late.getByText('Delivered by fallback', { exact: true }).waitFor()
  await late.waitForRequest(r => r.url().endsWith('/events') && r.headers()['x-wait'] === '20')
  await late.unroute('**/events')
  const rejoined = late.waitForResponse(r => r.url().endsWith('/open') && r.ok())
  const ended = await late.request.delete(origin.origin + '/api/rooms/' + id + '/session', {
    headers: { Authorization: 'Bearer ' + token },
  })
  assert.equal(ended.status(), 204)
  assert.notEqual((await (await rejoined).json()).token, token)
  await text(late, 'After automatic rejoin')
  await peer.getByText('After automatic rejoin', { exact: true }).waitFor()
  // Nothing was sent while the tab rejoined, so it continues without a missing-messages warning.
  assert.equal(await late.getByText('Reconnected. Some messages may be missing.').count(), 0)
  if (process.env.PS_SCREENSHOTS)
    await saveScreenshot(creator, process.env.PS_SCREENSHOTS + '/room.webp')
  await late.goto('about:blank')
  await creator.getByText('2 people', { exact: true }).waitFor({ timeout: 5000 })
  // An existing secret can also be entered directly when creating a room.
  const custom = await tab()
  await roomAccess(custom, key)
  await live(custom)
  const otherId = await roomId(custom)
  assert.notEqual(otherId, id)
  await openPanel(custom, 'Room settings')
  await custom.getByRole('button', { name: 'Leave room' }).click()
  const phrase = 'violet river clay fenêtre almond ' + randomBytes(8).toString('hex')
  const phraseHost = await tab(),
    phraseGuest = await tab()
  await roomAccess(phraseHost, phrase)
  await live(phraseHost)
  const phraseId = await roomId(phraseHost)
  const phrasePanel = await openPanel(phraseHost, 'Invite someone')
  assert.ok(!(await phrasePanel.textContent()).includes(phrase))
  await phrasePanel.getByLabel('Reusable link').uncheck()
  await phrasePanel.getByLabel('Include site pass').uncheck()
  await phrasePanel.getByLabel('Include room secret').uncheck()
  await phrasePanel.getByRole('button', { name: 'Copy secret' }).click()
  await phrasePanel.getByRole('status').filter({ hasText: 'Secret copied' }).waitFor()
  assert.equal(await phraseHost.evaluate(() => navigator.clipboard.readText()), phrase)
  await phraseHost.getByRole('button', { name: 'Copy room link' }).click()
  await phraseHost.getByRole('status').filter({ hasText: 'Invite link copied' }).waitFor()
  const passphraseInvite = await phraseHost.evaluate(() => navigator.clipboard.readText())
  await closePanel(phraseHost)
  const fields = new URLSearchParams(new URL(passphraseInvite).hash.slice(1))
  assert.deepEqual([...fields.keys()], ['room'])
  assert.equal(fields.get('room'), phraseId)
  await roomAccess(phraseGuest, 'a different passphrase', phraseId)
  await phraseGuest.getByRole('alert').filter({ hasText: 'secret does not match' }).waitFor()
  await phraseGuest.locator('#secret').fill(phrase.normalize('NFD'))
  await submit(phraseGuest)
  await live(phraseGuest)
  await text(phraseGuest, 'Passphrase room works')
  await phraseHost.getByText('Passphrase room works', { exact: true }).waitFor()
  await phraseHost.locator('input[type=file]').setInputFiles({ name: 'empty.txt', mimeType: 'text/plain', buffer: Buffer.alloc(0) })
  await phraseHost.getByRole('button', { name: 'Send', exact: true }).click()
  const empty = phraseGuest.locator('article').filter({ hasText: 'empty.txt' })
  await empty.waitFor()
  const [emptyDownload] = await Promise.all([
    phraseGuest.waitForEvent('download'),
    empty.getByRole('button', { name: 'Download', exact: true }).click(),
  ])
  assert.equal((await readFile(await emptyDownload.path())).length, 0)
  await empty.getByText('SHA-256 verified', { exact: true }).waitFor()
  // Supply changed source bytes after the sender has published the original digest.
  const mismatch = 'checksum-fixture.bin'
  await phraseHost.locator('input[type=file]').setInputFiles({ name: mismatch, mimeType: 'application/octet-stream', buffer: Buffer.from('original file') })
  await phraseHost.getByRole('button', { name: 'Send', exact: true }).click()
  await phraseGuest.getByText(mismatch, { exact: true }).waitFor()
  await phraseHost.evaluate(name => {
    const original = File.prototype.slice
    File.prototype.slice = function (...args) {
      const part = original.apply(this, args)
      return this.name === name ? new Blob([new Uint8Array(part.size)]) : part
    }
  }, mismatch)
  let unexpectedDownloads = 0
  phraseGuest.on('download', () => unexpectedDownloads++)
  await phraseGuest.locator('article').filter({ hasText: mismatch }).getByRole('button', { name: 'Download', exact: true }).click()
  await phraseGuest.getByRole('alert').filter({ hasText: 'checksum mismatch' }).waitFor()
  assert.equal(unexpectedDownloads, 0)

  // Corrupt a single byte of every chunk in transit, including fresh copies the recipient asks
  // for after a failed check. The recipient must reject the GCM tag.
  const broken = '**/chunks/**'
  await peer.route(broken, async route => {
    const upstream = await route.fetch()
    const bytes = await upstream.body()
    bytes[bytes.length - 1] ^= 1
    await route.fulfill({ response: upstream, body: bytes })
  })
  peer.on('download', () => unexpectedDownloads++)
  await peer.getByRole('button', { name: 'Download', exact: true }).click()
  await peer.getByRole('alert').filter({ hasText: 'authentication failed' }).waitFor()
  await peer.unroute(broken)
  assert.equal(unexpectedDownloads, 0)

  // Interrupt a live transfer while the recipient is waiting for its sender. Use a new file:
  // the relay briefly keeps delivered chunks, so a repeated download need not reach the sender.
  const interrupted = 'interrupted-' + randomBytes(6).toString('hex') + '.bin'
  await creator.locator('input[type=file]')
    .setInputFiles({ name: interrupted, mimeType: 'application/octet-stream', buffer: randomBytes(2 * 1024 * 1024) })
  await creator.getByRole('button', { name: 'Send', exact: true }).click()
  const interruptedOffer = peer.locator('article').filter({ hasText: interrupted })
  await interruptedOffer.waitFor()
  await creator.route(broken, route => route.abort())
  const pendingChunk = creator.waitForRequest(r => r.url().includes('/chunks/') && r.method() === 'PUT')
  await interruptedOffer.getByRole('button', { name: 'Download', exact: true }).click()
  await pendingChunk
  await openPanel(creator, 'Room settings')
  await creator.getByRole('button', { name: 'Leave room' }).click()
  await peer.getByRole('alert').filter({ hasText: /offer has ended|offline/ }).waitFor()
  assert.equal(unexpectedDownloads, 0)
  for (const [url, headers, data] of traffic) {
    for (const privateValue of [phrase, key, fileName, before, after, marker])
      assert.ok(
        !url.includes(privateValue) && !headers.includes(privateValue) && !data.includes(privateValue),
        'A private value appeared in an outbound relay request'
      )
  }
  assert.ok(tunnels > 0)
  const namedHost = await tab(false, false, 'raw')
  const chosenName = 'Áda • Example'
  await namedHost.getByLabel('Your name (optional)', { exact: true }).fill(chosenName)
  await signIn(namedHost)
  assert.equal(await namedHost.getByLabel('Your name (optional)', { exact: true }).isVisible(), false)
  assert.equal(await namedHost.locator('.lobby-name bdi').innerText(), chosenName.normalize('NFC'))
  await submit(namedHost)
  const { id: namedId, secret: namedSecret } = await roomCredentials(namedHost)
  const namedPeer = await tab(false, true, 'png')
  await namedPeer.locator('.lobby-name summary').click()
  await namedPeer.getByLabel('Your name (optional)', { exact: true }).fill(chosenName)
  await joinRoom(namedPeer, namedId, namedSecret)
  const namedRoster = await openPanel(namedPeer, 'People')
  const rows = namedRoster.locator('.people bdi').filter({ hasText: 'Áda • Example' })
  await rows.nth(1).waitFor()
  const labels = await rows.allTextContents()
  assert.equal(new Set(labels).size, 2)
  await namedRoster.getByText('Edit your name', { exact: true }).click()
  await namedRoster.getByLabel('Your name (optional)', { exact: true }).fill('')
  await namedRoster.getByRole('button', { name: 'Save name', exact: true }).click()
  await namedRoster.locator('.people').getByText(/Guest.*You/).waitFor()
  await closePanel(namedPeer)
  await namedPeer.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: true })
  })
  await text(namedHost, 'Unread name check')
  await namedPeer.getByRole('button', { name: 'New messages (1)', exact: true }).waitFor()
  await namedPeer.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: false })
  })
  if (await namedPeer.getByRole('button', { name: 'New messages (1)', exact: true }).isVisible())
    await namedPeer.getByRole('button', { name: 'New messages (1)', exact: true }).click()
  await namedPeer.getByRole('button', { name: 'New messages (1)', exact: true }).waitFor({ state: 'hidden' })
  const leavingNamed = await openPanel(namedHost, 'Room settings')
  await leavingNamed.getByRole('button', { name: 'Leave room', exact: true }).click()
  assert.equal(await namedHost.title(), siteTitle)
  assert.equal(await namedHost.getByLabel('Your name (optional)', { exact: true }).inputValue(), '')
  for (const [url, headers, data] of traffic)
    for (const name of [chosenName, chosenName.normalize('NFC')])
      assert.ok(!url.includes(name) && !headers.includes(name) && !data.includes(name))
  await namedHost.context().close()
  await namedPeer.context().close()
  assert.deepEqual(faults, [])
  console.log(
    'PASS: HTTPS proxy, three users, generated and supplied keys, passphrase, invite, guest IDs, live chat, file integrity, late join, reconnect fallback, encrypted requests, rejected ciphertext, checksum failure and sender departure.'
  )
} finally {
  await Promise.all(browsers.map((browser) => browser.close()))
  proxy.close()
}
