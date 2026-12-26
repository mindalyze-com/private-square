// Mixed connection modes in one room, Automatic fallback, and file transfers that survive
// damaged chunks, network outages, expired sessions and page reloads.
// PS_TEST_URL: HTTPS origin. PS_SITE_KEY: site key when the relay requires one.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { chromium } from 'playwright-core'
import { chooseRoomCredentials, submitRoom, joinRoom, startRoom, closePanel, openPanel, roomCredentials, useConnection, withoutSavePicker } from './room-ui.mjs'
import { signIn } from './site-access.mjs'

const origin = new URL(process.env.PS_TEST_URL)
const browser = await chromium.launch({
  executablePath: process.env.CHROME_BIN,
  channel: process.env.CHROME_BIN ? undefined : 'chrome',
})
const faults = []
const MiB = 2 ** 20
const labels = { auto: 'WebSocket', websocket: 'WebSocket', raw: 'Raw HTTP', png: 'PNG images' }

async function participant(mode, setup) {
  const context = await browser.newContext({ ignoreHTTPSErrors: true, acceptDownloads: true })
  await withoutSavePicker(context)
  if (mode) await useConnection(context, mode)
  await setup?.(context)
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

/** Creates a room and returns its ID, secret and the creator's session. */
async function create(page) {
  const created = page.waitForResponse(r => r.url().endsWith('/create') && r.ok())
  await startRoom(page)
  await live(page)
  const session = await (await created).json()
  const { id, secret: key } = await roomCredentials(page)
  return { id, key, session }
}

async function join(page, { id, key }) {
  const joined = page.waitForResponse(r => r.url().endsWith('/join') && r.ok())
  await joinRoom(page, id, key)
  await live(page)
  return await (await joined).json()
}

async function channel(page, label) {
  const panel = await openPanel(page, 'Connection')
  await panel.getByRole('status').getByText(label, { exact: true }).waitFor({ timeout: 30000 })
  await closePanel(page)
  await page.locator('.room-head').getByText(label, { exact: true }).waitFor()
}

async function say(page, value) {
  await page.getByRole('textbox', { name: 'Message', exact: true }).fill(value)
  await page.getByRole('button', { name: 'Send', exact: true }).click()
}

async function share(page, name, size) {
  const payload = randomBytes(size)
  await page.locator('input[type=file]').setInputFiles({ name, mimeType: 'application/octet-stream', buffer: payload })
  await page.getByRole('button', { name: 'Send', exact: true }).click()
  return payload
}

/** Downloads a file and returns its bytes. `during` runs while the download is in progress. */
async function download(page, name, during) {
  const offer = page.locator('article').filter({ hasText: name })
  const button = offer.getByRole('button', { name: /^(?:Download|Resume download)$/ })
  const [saved] = await Promise.all([
    page.waitForEvent('download', { timeout: 180000 }),
    (async () => {
      await button.click()
      await during?.(offer)
    })(),
  ])
  const bytes = await readFile(await saved.path())
  await offer.getByText('SHA-256 verified', { exact: true }).waitFor()
  return bytes
}

async function throttle(page, bytesPerSecond) {
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Network.enable')
  const set = (offline, rate) => cdp.send('Network.emulateNetworkConditions', {
    offline, latency: 0, downloadThroughput: rate, uploadThroughput: -1,
  })
  await set(false, bytesPerSecond)
  return { offline: () => set(true, bytesPerSecond), online: () => set(false, bytesPerSecond), detach: () => cdp.detach() }
}

/** Waits until the download progress of a file reaches a share of its size. */
async function progressAt(offer, percent) {
  await offer.locator('progress').evaluate((bar, min) => new Promise(resolve => {
    const check = () => (bar.value >= min ? resolve() : setTimeout(check, 100))
    check()
  }), percent)
}

const chunkReads = page => {
  const reads = []
  page.on('request', r => {
    if (r.method() === 'GET' && /\/chunks\/\d+(?:\/fresh)?$/.test(new URL(r.url()).pathname))
      reads.push(new URL(r.url()).pathname)
  })
  return reads
}

/** The download record of a file in the page's IndexedDB, or null. */
const checkpoint = (page, name) => page.evaluate((name) => new Promise((resolve, reject) => {
  const open = indexedDB.open('private-square-transfers')
  open.onerror = () => reject(open.error)
  open.onsuccess = () => {
    const db = open.result
    if (!db.objectStoreNames.contains('downloads')) return resolve(db.close())
    const all = db.transaction('downloads').objectStore('downloads').getAll()
    all.onsuccess = () => {
      db.close()
      resolve(all.result.find(r => r.name === name) ?? null)
    }
    all.onerror = () => reject(all.error)
  }
}), name)

/** Waits until the worker has flushed and recorded some, but not all, chunks of a download. */
async function committed(page, name, chunks) {
  for (const deadline = Date.now() + 60000; Date.now() < deadline; await page.waitForTimeout(100)) {
    const record = await checkpoint(page, name)
    if (record && record.next > 0 && record.next < chunks) return record
  }
  throw Error('No checkpoint was recorded for ' + name)
}

const endSession = (page, room, token) => page.request.delete(new URL('/api/rooms/' + room + '/session', origin).href, {
  headers: { Authorization: 'Bearer ' + token },
})

try {
  // One room with a WebSocket, a Raw HTTP and a PNG participant. The relay bridges them.
  {
    const ws = await participant('websocket'), raw = await participant('raw'), png = await participant('png')
    const room = await create(ws)
    await join(raw, room)
    await join(png, room)
    const people = { ws, raw, png }
    for (const [mode, page] of Object.entries({ websocket: ws, raw, png })) await channel(page, labels[mode])
    for (const page of [ws, raw, png]) await page.getByText('3 people', { exact: true }).waitFor()
    for (const [from, page] of Object.entries(people)) {
      const text = 'Mixed hello from ' + from
      await say(page, text)
      for (const other of Object.values(people)) await other.getByText(text, { exact: true }).waitFor()
    }
    for (const [from, sender] of Object.entries(people)) {
      const name = 'mixed-from-' + from + '.bin'
      const payload = await share(sender, name, 2 * MiB + 4321)
      for (const [to, receiver] of Object.entries(people)) {
        if (to === from) continue
        assert.deepEqual(await download(receiver, name), payload, from + ' to ' + to)
      }
    }
    for (const page of Object.values(people)) await page.context().close()
    console.log('PASS: mixed room with WebSocket, Raw HTTP and PNG participants, chat and files in every direction.')
  }

  // Automatic mode falls back to Raw HTTP while WebSockets are blocked and returns to one later.
  {
    let blocked = true
    const host = await participant('raw')
    const auto = await participant(undefined, context =>
      context.routeWebSocket(/\/socket$/, ws => { if (!blocked) ws.connectToServer() }))
    const room = await create(host)
    assert.equal(await auto.getByLabel('Connection', { exact: true }).inputValue(), 'auto')
    await join(auto, room)
    await channel(auto, 'Raw HTTP')
    await say(host, 'While WebSockets are blocked')
    await auto.getByText('While WebSockets are blocked', { exact: true }).waitFor()
    await say(auto, 'Sent over long polling')
    await host.getByText('Sent over long polling', { exact: true }).waitFor()
    blocked = false
    await channel(auto, 'WebSocket')
    await say(host, 'Back on the WebSocket')
    await auto.getByText('Back on the WebSocket', { exact: true }).waitFor()
    await host.context().close()
    await auto.context().close()
    console.log('PASS: Automatic mode falls back to Raw HTTP when WebSockets are blocked and recovers.')
  }

  // An explicit WebSocket choice stays saved until the person accepts a suggestion.
  {
    let attempts = 0, firstSocket, unblockThird
    const third = new Promise(resolve => { unblockThird = resolve })
    const host = await participant('raw')
    const manual = await participant('websocket', context =>
      context.routeWebSocket(/\/socket$/, async ws => {
        if (++attempts === 1) {
          firstSocket = ws
          ws.connectToServer()
        } else {
          if (attempts === 3) await third
          await ws.close()
        }
      }))
    const room = await create(host)
    await join(manual, room)
    await channel(manual, 'WebSocket')
    await firstSocket.close()
    const header = manual.locator('.room-head')
    const suggest = manual.getByRole('button', { name: 'Use Automatic', exact: true })
    await header.getByText('Reconnecting', { exact: true }).waitFor()
    await header.getByText('WebSocket', { exact: true }).waitFor({ state: 'hidden' })
    assert.equal(await suggest.count(), 0)
    assert.equal(await manual.evaluate(() => localStorage.getItem('private-square/connection')), 'websocket')
    unblockThird()
    await suggest.click({ timeout: 15000 })
    await channel(manual, 'Raw HTTP')
    await suggest.waitFor({ state: 'hidden' })
    await header.getByText('Connected', { exact: true }).waitFor()
    assert.equal(await manual.evaluate(() => localStorage.getItem('private-square/connection')), 'auto')
    await say(host, 'Delivered after accepting Automatic')
    await manual.getByText('Delivered after accepting Automatic', { exact: true }).waitFor()
    await host.context().close()
    await manual.context().close()
    console.log('PASS: repeated WebSocket failures suggest Automatic; accepting restores chat over Raw HTTP.')
  }

  // Damaged chunks, outages and expired sessions during transfers.
  {
    const sender = await participant('auto'), receiver = await participant('auto')
    const room = await create(sender)
    const receiverSession = await join(receiver, room)
    await sender.getByText('2 people', { exact: true }).waitFor()

    // One damaged chunk is fetched again; the download completes unchanged.
    let damaged = 0
    await receiver.route('**/chunks/**', async route => {
      if (damaged || route.request().method() !== 'GET') return route.continue()
      const response = await route.fetch()
      const body = await response.body()
      if (body.length <= MiB || damaged) return route.fulfill({ response, body })
      damaged++
      body[body.length - 1] ^= 1
      await route.fulfill({ response, body })
    })
    const reads = chunkReads(receiver)
    const once = await share(sender, 'damaged-once.bin', 3 * MiB + 17)
    assert.deepEqual(await download(receiver, 'damaged-once.bin'), once)
    assert.equal(damaged, 1)
    assert.equal(reads.filter(p => p.endsWith('/fresh')).length, 1)
    await receiver.unroute('**/chunks/**')
    console.log('PASS: a damaged chunk is fetched again and the download completes.')

    // The receiver loses its network mid-transfer and continues where it stopped.
    const outage = await share(sender, 'outage.bin', 6 * MiB + 99)
    const network = await throttle(receiver, 768 * 1024)
    assert.deepEqual(await download(receiver, 'outage.bin', async offer => {
      await progressAt(offer, 20)
      await network.offline()
      await offer.getByText('Reconnecting…', { exact: true }).waitFor()
      await receiver.waitForTimeout(6000)
      await network.online()
    }), outage)
    console.log('PASS: a receiver network outage mid-transfer resumes without restarting.')

    // The receiver's session expires mid-transfer. The page rejoins and continues.
    const expiry = await share(sender, 'expiry.bin', 6 * MiB + 5)
    const before = reads.length
    const rejoined = receiver.waitForResponse(r => r.url().endsWith('/open') && r.ok())
    assert.deepEqual(await download(receiver, 'expiry.bin', async offer => {
      await progressAt(offer, 25)
      assert.equal((await endSession(receiver, room.id, receiverSession.token)).status(), 204)
      const next = await (await rejoined).json()
      assert.equal(next.member, receiverSession.member)
    }), expiry)
    const indices = new Set(reads.slice(before).map(p => p.split('/')[7]))
    assert.equal(indices.size, 7)
    console.log('PASS: a receiver whose session expired rejoins and resumes from where it stopped.')

    // The sender's session expires mid-transfer. Its offer stays and the download completes.
    const kept = await share(sender, 'sender-rejoin.bin', 6 * MiB + 1)
    const senderRejoined = sender.waitForResponse(r => r.url().endsWith('/open') && r.ok())
    assert.deepEqual(await download(receiver, 'sender-rejoin.bin', async offer => {
      await progressAt(offer, 25)
      assert.equal((await endSession(sender, room.id, room.session.token)).status(), 204)
      assert.equal((await (await senderRejoined).json()).member, room.session.member)
    }), kept)
    await network.detach()
    console.log('PASS: a sender that rejoins keeps its offer.')

    // The receiver reloads its page mid-transfer and resumes from its partial file.
    const name = 'reload-resume.bin'
    const large = await share(sender, name, 20 * MiB + 123)
    const slow = await throttle(receiver, 2 * MiB)
    const offer = receiver.locator('article').filter({ hasText: name })
    await offer.getByRole('button', { name: 'Download', exact: true }).click()
    await progressAt(offer, 40)
    await committed(receiver, name, 21)
    await slow.detach()
    await receiver.reload()
    await lobby(receiver)
    const after = chunkReads(receiver)
    await join(receiver, room)
    await offer.getByText(/kept from before the page reloaded$/).waitFor()
    assert.deepEqual(await download(receiver, name), large)
    const fetched = new Set(after.map(p => Number(p.split('/')[7])))
    assert.ok(fetched.size < 21 && !fetched.has(0), 'Resumed with ' + fetched.size + ' of 21 chunks')
    console.log('PASS: a reloaded receiver resumes its download from the partial file.')

    // Data kept from before the reload is hashed again: a changed byte is not "verified".
    const damagedName = 'reload-damaged.bin'
    await share(sender, damagedName, 12 * MiB + 45)
    const damagedOffer = receiver.locator('article').filter({ hasText: damagedName })
    const slower = await throttle(receiver, 2 * MiB)
    await damagedOffer.getByRole('button', { name: 'Download', exact: true }).click()
    await committed(receiver, damagedName, 13)
    await slower.detach()
    await receiver.reload()
    await lobby(receiver)
    const record = await checkpoint(receiver, damagedName)
    assert.ok(record, 'The partial download must have a checkpoint after reload')
    // Chromium can release the previous page's write lock after the lobby has loaded.
    const changePartialFile = async (storage) => {
      const root = await navigator.storage.getDirectory()
      const handle = await (await root.getDirectoryHandle('private-square-downloads')).getFileHandle(storage)
      let writable
      try {
        writable = await handle.createWritable({ keepExistingData: true })
      } catch (error) {
        if (error.name === 'NoModificationAllowedError') return false
        throw error
      }
      const [first] = new Uint8Array(await (await handle.getFile()).slice(0, 1).arrayBuffer())
      await writable.write({ type: 'write', position: 0, data: new Uint8Array([first ^ 1]) })
      await writable.close()
      return true
    }
    let changed = false
    for (const deadline = Date.now() + 5000; Date.now() < deadline; await receiver.waitForTimeout(100)) {
      changed = await receiver.evaluate(changePartialFile, record.storage)
      if (changed) break
    }
    assert.ok(changed, 'Could not change the partial download before resuming')
    await join(receiver, room)
    await damagedOffer.getByRole('button', { name: 'Resume download', exact: true }).click()
    await receiver.getByRole('alert').filter({ hasText: 'the file changed while the download was paused' }).waitFor()
    assert.equal(await damagedOffer.getByText('SHA-256 verified', { exact: true }).count(), 0)
    assert.equal(await checkpoint(receiver, damagedName), null)
    console.log('PASS: a resumed download whose kept data changed fails its checksum instead of being verified.')
    await sender.context().close()
    await receiver.context().close()
  }

  // A new room under an old name must never display the previous transfer, even briefly.
  {
    const sender = await participant('raw'), receiver = await participant('raw')
    const id = 'resume-' + randomBytes(4).toString('hex')
    async function createNamed() {
      await chooseRoomCredentials(sender)
      await sender.locator('#room').fill(id)
      const key = await sender.locator('#secret').inputValue()
      await submitRoom(sender)
      await live(sender)
      await closePanel(sender)
      return { id, key }
    }
    const first = await createNamed()
    await join(receiver, first)
    await sender.getByText('2 people', { exact: true }).waitFor()
    const name = 'old-private-download.bin'
    await share(sender, name, 18 * MiB + 71)
    const slow = await throttle(receiver, 2 * MiB)
    const offer = receiver.locator('article').filter({ hasText: name })
    await offer.getByRole('button', { name: 'Download', exact: true }).click()
    await committed(receiver, name, 19)
    await receiver.reload()
    await slow.detach()
    await lobby(receiver)
    await sender.getByText('2 people', { exact: true }).waitFor({ state: 'hidden' })
    const panel = await openPanel(sender, 'Room settings')
    const left = sender.waitForResponse(r => r.url().endsWith('/session') && r.request().method() === 'DELETE')
    await panel.getByRole('button', { name: 'Leave room' }).click()
    assert.equal((await left).status(), 204)
    const rotated = await createNamed()
    assert.notEqual(rotated.key, first.key)
    assert.ok(await checkpoint(receiver, name))
    await receiver.evaluate(name => {
      window.oldFileShown = false
      new MutationObserver(rows => {
        for (const row of rows) {
          if ([...row.addedNodes].some(node => node.textContent.includes(name))) window.oldFileShown = true
        }
      }).observe(document.body, { childList: true, subtree: true })
    }, name)
    await join(receiver, rotated)
    for (let i = 0; i < 50 && await checkpoint(receiver, name); i++) await receiver.waitForTimeout(100)
    assert.equal(await checkpoint(receiver, name), null)
    assert.equal(await receiver.evaluate(() => window.oldFileShown), false)
    assert.equal(await offer.count(), 0)
    await sender.context().close()
    await receiver.context().close()
    console.log('PASS: a recreated room cannot recover old download metadata.')
  }

  // An offer the relay ended is not created again when its sender rejoins.
  {
    const sender = await participant('raw'), receiver = await participant('raw')
    const room = await create(sender)
    await join(receiver, room)
    await sender.getByText('2 people', { exact: true }).waitFor()
    await share(sender, 'ended-offer.bin', 1000)
    await receiver.locator('article').filter({ hasText: 'ended-offer.bin' }).waitFor()
    const renewals = []
    await sender.route('**/files/*', async route => {
      renewals.push(route.request().method())
      await route.fulfill({ status: 404, body: 'File has expired or is unavailable.' })
    })
    const rejoined = sender.waitForResponse(r => r.url().endsWith('/open') && r.ok())
    assert.equal((await endSession(sender, room.id, room.session.token)).status(), 204)
    await rejoined
    await sender.getByText('A file offer ended while you were away. Share the file again to offer it.').waitFor()
    // A read-only status check cannot offer the file to the people present now.
    assert.deepEqual(renewals, ['GET'])
    await sender.context().close()
    await receiver.context().close()
    console.log('PASS: an offer the relay ended is not renewed for the people present now.')
  }

  // The last connection-mode selection wins, also while a rejoin for an earlier one is pending.
  for (const [start, middle] of [['raw', 'png'], ['png', 'raw']]) {
    const host = await participant('raw'), switcher = await participant(start)
    const room = await create(host)
    await join(switcher, room)
    await channel(switcher, labels[start])
    let release, requested = 0, answered = 0
    const held = new Promise(resolve => { release = resolve })
    await switcher.route('**/open', async route => {
      if (requested++ === 0) await held
      await route.continue()
    })
    switcher.on('response', r => { if (r.url().endsWith('/open') && r.ok()) answered++ })
    const panel = await openPanel(switcher, 'Connection')
    const selector = panel.getByLabel('Connection mode', { exact: true })
    await selector.selectOption(middle)
    while (!requested) await switcher.waitForTimeout(20)
    await selector.selectOption(start)
    release()
    // The join for the earlier selection completes, and the page joins again as selected.
    while (answered < 2) await switcher.waitForTimeout(20)
    await panel.getByRole('status').getByText(labels[start], { exact: true }).waitFor()
    assert.equal(await selector.inputValue(), start)
    await closePanel(switcher)
    const text = 'Selected ' + start + ' after ' + middle
    const sent = switcher.waitForRequest(r => start === 'png'
      ? r.url().endsWith('/api/room.png') && r.method() === 'POST'
      : r.url().includes('/messages/'))
    await say(switcher, text)
    await sent
    await host.getByText(text, { exact: true }).waitFor()
    await host.context().close()
    await switcher.context().close()
  }
  console.log('PASS: a connection-mode change during a rejoin takes effect.')

  // A sender that chose its file with a lasting handle keeps sharing it after a reload.
  {
    const size = 3 * MiB + 77
    const payload = randomBytes(size)
    const sender = await participant('auto', context => context.addInitScript(() => {
      window.showOpenFilePicker = async () => {
        const root = await navigator.storage.getDirectory()
        return [await root.getFileHandle('outgoing.bin')]
      }
    }))
    await sender.evaluate(async (data) => {
      const root = await navigator.storage.getDirectory()
      const handle = await root.getFileHandle('outgoing.bin', { create: true })
      const writable = await handle.createWritable()
      await writable.write(Uint8Array.from(atob(data), c => c.charCodeAt(0)))
      await writable.close()
    }, payload.toString('base64'))
    const receiver = await participant('raw')
    const room = await create(sender)
    await join(receiver, room)
    await sender.getByRole('button', { name: 'Attach file', exact: true }).click()
    await sender.getByRole('button', { name: 'Send', exact: true }).click()
    const network = await throttle(receiver, 256 * 1024)
    assert.deepEqual(await download(receiver, 'outgoing.bin', async offer => {
      await progressAt(offer, 20)
      await sender.reload()
      await lobby(sender)
      await join(sender, room)
      const own = sender.locator('article').filter({ hasText: 'outgoing.bin' })
      await own.getByRole('button', { name: 'Continue sharing' }).click()
      await network.online()
    }), payload)
    await network.detach()
    console.log('PASS: a reloaded sender continues sharing a file chosen with a lasting handle.')
    await sender.context().close()
    await receiver.context().close()
  }

  // A sender without a handle has to prove the selected bytes match the original.
  {
    const sender = await participant('raw'), receiver = await participant('png')
    const room = await create(sender)
    await join(receiver, room)
    await sender.getByText('2 people', { exact: true }).waitFor()
    const name = 'original-bytes.bin'
    const select = (bytes) => sender.locator('input[type=file]').evaluate((input, data) => {
      const transfer = new DataTransfer()
      transfer.items.add(new File([data.bytes], data.name, { lastModified: 1234567 }))
      input.files = transfer.files
      input.dispatchEvent(new Event('change', { bubbles: true }))
    }, { name, bytes })
    await select('four')
    await sender.getByRole('button', { name: 'Send', exact: true }).click()
    await receiver.locator('article').filter({ hasText: name }).getByRole('button', { name: 'SHA-256 checksum' }).waitFor()
    await sender.reload()
    await lobby(sender)
    await join(sender, room)
    const offer = sender.locator('article').filter({ hasText: name })
    sender.on('filechooser', () => {})
    await offer.getByRole('button', { name: 'Choose the file again' }).click()
    await select('five')
    await sender.getByRole('alert').filter({ hasText: 'checksum differs' }).waitFor()
    await offer.getByRole('button', { name: 'Choose the file again' }).click()
    await select('four')
    await offer.getByRole('button', { name: 'Choose the file again' }).waitFor({ state: 'hidden' })
    assert.deepEqual(await download(receiver, name), Buffer.from('four'))
    assert.equal(await receiver.locator('article').filter({ hasText: name }).count(), 1)
    await sender.context().close()
    await receiver.context().close()
    console.log('PASS: file re-selection checks bytes, then resumes the original offer.')
  }

  assert.deepEqual(faults, [])
} finally {
  await browser.close()
}
