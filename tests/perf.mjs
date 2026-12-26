// Latency and throughput between two independent Chrome processes in one room.
// PS_TEST_URL: HTTPS origin. PS_TEST_DIR: absolute scratch directory for the test file.
// PS_PERF_SIZE: file size in MiB (default 256). PS_PERF_MESSAGES: messages per condition (default 15).
// PS_PERF_TRANSPORTS: comma-separated connection modes (default raw,png,websocket).
// PS_PERF_CONDITIONS: comma-separated "rtt/mbit" pairs emulated by Chrome, for example "0/0,40/0,100/0,40/200".
//   rtt is added per request in milliseconds; mbit caps each direction, 0 for no cap.
// PS_PERF_LABEL: name for the network path, for example a real delay applied outside Chrome.
// PS_PERF_OUT: optional JSON Lines file to append results to.
import assert from 'node:assert/strict'
import { appendFile, mkdtemp, open, rm } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { chromium } from 'playwright-core'
import { startRoom, roomCredentials, useConnection, withoutSavePicker } from './room-ui.mjs'
import { signIn } from './site-access.mjs'

const origin = new URL(process.env.PS_TEST_URL)
assert.ok(isAbsolute(process.env.PS_TEST_DIR || ''), 'Set PS_TEST_DIR to an absolute scratch path')
const size = Number(process.env.PS_PERF_SIZE || 256) * 2 ** 20
const messages = Number(process.env.PS_PERF_MESSAGES || 15)
const transports = (process.env.PS_PERF_TRANSPORTS || 'raw,png,websocket').split(',')
const conditions = (process.env.PS_PERF_CONDITIONS || '0/0,40/0,100/0').split(',').map((c) => {
  const [rtt, mbit] = c.split('/').map(Number)
  return { rtt, mbit }
})
const label = process.env.PS_PERF_LABEL || 'local'
const dir = await mkdtemp(join(process.env.PS_TEST_DIR, 'perf-'))
const file = join(dir, 'perf.bin')
const handle = await open(file, 'wx')
for (let offset = 0; offset < size; offset += 4 * 2 ** 20)
  await handle.writeFile(randomBytes(Math.min(4 * 2 ** 20, size - offset)))
await handle.close()

