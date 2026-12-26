// Layout checks on a phone with touch, a tablet with touch and a wide desktop: every screen
// fits the viewport without sideways scrolling, controls are large enough to tap, and the main
// flows work by touch. PS_TEST_URL: HTTPS origin. PS_SITE_KEY: site key when the relay requires one.
// PS_GUI_SHOTS: optional absolute directory for screenshots of each screen.
// PS_THEME: optional theme ID to use on each device.
import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { chromium } from 'playwright-core'
import { joinRoom, closePanel, openPanel, startRoom, useConnection, withoutSavePicker } from './room-ui.mjs'
import { signIn } from './site-access.mjs'
import { saveScreenshot } from './webp.mjs'

const origin = new URL(process.env.PS_TEST_URL)
const shots = process.env.PS_GUI_SHOTS
if (shots) await mkdir(shots, { recursive: true })
const browser = await chromium.launch({
  executablePath: process.env.CHROME_BIN,
  channel: process.env.CHROME_BIN ? undefined : 'chrome',
})
const devices = {
  phone: { viewport: { width: 375, height: 667 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
  narrow: { viewport: { width: 320, height: 568 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
  landscape: { viewport: { width: 667, height: 320 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
  wideLandscape: { viewport: { width: 844, height: 390 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
  tablet: { viewport: { width: 820, height: 1180 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
  desktop: { viewport: { width: 1680, height: 1050 } },
}
// Apple and Google recommend 44 and 48 CSS pixels; 32 is the floor for secondary controls.
const MIN_TARGET = 32
const faults = []
const findings = []

async function open(device, mode = 'auto') {
  const context = await browser.newContext({ ...devices[device], ignoreHTTPSErrors: true, acceptDownloads: true })
  await withoutSavePicker(context)
  await useConnection(context, mode)
  if (process.env.PS_THEME)
    await context.addInitScript(id => localStorage.setItem('ps-theme', id), process.env.PS_THEME)
  const page = await context.newPage()
  page.on('pageerror', e => faults.push(device + ': ' + e.message))
  await page.goto(origin.href)
  if (process.env.PS_THEME)
    await page.waitForFunction(id => document.documentElement.dataset.theme === id, process.env.PS_THEME, { timeout: 10000 })
  return page
}

/** Checks the current screen and saves a screenshot of it. */
async function check(page, device, screen) {
  if (shots) await saveScreenshot(page, join(shots, `${device}-${screen}.webp`))
  const problems = await page.evaluate(({ touch, min }) => {
    const found = []
    const width = document.documentElement.clientWidth
    if (document.documentElement.scrollWidth > width) found.push(`page scrolls sideways (${document.documentElement.scrollWidth} > ${width})`)
    const visible = el => {
      const box = el.getBoundingClientRect()
      const style = getComputedStyle(el)
      return box.width > 0 && box.height > 0 && style.visibility !== 'hidden' && !el.closest('[hidden],[inert]')
    }
    const name = el => (el.getAttribute('aria-label') || el.textContent || el.id || el.tagName).trim().slice(0, 40)
    for (const el of document.querySelectorAll('body *')) {
      if (!visible(el) || getComputedStyle(el).position === 'fixed') continue
      const box = el.getBoundingClientRect()
      if (box.right > width + 1 && !el.closest('.stream, pre, code')) found.push(`"${name(el)}" ends at ${Math.round(box.right)} past ${width}`)
    }
    if (touch)
      for (const el of document.querySelectorAll('button, select, input:not([type=hidden]):not([type=file]), textarea, summary, a[href]')) {
        if (!visible(el)) continue
        // A checkbox is tapped through its label.
        const box = (el.type === 'checkbox' || el.type === 'radio') && el.labels?.[0] ? el.labels[0].getBoundingClientRect() : el.getBoundingClientRect()
        if (box.height < min || box.width < min) found.push(`"${name(el)}" is ${Math.round(box.width)}×${Math.round(box.height)}`)
      }
    return [...new Set(found)]
  }, { touch: !!devices[device].hasTouch, min: MIN_TARGET })
  for (const problem of problems) findings.push(`${device} ${screen}: ${problem}`)
}

/**
 * Checks the version, commit and build time line. PS_COMMIT, which the test scripts pass to the
 * build, must be the commit shown.
 */
async function checkBuildInfo(scope) {
  const text = (await scope.locator('.build-info').innerText()).replace(/\s+/g, ' ')
  assert.match(text, /^Version \d+\.\d+\.\d+\S* (Commit [0-9a-f]{7,40}(-dirty)? )?Built \S/)
  if (process.env.PS_COMMIT) assert.ok(text.includes('Commit ' + process.env.PS_COMMIT + ' '), text)
  const built = await scope.locator('.build-info time').getAttribute('datetime')
  assert.ok(Math.abs(Date.now() - Date.parse(built)) < 7 * 864e5, 'build time ' + built)
}

const tap = (device, locator) => (devices[device].hasTouch ? locator.tap() : locator.click())

const noticeTitle = 'Authorized use only'
async function checkDisclaimer(page, device, screen) {
  const trigger = page.getByRole('button', { name: noticeTitle, exact: true })
  await tap(device, trigger)
  const panel = page.getByRole('dialog', { name: noticeTitle, exact: true })
  const text = await panel.locator('.disclaimer').innerText()
  assert.match(text, /authorized security operations only/i)
  assert.match(text, /corporate proxies/i)
  assert.match(text, /explicit permission/i)
  assert.match(text, /without warranty/i)
  assert.match(text, /no liability/i)
  await check(page, device, screen)
  if (device === 'desktop') {
    await page.keyboard.press('Escape')
    await panel.waitFor({ state: 'hidden' })
    assert.ok(await trigger.evaluate(el => el === document.activeElement))
  } else await closePanel(page)
  return text
}

async function checkNotifications(page, device, details) {
  const section = details.getByText('Notifications', { exact: true })
  await tap(device, section)
  const toggle = details.getByRole('checkbox', { name: 'Desktop notifications' })
  const notice = details.getByText('Desktop notifications are unavailable in this browser.', { exact: true })
  const saved = () => page.evaluate(() => localStorage.getItem('private-square/notifications'))
  await page.context().grantPermissions([], { origin: origin.origin })
  await tap(device, toggle)
  await notice.waitFor()
  assert.equal(await toggle.isChecked(), false, 'Denied notifications must stay unchecked')
  assert.equal(await saved(), null)

  await page.context().grantPermissions(['notifications'], { origin: origin.origin })
  await tap(device, toggle)
  await page.waitForFunction(() => localStorage.getItem('private-square/notifications') === '1')
  assert.equal(await toggle.isChecked(), true)
  assert.equal(await notice.count(), 0)
  await tap(device, toggle)
  assert.equal(await toggle.isChecked(), false)
  assert.equal(await saved(), null)
  await page.context().clearPermissions()
  await tap(device, section)
}

const bounds = (page, selector) => page.locator(selector).evaluateAll(nodes => nodes.map(node => {
  const { x, y, width, height } = node.getBoundingClientRect()
  return { x: x + window.scrollX, y: y + window.scrollY, width, height }
}))

async function lobby(page) {
  const gate = page.getByLabel('Site key', { exact: true })
  const room = page.getByRole('heading', { name: 'Room access', exact: true })
  await gate.or(room).first().waitFor()
  return gate
}

try {
  for (const device of Object.keys(devices)) {
    const page = await open(device)
    const gate = await lobby(page)
    const protectedSite = await gate.isVisible()
    let signInNotice
    if (protectedSite) {
      await check(page, device, 'sign-in')
      signInNotice = await checkDisclaimer(page, device, 'sign-in-disclaimer')
      await signIn(page)
    }
    await check(page, device, 'room-access')
    await checkBuildInfo(page)
    const notice = await checkDisclaimer(page, device, 'lobby-disclaimer')
    if (protectedSite) assert.equal(notice, signInNotice)
    const privacy = 'Privacy and encryption'
    await tap(device, page.getByRole('button', { name: privacy }))
    const info = page.getByRole('dialog', { name: privacy }).locator('.privacy-info')
    await info.waitFor()
    assert.deepEqual(await info.getByRole('heading').allTextContents(), [
      'What the server cannot read', 'What the server can see', 'Who to trust',
    ])
    const privacyText = await info.innerText()
    assert.match(privacyText, /room secret/i)
    assert.match(privacyText, /HTTPS/)
    assert.match(privacyText, /no forward secrecy/)
    assert.match(privacyText, /Names do not verify identity/)
    await check(page, device, 'privacy')
    await closePanel(page)
    await page.evaluate(() => document.fonts.ready)
    const anchors = '.lobby, .intro h1, .lobby-choices'
    const startBounds = await bounds(page, anchors)
    if (devices[device].hasTouch) {
      const [submit] = await bounds(page, '.entry .submit')
      assert.ok(submit.y + submit.height <= devices[device].viewport.height, device + ': Start fits before scrolling')
    }
    const [{ y, height }, remember] = await bounds(page, '.lobby-custom, .entry .remember')
    const startGap = remember.y - y - height
    assert.ok(startGap >= 0 && startGap <= 24, `${device}: Start credentials and Remember room are ${startGap}px apart`)
    await tap(device, page.getByRole('button', { name: 'Join a room', exact: true }))
    assert.equal(await page.getByLabel('Invite link, room ID or name').inputValue(), '')
    assert.equal(await page.getByLabel('Room secret', { exact: true }).inputValue(), '')
    assert.deepEqual(await bounds(page, anchors), startBounds, `${device}: card and tabs stay in place on Join`)
    await check(page, device, 'join')
    if (devices[device].hasTouch) {
      const [submit] = await bounds(page, '.entry .submit')
      assert.ok(submit.y + submit.height <= devices[device].viewport.height, device + ': Join fits before scrolling')
    }
    if (device === 'phone') {
      await page.context().grantPermissions([])
      await tap(device, page.getByRole('button', { name: 'Scan QR' }))
      await page.locator('.scan .error').waitFor()
      await check(page, device, 'camera-denied')
      await tap(device, page.getByRole('button', { name: 'Enter an invite link instead' }))
      await page.waitForFunction(() => document.activeElement?.id === 'room')
      await page.context().clearPermissions()
    }
    const [secret, joinRemember] = await bounds(page, '#secret, .entry .remember')
    const joinGap = joinRemember.y - secret.y - secret.height
    assert.ok(joinGap >= 0 && joinGap <= 24, `${device}: Join credentials and Remember room are ${joinGap}px apart`)
    await tap(device, page.getByRole('button', { name: 'Start a room', exact: true }))
    assert.deepEqual(await bounds(page, anchors), startBounds, `${device}: card and tabs stay in place on Start`)
    const form = '.lobby, .lobby .submit'
    const credentials = page.getByRole('button', { name: 'Choose a room name or secret' })
    await credentials.scrollIntoViewIfNeeded()
    const credentialBounds = await bounds(page, form)
    await tap(device, credentials)
    const roomCredentials = page.getByRole('dialog', { name: 'Room name and secret' })
    const roomField = roomCredentials.getByLabel('Room ID or name', { exact: true })
    const secretField = roomCredentials.getByLabel('Room secret', { exact: true })
    const firstId = await roomField.inputValue()
    const firstSecret = await secretField.inputValue()
    assert.match(firstId, /^[1-9A-HJ-NP-Za-km-z]{16,22}$/)
    assert.match(firstSecret, /^[a-z]+(-[a-z]+){6}$/)
    assert.deepEqual(await bounds(page, form), credentialBounds, `${device}: opening credentials does not move the form`)
    await tap(device, roomCredentials.getByRole('button', { name: 'Generate room ID', exact: true }))
    const newId = await roomField.inputValue()
    assert.match(newId, /^[1-9A-HJ-NP-Za-km-z]{16,22}$/)
    assert.notEqual(newId, firstId)
    assert.equal(await secretField.inputValue(), firstSecret)
    await tap(device, roomCredentials.getByRole('button', { name: 'Generate room secret', exact: true }))
    const newSecret = await secretField.inputValue()
    assert.match(newSecret, /^[a-z]+(-[a-z]+){6}$/)
    assert.notEqual(newSecret, firstSecret)
    assert.equal(await roomField.inputValue(), newId)
    await check(page, device, 'room-credentials')
    assert.deepEqual(await bounds(page, form), credentialBounds, `${device}: filling credentials does not move the form`)
    await secretField.fill('secret1')
    await tap(device, roomCredentials.getByRole('button', { name: 'Done', exact: true }))
    await tap(device, page.locator('.entry button[type=submit]'))
    const warning = page.getByRole('dialog', { name: 'Use this secret?' })
    await warning.waitFor()
    await check(page, device, 'secret-warning')
    await tap(device, warning.getByRole('button', { name: 'Change secret' }))
    await secretField.waitFor()
    assert.equal(await secretField.inputValue(), 'secret1')
    assert.equal(await roomField.inputValue(), newId)
    await secretField.fill(newSecret)
    await tap(device, roomCredentials.getByRole('button', { name: 'Done', exact: true }))
    await roomCredentials.waitFor({ state: 'hidden' })
    assert.deepEqual(await bounds(page, form), credentialBounds, `${device}: closing credentials does not move the form`)
    const connectionOptions = page.getByRole('button', { name: 'Connection options', exact: true })
    await connectionOptions.scrollIntoViewIfNeeded()
    const formBounds = await bounds(page, form)
    await tap(device, connectionOptions)
    const connectionPopover = page.getByRole('dialog', { name: 'Connection options' })
    await connectionPopover.getByLabel('Connection', { exact: true }).waitFor()
    assert.deepEqual(await bounds(page, form), formBounds, `${device}: options do not move the form`)
    await check(page, device, 'create-options')
    await tap(device, connectionPopover.getByRole('button', { name: 'Done', exact: true }))
    await connectionPopover.waitFor({ state: 'hidden' })
    assert.deepEqual(await bounds(page, form), formBounds, `${device}: closing options does not move the form`)
    const created = page.waitForResponse(r => r.url().endsWith('/create') && r.ok())
    await tap(device, page.locator('button[type=submit]'))
    await page.locator('.room-title h1').waitFor()
    const { remoteFetch } = await (await created).json()
    assert.equal(/remote download/i.test(privacyText), !!remoteFetch)
    await check(page, device, 'empty-room')

    const invite = await openPanel(page, 'Invite someone')
    if (device === 'desktop') {
      const [header, brand, tools, close, tabs] = await bounds(page,
        '.room-head, .room-brand, .room-tools, .room-sheet .sheet-head .icon-btn, .invite-tabs')
      const right = box => box.x + box.width
      assert.equal(brand.x - header.x, right(header) - right(tools), 'Room header has equal side gutters')
      assert.equal(right(tools), right(tabs), 'Room tools align with the invite tabs')
      assert.equal(right(close), right(tabs), 'Close button aligns with the invite tabs')
    }
    const includeSecret = invite.getByLabel('Include room secret')
    assert.equal(await includeSecret.isChecked(), true)
    await check(page, device, 'invite')
    await tap(device, includeSecret)
    await tap(device, invite.getByRole('button', { name: 'Show secret' }))
    const key = await page.locator('#room-secret').innerText()
    assert.equal(key, newSecret)
    await tap(device, invite.getByRole('tab', { name: 'QR code' }))
    await tap(device, invite.getByRole('button', { name: 'Show code' }))
    const code = invite.getByRole('img', { name: 'QR code of the invite' })
    const enlarge = invite.getByRole('button', { name: 'Show larger' })
    await code.waitFor()
    const [codeBox, enlargeBox] = await bounds(page, '.qr-box .qr, .qr-enlarge')
    assert.ok(codeBox.y + codeBox.height <= enlargeBox.y, `${device}: Show larger sits below the QR code`)
    await check(page, device, 'invite-qr')
    if (device === 'landscape' || device === 'wideLandscape') {
      assert.ok(codeBox.y >= 0 && enlargeBox.y + enlargeBox.height <= devices[device].viewport.height,
        'The code and its controls fit together on a short screen')
    }
    await tap(device, enlarge)
    const largeCode = page.getByRole('dialog', { name: 'Large QR code' })
    await tap(device, largeCode.getByRole('button', { name: 'Done' }))
    await largeCode.waitFor({ state: 'hidden' })
    await closePanel(page)
    const details = await openPanel(page, 'Room settings')
    const usesModal = ['phone', 'narrow', 'landscape', 'wideLandscape'].includes(device)
    assert.equal(await details.evaluate(el => el.matches(':modal')), usesModal)
    if (device === 'desktop') {
      // Resizing keeps the settings open while changing between a docked panel and a sheet.
      await page.setViewportSize({ width: 680, height: 600 })
      await page.waitForFunction(() => document.querySelector('.room-sheet')?.matches(':modal'))
      await page.setViewportSize({ width: 681, height: 600 })
      await page.waitForFunction(() => document.querySelector('.room-sheet[open]:not(:modal)'))
      assert.ok(await page.evaluate(() =>
        document.querySelector('.connection-status').getBoundingClientRect().right <=
        document.querySelector('.room-tools').getBoundingClientRect().left))
      await page.setViewportSize(devices.desktop.viewport)
    }
    assert.equal(await details.locator('.id-row').isVisible(), false)
    await check(page, device, 'room-settings')
    if (device === 'phone' || device === 'desktop') await checkNotifications(page, device, details)
    const privacyToggle = details.getByText(privacy, { exact: true })
    await tap(device, privacyToggle)
    await details.locator('.privacy-info').waitFor()
    assert.equal(await details.locator('.privacy-info').innerText(), privacyText)
    await check(page, device, 'room-privacy')
    await tap(device, privacyToggle)
    const noticeToggle = details.getByText(noticeTitle, { exact: true })
    await tap(device, noticeToggle)
    await details.locator('.disclaimer').waitFor()
    assert.equal(await details.locator('.disclaimer').innerText(), notice)
    await check(page, device, 'room-disclaimer')
    await tap(device, noticeToggle)
    await tap(device, details.getByText('Room access', { exact: true }))
    const id = await details.locator('.id-row code').innerText()
    assert.equal(id, newId)
    await tap(device, details.getByText('App info', { exact: true }))
    await checkBuildInfo(details)
    assert.ok(await details.getByText('Maximum file size', { exact: true }).isVisible())
    const siteInviteButton = details.getByRole('button', { name: 'Invite to site', exact: true })
    if (protectedSite) {
      await tap(device, siteInviteButton)
      const siteInvite = page.getByRole('dialog', { name: 'Invite to site', exact: true })
      assert.equal(await siteInvite.getByRole('button', { name: 'Copy room link', exact: true }).count(), 0)
      const sitePass = page.waitForResponse(r => r.url().endsWith('/api/access/pass') && r.ok())
      await tap(device, siteInvite.getByRole('button', { name: 'Copy site invite link', exact: true }))
      await sitePass
      await siteInvite.getByRole('status').filter({ hasText: 'Invite link copied' }).waitFor()
      await tap(device, siteInvite.getByRole('button', { name: 'Close', exact: true }))
      await siteInvite.waitFor({ state: 'hidden' })
      assert.ok(await siteInviteButton.evaluate(el => el === document.activeElement))
    } else {
      assert.equal(await siteInviteButton.count(), 0)
    }
    await check(page, device, 'app-info')
    const activeConnection = details.getByRole('button', { name: /, open connection settings$/ })
    if (device === 'desktop') await activeConnection.press('Enter')
    else await tap(device, activeConnection)
    const connectionSettings = page.getByRole('dialog', { name: 'Connection', exact: true })
    assert.equal(await connectionSettings.getByLabel('Connection mode', { exact: true }).inputValue(), 'auto')
    assert.equal(await page.locator('dialog[open]').count(), 1)
    await tap(device, connectionSettings.getByRole('button', { name: 'Back to Room settings' }))
    await activeConnection.waitFor()
    assert.ok(await activeConnection.evaluate(el => el === document.activeElement))
    await closePanel(page)
    assert.ok(await page.locator('.room-settings-btn').evaluate(el => el === document.activeElement))

    const header = page.locator('.room-head')
    const count = header.getByRole('button', { name: '1 person', exact: true })
    await tap(device, count)
    const people = page.getByRole('dialog', { name: 'People', exact: true })
    await people.getByText('You', { exact: true }).waitFor()
    await check(page, device, 'people')
    const peopleInvite = people.getByRole('button', { name: 'Invite someone', exact: true })
    await tap(device, peopleInvite)
    const back = invite.getByRole('button', { name: 'Back to People', exact: true })
    await back.waitFor()
    assert.equal(await page.locator('dialog[open]').count(), 1)
    await check(page, device, 'invite-from-people')
    await tap(device, back)
    await peopleInvite.waitFor()
    assert.equal(await peopleInvite.evaluate(el => el === document.activeElement), true)
    if (!usesModal) {
      await tap(device, peopleInvite)
      await tap(device, count)
      await peopleInvite.waitFor()
    }
    await tap(device, peopleInvite)
    await tap(device, invite.getByRole('button', { name: 'Close', exact: true }))
    await invite.waitFor({ state: 'hidden' })
    assert.equal(await page.locator('dialog[open]').count(), 0)
    assert.equal(await count.evaluate(el => el === document.activeElement), true)
    await tap(device, header.getByRole('button', { name: 'Invite someone', exact: true }))
    await invite.waitFor()
    assert.equal(await back.count(), 0)
    await closePanel(page)

    await tap(device, header.getByRole('button', { name: /^Connected/ }))
    const connection = page.getByRole('dialog', { name: 'Connection', exact: true })
    assert.equal(await connection.getByLabel('Connection mode', { exact: true }).inputValue(), 'auto')
    await check(page, device, 'connection')
    await closePanel(page)

    const aloneHint = page.getByText('Nobody else is connected right now.', { exact: true })
    const dismissHint = page.getByRole('button', { name: 'Dismiss hint', exact: true })
    assert.equal(await aloneHint.count(), 0, 'The empty room has one invitation prompt')
    await page.getByRole('textbox', { name: 'Message', exact: true }).fill('A note before anyone joins.')
    await tap(device, page.getByRole('button', { name: 'Send', exact: true }))
    await aloneHint.waitFor()
    if (device === 'desktop') await dismissHint.press('Enter')
    else await tap(device, dismissHint)
    await aloneHint.waitFor({ state: 'hidden' })
    assert.ok(await header.getByRole('button', { name: 'Invite someone', exact: true })
      .evaluate(el => el === document.activeElement))

    // A second participant on a desktop, so the room has another person, messages and a file.
    const other = await open('desktop', 'raw')
    if (await (await lobby(other)).isVisible()) await signIn(other)
    await joinRoom(other, id, key)
    await other.locator('.room-title h1').waitFor()

    if (device === 'desktop') {
      await other.locator('.room-count').filter({ hasText: '2 people' }).waitFor()
      await other.evaluate(() => document.fonts.ready)
      for (const width of [681, 820, 1061, 1152, 1280, 1440]) {
        await other.setViewportSize({ width, height: 800 })
        const controls = await bounds(other, '.room-head :is(.room-shortcut, .theme-btn, .invite-btn, .room-settings-btn)')
        assert.equal(controls.length, 5)
        for (const [i, box] of controls.entries()) {
          assert.equal(box.y, controls[0].y, `Header controls align at ${width}px`)
          assert.equal(box.height, controls[0].height)
          assert.ok(box.x + box.width <= width)
          if (i) assert.ok(controls[i - 1].x + controls[i - 1].width <= box.x)
        }
      }
      await other.setViewportSize(devices.desktop.viewport)
    }

    const message = page.getByRole('textbox', { name: 'Message', exact: true })
    await tap(device, message)
    await message.fill('Hello from the ' + device + '. ' + 'A-very-long-word-without-spaces-'.repeat(6))
    await tap(device, page.getByRole('button', { name: 'Send', exact: true }))
    await other.getByRole('textbox', { name: 'Message', exact: true }).fill('Here is a file for you.')
    await other.getByRole('button', { name: 'Send', exact: true }).click()
    await page.getByText('Here is a file for you.').waitFor()
    const [row, avatar] = await bounds(page, '.message:not(.own).group-start, .byline .avatar')
    assert.ok(avatar.x >= row.x && avatar.y >= row.y && avatar.y + avatar.height <= row.y + row.height,
      device + ': the avatar stays inside its message group')
    const name = 'a-file-with-a-rather-long-name-for-a-narrow-screen-' + device + '.bin'
    await other.locator('input[type=file]').setInputFiles({ name, mimeType: 'application/octet-stream', buffer: randomBytes(3 * 2 ** 20) })
    await other.getByRole('button', { name: 'Send', exact: true }).click()
    const offer = page.locator('article').filter({ hasText: name })
    const button = offer.getByRole('button', { name: 'Download', exact: true })
    await button.waitFor()
    await check(page, device, 'file-offer')

    // Slow the download so its progress can be seen.
    const cdp = await page.context().newCDPSession(page)
    await cdp.send('Network.enable')
    await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: 1 * 2 ** 20, uploadThroughput: -1 })
    const saved = page.waitForEvent('download', { timeout: 120000 })
    await tap(device, button)
    await offer.locator('progress').waitFor()
    await check(page, device, 'downloading')
    await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 })
    await saved
    await offer.getByText('SHA-256 verified', { exact: true }).waitFor()
    await check(page, device, 'downloaded')

    const leaving = await openPanel(page, 'Room settings')
    await tap(device, leaving.getByRole('button', { name: 'Leave room', exact: true }))
    await page.getByLabel('Invite link, room ID or name').waitFor()
    await check(page, device, 'join-room')
    if (device === 'desktop') {
      await startRoom(page)
      await closePanel(page)
      await page.getByRole('button', { name: 'Send an invite' }).waitFor()
      const settings = await openPanel(page, 'Room settings')
      await settings.getByRole('button', { name: 'Leave room', exact: true }).click()
      await joinRoom(page, id, key)
    } else {
      await page.getByLabel('Room secret', { exact: true }).fill(key)
      await tap(device, page.getByRole('button', { name: 'Join room', exact: true }))
    }
    await page.locator('.room-title h1').waitFor()
    await other.context().close()
    await page.context().close()
  }
  assert.deepEqual(findings, [])
  assert.deepEqual(faults, [])
  console.log('PASS: phone, tablet and desktop layouts fit their screens, with touch-sized controls and touch flows.')
} finally {
  await browser.close()
}
