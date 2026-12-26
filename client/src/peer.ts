import bs58 from 'bs58'
import { randomId } from './crypto.ts'
import { resumablePeers } from './resume.ts'

// One identity per browser tab. The relay keeps a tab's member ID, offers and download
// rights across its memberships, such as before and after a page reload.
const STORAGE_KEY = 'private-square/peer'
const lockName = (peer: string) => 'private-square/peer/' + peer
let current: Promise<string> | null = null

/** Holds the identity's lock for the life of the page. Resolves false when another tab has it. */
function claim(peer: string, wait: number) {
  if (!navigator.locks) return Promise.resolve(true)
  return new Promise<boolean>((resolve) => {
    const signal = wait ? AbortSignal.timeout(wait) : undefined
    navigator.locks.request(lockName(peer), wait ? { signal } : { ifAvailable: true }, (lock) => {
      resolve(!!lock)
      // Keep the lock until the page goes away.
      return lock ? new Promise<void>(() => {}) : undefined
    }).catch(() => resolve(false))
  })
}

async function choose() {
  let stored: string | null = null
  try {
    stored = sessionStorage.getItem(STORAGE_KEY)
  } catch {
    // Storage can be blocked; such a tab gets a new identity on every load.
  }
  // A reloaded page waits briefly for its previous document to let go. A duplicated tab,
  // which copies session storage, finds the identity taken and makes its own.
  if (stored && await claim(stored, 1500)) return stored
  // After a browser restart, take over the identity of unfinished transfers no tab is using.
  if (!stored) {
    for (const peer of await resumablePeers().catch(() => [])) {
      if (await claim(peer, 0)) return remember(peer)
    }
  }
  for (;;) {
    const peer = randomId(32)
    if (await claim(peer, 0)) return remember(peer)
  }
}

function remember(peer: string) {
  try {
    sessionStorage.setItem(STORAGE_KEY, peer)
  } catch {
    // See above.
  }
  return peer
}

export function tabPeer() {
  current ??= choose()
  return current
}

/**
 * What identifies this tab to the relay in one room: a hash of the tab's identity and the
 * room ID. It differs in every room and does not reveal the identity, so the relay cannot
 * tell from it that the same tab entered two rooms.
 */
export async function roomPeer(peer: string, room: string) {
  const input = new TextEncoder().encode('private-square/v1/room-peer\n' + room + '\n' + peer)
  return bs58.encode(new Uint8Array(await crypto.subtle.digest('SHA-256', input)))
}
