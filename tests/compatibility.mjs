// Check both sides of a rolling upgrade with the original browser and relay.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { extname, join } from 'node:path'
import { chromium } from 'playwright-core'
import { closePanel, openPanel, roomCredentials, startRoom, useConnection, withoutSavePicker } from './room-ui.mjs'
import { signIn } from './site-access.mjs'

const origin = new URL(process.env.PS_TEST_URL)
const baselineWeb = process.env.PS_BASELINE_WEB
assert.ok(baselineWeb, 'Set PS_BASELINE_WEB to the original app files.')
const baselineHtml = await readFile(join(baselineWeb, 'index.html'), 'utf8')
const baselineCommit = baselineHtml.match(/name="ps-commit" content="([a-f0-9]{7,40}(?:-dirty)?)"/)?.[1]
assert.ok(baselineCommit, 'Build the baseline app with PS_COMMIT set.')
const browser = await chromium.launch({
  executablePath: process.env.CHROME_BIN,
  channel: process.env.CHROME_BIN ? undefined : 'chrome',
})
const formats = {
  '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.svg': 'image/svg+xml',
}
const faults = []

async function page(mode, assets, address = origin) {
  const context = await browser.newContext({ ignoreHTTPSErrors: true, acceptDownloads: true })
  await useConnection(context, mode)
  await withoutSavePicker(context)
  const tab = await context.newPage()
  tab.on('pageerror', error => faults.push(error.message))
  if (assets) await tab.route('**/*', async route => {
    const path = new URL(route.request().url()).pathname
    if (path.startsWith('/api/')) return route.continue()
    const file = path === '/' ? 'index.html' : path.slice(1)
    const type = formats[extname(file)]
    if (!type || file.includes('..')) return route.continue()
    const body = await readFile(join(assets, file)).catch(() => null)
    if (!body) return route.continue()
    await route.fulfill({ contentType: type, body })
  })
  await tab.goto(address.href)
  if (process.env.PS_SITE_KEY) await signIn(tab)
  else await tab.getByRole('heading', { name: 'Room access', exact: true }).waitFor()
  return tab
}

try {
  const host = await page('raw')
  await startRoom(host)
  const { id, secret } = await roomCredentials(host)
  for (const mode of ['raw', 'png', 'websocket']) {
    const legacy = await page(mode, baselineWeb)
    await legacy.getByText(`Commit ${baselineCommit}`, { exact: true }).waitFor()
    const admission = legacy.waitForResponse(r => r.url().endsWith('/open'))
    await legacy.locator('#room').fill(id)
    await legacy.locator('#secret').fill(secret)
    await legacy.locator('button[type=submit]').click()
    assert.equal((await admission).status(), 426)
    await legacy.getByRole('alert').filter({ hasText: /Reload/ }).waitFor()
    await legacy.context().close()
  }
  await host.context().close()
  console.log('PASS: the original client receives a reload notice in each connection mode.')

  for (const protocol of ['1', '99']) {
    const upgrade = await page('raw')
    await upgrade.route('**/create', route => route.continue({
      headers: { ...route.request().headers(), 'x-room-protocol': protocol },
    }))
    const incompatible = upgrade.waitForResponse(r => r.url().endsWith('/create'))
    await startRoom(upgrade)
    assert.equal((await incompatible).status(), 426)
    await upgrade.getByRole('button', { name: 'Reload app', exact: true }).waitFor()
    await upgrade.context().close()
  }

  const update = await page('raw')
  await startRoom(update)
  const updatePanel = await openPanel(update, 'Connection')
  await update.route(origin.href, async route => {
    const original = await route.fetch()
    const body = (await original.text()).replace(/(name="ps-commit" content=")[^"]*/, '$1abcdef012345')
    await route.fulfill({ contentType: 'text/html', body })
  })
  await updatePanel.getByLabel('Connection mode', { exact: true }).selectOption('png')
  await closePanel(update)
  await update.getByText('An app update is available.', { exact: true }).waitFor()
  await update.locator('.room-title h1').waitFor()
  await update.context().close()
  console.log('PASS: the app offers an explicit reload for an incompatible or changed build.')

  if (process.env.PS_BASELINE_URL && process.env.PS_CURRENT_WEB) {
    const oldOrigin = new URL(process.env.PS_BASELINE_URL)
    const current = await page('raw', process.env.PS_CURRENT_WEB, oldOrigin)
    await startRoom(current)
    await current.getByRole('button', { name: 'Reload app', exact: true }).waitFor()
    assert.equal(await current.getByRole('textbox', { name: 'Message', exact: true }).count(), 0)
    await current.context().close()
    console.log('PASS: the current client refuses to send room data through the original relay.')
  }
  assert.deepEqual(faults, [])
} finally {
  await browser.close()
}
