// Run against a built app with a test site key and PS_TEST_URL. PS_BROWSER defaults to Chromium.
import assert from 'node:assert/strict'
import { chromium, firefox, webkit } from 'playwright-core'
import { closePanel, openPanel, startRoom } from './room-ui.mjs'
import { signIn } from './site-access.mjs'

const origin = new URL(process.env.PS_TEST_URL)
const engine = process.env.PS_BROWSER ?? 'chromium'
const engines = { chromium, firefox, webkit }
const browser = await engines[engine].launch(engine === 'chromium'
  ? { executablePath: process.env.CHROME_BIN, channel: process.env.CHROME_BIN ? undefined : 'chrome' }
  : {})
const themes = new Map([
  ['evergreen', { name: 'Evergreen Light', background: 'rgb(245, 245, 238)' }],
  ['evergreen-dark', { name: 'Evergreen Dark', background: 'rgb(17, 26, 22)' }],
  ['neon-grid', { name: 'Neon Grid', background: 'rgb(5, 7, 13)' }],
  ['amber-84', { name: 'Amber 84', background: 'rgb(20, 12, 2)' }],
  ['case-file', { name: 'Case File', background: 'rgb(236, 227, 204)' }],
])
const picker = page => page.getByRole('button', { name: /^Theme: / })
const menu = page => page.getByRole('dialog', { name: 'Theme', exact: true })
const radio = (page, id) => menu(page).getByRole('radio', { name: new RegExp('^' + themes.get(id).name) })
const signInField = page => page.getByLabel('Site key', { exact: true })
const themeCss = id => new RegExp('/assets/' + id + '-[^/]+\\.css$')

async function pageFor(options) {
  const context = await browser.newContext({ ignoreHTTPSErrors: true, ...options })
  const page = await context.newPage()
  page.setDefaultTimeout(8000)
  page.on('dialog', dialog => dialog.dismiss())
  return page
}

async function current(page, id) {
  await page.waitForFunction(id => document.documentElement.dataset.theme === id, id)
  const theme = themes.get(id)
  assert.equal(await picker(page).getAttribute('title'), 'Theme: ' + theme.name)
  assert.deepEqual(await page.locator('html').evaluate(el => [
    el.style.backgroundColor,
    getComputedStyle(el).backgroundColor,
  ]), ['', theme.background])
  if (id === 'evergreen-dark') {
    assert.equal(await page.locator('html').evaluate(el => getComputedStyle(el).colorScheme), 'dark')
    assert.equal(await page.locator('meta[name="theme-color"]').getAttribute('content'), '#1a2721')
  }
}

async function choose(page, id, touch) {
  const option = radio(page, id)
  await (touch ? option.tap() : option.click())
  await current(page, id)
  assert.equal(await option.getAttribute('aria-checked'), 'true')
  assert.equal(await page.evaluate(() => localStorage.getItem('ps-theme')), id)
  await page.evaluate(() => document.fonts.ready)
}

async function checkBounds(page) {
  const sizes = await menu(page).evaluate(el => {
    const rect = node => node?.getBoundingClientRect()
    const range = document.createRange()
    const wordmark = document.querySelector('.room-brand .wordmark, .top .wordmark')
    if (wordmark) range.selectNodeContents(wordmark)
    return {
      menu: rect(el).toJSON(),
      width: document.documentElement.clientWidth,
      height: document.documentElement.clientHeight,
      scrollWidth: document.documentElement.scrollWidth,
      wordmark: wordmark && range.getBoundingClientRect().toJSON(),
      tools: rect(document.querySelector('.room-tools, .top-tools'))?.toJSON(),
      presenceRight: rect(document.querySelector('.room-count'))?.right,
      theme: document.documentElement.dataset.theme,
    }
  })
  const viewport = page.viewportSize()
  const context = `${engine}, ${sizes.theme}, ${viewport.width}×${viewport.height}`
  assert.ok(sizes.scrollWidth <= sizes.width, `${context}: page width is ${sizes.scrollWidth} of ${sizes.width}`)
  assert.ok(sizes.menu.left >= 0 && sizes.menu.right <= sizes.width + 1 && sizes.menu.top >= 0 &&
    sizes.menu.bottom <= sizes.height + 1, `${context}: chooser clips at ${JSON.stringify(sizes.menu)}`)
  if (sizes.wordmark && sizes.wordmark.bottom > sizes.tools.top + 1)
    assert.ok(sizes.wordmark.right <= sizes.tools.left + 1, `${context}: wordmark overlaps the tools`)
  if (sizes.presenceRight) assert.ok(sizes.presenceRight <= sizes.width, `${context}: presence extends past the header`)
}

