// Exercise advisory checks in the built client, including a proxy that changes the response.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { chromium } from 'playwright-core'
import { closePanel, joinRoom, startRoom } from './room-ui.mjs'
import { signIn } from './site-access.mjs'

const origin = new URL(process.env.PS_TEST_URL)
const browser = await chromium.launch({
  channel: process.env.CHROME_BIN ? undefined : 'chrome',
  executablePath: process.env.CHROME_BIN,
})
const faults = []
async function tab(mobile = false) {
  const page = await browser.newPage({
    ignoreHTTPSErrors: true, isMobile: mobile, hasTouch: mobile,
    viewport: mobile ? { width: 320, height: 568 } : { width: 1200, height: 860 },
  })
  page.setDefaultTimeout(8000)
  page.on('pageerror', e => faults.push(e.message))
  return page
}

async function rewrite(route, change) {
  const response = await route.fetch()
  await route.fulfill({ response, body: change(await response.text()) })
}

try {
  const clean = await tab()
  await clean.goto(origin.href)
  await signIn(clean)
  const scripts = await clean.locator('meta[name="ps-script"]').evaluateAll(tags =>
    tags.map(tag => [tag.dataset.src, tag.content]))
  assert.ok(scripts.some(([path]) => path.includes('derive.worker')))
  for (const [path, hash] of scripts) {
    const response = await clean.request.get(new URL(path, origin).href)
    assert.ok(response.ok())
    assert.equal(createHash('sha256').update(await response.body()).digest('base64'), hash, path)
  }
  assert.equal(await clean.locator('.check-warning').count(), 0)

  // Exercise the real Argon2id worker too. The expected proof comes from Node Argon2id
  // and Python hashlib.blake2b with a zero salt and the NFC form of this test secret.
  const join = clean.waitForRequest(r => r.url().endsWith('/join'))
  await joinRoom(clean, '1111111111111111', 'Te\u0301st room only 1234')
  const headers = await (await join).allHeaders()
  assert.equal(headers['x-room-protocol'], '2')
  assert.equal(headers.authorization, 'Room ABUkBitgdFSXpfjaYxWGkgmuqkpxsxfzioCXS4vxgSHD')
  await clean.close()

  const changed = await tab()
  await changed.route('**/assets/index-*.js', route => rewrite(route, js => js + '\n// proxy change'))
  await changed.goto(origin.href)
  const notice = changed.getByRole('alert').filter({ hasText: 'differs from the build' })
  await notice.waitFor()
  await signIn(changed)
  await notice.waitFor()
  await startRoom(changed)
  await closePanel(changed)
  await notice.waitFor()
  const draft = changed.getByRole('textbox', { name: 'Message', exact: true })
  await draft.fill('The warning leaves the composer usable')
  await changed.getByRole('button', { name: 'Dismiss warning' }).click()
  assert.equal(await notice.count(), 0)
  assert.equal(await draft.inputValue(), 'The warning leaves the composer usable')
  await changed.context().close()

  const extra = await tab()
  await extra.route(origin.href, route => rewrite(route, html =>
    html.replace('</head>', '<script src="/injected.js"></script></head>')))
  await extra.route('**/injected.js', route => route.fulfill({ contentType: 'text/javascript', body: '// extra' }))
  await extra.goto(origin.href)
  await extra.getByRole('alert').filter({ hasText: 'unexpected script' }).waitFor()
  await extra.close()

  const missing = await tab()
  await missing.route(origin.href, route => rewrite(route, html => html.replaceAll('name="ps-script"', 'name="removed"')))
  await missing.goto(origin.href)
  await missing.getByRole('alert').filter({ hasText: 'could not check the app code' }).waitFor()
  await missing.close()

  const worker = await tab()
  await worker.route('**/assets/derive.worker-*.js', route => rewrite(route, js => js + '\n// proxy change'))
  await worker.goto(origin.href)
  await signIn(worker)
  await worker.getByRole('alert').filter({ hasText: 'differs from the build' }).waitFor()
  await worker.close()

  const phone = await tab(true)
  await phone.addInitScript(() => {
    const encrypt = crypto.subtle.encrypt.bind(crypto.subtle)
    crypto.subtle.encrypt = async (...args) => {
      crypto.subtle.encrypt = encrypt
      const result = await encrypt(...args)
      new Uint8Array(result)[0] ^= 1
      return result
    }
  })
  await phone.goto(origin.href)
  await phone.getByRole('alert').filter({ hasText: 'encryption self-test failed' }).waitFor()
  assert.ok(await phone.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  await phone.getByRole('button', { name: 'Dismiss warning' }).tap()
  await signIn(phone)
  assert.equal(await phone.locator('.check-warning').count(), 0)
  assert.deepEqual(faults, [])
  console.log('PASS: build hashes, changed and added scripts, encryption warning and non-blocking dismissal.')
} finally {
  await browser.close()
}
