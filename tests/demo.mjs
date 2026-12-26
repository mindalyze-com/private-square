import assert from 'node:assert/strict'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { chromium } from 'playwright-core'
import { closePanel, openPanel, joinRoom, startRoom, useConnection } from './room-ui.mjs'

const origin = new URL(process.env.PS_TEST_URL)
const { joinTransport } = await import(pathToFileURL(join(process.env.PS_TEST_SOURCE, 'client/src/transport.ts')))
const fetchOrigin = (path, options) => fetch(new URL(path, origin), options)
globalThis.location = origin
const { policy } = await (await fetchOrigin('/api/access/session')).json()
assert.equal(policy.demoMode, true)
assert.equal(policy.maxRoomMembers, 3)
assert.equal(policy.roomLifetimeMinutes, 1)
assert.equal(policy.maxRoomMessages, 30)
assert.equal(policy.maxMessageBytes, 10240)
assert.equal(policy.fileSharing, false)
assert.equal(policy.remoteFetch, false)

// Use the normal transport clients directly so the server sees requests the UI would block.
const realFetch = globalThis.fetch
const rid = '1'.repeat(16), proof = '1'.repeat(32)
const file = '1'.repeat(15) + '2'
const requireCode = (status, code) => (error) => error.status === status && (code === undefined || error.code === code)
const peers = []
let socket
try {
  globalThis.fetch = (path, options) => realFetch(new URL(path, origin), options)
  for (const [index, mode] of ['raw', 'png', 'websocket'].entries()) {
    const peer = await joinTransport({
      id: rid, proof, action: index === 0 ? 'create' : 'join', selected: mode === 'png' ? 'png' : 'raw',
    })
    peers.push(peer)
    if (mode === 'websocket') {
      socket = peer.connectSocket(peer.cursor, -1, -1)
      await socket.ready
    }
    await assert.rejects(peer.transport.request('files/' + file, 'PUT', { headers: { 'X-File-Size': 1 } }),
      requireCode(403, 'file_sharing_disabled'))
    await assert.rejects(peer.transport.request('remote-fetch/' + file, 'PUT', { body: new Uint8Array(64) }),
      requireCode(403))
    const endpoint = 'messages/' + '1'.repeat(15) + (index + 3)
    await assert.rejects(peer.transport.request(endpoint, 'PUT', { body: new Uint8Array(policy.maxMessageBytes + 1) }),
      requireCode(413))
    await peer.transport.request(endpoint, 'PUT', { body: new Uint8Array(policy.maxMessageBytes) })
  }
  console.log('PASS: Raw HTTP, PNG and WebSocket enforce the encrypted size limit and refuse file and remote fetch commands.')
} finally {
  if (socket) {
    socket.close()
    await socket.closed
  }
  await Promise.all(peers.map(peer => peer.transport.request('session', 'DELETE')))
  globalThis.fetch = realFetch
}

