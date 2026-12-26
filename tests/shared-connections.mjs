// File transfers between tabs that share a browser's connections to the site, in every
// connection mode, over HTTP/1.1 and HTTP/2.
//
// Over HTTP/1.1 a browser opens at most six connections to a site, and all its tabs share them.
// A chunk read waits at the relay until the sender uploads the chunk. When the sender is a tab of
// the same browser, the reads must leave connections free for its poll and uploads; when they
// did not, every read waited the relay's 25 seconds and the download stalled. HTTP/2 carries all
// requests on one connection, so it keeps the full read window.
//
// Scenarios, each in a fresh browser:
// - a sender and one recipient in two tabs of one browser, for every protocol and every mode;
// - over HTTP/1.1, a sender and two, three and four recipients in tabs of one browser, downloading
//   at once. From four room tabs on, their parked polls and the reads would fill all six
//   connections, so only two tabs park a poll at a time;
// - over HTTP/1.1, a sender in another browser, whose recipient keeps the full window.
// Every download is checked byte for byte and must finish well within the relay's 25 seconds.
//
// PS_TEST_URL: HTTPS origin, or an http://127.0.0.1 origin, which only speaks HTTP/1.1.
// PS_SITE_KEY: site key when the relay requires one. PS_SHARED_SIZE: file size in bytes.
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { chromium } from 'playwright-core'
import { selectJoin, startRoom, roomCredentials, useConnection, withoutSavePicker } from './room-ui.mjs'
import { signIn } from './site-access.mjs'

const origin = new URL(process.env.PS_TEST_URL)
const size = Number(process.env.PS_SHARED_SIZE || 24 * 2 ** 20 + 17)
const content = randomBytes(size)
const expected = createHash('sha256').update(content).digest('hex')
const MODES = ['png', 'raw', 'websocket', 'auto']
/** The most chunk reads that tabs of one browser keep open over HTTP/1.1 for a sender in it. */
const LOCAL_READS = 2
/** Well below the relay's 25-second wait for a chunk, which a stalled read runs into. */
const LIMIT_SECONDS = 20
// Plain HTTP has no HTTP/2 in browsers. Over HTTPS, Chrome uses HTTP/2 unless it is turned off.
const protocols = origin.protocol === 'http:'
  ? [{ protocol: 'http/1.1', args: [] }]
  : [{ protocol: 'http/1.1', args: ['--disable-http2'] }, { protocol: 'h2', args: [] }]
const faults = []

