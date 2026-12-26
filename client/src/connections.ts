/**
 * Browsers open at most six HTTP/1.1 connections to one site, and all tabs of a profile share
 * them. A chunk read waits at the relay until its sender uploads the chunk, so it holds one of
 * those connections meanwhile. When the sender is another tab of the same browser, its poll and
 * its uploads need connections from the same six: reads that fill them wait for an upload that
 * cannot start, until the relay gives up on each after 25 seconds. HTTP/2 and HTTP/3 carry all
 * requests on one connection and have no such limit.
 *
 * Over HTTP/1.1, reads from a sender in this browser therefore share a few slots across all
 * tabs, and so do the long polls that the browser's room tabs park at the relay. The rest stay
 * free for the sender's uploads, for room commands and for the polls of tabs without a slot,
 * which ask without waiting.
 */
export const LOCAL_READS = 2
/** Long polls that the tabs of one browser park at the relay at once over HTTP/1.1. */
export const PARKED_POLLS = 2

const memberLock = (room: string, member: string) => 'private-square/member/' + room + '/' + member
const readSlot = (slot: number) => 'private-square/local-read/' + slot
const pollSlot = (slot: number) => 'private-square/parked-poll/' + slot

/** True when this page reached the relay over HTTP/2 or HTTP/3, whose requests share one connection. */
export function multiplexed() {
  const [page] = performance.getEntriesByType('navigation') as PerformanceNavigationTiming[]
  const protocol = page?.nextHopProtocol ?? ''
  return protocol === 'h2' || protocol === 'h2c' || protocol === 'h3' || protocol.startsWith('h3-')
}

/** Marks this tab as a member of the room until `signal` aborts, so other tabs can tell. */
export function announceMember(room: string, member: string, signal: AbortSignal) {
  if (!navigator.locks || signal.aborted) return
  void navigator.locks.request(memberLock(room, member), () =>
    new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true })))
    .catch(() => {})
}

/** True when the member is a tab of this browser, which shares its HTTP connections with this one. */
export async function localMember(room: string, member: string) {
  if (!navigator.locks) return false
  try {
    const { held = [] } = await navigator.locks.query()
    return held.some((lock) => lock.name === memberLock(room, member))
  } catch {
    return false
  }
}

let turn = 0

/** Runs a chunk read in one of the browser-wide read slots, waiting for one when all are taken. */
export async function inReadSlot<T>(read: () => Promise<T>, signal: AbortSignal): Promise<T> {
  if (!navigator.locks) return read()
  for (let slot = 0; slot < LOCAL_READS; slot++) {
    const taken = await navigator.locks.request(readSlot(slot), { ifAvailable: true }, async (lock) =>
      lock ? { value: await read() } : null)
    if (taken) return taken.value
  }
  return navigator.locks.request(readSlot(turn++ % LOCAL_READS), { signal }, read)
}

/**
 * Runs a long poll in one of the browser-wide slots for parked polls. Resolves null without
 * running it when all are taken: the tab then asks without waiting and again a moment later.
 */
export async function inPollSlot<T>(poll: () => Promise<T>): Promise<{ value: T } | null> {
  if (!navigator.locks) return { value: await poll() }
  for (let slot = 0; slot < PARKED_POLLS; slot++) {
    const taken = await navigator.locks.request(pollSlot(slot), { ifAvailable: true }, async (lock) =>
      lock ? { value: await poll() } : null)
    if (taken) return taken
  }
  return null
}
