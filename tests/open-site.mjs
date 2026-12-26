import assert from 'node:assert/strict'
import { startRoom, closePanel, openPanel, roomId } from './room-ui.mjs'
import { chromium } from 'playwright-core'

const origin = new URL(process.env.PS_TEST_URL)
assert.equal(origin.hostname, '127.0.0.1')
const browser = await chromium.launch({
  channel: process.env.CHROME_BIN ? undefined : 'chrome',
  executablePath: process.env.CHROME_BIN,
})
try {
  const ctx = await browser.newContext({ ignoreHTTPSErrors: true, permissions: ['clipboard-read', 'clipboard-write'] })
  // Nginx and the relay can take a moment to start after the container is recreated.
  const endpoint = new URL('/api/access/session', origin).href
  let ready = false
  for (let i = 0; i < 30; i++) {
    const r = await ctx.request.get(endpoint)
    if (r.ok() && (await r.json()).open === true) {
      ready = true
      break
    }
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
  assert.ok(ready)
  const p = await ctx.newPage()
  const home = await p.goto(origin.href)
  assert.ok(home.ok())
  assert.equal(home.headers()['x-robots-tag'], undefined)
  const alias = await ctx.request.get(new URL('/index.html?preview-test=1', origin).href)
  assert.ok(alias.ok())
  assert.ok((await alias.text()).includes(`rel="canonical" href="${origin.href}"`))
  await p.getByRole('heading', { name: 'Room access' }).waitFor()
  assert.equal(await p.getByLabel('Site key', { exact: true }).count(), 0)
  assert.equal(await p.locator('.site-menu').count(), 0)
  await p.getByRole('button', { name: 'Invite to site', exact: true }).click()
  const siteInvite = p.getByRole('dialog', { name: 'Invite to site', exact: true })
  assert.equal(await siteInvite.getByRole('button', { name: 'Copy site key' }).count(), 0)
  assert.equal(await siteInvite.locator('#invite-link').innerText(), origin.href)
  await siteInvite.getByRole('button', { name: 'Copy site invite link' }).click()
  await siteInvite.getByRole('status').filter({ hasText: 'Invite link copied' }).waitFor()
  const siteLink = await p.evaluate(() => navigator.clipboard.readText())
  assert.equal(siteLink, origin.href)
  await closePanel(p)
  const other = await browser.newContext({ ignoreHTTPSErrors: true })
  const guest = await other.newPage()
  await guest.goto(siteLink)
  await guest.getByRole('heading', { name: 'Room access' }).waitFor()
  const invite = await ctx.request.post(new URL('/api/access/pass', origin).href, {
    headers: { 'X-Private-Square': '1' },
  })
  assert.equal(invite.status(), 404)
  const admission = p.waitForResponse(r => r.url().endsWith('/create') && r.ok())
  await startRoom(p)
  const { token } = await (await admission).json()
  await p.locator('.room-title h1').waitFor()
  // An open site offers no remote downloads, so the composer suggests no command.
  const message = p.getByRole('textbox', { name: 'Message', exact: true })
  assert.equal(await message.getAttribute('placeholder'), 'Write a message…')
  await message.fill('/')
  await p.waitForTimeout(200)
  assert.equal(await p.locator('.command-hint').count(), 0)
  await message.fill('')
  const id = await roomId(p)
  const roomInvite = await openPanel(p, 'Invite someone')
  assert.equal(await roomInvite.getByLabel('Include site pass').count(), 0)
  assert.equal(await roomInvite.getByLabel('Reusable link').count(), 0)
  const includeSecret = roomInvite.getByLabel('Include room secret')
  assert.equal(await includeSecret.isChecked(), true)
  await roomInvite.getByRole('button', { name: 'Copy room link' }).click()
  await roomInvite.getByRole('status').filter({ hasText: 'Invite link copied' }).waitFor()
  const fullLink = await p.evaluate(() => navigator.clipboard.readText())
  const fields = new URLSearchParams(new URL(fullLink).hash.slice(1))
  assert.deepEqual([...fields.keys()], ['room', 'secret'])
  assert.equal(fields.get('room'), id)
  assert.ok(fields.get('secret'))
  await includeSecret.uncheck()
  await roomInvite.getByRole('button', { name: 'Copy room link' }).click()
  await roomInvite.getByRole('status').filter({ hasText: 'Invite link copied' }).waitFor()
  const link = await p.evaluate(() => navigator.clipboard.readText())
  assert.equal(link, origin.href + '#room=' + id)
  await closePanel(p)
  await guest.goto(link)
  await guest.locator('#secret').fill('1'.repeat(32))
  await guest.locator('button[type=submit]').click()
  await guest.getByRole('alert').filter({ hasText: 'secret does not match' }).waitFor()
  await startRoom(guest)
  await guest.locator('.room-title h1').waitFor()
  const third = await ctx.newPage()
  await third.goto(origin.href)
  await startRoom(third)
  await third.getByRole('alert').filter({ hasText: 'You already have 2 active rooms.' }).waitFor()
  const left = guest.waitForResponse(r => r.url().endsWith('/session') && r.request().method() === 'DELETE')
  await openPanel(guest, 'Room settings')
  await guest.getByRole('button', { name: 'Leave room' }).click()
  assert.equal((await left).status(), 204)
  await third.locator('button[type=submit]').click()
  await third.locator('.room-title h1').waitFor()
  const reopening = p.waitForResponse(r => r.url().endsWith('/open') && r.ok())
  const ended = await ctx.request.delete(new URL('/api/rooms/' + id + '/session', origin).href, {
    headers: { Authorization: 'Bearer ' + token },
  })
  assert.equal(ended.status(), 204)
  assert.equal((await (await reopening).json()).created, true)
  await p.getByText('The room opened again with the same ID and secret.', { exact: true }).waitFor()
  assert.ok(!(await ctx.cookies()).some((c) => c.name === '__Host-private-square'))
  console.log('PASS: empty Compose key opens the site without a sign-in. Room secrets and per-address creation limits apply.')
} finally {
  await browser.close()
}
