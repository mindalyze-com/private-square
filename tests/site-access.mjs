import assert from 'node:assert/strict'
import { closePanel } from './room-ui.mjs'

export async function signIn(page, remember = false) {
  await page.getByLabel('Site key', { exact: true }).fill(process.env.PS_SITE_KEY)
  if (remember) await page.getByLabel('Keep me signed in on this device').check()
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
  await page.getByRole('heading', { name: 'Room access', exact: true }).waitFor()
}

/** The eye button shows and hides the field, by pointer and keyboard, and keeps the typed text. */
export async function checkSecretToggle(page, field, name) {
  const toggle = page.getByRole('button', { name, exact: true })
  const value = await field.inputValue()
  assert.ok(value)
  assert.equal(await field.getAttribute('type'), 'password')
  assert.equal(await toggle.getAttribute('aria-pressed'), 'false')
  assert.equal(await toggle.getAttribute('aria-controls'), await field.getAttribute('id'))
  await field.focus()
  await toggle.click()
  assert.equal(await field.getAttribute('type'), 'text')
  assert.equal(await toggle.getAttribute('aria-pressed'), 'true')
  // A pointer press leaves focus in the field, so typing can go on.
  assert.ok(await field.evaluate(input => document.activeElement === input))
  await toggle.focus()
  await page.keyboard.press('Space')
  assert.equal(await field.getAttribute('type'), 'password')
  assert.equal(await toggle.getAttribute('aria-pressed'), 'false')
  assert.equal(await field.inputValue(), value)
}