async function scenario({ protocol, args, mode, recipients = 1, separate = false }) {
  const label = `${mode} over ${protocol}, ${recipients} recipient${recipients > 1 ? 's' : ''}, ` +
    (separate ? 'sender in another browser' : 'all in one browser')
  const browser = await chromium.launch({
    channel: process.env.CHROME_BIN ? undefined : 'chrome',
    executablePath: process.env.CHROME_BIN,
    args,
  })
  try {
    const context = async () => {
      const ctx = await browser.newContext({ ignoreHTTPSErrors: true, acceptDownloads: true })
      await withoutSavePicker(ctx)
      await useConnection(ctx, mode)
      return ctx
    }
    // Each Playwright context is a browser profile of its own, with its own connections.
    const senderContext = await context()
    const recipientContext = separate ? await context() : senderContext
    const signedIn = new Set()
    const open = async (ctx) => {
      const p = await ctx.newPage()
      p.on('pageerror', (e) => faults.push(label + ': ' + e.message))
      await p.goto(origin.href)
      if (!signedIn.has(ctx)) {
        if (process.env.PS_SITE_KEY) await signIn(p)
        else await p.getByRole('heading', { name: 'Room access' }).waitFor()
        signedIn.add(ctx)
      }
      return p
    }

    const host = await open(senderContext)
    const used = await host.evaluate(() => performance.getEntriesByType('navigation')[0].nextHopProtocol)
    assert.equal(used, protocol, label + ': page protocol')
    await startRoom(host)
    const { id, secret: key } = await roomCredentials(host)
    const guests = []
    for (let i = 0; i < recipients; i++) {
      const guest = await open(recipientContext)
      await selectJoin(guest)
      await guest.locator('#room').fill(id)
      await guest.locator('#secret').fill(key)
      await guest.locator('button[type=submit]').click()
      await guest.locator('.room-title h1').waitFor()
      guests.push(guest)
    }
    await host.getByText(`${recipients + 1} people`, { exact: true }).waitFor()
    // Use Chrome's monotonic clock. Resource Timing rounds each tab's time origin separately.
    const reads = []
    if (mode !== 'png') {
      for (const guest of guests) {
        const network = await recipientContext.newCDPSession(guest)
        const pending = new Map()
        network.on('Network.requestWillBeSent', ({ requestId, request, timestamp }) => {
          if (request.method === 'GET' && /\/files\/[^/]+\/chunks\//.test(request.url)) pending.set(requestId, timestamp)
        })
        network.on('Network.loadingFinished', ({ requestId, timestamp }) => {
          if (!pending.has(requestId)) return
          reads.push([pending.get(requestId), timestamp])
          pending.delete(requestId)
        })
        await network.send('Network.enable')
      }
    }
    await host.locator('input[type=file]').setInputFiles({ name: 'shared.bin', mimeType: 'application/octet-stream', buffer: content })
    await host.getByRole('button', { name: 'Send', exact: true }).click()
    for (const guest of guests) await guest.getByText('shared.bin', { exact: true }).waitFor()
    // The sender's tab goes to the background, as when the person switches tabs to download.
    await guests.at(-1).bringToFront()

    const start = Date.now()
    await Promise.all(guests.map(async (guest) => {
      const next = guest.waitForEvent('download', { timeout: 60000 })
      await guest.getByRole('button', { name: 'Download', exact: true }).click()
      const download = await next
      assert.equal(await download.failure(), null, label)
      const hash = createHash('sha256').update(await readFile(await download.path())).digest('hex')
      assert.equal(hash, expected, label + ': file content')
      await guest.getByText('SHA-256 verified', { exact: true }).waitFor()
    }))
    const seconds = (Date.now() - start) / 1000
    assert.ok(seconds < LIMIT_SECONDS, `${label}: the downloads took ${seconds} seconds`)
    // PNG requests carry no route in their URL, so only the other modes are counted.
    const edges = reads.flatMap(([from, to]) => [[from, 1], [to, -1]])
      .sort((a, b) => a[0] - b[0] || a[1] - b[1])
    let reading = 0, mostReading = 0
    for (const [, change] of edges) mostReading = Math.max(mostReading, reading += change)
    if (mode !== 'png') {
      assert.ok(reads.length >= Math.floor(size / 2 ** 20), `${label}: ${reads.length} chunk reads timed`)
      if (protocol === 'http/1.1' && !separate)
        assert.ok(mostReading <= LOCAL_READS, `${label}: ${mostReading} chunk reads open at once`)
      else
        assert.ok(mostReading > LOCAL_READS, `${label}: the read window stayed at ${mostReading}`)
    }
    console.log(`PASS: ${label}, ${size} bytes in ${seconds.toFixed(1)} s` +
      (mode === 'png' ? '.' : `, at most ${mostReading} chunk reads open.`))
  } finally {
    await browser.close()
  }
}

for (const { protocol, args } of protocols)
  for (const mode of MODES) await scenario({ protocol, args, mode })
const http1 = protocols[0]
for (const mode of MODES) await scenario({ ...http1, mode, recipients: 2 })
// With four and five room tabs, parked polls alone would fill the browser's connections.
for (const recipients of [3, 4])
  for (const mode of MODES) await scenario({ ...http1, mode, recipients })
for (const mode of MODES) await scenario({ ...http1, mode, separate: true })
assert.deepEqual(faults, [])
console.log('PASS: transfers between tabs sharing a browser\'s connections, in every mode over every protocol.')
