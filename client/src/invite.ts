/** What an invite link can carry, in the order it appears after the #. */
export interface InviteParts {
  room?: string
  pass?: string
  siteKey?: string
  secret?: string
}

/** Only a site key sign-in can offer these choices. A cookie alone cannot supply the key. */
export interface InviteAccess {
  issuePass: (room?: string) => Promise<string>
  roomOnly?: boolean
  revokePasses?: () => Promise<string>
  siteKey: string
  checkKey: (key: string) => Promise<void>
}

/**
 * A link to this site. Everything goes after the #, which the browser never sends to the server,
 * and the app removes it from the address bar once read.
 */
export function inviteLink({ room, pass, siteKey, secret }: InviteParts) {
  const fragment = new URLSearchParams()
  if (room) fragment.set('room', room)
  if (pass) fragment.set('invite', pass)
  else if (room && siteKey) fragment.set('site-key', siteKey)
  if (room && secret) fragment.set('secret', secret)
  return location.origin + location.pathname + (fragment.size ? '#' + fragment : '')
}

/** Keep site credentials out of the room form. */
export interface RoomInvite {
  room: string
  secret: string
  siteAccess: boolean
}

/** The parts after the # of an invite link, trimmed; empty ones are left out. */
export function inviteFragment(hash: string): InviteParts {
  const params = new URLSearchParams(hash.replace(/^#/, ''))
  const read = (name: string) => params.get(name)?.trim() || undefined
  const room = read('room'), pass = read('invite')
  // Only room links can include a site key. A single-use pass always takes precedence.
  const siteKey = room && !pass ? read('site-key') : undefined
  return { room, pass, siteKey, secret: read('secret') }
}

export function roomFromInvite({ room, pass, siteKey, secret }: InviteParts): RoomInvite | null {
  return room ? { room, secret: secret ?? '', siteAccess: !!(pass || siteKey) } : null
}

/**
 * Reads an invite link that was pasted or scanned. Only links to this site count, so a code made
 * for another site does not send its secret here. Null for anything else.
 */
export function readInviteLink(text: string): { invite: RoomInvite } | { otherSite: string } | null {
  let url: URL
  try {
    url = new URL(text.trim())
  } catch {
    return null
  }
  if (!url.hash.includes('room=')) return null
  if (url.origin !== location.origin) return { otherSite: url.origin }
  const invite = roomFromInvite(inviteFragment(url.hash))
  return invite ? { invite } : null
}