const browser = await chromium.launch({
  channel: process.env.CHROME_BIN ? undefined : 'chrome',
  executablePath: process.env.CHROME_BIN,
})
const faults = []
try {
  async function tab(mode, mobile = false) {
    const context = await browser.newContext({
      ignoreHTTPSErrors: true,
      isMobile: mobile, hasTouch: mobile,
      viewport: mobile ? { width: 390, height: 844 } : { width: 1200, height: 860 },
      permissions: ['clipboard-read', 'clipboard-write'],
    })
    await useConnection(context, mode)
    const page = await context.newPage()
    page.on('pageerror', error => faults.push(error.message))
    await page.goto(origin.href)
    await page.getByText('Public demo · Up to 3 people · 1 minute · 30 messages · Text only', { exact: true }).waitFor()
    return page
  }
  const [host, phone, png, fourth] = await Promise.all([tab('raw'), tab('websocket', true), tab('png'), tab('raw')])
  console.log('Browser build: ' + await host.locator('.build-info').innerText())
  const live = [host, phone, png]
  const admission = host.waitForResponse(r => r.url().endsWith('/create') && r.ok())
  await startRoom(host)
  const created = await admission
  const roomUrl = new URL('./', created.url())
  const { messagesRemaining } = await created.json()
  assert.equal(messagesRemaining, 30)
  const invite = await openPanel(host, 'Invite someone')
  assert.equal(await invite.getByLabel('Include room secret').isChecked(), true)
  assert.equal(await invite.getByLabel('Reusable link').count(), 0)
  assert.equal(await invite.getByLabel('Include site pass').count(), 0)
  await invite.getByRole('button', { name: 'Copy room link' }).click()
  await invite.getByRole('status').filter({ hasText: 'Invite link copied' }).waitFor()
  const link = await host.evaluate(() => navigator.clipboard.readText())
  const params = new URLSearchParams(new URL(link).hash.slice(1))
  assert.deepEqual([...params.keys()], ['room', 'secret'])
  await closePanel(host)
  await Promise.all([phone, png].map(page => joinRoom(page, params.get('room'), params.get('secret'))))
  await Promise.all(live.map(page => page.getByText('3 of 3 people', { exact: true }).waitFor()))
  await joinRoom(fourth, params.get('room'), params.get('secret'))
  await fourth.getByRole('alert').filter({ hasText: /^The room is full\.$/ }).waitFor()
  assert.equal(await phone.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true)

  for (const mode of ['png', 'raw']) {
    const details = host.getByRole('button', { name: 'Room details', exact: true })
    const connection = await openPanel(host, await details.isVisible() ? 'Room details' : 'Connection')
    const rejoined = host.waitForResponse(r => r.url().endsWith('/join') && r.ok())
    await connection.getByLabel('Connection mode', { exact: true }).selectOption(mode)
    const next = await (await rejoined).json()
    assert.equal(next.created, undefined)
    assert.ok(next.lifetimeRemainingMs < 60000)
    assert.equal(next.messagesRemaining, 30)
    await closePanel(host)
    await host.getByText('3 of 3 people', { exact: true }).waitFor()
  }

  const message = page => page.getByRole('textbox', { name: 'Message', exact: true })
  const send = page => page.getByRole('button', { name: 'Send', exact: true })
  const encryptedSize = 68 + new TextEncoder().encode(JSON.stringify({ text: '"'.repeat(5106) })).length
  await message(host).fill('"'.repeat(5106))
  await host.getByText(encryptedSize + ' of 10240 bytes encrypted. Shorten the message to send it.', { exact: true }).waitFor()
  assert.equal(await send(host).isDisabled(), true)
  await message(host).fill('')
  assert.equal(await host.getByRole('button', { name: 'Attach file' }).count(), 0)
  await message(host).evaluate(field => {
    const data = new DataTransfer()
    data.items.add(new File(['demo'], 'demo.txt', { type: 'text/plain' }))
    field.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }))
  })
  await host.getByText('This demo room is text only.', { exact: true }).waitFor()
  await host.locator('.workspace').evaluate(field => {
    const data = new DataTransfer()
    data.items.add(new File(['demo'], 'demo.txt', { type: 'text/plain' }))
    field.dispatchEvent(new DragEvent('drop', { dataTransfer: data, bubbles: true, cancelable: true }))
  })
  await host.getByText('This demo room is text only.', { exact: true }).waitFor()

  for (let number = 1; number <= 30; number++) {
    const page = live[(number - 1) % live.length]
    const text = 'Demo message ' + number
    await message(page).fill(text)
    if (page === phone) await send(page).tap()
    else await send(page).click()
    await Promise.all(live.map(reader => reader.getByRole('log').getByText(text, { exact: true }).waitFor()))
  }
  for (const page of live) {
    await page.getByText('This demo room has used all 30 messages. You can read the conversation until the room closes.',
      { exact: true }).waitFor()
    assert.equal(await message(page).count(), 0)
  }
  console.log('PASS: Three browsers see the same final message and quota. A fourth cannot join.')

  // The one-minute override keeps this check short. The relay, not a browser timer, rejects
  // both a new admission and an automatic reconnect after the original deadline.
  await Promise.all(live.map(page => page.getByText('This demo room has ended after 1 minute.', { exact: true })
    .waitFor({ timeout: 75000 })))
  for (const page of live) {
    assert.equal(await page.getByText('Reconnecting', { exact: true }).count(), 0)
    await page.getByRole('log').getByText('Demo message 30', { exact: true }).waitFor()
  }
  const roomHeaders = { authorization: (await created.request().allHeaders()).authorization, 'X-Room-Protocol': '2' }
  for (const route of ['join', 'open']) {
    const refused = await fourth.request.post(new URL(route, roomUrl).href, { headers: roomHeaders })
    assert.equal(refused.status(), 410)
    assert.equal((await refused.json()).code, 'room_expired')
  }
  const legacy = await fourth.request.post(new URL('open', roomUrl).href,
    { headers: { authorization: roomHeaders.authorization } })
  assert.equal(legacy.status(), 426)
  assert.match(await legacy.text(), /Reload/)
  // An explicit reopen through the original link starts an empty room under the same limits.
  await fourth.goto(link)
  await fourth.getByText('This invite has everything you need').waitFor()
  await fourth.getByRole('button', { name: 'Join room', exact: true }).click()
  await fourth.getByRole('alert').filter({ hasText: 'This demo room has ended' }).waitFor()
  const reopened = fourth.waitForResponse(r => r.url() === new URL('create', roomUrl).href && r.ok())
  await fourth.getByRole('button', { name: 'Open it again' }).click()
  const next = await (await reopened).json()
  assert.equal(next.messagesRemaining, 30)
  assert.ok(next.lifetimeRemainingMs > 0 && next.lifetimeRemainingMs <= 60000)
  await fourth.locator('.reopen-note').waitFor()
  assert.equal(await fourth.locator('article').count(), 0)
  const settings = await openPanel(fourth, 'Room settings')
  await settings.getByRole('button', { name: 'Leave room' }).click()
  console.log('PASS: the open demo link reopens an expired room with a new deadline and message allowance.')
  await phone.getByRole('button', { name: 'Start a new room' }).tap()
  const nextInvite = phone.getByRole('dialog', { name: 'Invite someone', exact: true })
  assert.equal(await nextInvite.getByLabel('Include room secret').isChecked(), true)
  await nextInvite.getByRole('button', { name: 'Copy room link' }).tap()
  await nextInvite.getByRole('status').filter({ hasText: 'Invite link copied' }).waitFor()
  const nextRoom = new URLSearchParams(new URL(await phone.evaluate(() => navigator.clipboard.readText())).hash.slice(1))
  // Closed rooms and the explicit reopen all count against this address.
  const started = await fourth.request.post(new URL('/api/rooms/' + '1'.repeat(15) + 'A/create', origin).href,
    { headers: roomHeaders })
  assert.equal(started.status(), 200)
  const limited = fourth.waitForResponse(r => r.url().endsWith('/create') && r.status() === 429)
  await startRoom(fourth)
  const refusal = await limited
  assert.equal((await refusal.json()).code, 'creator_hourly_limit')
  assert.ok(Number(refusal.headers()['retry-after']) > 0)
  await fourth.getByRole('alert').filter({ hasText: /You can create another room in/ }).waitFor()
  await joinRoom(fourth, nextRoom.get('room'), nextRoom.get('secret'))
  await fourth.getByText('2 of 3 people', { exact: true }).waitFor()
  assert.deepEqual(faults, [])
  console.log(`PASS: Timed reconnection, expiry, starting a new room, and joining while creation is limited. Chromium ${browser.version()}, 1200x860 desktop and 390x844 touch.`)
} finally {
  await browser.close()
}