const quantile = (values, q) => {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]
}
const launch = () => chromium.launch({
  channel: process.env.CHROME_BIN ? undefined : 'chrome',
  executablePath: process.env.CHROME_BIN,
  downloadsPath: dir,
})
const browsers = [await launch(), await launch()]
const results = []
try {
  async function page(browser, transport) {
    const ctx = await browser.newContext({ ignoreHTTPSErrors: true, acceptDownloads: true,
      permissions: ['clipboard-read', 'clipboard-write'] })
    await withoutSavePicker(ctx)
    // Both participants use the connection mode under test.
    await useConnection(ctx, transport)
    const p = await ctx.newPage()
    p.on('pageerror', (e) => console.error('Page error:', e.message))
    await p.goto(origin.href)
    if (process.env.PS_SITE_KEY) await signIn(p)
    else await p.getByRole('heading', { name: 'Room access' }).waitFor()
    // Record when each message text first appears, using the page clock (shared with the other process).
    await p.evaluate(() => {
      window.perfSeen = {}
      new MutationObserver(() => {
        for (const el of document.querySelectorAll('.message-text'))
          window.perfSeen[el.textContent] ??= Date.now()
      }).observe(document.body, { childList: true, subtree: true, characterData: true })
    })
    return p
  }
  for (const transport of transports) {
    const [host, guest] = [await page(browsers[0], transport), await page(browsers[1], transport)]
    await startRoom(host)
    const { id, secret: key } = await roomCredentials(host)
    await guest.goto(origin.href + '#room=' + id)
    await guest.waitForFunction(() => !location.hash)
    await guest.getByLabel('Room secret', { exact: true }).fill(key)
    await guest.locator('button[type=submit]').click()
    await guest.locator('.room-title h1').waitFor()
    await host.getByText('2 people', { exact: true }).waitFor()
    const sessions = [await host.context().newCDPSession(host), await guest.context().newCDPSession(guest)]
    for (const s of sessions) await s.send('Network.enable')

    for (const { rtt, mbit } of conditions) {
      const rate = mbit ? (mbit * 1e6) / 8 : -1
      for (const s of sessions)
        await s.send('Network.emulateNetworkConditions', {
          offline: false, latency: rtt, downloadThroughput: rate, uploadThroughput: rate,
        })
      // Let parked polls renew under the new conditions.
      await new Promise((resolve) => setTimeout(resolve, 500 + 2 * rtt))
      const own = [], remote = []
      for (let i = 0; i < messages; i++) {
        const text = `perf ${transport} ${rtt} ${i} ${randomBytes(4).toString('hex')}`
        const box = host.getByRole('textbox', { name: 'Message', exact: true })
        await box.fill(text)
        const sent = await host.evaluate(() => Date.now())
        await host.getByRole('button', { name: 'Send', exact: true }).click()
        await guest.waitForFunction((t) => window.perfSeen[t], text, { polling: 'raf', timeout: 60000 })
        await host.waitForFunction((t) => window.perfSeen[t], text, { polling: 'raf', timeout: 60000 })
        const [seenHost, seenGuest] = await Promise.all([host, guest].map((p) => p.evaluate((t) => window.perfSeen[t], text)))
        own.push(seenHost - sent)
        remote.push(seenGuest - sent)
        await new Promise((resolve) => setTimeout(resolve, 100))
      }

      const offers = guest.locator('article').filter({ hasText: 'perf.bin' })
      const offer = offers.nth(await offers.count())
      const started = Date.now()
      // A path keeps the file on disk instead of in test memory.
      await host.locator('input[type=file]').setInputFiles(file)
      await host.getByRole('button', { name: 'Send', exact: true }).click()
      await offer.getByRole('button', { name: 'Download', exact: true }).waitFor({ timeout: 300000 })
      const offered = Date.now()
      const saved = guest.waitForEvent('download', { timeout: 3600000 })
      // Time to first byte: from the click until the first chunk has fully arrived, and until the
      // progress bar first shows received data. PNG requests all share one path, so a chunk is
      // recognised by its size.
      const firstChunk = new Promise((resolve) => {
        const timeout = setTimeout(() => finish(NaN), 300000)
        const finish = (at) => {
          clearTimeout(timeout)
          guest.off('requestfinished', seen)
          resolve(at)
        }
        const seen = async (request) => {
          const at = Date.now()
          if (!/\/chunks\/\d+(?:\/fresh)?$|\/room\.png$/.test(new URL(request.url()).pathname)) return
          const { responseBodySize } = await request.sizes()
          if (responseBodySize >= 2 ** 16) finish(at)
        }
        guest.on('requestfinished', seen)
      })
      const clicked = Date.now()
      await offer.getByRole('button', { name: 'Download', exact: true }).click()
      await offer.locator('progress').evaluate((bar) => new Promise((resolve) => {
        const check = () => (bar.value > 0 || !bar.isConnected ? resolve() : requestAnimationFrame(check))
        check()
      })).catch(() => {})
      const shown = Date.now()
      const firstByte = await firstChunk
      const download = await saved
      assert.equal(await download.failure(), null)
      await offer.getByText('SHA-256 verified', { exact: true }).waitFor({ timeout: 3600000 })
      const done = Date.now()
      await download.delete()
      await offer.getByRole('button', { name: 'Remove temporary copy' }).click().catch(() => {})
      const transferSeconds = (done - offered) / 1000
      const result = {
        label, transport, rtt, mbit, sizeMiB: size / 2 ** 20,
        messageOwnMedianMs: quantile(own, 0.5), messageOwnP95Ms: quantile(own, 0.95),
        messageMedianMs: quantile(remote, 0.5), messageP95Ms: quantile(remote, 0.95),
        offerSeconds: (offered - started) / 1000,
        firstByteMs: firstByte - clicked,
        firstProgressMs: shown - clicked,
        transferSeconds,
        totalSeconds: (done - started) / 1000,
        throughputMiBs: Number((size / 2 ** 20 / transferSeconds).toFixed(1)),
      }
      results.push(result)
      console.log(JSON.stringify(result))
      if (process.env.PS_PERF_OUT) await appendFile(process.env.PS_PERF_OUT, JSON.stringify(result) + '\n')
    }
    await host.context().close()
    await guest.context().close()
  }
  console.log('\n| path | transport | RTT ms | cap Mbit/s | own msg p50 | msg p50 / p95 ms | offer s | first byte ms | progress shown ms | transfer s | total s | MiB/s |')
  console.log('|---|---|---|---|---|---|---|---|---|---|---|---|')
  for (const r of results)
    console.log(`| ${r.label} | ${r.transport} | ${r.rtt} | ${r.mbit || '-'} | ${r.messageOwnMedianMs} | ` +
      `${r.messageMedianMs} / ${r.messageP95Ms} | ${r.offerSeconds} | ${r.firstByteMs} | ${r.firstProgressMs} | ${r.transferSeconds} | ${r.totalSeconds} | ` +
      `${r.throughputMiBs} |`)
} finally {
  await Promise.allSettled(browsers.map((b) => b.close()))
  await rm(dir, { recursive: true, force: true })
}
