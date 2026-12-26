// Attachments in the composer: a pasted screenshot, dropped files and picked files wait in the
// composer until the person sends. Images show inline from the preview sealed in their offer,
// and open at full size through the ordinary encrypted file transfer.
// PS_TEST_URL: HTTPS origin. PS_SITE_KEY: site key when the relay requires one.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { chromium } from 'playwright-core'
import { selectJoin, startRoom, roomCredentials, useConnection, withoutSavePicker } from './room-ui.mjs'
import { signIn } from './site-access.mjs'

const origin = new URL(process.env.PS_TEST_URL)
const browser = await chromium.launch({
  channel: process.env.CHROME_BIN ? undefined : 'chrome',
  executablePath: process.env.CHROME_BIN,
})
const faults = []
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')

/** Draws a PNG in the page and keeps it as window.made[name]; returns its SHA-256 and size. */
function makeImage(page, name, width, height, noisy) {
  return page.evaluate(async ({ name, width, height, noisy }) => {
    const canvas = new OffscreenCanvas(width, height)
    const context = canvas.getContext('2d')
    const gradient = context.createLinearGradient(0, 0, width, height)
    gradient.addColorStop(0, '#154b40')
    gradient.addColorStop(1, '#c8edb3')
    context.fillStyle = gradient
    context.fillRect(0, 0, width, height)
    if (noisy) {
      // Noise keeps the PNG large enough for several encrypted chunks.
      const pixels = context.getImageData(0, 0, width, height / 2)
      crypto.getRandomValues(pixels.data.subarray(0, 65536))
      for (let i = 65536; i < pixels.data.length; i += 65536)
        crypto.getRandomValues(pixels.data.subarray(i, i + 65536))
      for (let i = 3; i < pixels.data.length; i += 4) pixels.data[i] = 255
      context.putImageData(pixels, 0, 0)
    }
    const blob = await canvas.convertToBlob({ type: 'image/png' })
    window.made ??= {}
    window.made[name] = new File([blob], name, { type: 'image/png' })
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer()))
    return { size: blob.size, sha256: Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('') }
  }, { name, width, height, noisy })
}

