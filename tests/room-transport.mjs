// Exercise each connection mode on the same disposable HTTPS relay in independent browser contexts.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { chromium } from 'playwright-core'
import { selectJoin, closeLobbyPopover, closePanel, openPanel, roomId, useConnection, withoutSavePicker } from './room-ui.mjs'
import { signIn } from './site-access.mjs'
import { saveScreenshot } from './webp.mjs'

const origin = new URL(process.env.PS_TEST_URL)
assert.equal(origin.protocol, 'https:')
assert.equal(origin.hostname, '127.0.0.1')
const pngUrl = new URL('/api/room.png', origin).href
const browser = await chromium.launch({
  executablePath: process.env.CHROME_BIN,
  channel: process.env.CHROME_BIN ? undefined : 'chrome',
})
const faults = []
// WebSocket frames each page sent, which page requests do not show.
const frames = new Map()
async function participant(mode) {
  const ctx = await browser.newContext({ ignoreHTTPSErrors: true, permissions: ['clipboard-read', 'clipboard-write'] })
  await withoutSavePicker(ctx)
  if (mode) await useConnection(ctx, mode)
  const page = await ctx.newPage()
  page.on('pageerror', e => faults.push(e.message))
  frames.set(page, [])
  page.on('websocket', ws => ws.on('framesent', f => frames.get(page).push(Buffer.from(f.payload))))
  await page.goto(origin.href)
  await signIn(page)
  return page
}
const submit = page => page.locator('button[type=submit]').click()
async function message(page, value) {
  await page.getByRole('textbox', { name: 'Message', exact: true }).fill(value)
  await page.getByRole('button', { name: 'Send', exact: true }).click()
}
/** A pasted log of about 60 KB with indentation, tabs, quotes and characters outside ASCII. */
function longLog(mode) {
  const lines = ['Long paste ' + mode + ' ' + randomBytes(6).toString('hex')]
  for (let n = 0; lines.join('\n').length < 58_000; n++)
    lines.push((n % 3 ? '    ' : '') + '2026-12-08T09:33:' + String(n % 60).padStart(2, '0') + 'Z\tINFO  worker[' + n +
      '] "GET /api/rooms" status=200 ✓ größe=' + (n * 7) + '  ')
  return lines.join('\n') + '\n\n  end of log  '
}
/** Checks that a long message arrived whole and shows five lines until it is expanded. */
async function checkLongMessage(page, log) {
  const article = page.locator('article.message').filter({ hasText: log.slice(0, 30) })
  const text = article.locator('.message-text')
  await text.waitFor()
  assert.equal(await text.evaluate(el => el.textContent), log)
  const more = article.getByRole('button', { name: 'Show more', exact: true })
  await more.waitFor()
  const lines = () => text.evaluate(el => el.getBoundingClientRect().height / parseFloat(getComputedStyle(el).lineHeight))
  assert.ok(await lines() <= 5.1)
  await more.click()
  assert.ok(await lines() > 500)
  await article.getByRole('button', { name: 'Show less', exact: true }).click()
  assert.ok(await lines() <= 5.1)
  assert.equal(await more.getAttribute('aria-expanded'), 'false')
}
async function verifyImage(page, bytes) {
  const size = await page.evaluate(async (data) => {
    const bitmap = await createImageBitmap(new Blob([Uint8Array.from(data)], { type: 'image/png' }))
    const size = [bitmap.width, bitmap.height]
    bitmap.close()
    return size
  }, [...bytes])
  assert.deepEqual(size, [1, 1])
}

