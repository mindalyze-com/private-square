// Shutdown through the deployment's normal entry point, with a parked Raw HTTP poll and WebSocket.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { chromium } from 'playwright-core'
import { joinRoom, roomCredentials, startRoom, useConnection } from './room-ui.mjs'
import { signIn } from './site-access.mjs'

const origin = new URL(process.env.PS_TEST_URL)
const container = process.env.PS_RELAY_CONTAINER
assert.ok(container)
const docker = promisify(execFile)
const browser = await chromium.launch({
  executablePath: process.env.CHROME_BIN,
  channel: process.env.CHROME_BIN ? undefined : 'chrome',
})

try {
  let healthStatus
  for (let attempt = 0; attempt < 20; attempt++) {
    const { stdout } = await docker('docker', ['inspect', '-f', '{{.State.Health.Status}}', container])
    healthStatus = stdout.trim()
    if (healthStatus !== 'starting') break
    await new Promise(resolve => setTimeout(resolve, 1000))
  }
  assert.equal(healthStatus, 'healthy')

  async function participant(mode) {
    const ctx = await browser.newContext({ ignoreHTTPSErrors: true })
    await useConnection(ctx, mode)
    await ctx.addInitScript(() => {
      window.psCloseCodes = []
      window.WebSocket = class extends WebSocket {
        constructor(...args) {
          super(...args)
          this.addEventListener('close', event => window.psCloseCodes.push(event.code))
        }
      }
    })
    const tab = await ctx.newPage()
    await tab.goto(origin.href)
    if (process.env.PS_SITE_KEY) await signIn(tab)
    else await tab.getByRole('heading', { name: 'Room access', exact: true }).waitFor()
    return tab
  }
  const first = await participant('raw'), second = await participant('websocket')
  const anonymous = await browser.newContext({ ignoreHTTPSErrors: true })
  const health = await anonymous.request.get(new URL('/api/health', origin).href)
  assert.deepEqual(await health.json(), { status: 'ok' })
  assert.equal(health.headers()['cross-origin-opener-policy'], 'same-origin')
  assert.equal(health.headers()['cross-origin-resource-policy'], 'same-origin')
  assert.match(health.headers()['permissions-policy'], /camera=\(self\).*screen-wake-lock=\(self\)/)
  await anonymous.close()
  const admission = first.waitForResponse(r => r.url().endsWith('/create') && r.ok())
  await startRoom(first)
  const { token } = await (await admission).json()
  const { id, secret } = await roomCredentials(first)
  await joinRoom(second, id, secret)
  await second.locator('.room-head').getByText('WebSocket', { exact: true }).waitFor()
  await first.getByText('2 people', { exact: true }).waitFor()
  // Block the browser's next poll. The test request can then hold its own poll until shutdown.
  await first.route('**/events', route => route.fulfill({ status: 503, body: 'Poll held by the test' }))
  const endpoint = new URL('/api/rooms/' + id + '/events', origin).href
  const auth = { Authorization: 'Bearer ' + token }
  const poll = await first.request.get(endpoint, {
    headers: { ...auth, 'X-After': '0', 'X-Presence': '-1', 'X-Work': '-1', 'X-Wait': '0' },
  })
  assert.ok(poll.ok())
  const { cursor, presence, work } = await poll.json()
  const pending = first.request.get(endpoint, {
    headers: { ...auth, 'X-After': String(cursor), 'X-Presence': String(presence), 'X-Work': String(work), 'X-Wait': '20' },
  })
  await first.waitForTimeout(300)
  const stopped = docker('docker', ['stop', '-t', '12', container])
  const reply = await pending
  assert.equal(reply.status(), 503)
  assert.equal(reply.headers()['retry-after'], '2')
  await second.waitForFunction(() => window.psCloseCodes.includes(4503))
  await stopped
  const { stdout } = await docker('docker', ['inspect', '-f', '{{.State.ExitCode}}', container])
  assert.equal(stdout.trim(), '0')
  console.log('PASS: Docker reports healthy. Shutdown returns 503 with Retry-After, closes WebSockets, and exits cleanly.')
} finally {
  await browser.close()
}