try {
  async function page() {
    const context = await browser.newContext({ ignoreHTTPSErrors: true, acceptDownloads: true })
    await withoutSavePicker(context)
    await useConnection(context, 'raw')
    const p = await context.newPage()
    p.on('pageerror', (e) => faults.push(e.message))
    p.on('console', (m) => { if (/Content Security Policy/.test(m.text())) faults.push(m.text()) })
    await p.goto(origin.href)
    if (process.env.PS_SITE_KEY) await signIn(p)
    else await p.getByRole('heading', { name: 'Room access' }).waitFor()
    return p
  }
  const [host, guest] = [await page(), await page()]
  await startRoom(host)
  const { id, secret: key } = await roomCredentials(host)
  await selectJoin(guest)
  await guest.locator('#room').fill(id)
  await guest.locator('#secret').fill(key)
  await guest.locator('button[type=submit]').click()
  await guest.locator('.room-title h1').waitFor()
  await host.getByText('2 people', { exact: true }).waitFor()
  const message = host.getByRole('textbox', { name: 'Message', exact: true })
  const send = host.getByRole('button', { name: 'Send', exact: true })
  const tray = host.getByRole('list', { name: 'Attachments to send' })

  // Text pasted from an office app with a picture of itself stays a text paste.
  const screenshot = await makeImage(host, 'image.png', 1000, 1600, true)
  assert.ok(screenshot.size > 2 * 2 ** 20 && screenshot.size < 8 * 2 ** 20, 'image spans several chunks')
  const paste = (withText) => message.evaluate((field, withText) => {
    const data = new DataTransfer()
    data.items.add(window.made['image.png'])
    if (withText) data.setData('text/plain', 'Quarterly numbers')
    field.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }))
  }, withText)
  await paste(true)
  assert.equal(await tray.count(), 0)
  assert.ok(await send.isDisabled())

  // A pasted screenshot waits in the composer with a thumbnail and a time-stamped name.
  await paste(false)
  const item = tray.getByRole('listitem')
  await item.waitFor()
  const name = await item.locator('.tray-name span').innerText()
  assert.match(name, /^Pasted image \d{4}-\d\d-\d\d \d\d\.\d\d\.\d\d\.png$/)
  assert.match(await item.locator('img').getAttribute('src'), /^blob:/)
  assert.ok(await send.isEnabled())
  assert.equal(await guest.locator('article').count(), 0, 'nothing is shared before sending')
  await message.fill('Look at this')
  await message.press('Enter')
  await tray.waitFor({ state: 'detached' })
  assert.equal(await message.inputValue(), '')

  // The guest sees the preview at once, then the caption.
  const picture = guest.locator('article').filter({ hasText: name })
  const thumbnail = picture.getByRole('button', { name: 'Open image ' + name })
  await thumbnail.waitFor()
  const preview = await thumbnail.locator('img').getAttribute('src')
  assert.match(preview, /^data:image\/(webp|jpeg);base64,/)
  // At most 12 KiB, so the offer stays within one relay event.
  assert.ok(Buffer.from(preview.split(',')[1], 'base64').length <= 12 * 1024)
  await guest.getByText('Look at this', { exact: true }).waitFor()
  const order = await guest.locator('article').allInnerTexts()
  assert.ok(order.findIndex((t) => t.includes(name)) < order.findIndex((t) => t.includes('Look at this')))
  const frame = await thumbnail.boundingBox()
  assert.ok(Math.abs(frame.width / frame.height - 0.625) < 0.05, 'the inline image keeps its proportions')
  // The sender sees its own file at full size.
  const own = host.locator('article').filter({ hasText: name }).locator('.image-open img')
  await own.waitFor()
  assert.match(await own.getAttribute('src'), /^blob:/)

  // Opening the image fetches the original through the encrypted chunks and verifies it.
  const chunks = []
  guest.on('request', (r) => { if (r.url().includes('/chunks/')) chunks.push(r.url()) })
  await host.locator('article').filter({ hasText: name }).getByText('SHA-256 checksum').waitFor()
  await thumbnail.click()
  const viewer = guest.getByRole('dialog', { name })
  await viewer.waitFor()
  await guest.waitForFunction(() => {
    const img = document.querySelector('.viewer-stage img')
    return img?.src.startsWith('blob:') && img.complete && img.naturalWidth > 0
  }, null, { timeout: 60000 })
  const image = viewer.locator('.viewer-stage img')
  assert.deepEqual(await image.evaluate((img) => [img.naturalWidth, img.naturalHeight]), [1000, 1600])
  assert.ok(await image.evaluate((img) => {
    const stage = img.parentElement.getBoundingClientRect()
    const bounds = img.getBoundingClientRect()
    return bounds.top >= stage.top && bounds.bottom <= stage.bottom &&
      bounds.left >= stage.left && bounds.right <= stage.right
  }), 'the full portrait image fits within the viewer')
  assert.equal(new Set(chunks).size, Math.ceil(screenshot.size / 2 ** 20))
  await picture.getByText('SHA-256 verified').waitFor()
  assert.match(await thumbnail.locator('img').getAttribute('src'), /^blob:/)

  // Saving the opened image needs no second download.
  const before = chunks.length
  const [saved] = await Promise.all([
    guest.waitForEvent('download'),
    viewer.getByRole('button', { name: 'Save' }).click(),
  ])
  assert.equal(saved.suggestedFilename(), name)
  assert.equal(sha256(await readFile(await saved.path())), screenshot.sha256)
  assert.equal(chunks.length, before)
  await guest.keyboard.press('Escape')
  await viewer.waitFor({ state: 'detached' })

  // Dropped files: the room shows a drop target, and a removed file is not shared.
  await makeImage(host, 'small.png', 40, 30, false)
  await makeImage(host, 'wide.png', 960, 540, false)
  const drag = (type) => host.locator('.stream').evaluate((stream, type) => {
    const data = new DataTransfer()
    if (type !== 'dragleave') {
      data.items.add(window.made['small.png'])
      data.items.add(window.made['wide.png'])
      data.items.add(new File(['not an image'], 'notes.txt', { type: 'text/plain' }))
      // Bytes that are not a picture, under an image name, are shared as a plain file.
      data.items.add(new File(['broken'], 'broken.png', { type: 'image/png' }))
    }
    stream.dispatchEvent(new DragEvent(type, { dataTransfer: data, bubbles: true, cancelable: true }))
  }, type)
  await drag('dragenter')
  await host.getByText('Drop files to share').waitFor()
  await drag('drop')
  await host.getByText('Drop files to share').waitFor({ state: 'detached' })
  assert.equal(await tray.getByRole('listitem').count(), 4)
  await tray.getByRole('button', { name: 'Remove notes.txt' }).click()
  assert.equal(await tray.getByRole('listitem').count(), 3)
  await send.click()
  await tray.waitFor({ state: 'detached' })
  await guest.locator('article').filter({ hasText: 'small.png' }).getByRole('button', { name: 'Open image small.png' }).waitFor()
  const broken = guest.locator('article').filter({ hasText: 'broken.png' })
  await broken.getByRole('button', { name: 'Download', exact: true }).waitFor()
  assert.equal(await broken.locator('.image-open').count(), 0)
  assert.equal(await guest.getByText('notes.txt').count(), 0)

  const wide = guest.getByRole('button', { name: 'Open image wide.png' })
  const viewport = guest.viewportSize()
  for (const width of [viewport.width, 320]) {
    await guest.setViewportSize({ width, height: 568 })
    assert.ok(await wide.evaluate(button => {
      const image = button.getBoundingClientRect()
      const card = button.closest('.bubble').getBoundingClientRect()
      return image.width > 200 && image.left >= card.left && image.right <= card.right
    }), `wide image fits its card at ${width}px`)
  }
  await guest.setViewportSize(viewport)

  // Several picked files of any type go out together.
  await host.locator('input[type=file]').setInputFiles([
    { name: 'first.bin', mimeType: 'application/octet-stream', buffer: Buffer.from('one') },
    { name: 'second.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4 two') },
  ])
  assert.equal(await tray.getByRole('listitem').count(), 2)
  await send.click()
  for (const file of ['first.bin', 'second.pdf'])
    await guest.locator('article').filter({ hasText: file }).getByRole('button', { name: 'Download', exact: true }).waitFor()

  const bundle = host.getByRole('region', { name: 'Attachment send' })
  const filePayload = (name, text) => ({ name, mimeType: 'application/octet-stream', buffer: Buffer.from(text) })
  const caption = 'Caption for the first two files'
  const attempts = []
  let rejectSecond = true
  await host.route('**/files/*/offer', async (route) => {
    if (route.request().headers()['x-file-size'] !== '9') return route.continue()
    attempts.push(route.request().url())
    if (rejectSecond) return route.fulfill({ status: 400, body: 'Test rejection' })
    return route.continue()
  })
  await host.locator('input[type=file]').setInputFiles([
    filePayload('bundle-a.bin', 'first'), filePayload('bundle-b.bin', 'second123'),
  ])
  await message.fill(caption)
  await send.click()
  await guest.getByText('bundle-a.bin', { exact: true }).waitFor()
  await bundle.getByText('Test rejection', { exact: true }).waitFor()
  await message.fill('Keep this new draft')
  await host.locator('input[type=file]').setInputFiles(filePayload('new-draft.bin', 'next'))
  const blockedPoll = host.waitForResponse(r => r.url().includes('/events') && r.status() === 503)
  await host.route('**/events', route => route.fulfill({ status: 503, body: 'Test pause' }))
  const guestMessage = guest.getByRole('textbox', { name: 'Message', exact: true })
  await guestMessage.fill('Release the earlier poll')
  await guest.getByRole('button', { name: 'Send', exact: true }).click()
  await blockedPoll

  const captionAttempts = []
  let loseCaptionReply = true
  await host.route('**/messages/*', async (route) => {
    captionAttempts.push([route.request().url(), route.request().postDataBuffer()])
    if (!loseCaptionReply) return route.continue()
    assert.equal((await route.fetch()).status(), 204)
    return route.abort()
  })
  rejectSecond = false
  await bundle.getByRole('button', { name: 'Retry' }).click()
  const retry = bundle.getByRole('button', { name: 'Retry' })
  await guest.getByText(caption, { exact: true }).waitFor()
  await retry.waitFor()
  loseCaptionReply = false
  await retry.click()
  await bundle.waitFor({ state: 'detached' })
  assert.equal(attempts.length, 2)
  assert.equal(new Set(attempts).size, 1)
  assert.ok(captionAttempts.length >= 2)
  for (const attempt of captionAttempts) assert.deepEqual(attempt, captionAttempts[0])
  for (const text of ['bundle-a.bin', 'bundle-b.bin', caption])
    assert.equal(await guest.getByText(text, { exact: true }).count(), 1)
  assert.equal(await message.inputValue(), 'Keep this new draft')
  await tray.getByText('new-draft.bin', { exact: true }).waitFor()

  assert.deepEqual(faults, [])
  console.log('PASS: pasted, dropped and picked attachments wait in the composer; images show inline and open at full size.')
} finally {
  await browser.close()
}
