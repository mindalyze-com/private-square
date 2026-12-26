// Messages and file offers whose request is held, rejected or loses its answer; a room left
// while a request waits or by signing out; what a tab still holds once its sender is gone;
// and what the relay learns about a tab.
// PS_TEST_URL: HTTPS origin. PS_SITE_KEY: site key when the relay requires one.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { chromium } from 'playwright-core'
import { joinRoom, startRoom, openPanel, roomCredentials, useConnection, withoutSavePicker } from './room-ui.mjs'
import { signIn } from './site-access.mjs'

const origin = new URL(process.env.PS_TEST_URL)
const browser = await chromium.launch({
  executablePath: process.env.CHROME_BIN,
  channel: process.env.CHROME_BIN ? undefined : 'chrome',
})
const faults = []
const MiB = 2 ** 20

async function participant(mode = 'raw') {
  const context = await browser.newContext({ ignoreHTTPSErrors: true, acceptDownloads: true })
  await withoutSavePicker(context)
  await useConnection(context, mode)
  const page = await context.newPage()
  page.on('pageerror', e => faults.push(e.message))
  await page.goto(origin.href)
  await lobby(page)
  return page
}

async function lobby(page) {
  const gate = page.getByLabel('Site key', { exact: true })
  const room = page.getByRole('heading', { name: 'Room access', exact: true })
  await gate.or(room).first().waitFor()
  if (await gate.isVisible()) await signIn(page)
}

const live = page => page.locator('.room-title h1').waitFor()
const opened = (page, action = 'open') => page.waitForResponse(r => r.url().endsWith('/' + action) && r.ok())

/** Creates a room and returns its ID, secret and the creator's session. */
async function create(page) {
  const created = opened(page, 'create')
  await startRoom(page)
  await live(page)
  const session = await (await created).json()
  const { id, secret: key } = await roomCredentials(page)
  return { id, key, session }
}

async function join(page, { id, key }) {
  const joined = opened(page, 'join')
  await joinRoom(page, id, key)
  await live(page)
  return await (await joined).json()
}

async function pair() {
  const sender = await participant(), receiver = await participant()
  const room = await create(sender)
  const session = await join(receiver, room)
  await sender.getByText('2 people', { exact: true }).waitFor()
  return { sender, receiver, room, session }
}

async function say(page, value) {
  await page.getByRole('textbox', { name: 'Message', exact: true }).fill(value)
  await page.getByRole('button', { name: 'Send', exact: true }).click()
}

async function share(page, name, payload) {
  await page.locator('input[type=file]').setInputFiles({ name, mimeType: 'application/octet-stream', buffer: payload })
  await page.getByRole('button', { name: 'Send', exact: true }).click()
  return payload
}

async function download(page, name) {
  const offer = page.locator('article').filter({ hasText: name })
  const [saved] = await Promise.all([
    page.waitForEvent('download', { timeout: 60000 }),
    offer.getByRole('button', { name: 'Download', exact: true }).click(),
  ])
  const bytes = await readFile(await saved.path())
  await offer.getByText('SHA-256 verified', { exact: true }).waitFor()
  return bytes
}

async function leave(page) {
  await openPanel(page, 'Room settings')
  await page.getByRole('button', { name: 'Leave room' }).click()
  await page.getByRole('heading', { name: 'Room access', exact: true }).waitFor()
}

const endSession = (page, room, token) => page.request.delete(new URL('/api/rooms/' + room + '/session', origin).href, {
  headers: { Authorization: 'Bearer ' + token },
})

/** The records of this browser's shared files. */
const shareRecords = page => page.evaluate(() => new Promise((resolve, reject) => {
  const open = indexedDB.open('private-square-transfers')
  open.onerror = () => reject(open.error)
  open.onsuccess = () => {
    const db = open.result
    const all = db.transaction('shares').objectStore('shares').getAll()
    all.onsuccess = () => {
      db.close()
      resolve(all.result.map(({ id, name, updated }) => ({ id, name, updated })))
    }
    all.onerror = () => reject(all.error)
  }
}))