async function usePicker(page, touch) {
  await (touch ? picker(page).tap() : picker(page).click())
  for (const id of themes.keys()) {
    await choose(page, id, touch)
    await checkBounds(page)
  }
  await closePicker(page)
}

async function closePicker(page) {
  await page.keyboard.press('Escape')
  await menu(page).waitFor({ state: 'hidden' })
  assert.ok(await picker(page).evaluate(el => el === document.activeElement))
}

async function checkRoomThemes(page, touch) {
  const { width, height } = page.viewportSize()
  const press = control => touch ? control.tap() : control.click()
  for (const id of themes.keys()) {
    await press(picker(page))
    await choose(page, id, touch)
    await checkBounds(page)
    await closePicker(page)

    const invite = await openPanel(page, 'Invite someone')
    await press(invite.getByRole('tab', { name: 'QR code', exact: true }))
    await press(invite.getByRole('button', { name: 'Show code' }))
    const code = invite.getByRole('img', { name: 'QR code of the invite' })
    await code.waitFor()
    const qr = await code.boundingBox()
    const button = await invite.getByRole('button', { name: 'Show larger', exact: true }).boundingBox()
    assert.ok(qr && button && qr.y + qr.height <= button.y,
      `${engine}, ${id}, ${width}×${height}: Show larger sits below the QR code`)
    await closePanel(page)
    // A viewport change can reopen a sheet that is still mounted.
    await page.locator('.room-sheet').waitFor({ state: 'detached' })
  }
}