try {
  const hosts = []
  for (const mode of ['raw', 'png', 'websocket']) {
    const png = mode === 'png', socket = mode === 'websocket'
    const label = png ? 'PNG images' : socket ? 'WebSocket' : 'Raw HTTP'
    const host = await participant(), manual = await participant(mode), invitee = await participant(mode)
    hosts.push(host)
    const hostOptions = await openPanel(host, 'Connection options')
    const selector = hostOptions.getByLabel('Connection', { exact: true })
    assert.equal(await selector.inputValue(), 'auto')
    await selector.selectOption(mode)
    await closeLobbyPopover(hostOptions)
    const created = host.waitForResponse(r => r.url().endsWith('/create'))
    await submit(host)
    const hostConnection = await openPanel(host, 'Connection')
    await hostConnection.getByRole('status').getByText(label, { exact: true }).waitFor()
    const session = await (await created).json()
    assert.equal(session.transport, png ? 'png' : 'raw')
    assert.equal(Boolean(session.publicKey), png)
    await closePanel(host)
    const id = await roomId(host)
    const panel = await openPanel(host, 'Invite someone')
    await panel.getByLabel('Include room secret').uncheck()
    await panel.getByRole('button', { name: 'Show secret' }).click()
    const key = await panel.locator('#room-secret').innerText()
    await host.getByRole('button', { name: 'Copy reusable link' }).click()
    await host.getByRole('status').filter({ hasText: 'Invite link copied' }).waitFor()
    const invite = await host.evaluate(() => navigator.clipboard.readText())
    await closePanel(host)
    await invitee.goto(invite)
    // Every participant chooses its own connection; this one remembered it on the device.
    const inviteeOptions = await openPanel(invitee, 'Connection options')
    assert.equal(await inviteeOptions.getByLabel('Connection', { exact: true }).inputValue(), mode)
    await closeLobbyPopover(inviteeOptions)
    await invitee.getByLabel('Room secret', { exact: true }).fill(key)
    await submit(invitee)
    const inviteeConnection = await openPanel(invitee, 'Connection')
    await inviteeConnection.getByRole('status').getByText(label, { exact: true }).waitFor()
    await closePanel(invitee)
    await selectJoin(manual)
    const roomIdInput = manual.locator('#room')
    const keyInput = manual.getByLabel('Room secret', { exact: true })
    await roomIdInput.fill('  ' + id + '\u00a0')
    await keyInput.fill(' '.repeat(48) + key + '  ')
    await keyInput.blur()
    assert.equal(await roomIdInput.inputValue(), id)
    assert.equal(await keyInput.inputValue(), key)
    const joined = manual.waitForResponse(r => r.url().endsWith('/join') && r.ok())
    await submit(manual)
    const manualConnection = await openPanel(manual, 'Connection')
    await manualConnection.getByRole('status').getByText(label, { exact: true }).waitFor()
    await closePanel(manual)
    const member = await (await joined).json()
    if (png) assert.notEqual(member.publicKey, session.publicKey)
    await host.getByText('3 people', { exact: true }).waitFor()

    assert.notEqual(member.member, session.member)
    const wrongUrl = png ? new URL('/api/rooms/' + id + '/session', origin).href : pngUrl
    assert.equal((await host.request.fetch(wrongUrl, {
      method: png ? 'DELETE' : 'GET', headers: { Authorization: 'Bearer ' + session.token },
    })).status(), 409)

    const paths = []
    for (const page of [host, manual, invitee])
      page.on('request', r => paths.push(new URL(r.url()).pathname))
    const marker = 'Transport check ' + randomBytes(12).toString('hex')
    const isWrite = r => png ? r.url() === pngUrl && r.method() === 'POST' : r.url().includes('/messages/')
    if (socket) {
      // Commands travel as binary WebSocket frames; the message is sealed before it is sent.
      const before = frames.get(host).length
      await message(host, marker)
      await manual.getByText(marker, { exact: true }).waitFor()
      await invitee.getByText(marker, { exact: true }).waitFor()
      const sent = frames.get(host).slice(before)
      assert.ok(sent.some(f => f.includes('\nPUT\nmessages/')))
      for (const page of [host, manual, invitee])
        for (const frame of frames.get(page)) assert.ok(!frame.includes(marker))
    }
    const written = socket ? null : host.waitForResponse(r => isWrite(r.request()) && r.ok())
    if (!socket) await message(host, marker)
    const ack = await written
    await manual.getByText(marker, { exact: true }).waitFor()
    await invitee.getByText(marker, { exact: true }).waitFor()
    const packet = ack?.request()
    const data = packet?.postDataBuffer()
    if (!socket) assert.ok(!data.includes(marker))
    if (png) {
      assert.equal(ack.headers()['content-type'], 'image/png')
      await verifyImage(host, await ack.body())
      await verifyImage(host, data)
      const h = packet.headers()
      const headers = { Authorization: h.authorization, 'X-Room-Request': h['x-room-request'], 'Content-Type': 'image/png' }
      for (const field of ['x-after', 'x-presence', 'x-work', 'x-wait', 'x-file-size'])
        assert.equal(h[field], undefined)
      const corrupt = Buffer.from(data)
      corrupt[corrupt.length - 13] ^= 1
      const badImage = await host.request.post(pngUrl, { headers, data: corrupt })
      assert.equal(badImage.status(), 400)
      assert.equal(badImage.headers()['content-type'], 'image/png')
      // A second member cannot use the first member's encrypted request.
      const badSession = await host.request.post(pngUrl, {
        headers: { ...headers, Authorization: 'Bearer ' + member.token }, data,
      })
      assert.equal(badSession.status(), 400)
      let lostAck = false
      await host.route(pngUrl, async route => {
        if (lostAck || route.request().method() !== 'POST') return route.continue()
        lostAck = true
        assert.ok((await route.fetch()).ok())
        await route.abort()
      })
      const retry = 'PNG retry after a lost acknowledgement'
      await message(host, retry)
      await host.waitForFunction(() => document.querySelector('textarea').value === '')
      assert.ok(lostAck)
      await manual.getByText(retry, { exact: true }).waitFor()
      assert.equal(await manual.getByText(retry, { exact: true }).count(), 1)
      await host.unroute(pngUrl)
    }

    // A long paste arrives whole in every connection mode, with its whitespace, and short
    // messages have no control to show more.
    const log = longLog(mode)
    await message(host, log)
    for (const page of [host, manual, invitee]) await checkLongMessage(page, log)
    assert.equal(await manual.locator('article').filter({ hasText: marker })
      .getByRole('button', { name: 'Show more' }).count(), 0)
    if (mode === 'raw') {
      // A draft over the limit stays in the composer and cannot be sent.
      const composer = host.getByRole('textbox', { name: 'Message', exact: true })
      await composer.fill('x'.repeat(70_000))
      await host.getByText('68.4 KB of 64 KB. Shorten the message to send it.', { exact: true }).waitFor()
      assert.ok(await host.getByRole('button', { name: 'Send', exact: true }).isDisabled())
      await composer.press('Enter')
      assert.equal((await composer.inputValue()).length, 70_000)
      await composer.fill('x'.repeat(65_536))
      await host.getByText('64.0 KB of 64 KB', { exact: true }).waitFor()
      assert.ok(await host.getByRole('button', { name: 'Send', exact: true }).isEnabled())
      await composer.fill('')
      // A paste that would make the message too long is attached as a text file instead.
      const pasted = log.repeat(2)
      await composer.evaluate((field, text) => {
        const data = new DataTransfer()
        data.setData('text/plain', text)
        field.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }))
      }, pasted)
      await host.getByText('The pasted text is longer than 64 KB, so it will be shared as a file.', { exact: true }).waitFor()
      const tray = host.getByRole('list', { name: 'Attachments to send' })
      await tray.getByText(/^Pasted text .+\.txt$/).waitFor()
      assert.equal(await composer.inputValue(), '')
      await host.getByRole('button', { name: 'Send', exact: true }).click()
      const textFile = manual.locator('article').filter({ hasText: /Pasted text .+\.txt/ })
      const [saved] = await Promise.all([
        manual.waitForEvent('download'),
        textFile.getByRole('button', { name: 'Download', exact: true }).click(),
      ])
      assert.equal(await readFile(await saved.path(), 'utf8'), pasted)
      await textFile.getByText('SHA-256 verified', { exact: true }).waitFor()
      // Text files open in the conversation: the receiver's from its download, the sender's own
      // from the shared file.
      for (const page of [manual, host]) {
        const article = page.locator('article').filter({ hasText: /Pasted text .+\.txt/ })
        await article.getByRole('button', { name: /^Open Pasted text/ }).click()
        const viewer = page.getByRole('dialog', { name: /^Pasted text/ })
        const shown = viewer.locator('pre.text-view')
        await shown.waitFor()
        assert.equal(await shown.evaluate(el => el.textContent), pasted)
        await viewer.getByRole('button', { name: 'Close', exact: true }).click()
        await viewer.waitFor({ state: 'detached' })
      }
      // Another person's text file loads through the chunks when it is opened first.
      const notes = 'notes ' + randomBytes(4).toString('hex') + '.log'
      const noteText = 'line one\n\tindented ✓\n'.repeat(500)
      await host.locator('input[type=file]').setInputFiles({ name: notes, mimeType: 'text/plain', buffer: Buffer.from(noteText) })
      await host.getByRole('button', { name: 'Send', exact: true }).click()
      await invitee.locator('article').filter({ hasText: notes }).getByRole('button', { name: 'Open ' + notes }).click()
      const noteViewer = invitee.getByRole('dialog', { name: notes })
      await noteViewer.locator('pre.text-view').waitFor()
      assert.equal(await noteViewer.locator('pre.text-view').evaluate(el => el.textContent), noteText)
      await noteViewer.getByRole('button', { name: 'Close', exact: true }).click()
      assert.equal(await host.getByText('The pasted text is longer than 64 KB', { exact: false }).count(), 0)
    }

    const filename = mode + '-roundtrip.bin'
    const payload = randomBytes((png ? 8 : 2) * 1024 * 1024 + 91)
    await host.locator('input[type=file]').setInputFiles({ name: filename, mimeType: 'application/octet-stream', buffer: payload })
    await host.getByRole('button', { name: 'Send', exact: true }).click()
    const offer = invitee.locator('article').filter({ hasText: filename })
    // Slow the real download so the meter is observable, including within its first chunk.
    if (png) await invitee.setViewportSize({ width: 320, height: 640 })
    const network = await invitee.context().newCDPSession(invitee)
    await network.send('Network.enable')
    await network.send('Network.emulateNetworkConditions', {
      offline: false, latency: 0, downloadThroughput: 512 * 1024, uploadThroughput: -1,
    })
    const bar = offer.getByRole('progressbar', { name: 'Downloading ' + filename })
    const [download] = await Promise.all([
      invitee.waitForEvent('download'),
      (async () => {
        await offer.getByRole('button', { name: 'Download', exact: true }).click()
        await offer.getByText(/(?:KiB|MiB)\/s$/).waitFor()
        await offer.getByText(/sec left$/).waitFor()
        const percent = Number(await bar.getAttribute('value'))
        assert.ok(percent > 0 && percent < 100)
        assert.ok(await offer.evaluate(el => el.scrollWidth <= el.clientWidth))
        if (process.env.PS_SCREENSHOTS)
          await saveScreenshot(offer, process.env.PS_SCREENSHOTS + '/download-' + mode + '.webp')
      })(),
    ])
    await network.detach()
    assert.deepEqual(await readFile(await download.path()), payload)
    await offer.getByText('SHA-256 verified', { exact: true }).waitFor()
    assert.equal(await bar.count(), 0)
    if (png) {
      // Change one full chunk after the relay produces it. The recipient fetches that chunk
      // again and saves the original file.
      const damagedOffer = manual.locator('article').filter({ hasText: filename })
      let changed = 0, persistent = false
      await manual.route(pngUrl, async route => {
        if ((changed && !persistent) || route.request().method() !== 'GET') return route.continue()
        try {
          const response = await route.fetch()
          // Requests run in parallel; only the first full chunk is damaged unless it is persistent.
          if (Number(response.headers()['content-length']) <= 2 ** 20 || (changed && !persistent)) {
            await route.fulfill({ response })
            return
          }
          changed++
          const damaged = await response.body()
          damaged[60] ^= 1
          await route.fulfill({ response, body: damaged })
        } catch (error) {
          // Once a failed download aborts its other reads, their intercepted requests may already be gone.
          if (!/Route is already handled|has been closed/.test(error.message)) throw error
        }
      })
      const [recovered] = await Promise.all([
        manual.waitForEvent('download'),
        damagedOffer.getByRole('button', { name: 'Download', exact: true }).click(),
      ])
      assert.equal(changed, 1)
      assert.deepEqual(await readFile(await recovered.path()), payload)
      await damagedOffer.getByText('SHA-256 verified', { exact: true }).waitFor()
      // A chunk that stays damaged fails the download, and nothing is saved.
      let saved = false
      manual.once('download', () => { saved = true })
      persistent = true
      await damagedOffer.getByRole('button', { name: 'Download', exact: true }).click()
      await manual.getByRole('alert').filter({ hasText: 'Invalid room PNG' }).waitFor()
      assert.ok(changed >= 4 && !saved)
      await manual.unrouteAll({ behavior: 'wait' })
    }
    await invitee.goto('about:blank')
    await host.getByText('2 people', { exact: true }).waitFor({ timeout: 5000 })
    assert.ok(paths.length > 5)
    // File transfers load their worker scripts on first use; every other request is room traffic.
    for (const path of paths.filter(p => !/^\/assets\/(?:digest|receive|seal)\.worker-[\w-]+\.js$/.test(p)))
      assert.ok(png ? path === '/api/room.png' : path.startsWith('/api/rooms/' + id + '/'), path)

    const pollUrl = png ? pngUrl : new URL('/api/rooms/' + id + '/events', origin).href
    const rejoin = manual.waitForResponse(r => r.url().endsWith('/open') && r.ok())
    if (socket) {
      // End the membership on the relay. It closes the WebSocket, and the page rejoins.
      const ended = await manual.request.delete(new URL('/api/rooms/' + id + '/session', origin).href, {
        headers: { Authorization: 'Bearer ' + member.token },
      })
      assert.equal(ended.status(), 204)
    } else {
      // Simulate an expired membership on the next poll. The server supplies a fresh token and channel on rejoin.
      await manual.route(pollUrl, route => route.fulfill({ status: 410, body: 'Session ended.' }), { times: 1 })
      await message(host, 'Wake ' + mode)
    }
    const next = await (await rejoin).json()
    assert.equal(next.transport, png ? 'png' : 'raw')
    assert.notEqual(next.token, member.token)
    // The browser tab keeps its member ID across memberships.
    assert.equal(next.member, member.member)
    if (png) assert.notEqual(next.publicKey, member.publicKey)
    // The new membership continues after the last event the old one received: the message
    // that woke the failed poll still arrives, and no messages are reported missing.
    if (!socket) await manual.getByText('Wake ' + mode, { exact: true }).waitFor()
    await message(manual, 'Rejoined ' + mode)
    await host.getByText('Rejoined ' + mode, { exact: true }).waitFor()
    assert.equal(await manual.getByText('Reconnected. Some messages may be missing.').count(), 0)
    if (mode !== 'raw') {
      const rawOnly = 'Raw room still active ' + mode
      await message(hosts[0], rawOnly)
      await hosts[0].getByText(rawOnly, { exact: true }).waitFor()
      assert.equal(await host.getByText(rawOnly, { exact: true }).count(), 0)
    }
  }
  assert.deepEqual(faults, [])
  console.log('PASS: simultaneous Raw HTTP, PNG and WebSocket rooms, create, invite, manual join, wire formats, channel isolation, multi-chunk files, damaged chunk recovery, leave and rejoin.')
} finally {
  await browser.close()
}