try {
  // A phone rejoins after more texts were sent than the relay can keep.
  {
    const { sender, receiver, room, session } = await pair()
    await receiver.setViewportSize({ width: 390, height: 844 })
    await say(sender, 'Before disconnect')
    await receiver.getByText('Before disconnect', { exact: true }).waitFor()
    let reconnect
    const offline = new Promise(resolve => { reconnect = resolve })
    await receiver.route('**/open', async route => {
      await offline
      await route.continue().catch(() => {})
    })
    assert.equal((await endSession(receiver, room.id, session.token)).status(), 204)
    for (let n = 1; n <= 130; n++) await say(sender, 'While away ' + n)
    await sender.locator('article:not(.pending):not(.failed)').getByText('While away 130', { exact: true }).waitFor()
    reconnect()
    const log = receiver.getByRole('log', { name: 'Conversation' })
    await log.getByText('While away 130', { exact: true }).waitFor()
    const lines = await log.locator('.message-text, .presence-note').allTextContents()
    assert.deepEqual(lines.filter(line => /missed|^While away|^Before disconnect/.test(line)), [
      'Before disconnect', '2 text messages missed.', ...Array.from({ length: 128 }, (_, i) => 'While away ' + (i + 3)),
    ])
    await receiver.context().close()
    await sender.context().close()
    console.log('PASS: a returning tab sees the exact text gap followed by all retained messages in order.')
  }

  // A message is held on its way while the room closes and is opened again. Its sender is then
  // another member, so the message is sealed again for that member before it goes out.
  {
    const { sender, receiver, room, session } = await pair()
    let held, release
    const waiting = new Promise(resolve => { held = resolve })
    const released = new Promise(resolve => { release = resolve })
    // The page sends the message again by itself once it has rejoined. That request waits
    // too, so the message cannot reach the relay before the receiver is back.
    await sender.route('**/messages/*', async route => {
      held()
      await released
      await route.continue().catch(() => {})
    })
    const text = 'Sealed before the room was opened again'
    await say(sender, text)
    await waiting
    // Nobody rejoins before both sessions ended: the relay closes the empty room.
    let reopen
    const closed = new Promise(resolve => { reopen = resolve })
    for (const page of [sender, receiver]) await page.route('**/open', async route => {
      await closed
      await route.continue()
    })
    const again = [opened(sender), opened(receiver)]
    assert.equal((await endSession(sender, room.id, room.session.token)).status(), 204)
    assert.equal((await endSession(receiver, room.id, session.token)).status(), 204)
    reopen()
    const [next] = await Promise.all(again.map(async response => (await response).json()))
    assert.notEqual(next.member, room.session.member, 'The reopened room gives the sender a new member ID')
    release()
    await receiver.locator('article').filter({ hasText: text }).waitFor()
    await sender.locator('article').filter({ hasText: text }).waitFor()
    assert.equal(await receiver.getByText('An unreadable message was skipped.').count(), 0)
    assert.equal(await sender.getByText('An unreadable message was skipped.').count(), 0)
    assert.equal(await receiver.locator('article').filter({ hasText: text }).count(), 1)
    await sender.context().close()
    await receiver.context().close()
    console.log('PASS: a message held while its room is opened again arrives readable.')
  }

  // A file offer waits for a new membership that never comes. Leaving the room ends the wait,
  // and the next room sends at once.
  {
    const page = await participant()
    await create(page)
    let rejoin
    const rejoining = new Promise(resolve => { rejoin = resolve })
    const pendingRoutes = []
    await page.route('**/files/*/offer', route => route.fulfill({ status: 410, body: 'Session has expired.' }))
    await page.route('**/open', route => {
      pendingRoutes.push(route)
      rejoin()
    })
    await share(page, 'waits-for-membership.bin', randomBytes(1000))
    await rejoining
    await leave(page)
    await page.unroute('**/files/*/offer')
    await page.unroute('**/open')
    for (const route of pendingRoutes) await route.abort().catch(() => {})
    // The form still names the room that was left: start one of its own.
    await create(page)
    await say(page, 'Sent in the next room')
    await page.locator('article').filter({ hasText: 'Sent in the next room' }).waitFor({ timeout: 10000 })
    assert.equal(await page.locator('article').filter({ hasText: 'waits-for-membership.bin' }).count(), 0)
    await page.context().close()
    console.log('PASS: leaving a room ends a send that waited for a membership, and the next room sends.')
  }

  // The relay publishes an offer, but its answer never reaches the sender. The sender keeps
  // serving the offer, and sending the file again repeats the same offer.
  {
    const { sender, receiver } = await pair()
    const name = 'lost-answer.bin', ids = new Set()
    let lost = 0
    await sender.route('**/files/*/offer', async route => {
      ids.add(new URL(route.request().url()).pathname.split('/')[5])
      if (lost >= 3) return route.continue()
      lost++
      await route.fetch()
      await route.abort('failed')
    })
    const payload = await share(sender, name, randomBytes(2 * MiB + 321))
    const bundle = sender.getByRole('region', { name: 'Attachment send' })
    const retry = bundle.getByRole('button', { name: 'Retry' })
    await retry.waitFor()
    assert.equal(lost, 3, 'The offer is tried again before the send fails')
    await bundle.getByText(name).waitFor()
    await receiver.locator('article').filter({ hasText: name }).waitFor()
    assert.deepEqual(await download(receiver, name), payload)
    await retry.click()
    await bundle.waitFor({ state: 'hidden' })
    assert.equal(ids.size, 1, 'Every attempt offers the same file ID')
    await say(sender, 'After the offer')
    await receiver.locator('article').filter({ hasText: 'After the offer' }).waitFor()
    assert.equal(await receiver.locator('article').filter({ hasText: name }).count(), 1)
    assert.equal(await sender.locator('article').filter({ hasText: name }).count(), 1)
    await sender.context().close()
    await receiver.context().close()
    console.log('PASS: an offer whose answer was lost stays downloadable and is not offered twice.')
  }

  // The first audience stays fixed across a lost Share again reply and a late arrival.
  {
    const { sender, receiver, room } = await pair()
    const second = await participant('png')
    const third = await participant('websocket')
    const name = 'known-audience.bin'
    const payload = await share(sender, name, randomBytes(4096))
    const retryPayload = await share(sender, 'keep-open.bin', randomBytes(4096))
    const own = sender.locator('article').filter({ hasText: name })
    await own.getByText('0 of 1 confirmed', { exact: false }).waitFor()
    const pending = receiver.locator('article').filter({ hasText: 'keep-open.bin' })
    const sending = sender.locator('article').filter({ hasText: 'keep-open.bin' })
    let releaseRead
    const held = new Promise(resolve => { releaseRead = resolve })
    await receiver.route('**/chunks/*', async route => {
      await held
      await route.abort().catch(() => {})
    })
    await pending.getByRole('button', { name: 'Download', exact: true }).click()
    await sending.getByText(/1 downloading/).waitFor()
    await pending.getByRole('button', { name: 'Cancel download' }).click()
    await pending.getByText('Download canceled.', { exact: true }).waitFor()
    assert.equal(await receiver.getByRole('alert').count(), 0)
    await sending.getByText(/1 downloading/).waitFor({ state: 'hidden' })
    await sending.getByText(/0 of 1 confirmed/).waitFor()
    releaseRead()
    await receiver.unrouteAll({ behavior: 'wait' })
    assert.deepEqual(await download(receiver, 'keep-open.bin'), retryPayload)
    await join(second, room)
    await sender.getByText('3 people', { exact: true }).waitFor()
    assert.equal(await second.getByText(name, { exact: true }).count(), 0)
    const shareAgain = own.getByRole('button', { name: 'Share again' })
    const requests = []
    let release, accepted
    const delayed = new Promise(resolve => { release = resolve })
    const firstAccepted = new Promise(resolve => { accepted = resolve })
    await sender.route('**/files/*/recipients/*', async route => {
      requests.push(route.request().url())
      if (requests.length !== 1) return route.continue()
      assert.equal((await route.fetch()).status(), 200)
      accepted()
      await delayed
      await route.abort()
    })
    await shareAgain.click()
    await firstAccepted
    await second.getByText(name, { exact: true }).waitFor()
    await join(third, room)
    release()
    await own.getByText('0 of 2 confirmed', { exact: false }).waitFor()
    assert.deepEqual(requests, [requests[0], requests[0]])
    assert.equal(await third.getByText(name, { exact: true }).count(), 0)
    assert.equal(await second.getByText(name, { exact: true }).count(), 1)
    assert.deepEqual(await download(receiver, name), payload)
    await own.getByText('1 of 2 confirmed', { exact: false }).waitFor()
    await leave(second)
    await own.getByText('1 of 2 confirmed', { exact: false }).waitFor()
    await sender.getByText('Keep this tab open until transfers finish.', { exact: true }).waitFor()
    await shareAgain.click()
    await third.getByText(name, { exact: true }).waitFor()
    assert.notEqual(requests[2], requests[0])
    assert.deepEqual(await download(third, name), payload)
    await own.getByText('2 of 3 confirmed', { exact: false }).waitFor()
    await own.getByRole('button', { name: 'Stop sharing', exact: true }).click()
    const ended = third.locator('article').filter({ hasText: name })
    await ended.getByText('This file offer ended.', { exact: true }).waitFor()
    for (const page of [sender, receiver, second, third]) await page.context().close()
    console.log('PASS: an audience retry keeps the original result, confirmations count offline recipients, and withdrawal reaches an idle card.')
  }

  // A relay that allows one chunk read at a time gets one.
  {
    const sender = await participant(), receiver = await participant()
    await receiver.route('**/join', async route => {
      const response = await route.fetch()
      await route.fulfill({ response, json: { ...await response.json(), chunkWindow: 1 } })
    })
    const room = await create(sender)
    await join(receiver, room)
    const payload = await share(sender, 'one-at-a-time.bin', randomBytes(5 * MiB + 77))
    assert.deepEqual(await download(receiver, 'one-at-a-time.bin'), payload)
    // The browser's own timing of every chunk read. A read starts right after the one it waited
    // for ends, so overlaps shorter than a millisecond are not counted.
    const reads = await receiver.evaluate(() => performance.getEntriesByType('resource')
      .filter(e => /\/files\/[^/]+\/chunks\//.test(e.name)).map(e => [e.startTime, e.responseEnd]))
    const edges = reads.flatMap(([from, to]) => [[from, 1], [Math.max(from, to - 1), -1]])
      .sort((a, b) => a[0] - b[0] || a[1] - b[1])
    let reading = 0, most = 0
    for (const [, change] of edges) most = Math.max(most, reading += change)
    assert.equal(reads.length, 6)
    assert.equal(most, 1, 'Chunk reads open at once')
    await sender.context().close()
    await receiver.context().close()
    console.log('PASS: a chunk window of one is respected.')
  }

  // File chunks are encrypted in a worker, which ends with the last offer.
  {
    const { sender, receiver } = await pair()
    const payload = await share(sender, 'sealed-in-worker.bin', randomBytes(3 * MiB + 5))
    assert.deepEqual(await download(receiver, 'sealed-in-worker.bin'), payload)
    const sealing = () => sender.workers().filter(worker => worker.url().includes('seal.worker')).length
    assert.equal(sealing(), 1)
    await sender.locator('article').filter({ hasText: 'sealed-in-worker.bin' })
      .getByRole('button', { name: 'Stop sharing', exact: true }).click()
    for (const deadline = Date.now() + 2000; sealing() && Date.now() < deadline;) await sender.waitForTimeout(50)
    assert.equal(sealing(), 0, 'The encryption worker ended with the offer')
    await sender.context().close()
    await receiver.context().close()
    console.log('PASS: file chunks are encrypted in a worker that ends with the last offer.')
  }

  // A text file that was opened and verified is still opened and saved after its sender left.
  {
    const { sender, receiver } = await pair()
    const name = 'kept-notes.txt', payload = Buffer.from('Kept in this tab.\n'.repeat(500))
    await share(sender, name, payload)
    const offer = receiver.locator('article').filter({ hasText: name })
    await offer.getByRole('button', { name: 'Open ' + name, exact: true }).click()
    const viewer = receiver.getByRole('dialog', { name, exact: true })
    await viewer.getByLabel('Text of ' + name).waitFor()
    await viewer.getByRole('button', { name: 'Close', exact: true }).click()
    await sender.context().close()
    await receiver.getByText('1 person', { exact: true }).waitFor({ timeout: 60000 })
    await offer.getByRole('button', { name: 'Open ' + name, exact: true }).click()
    await viewer.getByLabel('Text of ' + name).waitFor()
    const [saved] = await Promise.all([
      receiver.waitForEvent('download'),
      viewer.getByRole('button', { name: 'Save', exact: true }).click(),
    ])
    assert.deepEqual(await readFile(await saved.path()), payload)
    await receiver.context().close()
    console.log('PASS: a verified text file is opened and saved after its sender left.')
  }

  // Leaving the room stops the worker that reads a shared file for its checksum.
  {
    const page = await participant()
    await create(page)
    await page.evaluate(() => {
      // 8 GiB that take 16 MiB of memory and several seconds to hash.
      const part = new Blob([new Uint8Array(16 * 2 ** 20)])
      const transfer = new DataTransfer()
      transfer.items.add(new File(Array(512).fill(part), 'long-to-hash.bin'))
      const input = document.querySelector('input[type=file]')
      input.files = transfer.files
      input.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await page.getByRole('button', { name: 'Send', exact: true }).click()
    await page.locator('article').filter({ hasText: 'long-to-hash.bin' }).waitFor()
    await page.getByText(/^Computing checksum \d+%$/).waitFor()
    const hashing = () => page.workers().filter(worker => worker.url().includes('digest')).length
    assert.equal(hashing(), 1)
    await leave(page)
    for (const deadline = Date.now() + 2000; hashing() && Date.now() < deadline;) await page.waitForTimeout(50)
    assert.equal(hashing(), 0, 'The checksum worker ended with the room')
    await page.context().close()
    console.log('PASS: leaving a room stops the checksum of a shared file.')
  }

  // Records of shared files past their day are removed when the page loads, also in a browser
  // that never downloaded a large file.
  {
    const page = await participant()
    await create(page)
    await share(page, 'old-record.bin', randomBytes(1000))
    await page.locator('article').filter({ hasText: 'old-record.bin' }).waitFor()
    await page.getByText('Shared with nobody', { exact: true }).waitFor()
    for (const deadline = Date.now() + 5000; !(await shareRecords(page)).length && Date.now() < deadline;)
      await page.waitForTimeout(50)
    await page.evaluate(() => new Promise((resolve, reject) => {
      const open = indexedDB.open('private-square-transfers')
      open.onerror = () => reject(open.error)
      open.onsuccess = () => {
        const db = open.result
        const transaction = db.transaction('shares', 'readwrite')
        const store = transaction.objectStore('shares')
        const all = store.getAll()
        all.onsuccess = () => { for (const record of all.result) store.put({ ...record, updated: Date.now() - 25 * 3600 * 1000 }) }
        transaction.oncomplete = () => {
          db.close()
          resolve()
        }
        transaction.onabort = () => reject(transaction.error)
      }
    }))
    assert.deepEqual((await shareRecords(page)).map(r => r.name), ['old-record.bin'])
    await page.goto('about:blank')
    await page.goto(origin.href)
    await lobby(page)
    for (const deadline = Date.now() + 5000; (await shareRecords(page)).length && Date.now() < deadline;)
      await page.waitForTimeout(50)
    assert.deepEqual(await shareRecords(page), [])
    await page.context().close()
    console.log('PASS: day-old records of shared files are removed when the page loads.')
  }

  // Signing out of the site ends the tab's membership on the relay at once. The page itself can
  // no longer leave: its requests are refused from then on.
  if (process.env.PS_SITE_KEY) {
    const { sender, receiver } = await pair()
    await share(sender, 'signed-out.bin', randomBytes(1000))
    const offer = receiver.locator('article').filter({ hasText: 'signed-out.bin' })
    await offer.getByRole('button', { name: 'Download', exact: true }).waitFor()
    await openPanel(sender, 'Room settings')
    await sender.getByRole('button', { name: 'Sign out of site', exact: true }).click()
    await sender.getByLabel('Site key', { exact: true }).waitFor()
    await receiver.getByText('1 person', { exact: true }).waitFor({ timeout: 5000 })
    await sender.context().close()
    await receiver.context().close()
    console.log('PASS: signing out of the site leaves the room for everyone to see.')
  }

  // The relay gets a tab credential made for each room: the same in one room, another in the
  // next, and never the tab's own identity.
  {
    const page = await participant(), keeper = await participant()
    const seen = []
    page.on('request', r => {
      if (/\/(?:create|join)$/.test(r.url())) seen.push(r.headers()['x-room-peer'])
    })
    const first = await create(page)
    await join(keeper, first)
    await leave(page)
    await create(page)
    await leave(page)
    await join(page, first)
    const identity = await page.evaluate(() => sessionStorage.getItem('private-square/peer'))
    assert.equal(seen.length, 3)
    assert.ok(seen.every(peer => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(peer)), 'Room credentials: ' + seen)
    assert.notEqual(seen[0], seen[1])
    assert.equal(seen[0], seen[2])
    assert.ok(identity && !seen.includes(identity))
    await page.context().close()
    await keeper.context().close()
    console.log('PASS: the relay sees a different tab credential in every room.')
  }

  assert.deepEqual(faults, [])
} finally {
  await browser.close()
}