try {
  const desktop = await pageFor({ viewport: { width: 1440, height: 900 } })
  await desktop.goto(origin.href)
  await signInField(desktop).waitFor()
  const siteDefault = await desktop.locator('meta[name="ps-default-theme"]').getAttribute('content') || 'evergreen'
  await current(desktop, siteDefault)
  await usePicker(desktop, false)
  await desktop.reload()
  await signInField(desktop).waitFor()
  await current(desktop, 'case-file')
  await picker(desktop).press('Enter')
  await desktop.keyboard.press('ArrowRight')
  await current(desktop, 'evergreen')
  await desktop.keyboard.press('End')
  await current(desktop, 'case-file')
  await desktop.keyboard.press('Home')
  await current(desktop, 'evergreen')
  await desktop.keyboard.press('ArrowRight')
  await current(desktop, 'evergreen-dark')
  await desktop.keyboard.press('Tab')
  await menu(desktop).waitFor({ state: 'hidden' })
  await desktop.reload()
  await signInField(desktop).waitFor()
  await current(desktop, 'evergreen-dark')
  await signIn(desktop)
  await usePicker(desktop, false)
  await desktop.getByRole('button', { name: 'Join a room', exact: true }).click()
  const roomField = desktop.locator('#room')
  await roomField.fill('invalid room name ?')
  await roomField.blur()
  await roomField.and(desktop.locator('[aria-invalid="true"]')).waitFor()
  await picker(desktop).click()
  for (const id of themes.keys()) {
    await choose(desktop, id, false)
    const color = await roomField.evaluate(input => {
      const sample = document.createElement('span')
      sample.style.color = 'var(--danger-soft)'
      document.body.append(sample)
      const match = getComputedStyle(input).borderTopColor === getComputedStyle(sample).color
      sample.remove()
      return match
    })
    assert.ok(color, id + ': invalid room field has its warning border')
  }
  await desktop.keyboard.press('Escape')
  await startRoom(desktop)
  await closePanel(desktop)
  await checkRoomThemes(desktop, false)
  // Text wraps differently across themes and when moving between desktop and phone widths.
  const log = desktop.getByRole('log', { name: 'Conversation' })
  const draft = desktop.getByRole('textbox', { name: 'Message', exact: true })
  for (let i = 0; i < 10; i++) {
    await draft.fill('Wrapping test ' + i + '. ' + 'This message spans several lines. '.repeat(5))
    await draft.press('Enter')
    await log.locator('article:not(.pending)').nth(i).waitFor()
  }
  const distance = () => log.evaluate(async el => {
    await document.fonts.ready
    await new Promise(requestAnimationFrame)
    await new Promise(requestAnimationFrame)
    return el.scrollHeight - el.clientHeight - el.scrollTop
  })
  await desktop.setViewportSize({ width: 390, height: 844 })
  assert.ok(await distance() < 2, 'resizing keeps the latest message in view')
  await picker(desktop).click()
  for (const id of themes.keys()) {
    await choose(desktop, id, false)
    assert.ok(await distance() < 2, id + ' keeps the latest message in view')
  }
  await closePicker(desktop)
  await log.evaluate(el => { el.scrollTop = 0 })
  assert.ok(await distance() > 200)
  await desktop.setViewportSize({ width: 820, height: 600 })
  assert.ok(await distance() > 200, 'resizing does not pull a reader away from older messages')
  await desktop.context().close()

  const phone = await pageFor({ viewport: { width: 320, height: 568 }, hasTouch: true, isMobile: engine !== 'firefox' })
  await phone.goto(origin.href)
  await signInField(phone).waitFor()
  await usePicker(phone, true)
  await signIn(phone)
  await usePicker(phone, true)
  await startRoom(phone)
  await closePanel(phone)
  const composer = phone.getByRole('textbox', { name: 'Message', exact: true })
  await composer.fill('A draft to keep')
  for (const viewport of [{ width: 320, height: 568 }, { width: 667, height: 320 }, { width: 681, height: 540 }]) {
    await phone.setViewportSize(viewport)
    await checkRoomThemes(phone, true)
    assert.equal(await composer.inputValue(), 'A draft to keep')
  }
  await phone.setViewportSize({ width: 390, height: 844 })
  await composer.fill('A line of a long message.\n'.repeat(90))
  await phone.getByRole('button', { name: 'Send', exact: true }).tap()
  await phone.locator('article:not(.pending)').waitFor()
  await phone.getByRole('button', { name: 'Show more', exact: true }).tap()
  await phone.getByRole('button', { name: 'Show less', exact: true }).waitFor()
  assert.ok(await phone.locator('.message-text').evaluate(async text => {
    await new Promise(requestAnimationFrame)
    await new Promise(requestAnimationFrame)
    const log = text.closest('[role="log"]').getBoundingClientRect()
    const top = text.getBoundingClientRect().top
    return top >= log.top && top < log.bottom
  }), 'expanding a message keeps its first line in view')
  await phone.context().close()

  const blocked = await pageFor()
  await blocked.addInitScript(() => {
    localStorage.setItem('ps-theme', 'amber-84')
    localStorage.setItem('ps-theme-bg', '#140c02')
  })
  await blocked.route(themeCss('amber-84'), route => route.abort())
  await blocked.goto(origin.href)
  await signInField(blocked).waitFor()
  await current(blocked, 'evergreen')
  await blocked.unroute(themeCss('amber-84'))
  await picker(blocked).click()
  await choose(blocked, 'amber-84', false)
  await blocked.context().close()

  const delayed = await pageFor()
  await delayed.goto(origin.href)
  await signInField(delayed).waitFor()
  await picker(delayed).click()
  await choose(delayed, 'evergreen-dark', false)
  const release = Promise.withResolvers()
  await delayed.route(themeCss('amber-84'), async route => {
    await release.promise
    await route.abort()
  })
  await delayed.keyboard.press('ArrowRight')
  await current(delayed, 'neon-grid')
  const requested = delayed.waitForRequest(themeCss('amber-84'))
  await delayed.keyboard.press('ArrowRight')
  await requested
  assert.ok(await radio(delayed, 'amber-84').evaluate(el => el === document.activeElement))
  await delayed.keyboard.press('ArrowRight')
  await current(delayed, 'case-file')
  const failure = delayed.waitForEvent('requestfailed', { predicate: r => themeCss('amber-84').test(r.url()) })
  release.resolve()
  await failure
  assert.equal(await delayed.evaluate(() => localStorage.getItem('ps-theme')), 'case-file')
  await delayed.context().close()
  console.log(`PASS (${engine}): all ${themes.size} themes, picker and invite QR layouts, focus, touch, reload, form warnings, and delayed or failed styles.`)
} finally {
  await browser.close()
}
