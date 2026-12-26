export const selectStart = (page) => page.getByRole('button', { name: 'Start a room', exact: true }).click()
export const selectJoin = (page) => page.getByRole('button', { name: 'Join a room', exact: true }).click()
export async function submitRoom(page) {
  const credentials = page.getByRole('dialog', { name: 'Room name and secret', exact: true })
  if (await credentials.isVisible()) await closeLobbyPopover(credentials)
  await page.locator('.entry button[type=submit]').click()
}

export async function closeLobbyPopover(popover) {
  await popover.getByRole('button', { name: 'Done', exact: true }).click()
  await popover.waitFor({ state: 'hidden' })
}

export async function startRoom(page) {
  allowClose(page)
  await selectStart(page)
  await submitRoom(page)
}

export async function joinRoom(page, id, secret) {
  allowClose(page)
  await selectJoin(page)
  await page.locator('#room').fill(id)
  await page.getByLabel('Room secret', { exact: true }).fill(secret)
  await submitRoom(page)
}

const observed = new WeakSet()
function allowClose(page) {
  if (observed.has(page)) return
  observed.add(page)
  page.on('dialog', dialog => {
    if (dialog.type() === 'beforeunload') void dialog.accept().catch(() => {})
    else void dialog.dismiss().catch(() => {})
  })
}

export async function chooseRoomCredentials(page) {
  await selectStart(page)
  await page.getByRole('button', { name: 'Choose a room name or secret' }).click()
}

export async function openPanel(page, name) {
  allowClose(page)
  // A room just started here opens its invite by itself, together with the room screen.
  const invite = page.getByRole('dialog', { name: 'Invite someone', exact: true })
  const header = page.locator('.room-head')
  const trigger = name === 'People' ? header.locator('.room-count')
    : name === 'Connection' ? header.locator('.connection-status')
    : page.getByRole('button', { name, exact: true })
  await trigger.or(invite).first().waitFor()
  if (await invite.isVisible()) {
    if (name === 'Invite someone') return invite
    await closePanel(page)
  }
  await trigger.click()
  const panel = page.getByRole('dialog', { name, exact: true })
  await panel.waitFor()
  return panel
}

export async function closePanel(page) {
  const panel = page.getByRole('dialog')
  await panel.getByRole('button', { name: 'Close', exact: true }).click()
  await panel.waitFor({ state: 'hidden' })
}

export async function roomId(page) {
  const panel = await openPanel(page, 'Room settings')
  await panel.getByText('Room access', { exact: true }).click()
  const id = await panel.locator('.id-row code').innerText()
  await closePanel(page)
  return id
}

export async function roomCredentials(page) {
  const panel = await openPanel(page, 'Room settings')
  await panel.getByText('Room access', { exact: true }).click()
  const id = await panel.locator('.id-row code').innerText()
  await panel.getByRole('button', { name: 'Show secret' }).click()
  const secret = await panel.locator('#room-secret').innerText()
  await closePanel(page)
  return { id, secret }
}

// Headless Chrome offers the save picker but never shows it, so a large download would wait
// forever. Tests that check browser downloads use the private-storage path instead.
export function withoutSavePicker(context) {
  return context.addInitScript(() => Object.defineProperty(window, 'showSaveFilePicker', { value: undefined }))
}

// Each participant chooses how it reaches the relay; the choice is remembered per browser.
export function useConnection(context, mode) {
  return context.addInitScript((value) => {
    try {
      localStorage.setItem('private-square/connection', value)
    } catch {
      // Documents without storage, such as about:blank, have nothing to remember.
    }
  }, mode)
}
