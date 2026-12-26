// PS_TEST_DIR must be a disposable directory with space for the source and both browser downloads.
// PS_TEST_SIZE: file size in bytes, 1 GiB and 17 bytes by default.
import assert from 'node:assert/strict'
import { joinRoom, startRoom, roomCredentials, useConnection, withoutSavePicker } from './room-ui.mjs'
import { signIn } from './site-access.mjs'
import { createReadStream } from 'node:fs'
import { mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises'
import { join, isAbsolute } from 'node:path'
import { createHash, randomBytes } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { chromium } from 'playwright-core'

const transport = process.argv[2] ?? 'raw'
assert.ok(['raw', 'png', 'websocket'].includes(transport))
const origin = new URL(process.env.PS_TEST_URL)
assert.equal(origin.protocol, 'https:')
assert.equal(origin.hostname, '127.0.0.1')
assert.ok(isAbsolute(process.env.PS_TEST_DIR || ''), 'Set PS_TEST_DIR to an absolute scratch path')
const dir = await mkdtemp(join(process.env.PS_TEST_DIR, 'large-file-'))
const size = Number(process.env.PS_TEST_SIZE || 2 ** 30 + 17)
const sizeLabel = (size / 2 ** 30).toFixed(2) + ' GiB'
const file = join(dir, 'live-transfer.bin')
const browsers = [],
  pages = [],
  counters = [],
  faults = []
const container = process.env.PS_RELAY_CONTAINER
const inspect = () => JSON.parse(execFileSync('docker', ['inspect', container], { encoding: 'utf8' }))[0]
const mem = (metric) =>
  Number(
    execFileSync('docker', ['exec', container, 'cat', '/sys/fs/cgroup/memory.' + metric], {
      encoding: 'utf8',
    }).trim()
  )
const shaFile = async (path) => {
  const hash = createHash('sha256')
  for await (const part of createReadStream(path)) hash.update(part)
  return hash.digest('hex')
}
// Only full-sized PNG responses can be identified as file data by length alone.
// The independent hashes below also verify the short final chunk.
function isChunkRead(response) {
  if (!response.ok() || response.request().method() !== 'GET') return false
  if (transport !== 'png') return response.url().includes('/chunks/')
  return new URL(response.url()).pathname === '/api/room.png' &&
    Number(response.headers()['content-length']) > 2 ** 20
}

let monitor
try {
  const sourceHash = createHash('sha256'),
    handle = await open(file, 'wx')
  try {
    for (let offset = 0; offset < size; offset += 4 * 2 ** 20) {
      const block = randomBytes(Math.min(4 * 2 ** 20, size - offset))
      await handle.writeFile(block)
      sourceHash.update(block)
    }
  } finally {
    await handle.close()
  }
  const expected = sourceHash.digest('hex')
  const baseline = container ? { info: inspect(), bytes: mem('current') } : null
  let observedPeak = baseline?.bytes || 0
  console.log('Source:', size, 'bytes, SHA-256', expected)
  for (let i = 0; i < 4; i++) {
    // A persistent profile has disk-backed storage. Off-the-record contexts keep origin-private
    // files in memory with a small quota, which a download of several GiB exceeds.
    const ctx = await chromium.launchPersistentContext(join(dir, 'profile-' + i), {
      channel: process.env.CHROME_BIN ? undefined : 'chrome',
      executablePath: process.env.CHROME_BIN,
      downloadsPath: dir,
      ignoreHTTPSErrors: true,
      acceptDownloads: true,
    })
    browsers.push(ctx)
    await withoutSavePicker(ctx)
    // Every participant uses the connection mode under test.
    await useConnection(ctx, transport)
    const p = ctx.pages()[0] ?? await ctx.newPage()
    pages.push(p)
    counters[i] = { get: 0, put: 0 }
    p.on('response', (r) => {
      if (isChunkRead(r)) counters[i].get++
      if (r.ok() && r.request().method() === 'PUT' && r.url().includes('/chunks/')) counters[i].put++
    })
    p.on('pageerror', (e) => faults.push(e.message))
    await p.goto(origin.href)
    await signIn(p)
  }
  const [host, first, second, observer] = pages
  await startRoom(host)
  const { id, secret: key } = await roomCredentials(host)
  for (const p of [first, second, observer]) {
    await p.goto(origin.href + '#room=' + id)
    await p.waitForFunction(() => !location.hash)
    await p.getByLabel('Room secret', { exact: true }).fill(key)
    await p.locator('button[type=submit]').click()
    await p.locator('.room-title h1').waitFor()
  }
  await host.getByText('4 people', { exact: true }).waitFor()
  await host.locator('input[type=file]').setInputFiles(file)
  await host.getByRole('button', { name: 'Send', exact: true }).click()
  for (const p of [first, second, observer])
    await p.getByText('live-transfer.bin', { exact: true }).waitFor({ timeout: 120000 })
  // Decode the Base58 checksum displayed by the app and compare with Node's independent SHA-256.
  const encoded = await observer.locator('.attachment code').textContent()
  let n = 0n
  for (const c of encoded) {
    const digit = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'.indexOf(c)
    assert.ok(digit >= 0)
    n = n * 58n + BigInt(digit)
  }
  assert.equal(n.toString(16).padStart(64, '0'), expected)
  const start = Date.now()
  monitor = setInterval(() => {
    if (container) observedPeak = Math.max(observedPeak, mem('current'))
    console.log(
      'Verified relay responses:',
      counters[1].get,
      counters[2].get,
      'chunks,',
      Math.round(observedPeak / 2 ** 20),
      'MiB sampled peak'
    )
  }, 15000)
  await second.clock.install()
  const download = async (p) => {
    const next = p.waitForEvent('download', { timeout: 20 * 60000 })
    await p.getByRole('button', { name: 'Download', exact: true }).click()
    const d = await next
    assert.equal(await d.failure(), null)
    assert.equal(d.suggestedFilename(), 'live-transfer.bin')
    assert.equal(await shaFile(await d.path()), expected)
    await p.getByText('SHA-256 verified', { exact: true }).waitFor()
  }
  await Promise.all([
    download(first),
    download(second),
    (async () => {
      await first.waitForResponse(isChunkRead)
      await observer.getByRole('textbox', { name: 'Message' }).fill('Chat during large transfer')
      await observer.getByRole('button', { name: 'Send', exact: true }).click()
      await host.getByText('Chat during large transfer', { exact: true }).waitFor()
    })(),
  ])
  const count = transport === 'png' ? Math.floor(size / 2 ** 20) : Math.ceil(size / 2 ** 20)
  assert.equal(counters[1].get, count)
  assert.equal(counters[2].get, count)
  assert.equal(counters[3].get, 0)
  if (transport !== 'png') assert.ok(counters[0].put >= count && counters[0].put <= count * 2)
  assert.deepEqual(faults, [])
  const elapsedMs = Date.now() - start
  const elapsed = (elapsedMs / 1000).toFixed(1)
  if (container) {
    const info = inspect(),
      peak = mem('peak')
    assert.equal(info.Id, baseline.info.Id)
    assert.equal(info.State.StartedAt, baseline.info.State.StartedAt)
    assert.equal(info.RestartCount, baseline.info.RestartCount)
    assert.ok(info.State.Running && !info.State.OOMKilled)
    assert.ok(peak < info.HostConfig.Memory)
    console.log(
      'Container memory bytes: baseline',
      baseline.bytes,
      'cgroup peak',
      peak,
      'limit',
      info.HostConfig.Memory
    )
  }
  console.log(
    'PASS:', transport, 'room, two verified downloads of',
    size,
    'bytes, one opt-out, chat remained live;',
    elapsed,
    'seconds.',
    JSON.stringify(counters)
  )
  if (process.env.PS_TEST_RAW_TIMING) {
    const timingFile = process.env.PS_TEST_RAW_TIMING
    if (transport === 'raw') await writeFile(timingFile, String(elapsedMs))
    else {
      const baselineMs = Number(await readFile(timingFile, 'utf8'))
      const ratio = elapsedMs / baselineMs
      assert.ok(Number.isFinite(ratio) && baselineMs > 0)
      const name = transport === 'png' ? 'PNG' : 'WebSocket'
      console.log(`${name} / Raw elapsed time: ${ratio.toFixed(2)}x for two verified ${sizeLabel} downloads.`)
      if (process.env.PS_TEST_MAX_PNG_RATIO && transport === 'png')
        assert.ok(ratio <= Number(process.env.PS_TEST_MAX_PNG_RATIO), 'PNG exceeded the configured time ratio')
    }
  }
  clearInterval(monitor)
  const temporaryFiles = async (p) => p.evaluate(async () => {
    const root = await navigator.storage.getDirectory()
    const dir = await root.getDirectoryHandle('private-square-downloads')
    return Array.fromAsync(dir.keys())
  })
  const waitForRemoval = p => p.waitForFunction(async () => {
    const root = await navigator.storage.getDirectory()
    const dir = await root.getDirectoryHandle('private-square-downloads')
    return (await Array.fromAsync(dir.keys())).length === 0
  })
  const previous = await temporaryFiles(first)
  assert.equal(previous.length, 1)
  assert.equal((await temporaryFiles(second)).length, 1)
  await second.clock.fastForward(600001)
  await waitForRemoval(second)

  const name = 'replacement.bin'
  await host.locator('input[type=file]').setInputFiles({
    name, mimeType: 'application/octet-stream', buffer: Buffer.alloc(8 * 2 ** 20 + 1),
  })
  await host.getByRole('button', { name: 'Send', exact: true }).click()
  const article = first.locator('article').filter({ hasText: name })
  const [replacement] = await Promise.all([
    first.waitForEvent('download'),
    article.getByRole('button', { name: 'Download', exact: true }).click(),
  ])
  assert.equal(await replacement.failure(), null)
  const remaining = await temporaryFiles(first)
  assert.equal(remaining.length, 1)
  assert.notEqual(remaining[0], previous[0])
  await article.getByRole('button', { name: 'Remove temporary copy' }).click()
  await waitForRemoval(first)
  console.log('PASS: large temporary copies released on replacement, explicit removal and timeout.')
  if (process.env.PS_RESTART_TEST === '1') {
    assert.ok(container)
    execFileSync('docker', ['restart', container])
    // A restart can change an automatically assigned host port.
    const address = execFileSync('docker', ['port', container, '8443/tcp'], { encoding: 'utf8' }).trim().split('\n')[0]
    const restarted = new URL('https://' + address)
    const access = new URL('/api/access/session', restarted).href
    let ready = false
    for (let i = 0; i < 30; i++) {
      const response = await observer.request.get(access, { timeout: 1000 }).catch(() => null)
      if (response?.status() === 401) {
        ready = true
        break
      }
      await new Promise(resolve => setTimeout(resolve, 250))
    }
    assert.ok(ready, 'The restarted container did not require sign-in')
    await observer.goto(restarted.href)
    await signIn(observer)
    await joinRoom(observer, id, key)
    await observer.getByRole('button', { name: 'Open it again' }).click()
    // The restart ended the room; the same ID and secret open it again, empty.
    await observer.getByRole('heading', { name: 'Room opened again', exact: true }).waitFor()
    assert.equal(await observer.locator('article').count(), 0)
    console.log('PASS: container restart cleared rooms, and the previous room ID and secret opened the room again.')
  }
} finally {
  clearInterval(monitor)
  await Promise.allSettled(browsers.map((b) => b.close()))
  await rm(dir, { recursive: true, force: true })
}