export async function checkSiteAccess(owner, freshPage, origin) {
  const roomApi = '/api/rooms/1111111111111111/'
  const inviteApi = new URL('/api/access/pass', origin).href
  const headers = { 'X-Private-Square': '1' }
  for (const [method, path] of [
    ['POST', 'create'],
    ['POST', 'join'],
    ['GET', 'events'],
    ['PUT', 'messages/1111111111111111'],
    ['GET', 'files/1111111111111111/chunks/0'],
  ]) {
    const response = await owner.request.fetch(new URL(roomApi + path, origin).href, { method })
    assert.equal(response.status(), 401)
    assert.equal(response.headers()['x-site-access'], 'required')
  }
  assert.equal((await owner.request.post(inviteApi, { headers })).status(), 401)
  const keyField = owner.getByLabel('Site key', { exact: true })
  await keyField.fill('incorrect-test-key')
  await checkSecretToggle(owner, keyField, 'Show site key')
  await owner.getByRole('button', { name: 'Sign in', exact: true }).click()
  await owner.getByRole('alert').filter({ hasText: 'Incorrect site key' }).waitFor()
  await signIn(owner)
  const sessionCookie = async page => (await page.context().cookies())
    .find(cookie => cookie.name === '__Host-private-square')
  const temporary = await sessionCookie(owner)
  assert.equal(temporary.expires, -1)
  assert.ok(temporary.httpOnly && temporary.secure && temporary.sameSite === 'Strict')

  const other = await freshPage()
  await other.goto(new URL('/#access=11111111111111111111111111111111', origin).href)
  await other.getByLabel('Site key', { exact: true }).waitFor()
  await signIn(other, true)
  const persistent = await sessionCookie(other)
  assert.ok(persistent.expires > Date.now() / 1000)
  assert.ok(persistent.httpOnly && persistent.secure && persistent.sameSite === 'Strict')
  assert.equal(await other.evaluate(() => localStorage.length), 0)

  for (const route of ['links', 'invite']) {
    const removed = await other.request.post(new URL('/api/access/' + route, origin).href, { headers })
    assert.equal(removed.status(), 404)
  }
  await other.reload()
  await other.getByRole('heading', { name: 'Room access' }).waitFor()
  assert.equal((await other.request.post(inviteApi)).status(), 403)
  await other.locator('.site-menu summary').click()
  await other.getByRole('button', { name: 'Invite to site', exact: true }).click()
  const siteInvite = other.getByRole('dialog', { name: 'Invite to site', exact: true })
  await siteInvite.waitFor()
  const inviteResponse = other.waitForResponse(r => r.url() === inviteApi)
  await siteInvite.getByRole('button', { name: 'Copy site invite link' }).click()
  assert.equal((await inviteResponse).headers()['cache-control'], 'no-store')
  await siteInvite.getByRole('status').filter({ hasText: 'Invite link copied' }).waitFor()
  assert.ok((await siteInvite.locator('.copy-value').innerText()).endsWith('#invite=••••••••'))
  const invite = new URL(await other.evaluate(() => navigator.clipboard.readText()))
  assert.equal(invite.origin, new URL(origin).origin)
  assert.equal(invite.search, '')
  const fragment = new URLSearchParams(invite.hash.slice(1))
  assert.deepEqual([...fragment.keys()], ['invite'])
  assert.match(fragment.get('invite'), /^[1-9A-HJ-NP-Za-km-z]{32,44}$/)
  assert.notEqual(fragment.get('invite'), process.env.PS_SITE_KEY)
  assert.equal(await siteInvite.locator('#site-key').count(), 0)
  const redeem = new URL('/api/access/redeem', origin).href
  assert.equal((await owner.request.post(redeem, { data: fragment.get('invite') })).status(), 403)
  await closePanel(other)

  // Over an unprotected connection both the typed site key and the pass stay in the browser.
  const plain = await freshPage()
  const sent = []
  plain.on('request', r => { if (r.url().endsWith('/api/access/password') || r.url() === redeem) sent.push(r.url()) })
  await plain.addInitScript(() => Object.defineProperty(window, 'isSecureContext', { value: false }))
  await plain.reload()
  await plain.getByLabel('Site key', { exact: true }).fill(process.env.PS_SITE_KEY)
  await plain.getByRole('button', { name: 'Sign in', exact: true }).click()
  await plain.getByRole('alert').filter({ hasText: 'the site key was not sent' }).waitFor()
  await plain.goto('about:blank')
  await plain.goto(invite.href)
  await plain.getByRole('alert').filter({ hasText: 'the site key was not sent' }).waitFor()
  await plain.goto('about:blank')
  await plain.goto(new URL('/#room=family&site-key=keep-private&secret=hidden', origin).href)
  await plain.getByRole('alert').filter({ hasText: 'the site key was not sent' }).waitFor()
  assert.equal(new URL(plain.url()).hash, '')
  assert.deepEqual(sent, [])
  assert.equal(await sessionCookie(plain), undefined)
  await plain.context().close()

  const guest = await freshPage()
  await guest.goto(new URL('/#site-key=11111', origin).href)
  await guest.getByLabel('Site key', { exact: true }).waitFor()
  assert.equal(await guest.getByRole('alert').count(), 0)
  assert.equal(new URL(guest.url()).hash, '')
  assert.equal(await sessionCookie(guest), undefined)
  fragment.set('room', '1111111111111111')
  invite.hash = fragment.toString()
  await guest.goto(invite.href)
  await guest.getByRole('heading', { name: 'Room access' }).waitFor()
  assert.equal(await guest.locator('#room').inputValue(), '1111111111111111')
  assert.equal(new URL(guest.url()).hash, '')
  assert.equal((await sessionCookie(guest)).expires, -1)
  assert.equal((await guest.request.post(inviteApi, { headers })).status(), 403)
  assert.equal((await guest.request.post(new URL('/api/access/check-key', origin).href, { headers })).status(), 403)
  assert.equal(await guest.getByRole('button', { name: 'Invite to site' }).count(), 0)
  await guest.context().close()
  const replay = await freshPage()
  const rejected = async token => {
    const response = await replay.request.post(redeem, { headers, data: token })
    assert.equal(response.status(), 401)
    assert.equal(await sessionCookie(replay), undefined)
  }
  await rejected(fragment.get('invite'))
  const pending = await (await other.request.post(inviteApi, { headers })).text()
  const independent = await (await owner.request.post(inviteApi, { headers })).text()
  await other.locator('.site-menu summary').click()
  await other.getByRole('button', { name: 'Invite to site', exact: true }).click()
  await siteInvite.getByRole('button', { name: 'Revoke my unused site passes' }).click()
  await siteInvite.getByRole('status').filter({ hasText: 'revoked' }).waitFor()
  await closePanel(other)
  await rejected(pending)
  const responses = await Promise.all([1, 2].map(() => replay.request.post(redeem, { headers, data: independent })))
  assert.deepEqual(responses.map(r => r.status()).sort(), [204, 401])
  await replay.context().close()

  assert.equal(await other.locator('.site-menu[open]').count(), 0)
  await other.locator('.site-menu summary').click()
  await other.getByRole('button', { name: 'Sign out' }).click()
  await other.getByLabel('Site key', { exact: true }).waitFor()
  const stale = await other.request.get(new URL('/api/access/session', origin).href, {
    headers: { Cookie: persistent.name + '=' + persistent.value },
  })
  assert.equal(stale.status(), 401)
  const staleInvite = await other.request.post(inviteApi, {
    headers: { ...headers, Cookie: persistent.name + '=' + persistent.value },
  })
  assert.equal(staleInvite.status(), 401)
  await other.context().close()
  console.log('PASS: site sign-in, invite links, optional persistent HttpOnly cookie, and revocation on sign-out.')
}
