// A hand-picked room name: the form warns, the same name and secret reach the same room in
// any letter case, and the relay never sees the name.
import assert from 'node:assert/strict'
import { chooseRoomCredentials, joinRoom, openPanel, roomId, submitRoom } from './room-ui.mjs'
import { signIn } from './site-access.mjs'
import { chromium } from 'playwright-core'

const origin = new URL(process.env.PS_TEST_URL || 'https://127.0.0.1:8787')
const name = 'Family-' + Math.random().toString(36).slice(2, 8)
const browser = await chromium.launch({
  executablePath: process.env.CHROME_BIN,
  channel: process.env.CHROME_BIN ? undefined : 'chrome',
})
const faults = [], requests = []
try {
  async function tab() {
    const context = await browser.newContext({ ignoreHTTPSErrors: true })
    const p = await context.newPage()
    p.on('pageerror', (e) => faults.push(e.message))
    p.on('request', (r) => {
      if (r.url().includes('/api/')) requests.push(r.url() + JSON.stringify(r.headers()) + (r.postData() ?? ''))
    })
    await p.goto(origin.href)
    await signIn(p)
    return p
  }
  const live = (p) => p.locator('.room-title h1').waitFor()
  const caution = (p) => p.locator('#room-hint.caution')
  const problem = (p) => p.locator('#room-hint.problem')
  const warning = (p) => p.getByRole('dialog', { name: 'Use this secret?' })
  const createCount = () => requests.filter(r => r.includes('/create')).length

  const host = await tab()
  await chooseRoomCredentials(host)
  // A generated ID shows no warning.
  assert.equal(await caution(host).count(), 0)
  await host.locator('#room').fill('')
  await submitRoom(host)
  await host.getByRole('alert').filter({ hasText: 'Enter or generate a room ID or name.' }).waitFor()
  await chooseRoomCredentials(host)
  for (const bad of ['has space', 'bad!', 'x'.repeat(17), '1'.repeat(16)]) {
    await host.locator('#room').fill(bad)
    await host.locator('#room').blur()
    await problem(host).waitFor()
  }
  await host.locator('#room').fill(name)
  await caution(host).filter({ hasText: 'Hand-picked room name' }).waitFor()
  assert.equal(await problem(host).count(), 0)
  await host.locator('#secret').fill('')
  await submitRoom(host)
  await host.getByRole('alert').filter({ hasText: 'Enter or generate a room secret.' }).waitFor()
  await chooseRoomCredentials(host)
  await host.getByRole('button', { name: 'Generate 12 words' }).click()
  assert.equal((await host.locator('#secret').inputValue()).split('-').length, 12)
  await host.getByRole('button', { name: 'Generate room secret', exact: true }).click()
  assert.equal((await host.locator('#secret').inputValue()).split('-').length, 7)

  // A long but predictable secret and a short one both need confirmation.
  await host.locator('#secret').fill('passwordpasswordpassword')
  await submitRoom(host)
  await warning(host).getByText(/easy to guess/).waitFor()
  await host.keyboard.press('Escape')
  await warning(host).waitFor({ state: 'hidden' })
  await chooseRoomCredentials(host)
  const secret = 'secret1'
  await host.locator('#secret').fill(secret)
  await host.getByRole('button', { name: 'Done', exact: true }).click()
  await host.getByLabel('Remember this room on this device').check()
  await submitRoom(host)
  await warning(host).waitFor()
  assert.equal(createCount(), 0)
  assert.ok(!(await warning(host).innerText()).includes(secret))
  await warning(host).getByRole('button', { name: 'Create anyway' }).click()
  await live(host)
  assert.equal(createCount(), 1)
  assert.equal(await roomId(host), name.toLowerCase())

  // Another browser types the name in other letter case and enters the same room.
  const guest = await tab()
  await joinRoom(guest, name.toUpperCase(), secret)
  await live(guest)
  await host.getByRole('textbox', { name: 'Message', exact: true }).fill('hello named room')
  await host.getByRole('button', { name: 'Send', exact: true }).click()
  await guest.getByText('hello named room', { exact: true }).waitFor()

  // The name is taken while the room is open: another secret does not get in.
  const other = await tab()
  await chooseRoomCredentials(other)
  await other.locator('#room').fill(name)
  await other.locator('#secret').fill('another secret for this name')
  await submitRoom(other)
  await other.getByRole('alert').filter({ hasText: 'Room ID already in use' }).waitFor()
  await other.getByRole('button', { name: 'Join it instead' }).click()
  assert.equal(await other.locator('#room').inputValue(), name)
  assert.equal(await other.locator('#secret').inputValue(), 'another secret for this name')
  await submitRoom(other)
  await other.getByRole('alert').filter({ hasText: 'secret does not match' }).waitFor()

  for (const page of [guest, host]) {
    const details = await openPanel(page, 'Room settings')
    const left = page.waitForResponse(r => r.url().endsWith('/session') && r.request().method() === 'DELETE')
    await details.getByRole('button', { name: 'Leave room' }).click()
    assert.equal((await left).status(), 204)
  }
  const joinOnly = guest.waitForResponse(r => r.url().endsWith('/join'))
  await joinRoom(guest, name, secret)
  assert.equal((await joinOnly).status(), 404)
  await guest.getByRole('button', { name: 'Check the ID' }).click()
  assert.equal(await guest.locator('#room').evaluate(field => field === document.activeElement), true)
  await submitRoom(guest)
  await joinRoom(other, name, secret)
  const beforeReopen = createCount()
  await guest.getByRole('button', { name: 'Open it again' }).click()
  await warning(guest).getByRole('button', { name: 'Cancel' }).click()
  assert.equal(createCount(), beforeReopen)
  const reopens = [guest, other].map(async (page) => {
    const create = page.waitForResponse(r => r.url().endsWith('/create'))
    await page.getByRole('button', { name: 'Open it again' }).click()
    await warning(page).getByRole('button', { name: 'Reopen anyway' }).click()
    const response = await create
    await live(page)
    return response.status()
  })
  assert.deepEqual((await Promise.all(reopens)).sort(), [200, 409])
  assert.equal(await guest.locator('.reopen-note').count() + await other.locator('.reopen-note').count(), 1)

  // A fresh secret in a link takes precedence over saved access for the old room.
  for (const page of [guest, other]) {
    const details = await openPanel(page, 'Room settings')
    const left = page.waitForResponse(r => r.url().endsWith('/session') && r.request().method() === 'DELETE')
    await details.getByRole('button', { name: 'Leave room' }).click()
    assert.equal((await left).status(), 204)
  }
  await chooseRoomCredentials(other)
  await other.locator('#room').fill(name)
  const rotated = await other.locator('#secret').inputValue()
  assert.notEqual(rotated, secret)
  await submitRoom(other)
  await live(other)
  await host.goto(new URL('/#room=' + name, origin).href)
  await host.getByText('Room access is saved on this device.').waitFor()
  await host.goto(new URL('/#room=' + name + '&secret=' + rotated, origin).href)
  await host.getByText('Room secret included', { exact: true }).waitFor()
  await submitRoom(host)
  await live(host)
  await other.getByText('2 people', { exact: true }).waitFor()
  assert.ok(requests.length > 0)
  assert.ok(!requests.some((r) => r.toLowerCase().includes(name.toLowerCase())), 'The relay saw the room name.')
  assert.ok(!requests.some((r) => r.includes(secret)), 'The relay saw the room secret.')
  assert.deepEqual(faults, [])
  console.log('PASS: weak secrets need confirmation to create and reopen. Names and secrets stay out of relay requests.')
} finally {
  await browser.close()
}
