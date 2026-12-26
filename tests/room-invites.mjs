// Run on an isolated site with PS_ROOM_INVITES_ONLY=1 and file sharing.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { chromium } from 'playwright-core'
import { closePanel, openPanel, startRoom, submitRoom, useConnection, withoutSavePicker } from './room-ui.mjs'
import { signIn } from './site-access.mjs'

const origin = new URL(process.env.PS_TEST_URL)
assert.equal(origin.protocol, 'https:')
const browser = await chromium.launch({ channel: 'chrome' })
const options = { ignoreHTTPSErrors: origin.hostname === '127.0.0.1' }
const contexts = []
const pages = []
const makeContext = async (phone = false) => {
  const context = await browser.newContext({
    ...options, isMobile: phone, hasTouch: phone,
    viewport: phone ? { width: 390, height: 844 } : { width: 1200, height: 860 },
  })
  contexts.push(context)
  context.setDefaultTimeout(15000)
  await withoutSavePicker(context)
  await useConnection(context, phone ? 'websocket' : 'raw')
  return context
}
const headers = { 'X-Private-Square': '1', 'X-Room-Protocol': '2' }
const endpoint = (path) => new URL(path, origin).href
try {
  const owner = await makeContext()
  const guest = await makeContext(true)
  const host = await owner.newPage()
  assert.equal((await guest.request.get(endpoint('/api/access/session'))).status(), 401)
  await host.goto(origin.href)
  await signIn(host)
  const ownerSession = await owner.request.get(endpoint('/api/access/session'))
  assert.equal(ownerSession.headers()['x-private-square-room-invites'], '1')
  const { policy } = await ownerSession.json()
  assert.ok(!policy.demoMode && policy.fileSharing && policy.remoteFetch)
  assert.equal(policy.roomLifetimeMinutes, undefined)
  assert.equal(policy.maxRoomMessages, undefined)
  assert.equal((await owner.request.post(endpoint('/api/access/pass'), { headers })).status(), 403)
  await host.evaluate(() => Object.defineProperty(navigator, 'clipboard', {
    value: { writeText: async text => { window.copiedInvite = text } },
  }))
  await startRoom(host)
  pages.push(host)
  const panel = await openPanel(host, 'Invite someone')
  assert.equal(await panel.getByRole('switch', { name: 'Reusable link' }).count(), 0)
  await panel.getByRole('button', { name: 'Copy room link' }).click()
  await panel.getByText('Invite link copied.').waitFor()
  const link = await host.evaluate(() => window.copiedInvite)
  const fragment = new URLSearchParams(new URL(link).hash.slice(1))
  assert.ok(fragment.has('invite') && fragment.has('secret') && !fragment.has('site-key'))
  await closePanel(host)

  const phone = await guest.newPage()
  await phone.goto(link)
  await phone.getByRole('heading', { name: 'Room access' }).waitFor()
  const guestSession = await guest.request.get(endpoint('/api/access/session'))
  assert.equal(guestSession.headers()['x-private-square-invites'], undefined)
  assert.equal((await guestSession.json()).policy.remoteFetch, false)
  assert.equal(await phone.getByRole('button', { name: 'Start a room' }).count(), 0)
  await submitRoom(phone)
  await phone.locator('.room-title h1').waitFor()
  pages.push(phone)
  assert.equal(await phone.getByRole('button', { name: /Invite/ }).count(), 0)
  const people = await openPanel(phone, 'People')
  assert.equal(await people.getByRole('button', { name: /Invite/ }).count(), 0)
  await closePanel(phone)
  const fresh = await makeContext()
  const used = await fresh.request.post(endpoint('/api/access/redeem'), { headers, data: fragment.get('invite') })
  assert.equal(used.status(), 401)
  await openPanel(host, 'Invite someone')
  await panel.getByRole('button', { name: 'Copy room link' }).click()
  await panel.getByText('Invite link copied.').waitFor()
  const pending = new URL(await host.evaluate(() => window.copiedInvite))
  const nextPass = new URLSearchParams(pending.hash.slice(1)).get('invite')
  assert.ok(nextPass && nextPass !== fragment.get('invite'))
  await panel.getByRole('button', { name: 'Revoke my unused passes in all rooms' }).click()
  await panel.getByText('Unused passes from this sign-in revoked.', { exact: true }).waitFor()
  await closePanel(host)
  const revoked = await fresh.request.post(endpoint('/api/access/redeem'), { headers, data: nextPass })
  assert.equal(revoked.status(), 401)
  const pass = await guest.request.post(endpoint('/api/access/pass'), {
    headers: { ...headers, 'X-Invite-Room': fragment.get('room') },
  })
  assert.equal(pass.status(), 403)

  // Use valid admission credentials for a second room to check the server independently of the UI.
  const other = await owner.newPage()
  await other.goto(origin.href)
  const creating = other.waitForRequest(req => req.url().endsWith('/create'))
  await startRoom(other)
  pages.push(other)
  await openPanel(other, 'Invite someone')
  await closePanel(other)
  const request = await creating
  const authorization = await request.headerValue('authorization')
  assert.ok(authorization)
  for (const action of ['create', 'join', 'open']) {
    const response = await guest.request.post(request.url().replace(/create$/, action), {
      headers: { ...headers, Authorization: authorization },
    })
    assert.equal(response.status(), 403, action)
  }
  await phone.getByRole('textbox', { name: 'Message', exact: true }).fill('Grüezi')
  await phone.getByRole('button', { name: 'Send', exact: true }).tap()
  await host.getByRole('log').getByText('Grüezi', { exact: true }).waitFor()
  const buffer = Buffer.from('Synthetic file for the invited guest.')
  await host.locator('input[type=file]').setInputFiles({ name: 'test.bin', mimeType: 'application/octet-stream', buffer })
  await host.getByRole('button', { name: 'Send', exact: true }).click()
  const download = phone.waitForEvent('download')
  await phone.locator('article').filter({ hasText: 'test.bin' }).getByRole('button', { name: 'Download', exact: true }).tap()
  assert.deepEqual(await readFile(await (await download).path()), buffer)
  console.log('PASS: room-only pass, single use, revocation, guest rights, second room denied, chat and file bytes.', browser.version(), policy)
} finally {
  for (const page of pages.reverse()) {
    try {
      page.setDefaultTimeout(1800)
      const settings = await openPanel(page, 'Room settings')
      await settings.getByRole('button', { name: 'Leave room' }).click()
    } catch { /* The test may have failed before admission. */ }
  }
  await Promise.all(contexts.map(context => context.close()))
  await browser.close()
}
