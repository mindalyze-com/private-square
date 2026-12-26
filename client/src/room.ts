import { reactive } from 'vue'
import { SEAL_OVERHEAD } from './encryption.ts'
import { rememberRoom } from './remembered-rooms.ts'
import { randomId, relayRoomId, roomKeys, roomName, sealEvent, openEvent, shownRoomId } from './crypto.ts'
import { cleanDisplayName, displayName } from './display-name.ts'
import { joinTransport } from './transport.ts'
import { liveFiles, readDigest } from './files.ts'
import { roomOutbox } from './outbox.ts'
import { readImage } from './media.ts'
import { remoteFetch, suggestedName } from './remote-fetch.ts'
import type { RemoteFetchRequest } from './remote-fetch.ts'
import { roomPeer, tabPeer } from './peer.ts'
import { announceMember, inPollSlot, multiplexed } from './connections.ts'
import { codeOf, expiredRoomMessage, messageOf, pause, retry, statusOf, transient } from './retry.ts'
import { SocketClosed } from './socket.ts'
import type { AdmissionAction, JoinedRoom, RoomRequest } from './transport.ts'
import type { RoomSocket } from './socket.ts'
import type { Bytes, ConnectionMode, FileMessage, PollBatch, RoomState, TransportName, WireEvent } from './types.ts'

interface RoomOptions {
  id: string
  secret: string
  rememberedRoot?: Bytes
  action: AdmissionAction | 'reopen'
  theme: string
  displayName?: string
  onIncoming?: (kind: 'text' | 'file', title: string) => void
  mode?: ConnectionMode
  /** Reports the step of opening the room that runs now, for the person to see. */
  onStep?: (step: OpenStep) => void
}

/** Deriving the room key from the secret, then asking the relay for a membership. */
export type OpenStep = 'key' | 'relay'

interface Draft {
  id: string
  text: string
  body?: Bytes
  member?: string
  until?: number
}

/** One membership of this tab in the room. A rejoin replaces it; the room session stays. */
interface Membership extends JoinedRoom {
  controller: AbortController
  cursor: number
  presence: number
  work: number
  socket: RoomSocket | null
  /** Ends the running long poll, so the loop switches to a WebSocket that just opened. */
  poll: AbortController | null
  managed: boolean
  applying: Promise<void>
}

export type RoomSession = Awaited<ReturnType<typeof enterRoom>>

/** The longest message, in UTF-8 bytes of its text. */
export const TEXT_LIMIT = 64 * 1024
/** The relay's limit for an encrypted message: nonce, tag and the JSON of the text. */
export const SEALED_LIMIT = 132 * 1024
const utf8 = new TextEncoder()
export const textSize = (text: string) => utf8.encode(text).length
export const sealedTextSize = (text: string) => SEAL_OVERHEAD + textSize(JSON.stringify({ text }))

/** Why a message cannot be sent as it is, or an empty string. */
export function textProblem(text: string, limit = TEXT_LIMIT, sealedLimit = SEALED_LIMIT) {
  const size = textSize(text)
  if (size > limit) return 'Messages can be up to ' + limit / 1024 + ' KB. This one is ' + Math.ceil(size / 1024) + ' KB.'
  if (sealedTextSize(text) > sealedLimit)
    return sealedLimit === SEALED_LIMIT ? 'This message has too many control characters to send.'
      : 'Shorten the message to fit the encrypted size limit.'
  return ''
}

const MODE_KEY = 'private-square/connection'
const MODES: ConnectionMode[] = ['auto', 'websocket', 'raw', 'png']
/** A WebSocket that has not delivered its first batch by then counts as blocked. */
const SOCKET_TIMEOUT = 5000
/** Repeated WebSocket failures trigger a fallback or a suggestion within this window. */
const SOCKET_DROPS = 3
const SOCKET_DROP_WINDOW = 60000
/** Automatic mode retries a WebSocket after these pauses on HTTP long polling. */
const SOCKET_RETRY = [10000, 20000, 40000, 60000]
const REOPENED = 'The room was opened again while this was on its way. Send it again.'

export function savedMode(): ConnectionMode {
  try {
    const mode = localStorage.getItem(MODE_KEY) as ConnectionMode | null
    return mode && MODES.includes(mode) ? mode : 'auto'
  } catch {
    return 'auto'
  }
}

export function saveMode(mode: ConnectionMode) {
  try {
    localStorage.setItem(MODE_KEY, mode)
  } catch {
    // The choice then lasts for this page only.
  }
}

const transportOf = (mode: ConnectionMode): TransportName => mode === 'png' ? 'png' : 'raw'
const usesSocket = (mode: ConnectionMode) => mode === 'auto' || mode === 'websocket'
const channelWithoutSocket = (mode: ConnectionMode) =>
  mode === 'websocket' ? null : mode === 'png' ? 'PNG images' : 'Raw HTTP'

export async function enterRoom({
  id: entered, secret, rememberedRoot, action, theme, mode = savedMode(), onStep, onIncoming, displayName: initialName,
}: RoomOptions) {
  if (!rememberedRoot) onStep?.('key')
  const [keys, peer] = await Promise.all([roomKeys(entered, secret, rememberedRoot), tabPeer()])
  // The relay and this browser's own records know a hand-picked name by its 16-byte ID.
  const id = await relayRoomId(entered)
  // The relay sees a credential made for this room; the tab's identity stays in the browser.
  const relayPeer = await roomPeer(peer, id)
  onStep?.('relay')
  const stop = new AbortController()
  let unloading = false
  const state = reactive<RoomState>({
    id: shownRoomId(entered),
    title: roomName(entered) ?? 'Room ' + entered.slice(0, 6),
    member: '',
    transport: transportOf(mode),
    mode,
    channel: channelWithoutSocket(mode),
    suggestAutomatic: false,
    members: [],
    names: new Map(),
    notices: [],
    profiles: false,
    events: [],
    connection: 'Connected',
    ended: false,
    expired: false,
    upgradeRequired: false,
    textLimit: TEXT_LIMIT,
    warning: '',
    upload: '',
    hashing: '',
    download: null,
    downloadPicking: '',
    sendingChunks: false,
    fileAudience: false,
    receipts: false,
    audiences: new Map(),
    outstandingOffers: new Set(),
    rejoining: false,
    temporaryId: '',
    remoteFetch: false,
    fetch: null,
    created: false,
    reopened: false,
  })
  const join = (action: AdmissionAction = 'open') => joinTransport({
    id, proof: keys.proof, action, selected: transportOf(state.mode), peer: relayPeer,
    resumeTicket: previousMembership?.resumeTicket,
    theme: state.theme ?? theme,
    signal: AbortSignal.any([stop.signal, AbortSignal.timeout(15000)]),
  })
  let current: Membership | null = null
  let expiresAt: number | undefined
  let roomTimer: ReturnType<typeof setInterval> | undefined
  let sendRetryMs = 0
  let announced: AbortController | null = null
  let chunkWindow = 2
  let waiters: { resolve: (m: Membership) => void; reject: (e: unknown) => void }[] = []
  /** Messages the relay did not accept, kept for a retry with the same ID and envelope. */
  const unsent = new Map<string, Draft>()
  let previousMembership: Membership | null = null
  let lastReceived = 0
  // WebSocket losses within the last minute, and when Automatic mode tries one again.
  let drops: number[] = [], retryAt = 0, retryStep = 0
  /** Cancels the running remote download. */
  let stopFetch: AbortController | null = null
  let ownName = cleanDisplayName(initialName ?? '')
  let nameWrites: Promise<unknown> = Promise.resolve()
  const profileCache = new Map<string, { body: string; name: string }>()

  /** The current membership, or the next one once the room has been rejoined. */
  function membership(signal?: AbortSignal) {
    if (current) return Promise.resolve(current)
    if (stop.signal.aborted) return Promise.reject(stop.signal.reason)
    return new Promise<Membership>((resolve, reject) => {
      const waiter = { resolve, reject }
      waiters.push(waiter)
      signal?.addEventListener('abort', () => {
        waiters = waiters.filter((w) => w !== waiter)
        reject(signal.reason)
      }, { once: true })
    })
  }
  // Leaving ends every wait for a membership, also one that has no signal of its own.
  stop.signal.addEventListener('abort', () => {
    keys.destroy()
    clearInterval(roomTimer)
    for (const waiter of waiters) waiter.reject(stop.signal.reason)
    waiters = []
  }, { once: true })

  /** Runs a command on the current membership, and again on the next one after an expired session. */
  async function onMembership<T>(run: (m: Membership, signal: AbortSignal) => Promise<T>, outer?: AbortSignal) {
    for (;;) {
      const m = await membership(outer)
      const signal = outer ? AbortSignal.any([outer, m.controller.signal]) : m.controller.signal
      try {
        return await run(m, signal)
      } catch (e) {
        if (codeOf(e) === 'room_expired') endExpiredRoom()
        else if (statusOf(e) === 410) expire(m)
        else if (!m.controller.signal.aborted || stop.signal.aborted || outer?.aborted) throw e
      }
    }
  }

  // Room commands follow the tab to its next membership after an expired session.
  const api = ((endpoint: string, method?: string, options: Parameters<RoomRequest>[2] = {}) =>
    onMembership((m, signal) => {
      // A room that was opened again gives this tab a new member ID, which a sealed event names.
      if (options.sealedFor && options.sealedFor !== m.member) throw Object.assign(Error(REOPENED), { status: 409 })
      return m.transport.request(endpoint, method, { ...options, signal })
    }, options.signal)) as RoomRequest

  function publishName() {
    const m = current
    if (!m?.profiles) return Promise.resolve()
    const name = ownName
    const sent = nameWrites.catch(() => {}).then(async () => {
      if (current !== m) return
      const body = await sealEvent(keys, m.member, m.member, 'profile', { name })
      await retry((attempt) => m.transport.request('profile', 'PUT', { body, signal: attempt }),
        m.controller.signal, { attempts: 3, budget: 12000, attemptTimeout: 4000 })
    })
    nameWrites = sent
    return sent
  }

  async function setName(value: string) {
    ownName = cleanDisplayName(value)
    if (ownName) state.names.set(state.member, ownName)
    else state.names.delete(state.member)
    await publishName()
  }

  const files = liveFiles({
    api, keys, room: id, peer, state, signal: stop.signal, chunkWindow: () => chunkWindow, unloading: () => unloading,
    refresh: () => void refresh(),
  })
  const captions = new Map<string, Draft>()
  const outgoing = roomOutbox({
    signal: stop.signal, member: () => state.member, retryWindow: () => sendRetryMs,
    sendFile: files.share, sendCaption: (text, id, owner, signal) => deliver({ text, id }, signal, owner),
    forgetCaption: (id) => captions.delete(id), releaseUnconfirmed: files.releaseUnconfirmed,
  })

  /** Fetches a batch at once, without waiting for the room to change. */
  async function refresh() {
    const m = current
    if (!m) return
    try {
      const batch = await m.transport.request('events', 'GET', {
        responseType: 'json', signal: m.controller.signal,
        headers: { 'X-After': m.cursor, 'X-Presence': m.presence, 'X-Wait': 0, 'X-Work': -1 },
      })
      if (current === m) await apply(m, batch)
    } catch {
      // The regular poll or WebSocket delivers the demands later.
    }
  }

  function activate(joined: JoinedRoom, resume?: Membership) {
    const m: Membership = {
      ...joined, controller: new AbortController(), cursor: resume?.cursor ?? joined.cursor,
      textCount: resume ? resume.textCount : joined.textCount, presence: -1, work: -1,
      socket: null, poll: null, managed: false, applying: Promise.resolve(),
    }
    chunkWindow = joined.chunkWindow
    state.maxFileSize = joined.maxFileSize
    sendRetryMs = joined.sendRetryMs
    state.fileAudience = joined.fileAudience
    state.receipts = joined.receipts
    state.profiles = joined.profiles
    state.policy = joined.policy
    state.messagesRemaining = joined.messagesRemaining
    state.textLimit = Math.min(joined.textLimit, TEXT_LIMIT)
    state.transport = joined.name
    if (joined.member !== state.member) {
      // Other tabs of this browser look for the member ID. It changes only when the room was opened again.
      announced?.abort()
      announced = new AbortController()
      announceMember(id, joined.member, AbortSignal.any([stop.signal, announced.signal]))
    }
    state.member = joined.member
    if (ownName) state.names.set(joined.member, ownName)
    state.members = [joined.member]
    state.rejoining = false
    state.channel = channelWithoutSocket(state.mode)
    if (state.mode === 'websocket') state.connection = 'Reconnecting'
    // The relay enforces this too; the page offers it only on HTTPS.
    state.remoteFetch = joined.remoteFetch && window.isSecureContext && location.protocol === 'https:'
    current = m
    if (joined.expiresAt !== undefined) {
      expiresAt = expiresAt === undefined ? joined.expiresAt : Math.min(expiresAt, joined.expiresAt)
      roomTimer ??= setInterval(updateLifetime, 1000)
      updateLifetime()
    }
    for (const waiter of waiters) waiter.resolve(m)
    waiters = []
    manage(m)
    return m
  }

  function updateLifetime() {
    if (expiresAt === undefined) return
    const left = expiresAt - performance.now()
    state.minutesRemaining = Math.max(0, Math.ceil(left / 60000))
    if (left <= 0) endExpiredRoom()
  }

  function endExpiredRoom() {
    const m = current
    current = null
    state.ended = state.expired = true
    state.rejoining = false
    state.channel = null
    state.connection = 'Session ended'
    state.warning = ''
    stop.abort(new DOMException(expiredRoomMessage, 'AbortError'))
    m?.controller.abort()
    m?.socket?.close()
  }

  /** Ends a membership the relay no longer knows; the loop then rejoins as the same tab. */
  function expire(m: Membership) {
    if (current !== m) return
    m.controller.abort()
    m.socket?.close()
    previousMembership = m
    current = null
    state.channel = null
    state.rejoining = true
    state.connection = 'Reconnecting'
  }

  function manage(m: Membership) {
    if (m.managed || !m.connectSocket || !usesSocket(state.mode)) return
    m.managed = true
    void keepSocket(m).finally(() => { m.managed = false })
  }

  /**
   * Keeps a WebSocket open for a Raw membership. Automatic mode falls back to HTTP long polling
   * when a WebSocket cannot connect or keeps dropping, and tries again later.
   */
  async function keepSocket(m: Membership) {
    const signal = m.controller.signal
    while (!signal.aborted && current === m && usesSocket(state.mode)) {
      const wait = state.mode === 'auto' ? retryAt - Date.now() : 0
      if (wait > 0) {
        await pause(Math.min(wait, 1000), signal).catch(() => {})
        continue
      }
      const socket = m.connectSocket!(m.cursor, -1, m.work)
      let refusal: unknown = null
      const opened = await Promise.race([
        socket.ready.then(() => true, (e) => { refusal = e; return false }),
        pause(SOCKET_TIMEOUT, signal).then(() => false, () => false),
      ])
      if (!opened || signal.aborted || !usesSocket(state.mode)) {
        socket.close()
        if (signal.aborted || !usesSocket(state.mode)) return
        // The relay refused the hello: WebSocket mode makes no HTTP request that would notice.
        if (ended(m, refusal)) return
        // A refused upgrade gives no reason, such as after a sign-out. Ask over HTTP.
        if (state.mode === 'websocket' && !statusOf(refusal) && await probe(m)) return
        if (signal.aborted || !usesSocket(state.mode)) return
        if (state.mode === 'auto') fallBack()
        else {
          noteSocketDrop()
          await pause(1000 + Math.random() * 2000, signal).catch(() => {})
        }
        continue
      }
      m.socket = socket
      state.channel = 'WebSocket'
      retryStep = 0
      m.poll?.abort()
      const closed = await socket.closed
      m.socket = null
      if (ended(m, closed)) return
      if (signal.aborted) return
      state.channel = channelWithoutSocket(state.mode)
      if (!usesSocket(state.mode)) return
      if (state.mode === 'websocket') state.connection = 'Reconnecting'
      if (noteSocketDrop() && state.mode === 'auto') fallBack()
      else await pause(250 + Math.random() * 1000, signal).catch(() => {})
    }
  }

  /**
   * Fetches a batch over HTTP. True when the membership or the site session has ended; a
   * 401 also shows the sign-in page, as every room request does.
   */
  async function probe(m: Membership) {
    try {
      const batch = await m.transport.request('events', 'GET', {
        responseType: 'json', signal: AbortSignal.any([m.controller.signal, AbortSignal.timeout(10000)]),
        headers: { 'X-After': m.cursor, 'X-Presence': m.presence, 'X-Wait': 0, 'X-Work': -1 },
      })
      if (current === m) await apply(m, batch)
      return false
    } catch (e) {
      return ended(m, e)
    }
  }

  /** Handles a WebSocket closed because the membership or the site session ended. */
  function ended(m: Membership, error: unknown) {
    if (statusOf(error) === 401) window.dispatchEvent(new Event('site-access-ended'))
    else if (codeOf(error) === 'room_expired') endExpiredRoom()
    else if (statusOf(error) === 410) expire(m)
    else return false
    return true
  }

  function fallBack() {
    retryAt = Date.now() + SOCKET_RETRY[Math.min(retryStep, SOCKET_RETRY.length - 1)]
    retryStep++
    drops = []
  }

  function noteSocketDrop() {
    const now = Date.now()
    drops = [...drops.filter((t) => now - t < SOCKET_DROP_WINDOW), now]
    if (drops.length < SOCKET_DROPS) return false
    if (state.mode === 'websocket') state.suggestAutomatic = true
    return true
  }

  function trimEvents() {
    if (state.events.length > 500) state.events.shift()
  }

  // Keep notices and messages in delivery order even within the same millisecond.
  function receivedAt() {
    lastReceived = Math.max(Date.now(), lastReceived + 0.001)
    return lastReceived
  }

  async function receive(event: WireEvent) {
    if (event.kind === 'profile') return
    if (event.kind === 'withdraw') {
      files.endedOffer(event.id, event.from)
      return
    }
    if (event.kind === 'receipt') {
      await files.receiveReceipt(event)
      return
    }
    if (event.kind === 'digest') {
      // The checksum follows its file offer and must come from the same sender.
      const file = state.events.find((seen) => seen.kind === 'file' && seen.id === event.id)
      if (file?.kind !== 'file' || file.from !== event.from || file.value.sha256) return
      file.value.sha256 = readDigest(await openEvent(keys, event))
      return
    }
    // A newer relay may send kinds this version does not know.
    if (event.kind !== 'text' && event.kind !== 'file') return
    const seen = state.events.find((known) => known.id === event.id && known.kind === event.kind)
    if (seen) {
      if (seen.kind === 'text' && (seen.pending || seen.failed) && event.from === state.member) {
        seen.pending = seen.failed = false
        unsent.delete(seen.id)
      }
      // A renewed offer makes a file from before a reload available again.
      if (seen.kind === 'file' && !seen.restore && !seen.ended && seen.from === event.from) seen.available = true
      return
    }
    const value = await openEvent(keys, event)
    if (!value || typeof value !== 'object') throw Error('Invalid message.')
    const display = { id: event.id, from: event.from, received: receivedAt(), own: event.from === state.member }
    if (event.kind === 'text') {
      if (!('text' in value) || typeof value.text !== 'string' || !value.text.length || textSize(value.text) > TEXT_LIMIT)
        throw Error('Invalid message.')
      state.events.push({ ...display, kind: 'text', value: { text: value.text } })
    } else {
      if (!('name' in value) || typeof value.name !== 'string' || !value.name.length || value.name.length > 255 ||
          !('size' in value) || typeof value.size !== 'number' || !Number.isSafeInteger(value.size) || value.size < 0)
        throw Error('Invalid attachment.')
      // Image details that do not check out show the file as a plain file.
      const image = 'image' in value ? readImage(value.image) : undefined
      state.events.push({
        ...display, kind: 'file', available: true,
        value: { name: value.name, size: value.size, ...(image && { image }) },
        view: image && display.own ? files.viewOf(event.id) : undefined,
      })
    }
    trimEvents()
    if (!display.own) onIncoming?.(event.kind, state.title)
  }

  async function applyProfiles(m: Membership, batch: PollBatch, members: string[]) {
    if (!m.profiles || !batch.profiles) return
    const names = new Map<string, string>()
    const live = new Set(members)
    for (const { from, body } of batch.profiles) {
      if (!live.has(from) || from === state.member || body.length > 684) continue
      const previous = profileCache.get(from)
      if (previous?.body === body) {
        names.set(from, previous.name)
        continue
      }
      try {
        const value = await openEvent(keys, { from, id: from, kind: 'profile', body })
        if (value && typeof value === 'object' && 'name' in value && typeof value.name === 'string') {
          const name = cleanDisplayName(value.name)
          profileCache.set(from, { body, name })
          names.set(from, name)
        }
      } catch {
        // An invalid profile leaves the guest label in place.
      }
    }
    if (current !== m || m.presence !== batch.presence) return
    for (const id of profileCache.keys()) if (!live.has(id)) profileCache.delete(id)
    const displayed = new Set(state.events.map(event => event.from))
    for (const id of state.names.keys()) if (!live.has(id) && !displayed.has(id)) state.names.delete(id)
    for (const id of members) {
      if (id === state.member) continue
      const name = names.get(id)
      if (name) state.names.set(id, name)
      else state.names.delete(id)
    }
  }

  function notice(text: string) {
    state.notices.push({ id: randomId(), received: receivedAt(), text })
    if (state.notices.length > 64) state.notices.shift()
  }

  function missedTexts(count: number) {
    if (count > 0) notice(count === 1 ? '1 text message missed.' : count + ' text messages missed.')
  }

  function announcePresence(before: string[], after: string[]) {
    const changed = (list: string[], prior: string[], verb: string) => {
      const known = new Set(prior)
      const people = list.filter((id) => id !== state.member && !known.has(id))
      if (!people.length) return
      const who = people.length === 1 ? displayName(state.names, people[0]) : people.length + ' people'
      notice(who + ' ' + verb + '.')
    }
    changed(after, before, 'joined')
    changed(before, after, 'left')
  }

  function apply(m: Membership, batch: PollBatch) {
    const next = m.applying.catch(() => {}).then(() => {
      if (m === current && batch.cursor >= m.cursor) return applyBatch(m, batch)
    })
    m.applying = next
    return next
  }

  async function applyBatch(m: Membership, batch: PollBatch) {
    // A long poll and a WebSocket may deliver the same events; both are applied once.
    m.work = Math.max(m.work, batch.work)
    files.onPoll(batch.demands)
    if (batch.presence >= m.presence) {
      const firstRoster = m.presence === -1
      m.presence = batch.presence
      if (batch.members) {
        const before = state.members
        for (const audience of state.audiences.values()) {
          for (const [id, receipt] of audience.receipts) {
            if (receipt.state === 'started' && !batch.members.includes(id))
              audience.receipts.set(id, { ...receipt, state: 'interrupted' })
          }
        }
        state.members = batch.members
        await applyProfiles(m, batch, batch.members)
        if (!firstRoster && !batch.gap && current === m && m.presence === batch.presence)
          announcePresence(before, batch.members)
      }
    }
    if (batch.gap) {
      if (batch.textCount !== undefined && m.textCount !== undefined) {
        const replayed = batch.events.filter(event => event.kind === 'text').length
        missedTexts(batch.textCount - replayed - m.textCount)
      } else {
        state.warning = 'Some messages expired while you were away.'
      }
      files.resetReceipts()
      void files.reconcile()
    }
    for (const e of batch.events) {
      try {
        await receive(e)
      } catch {
        state.warning = 'An unreadable message was skipped.'
      }
    }
    m.cursor = Math.max(m.cursor, batch.cursor)
    m.textCount = batch.textCount
    if (current !== m) return
    if (batch.messagesRemaining !== undefined)
      state.messagesRemaining = Math.min(state.messagesRemaining ?? Infinity, batch.messagesRemaining)
    // A successful HTTP probe does not mean WebSocket-only mode is connected.
    if (state.mode !== 'websocket' || m.socket?.open) state.connection = 'Connected'
  }

  async function listen() {
    let failures = 0, shortPollsLeft = 0
    while (!stop.signal.aborted) {
      let m: Membership | null = current
      let crowded = false
      try {
        if (!current) {
          const joined = await join(expiresAt === undefined ? 'open' : 'join')
          const previous = previousMembership
          // A batch already being decrypted can finish while the new membership opens.
          await previous?.applying.catch(() => {})
          if (stop.signal.aborted) {
            joined.transport.leave()
            return
          }
          // The connection mode changed while the join was on its way. Join again with the
          // selected transport; that membership replaces this one.
          if (joined.name !== transportOf(state.mode)) continue
          previousMembership = null
          const sameRoom = previous && previous.member === joined.member && !joined.created
          const resumed = sameRoom && previous.cursor >= joined.floor && previous.cursor <= joined.cursor
          const skipped = sameRoom && previous.textCount !== undefined && joined.textCount !== undefined
            ? joined.textCount - previous.textCount : undefined
          if (!resumed && skipped !== undefined) missedTexts(skipped)
          m = activate(joined, resumed ? previous : undefined)
          state.theme = joined.theme
          if (ownName) void publishName().catch(() => {})
          // A room that ended meanwhile, as after a relay restart, opens again with the same
          // ID and secret; the other tabs that were in it return the same way.
          if (joined.created) state.created = state.reopened = true
          // The empty conversation explains it itself.
          state.warning = joined.created && state.events.length
            ? 'The room had ended, for example after a server restart. It is open again with the same ID and secret, and others who were here come back on their own.'
            : resumed || skipped !== undefined ? '' : 'Reconnected. Some messages may be missing.'
          shortPollsLeft = 0
          files.resetReceipts()
          void files.renewOffers()
          void files.reconcile()
          if (resumed || !joined.created) void files.repeatReceipts()
        }
        m = current!
        let batch: PollBatch
        if (m.socket?.open) {
          batch = await m.socket.next(m.controller.signal)
        } else if (state.mode === 'websocket' && m.connectSocket) {
          // WebSocket mode receives only over its WebSocket and waits while it reconnects.
          state.connection = 'Reconnecting'
          await pause(200, m.controller.signal)
          continue
        } else {
          const live = m
          const poll = live.poll = new AbortController()
          const ask = (wait: number) => live.transport.request('events', 'GET', {
            responseType: 'json',
            signal: AbortSignal.any([live.controller.signal, poll.signal, AbortSignal.timeout((wait + 10) * 1000)]),
            headers: { 'X-After': live.cursor, 'X-Presence': live.presence, 'X-Wait': wait, 'X-Work': live.work },
          })
          try {
            // A parked poll holds a connection. Over HTTP/1.1 the tabs of one browser share six,
            // so only a few of them park a poll at once; the others ask without waiting.
            const parked = shortPollsLeft ? null : multiplexed() ? { value: await ask(20) } : await inPollSlot(() => ask(20))
            crowded = !parked && !shortPollsLeft
            batch = parked ? parked.value : await ask(0)
          } catch (e) {
            if (poll.signal.aborted && !m.controller.signal.aborted && !stop.signal.aborted) continue
            throw e
          } finally {
            if (m.poll === poll) m.poll = null
          }
        }
        if (stop.signal.aborted) return
        await apply(m, batch)
        failures = 0
        // Chunk demands travel in polls; poll faster while files are moving.
        if (shortPollsLeft > 0) {
          shortPollsLeft--
          if (shortPollsLeft > 0) await pause(files.busy() ? 150 : 1000, stop.signal)
        } else if (crowded) {
          await pause(files.busy() ? 150 : 1000, stop.signal)
        }
      } catch (error) {
        if (stop.signal.aborted) return
        if (codeOf(error) === 'room_expired') {
          endExpiredRoom()
          return
        }
        if (m && statusOf(error) === 410) {
          expire(m)
          continue
        }
        // A replaced membership, or a WebSocket that closed, which long polls stand in for.
        if (m?.controller.signal.aborted || error instanceof SocketClosed) continue
        if (!m && !transient(error)) {
          state.upgradeRequired = statusOf(error) === 426
          state.connection = 'Session ended'
          state.warning = statusOf(error) === 403 ? 'The room has closed.' : messageOf(error)
          state.ended = true
          keys.destroy()
          for (const waiter of waiters) waiter.reject(error)
          waiters = []
          return
        }
        state.connection = 'Reconnecting'
        failures++
        if (failures >= 2 || shortPollsLeft > 0) shortPollsLeft = 3
        await pause(Math.min(8000, 500 * 2 ** Math.min(failures, 4)), stop.signal)
          .catch(() => {})
      }
    }
  }

  // Messages show at once and go out in order. One is confirmed when the relay accepts or echoes it.
  // Every submission is a new message with its own ID. A message the relay did not accept stays
  // in the conversation, marked as not sent, and a retry sends the same envelope again.
  const ownText = (id: string) => {
    const shown = state.events.find((e) => e.kind === 'text' && e.own && e.id === id)
    return shown?.kind === 'text' ? shown : undefined
  }

  async function sendText(text: string) {
    if (!current) throw Error('Waiting to rejoin the room.')
    const problem = textProblem(text, state.textLimit, state.policy?.maxMessageBytes)
    if (problem) throw Error(problem)
    const draft: Draft = { text, id: randomId() }
    state.events.push({ id: draft.id, from: state.member, received: receivedAt(), own: true, kind: 'text',
      value: { text }, pending: true })
    trimEvents()
    await outgoing.enqueue(() => deliver(draft))
  }

  async function deliver(input: Draft, outer = stop.signal, owner?: string) {
    const draft = owner ? captions.get(input.id) ?? input : input
    const existing = ownText(draft.id)
    if (existing && !existing.pending) return
    if (owner) captions.set(draft.id, draft)
    if (draft.until === undefined && sendRetryMs) draft.until = Date.now() + sendRetryMs
    try {
      if (draft.until !== undefined && Date.now() >= draft.until)
        throw Error('This message can no longer be retried. Discard it to clear it.')
      const budget = draft.until === undefined ? 30000 : Math.min(30000, draft.until - Date.now())
      await retry((attempt) => onMembership(async (m, signal) => {
        if (owner && m.member !== owner) throw Error(REOPENED)
        if (!draft.body || draft.member !== m.member) {
          draft.body = await sealEvent(keys, m.member, draft.id, 'text', { text: draft.text })
          draft.member = m.member
          if (existing) existing.from = m.member
        }
        await m.transport.request('messages/' + draft.id, 'PUT', { body: draft.body, signal })
      }, attempt), outer, { attempts: 3, budget, attemptTimeout: 8000 })
      if (existing) existing.pending = false
      if (owner && !ownText(draft.id)) {
        state.events.push({ id: draft.id, from: owner, received: receivedAt(), own: true, kind: 'text',
          value: { text: draft.text } })
        trimEvents()
      }
      if (owner) captions.delete(draft.id)
    } catch (error) {
      const quotaReached = codeOf(error) === 'message_quota_reached'
      if (quotaReached) state.messagesRemaining = 0
      const shown = ownText(draft.id)
      if (shown && !shown.pending) {
        if (owner) captions.delete(draft.id)
        return
      }
      if (shown?.pending) {
        shown.pending = false
        shown.failed = true
        shown.retryable = !quotaReached
        if (!quotaReached) unsent.set(draft.id, draft)
      }
      throw error
    }
  }

  /** Sends a message that was not accepted again, as the same message. */
  async function retryText(id: string) {
    const draft = unsent.get(id), shown = ownText(id)
    if (!draft || !shown?.failed) return
    if (!current) throw Error('Waiting to rejoin the room.')
    unsent.delete(id)
    shown.failed = false
    shown.pending = true
    await outgoing.enqueue(() => deliver(draft))
  }

  /** Removes a message that was not accepted from the conversation. */
  function discardText(id: string) {
    unsent.delete(id)
    const index = state.events.findIndex((e) => e.kind === 'text' && e.own && e.failed && e.id === id)
    if (index >= 0) state.events.splice(index, 1)
  }

  /**
   * Leaves the room. Leaving on purpose also ends this tab's file offers; a page that is
   * going away keeps them and its partial downloads for a few minutes, so a reload can continue.
   */
  function leave({ unload = false } = {}) {
    if (stop.signal.aborted) return
    unloading = unload
    state.ended = true
    const m = current
    // Withdraw before the stop signal clears the offers whose records it forgets.
    if (!unload) void files.withdraw()
    stop.abort()
    if (!m) return
    m.controller.abort()
    if (unload) {
      m.socket?.close()
      m.transport.leave()
      return
    }
    void (async () => {
      try {
        if (m.policy?.fileSharing !== false)
          await m.transport.request('files', 'DELETE', { signal: AbortSignal.timeout(3000) })
      } catch {
        // The relay ends the offers a few minutes after the membership anyway.
      }
      m.transport.leave()
      m.socket?.close()
    })()
  }

  /** Changes how this browser reaches the relay. A change between Raw and PNG rejoins the room. */
  function setMode(next: ConnectionMode) {
    saveMode(next)
    if (state.mode === next) return
    state.mode = next
    retryAt = 0
    retryStep = 0
    drops = []
    state.suggestAutomatic = false
    const m = current
    if (!m) return
    if (transportOf(next) !== m.name) {
      expire(m)
      return
    }
    if (!m.socket?.open || !usesSocket(next)) state.channel = channelWithoutSocket(next)
    if (next === 'websocket' && !m.socket?.open) {
      state.connection = 'Reconnecting'
      m.poll?.abort()
    }
    if (usesSocket(next)) manage(m)
    else m.socket?.close()
  }

  const first = await join(action === 'reopen' ? 'create' : action).catch((failure: unknown) => {
    if (action === 'reopen' && statusOf(failure) === 409) return join('join')
    throw failure
  }).catch((failure: unknown) => {
    stop.abort()
    throw failure
  })
  state.created = first.created
  state.reopened = first.created && action === 'reopen'
  state.theme = first.theme
  activate(first)
  if (ownName) void publishName().catch(() => { state.warning = 'Could not publish your name.' })
  void listen()
  if (!state.created && state.policy?.fileSharing !== false) void files.restore()
  return {
    state, sendText, retryText, discardText, leave, setMode, setName, outgoing,
    saveAccess: (label: string) => rememberRoom(state.id, keys.wrap, label),
    download: (event: FileMessage) => files.download(event),
    /** Fetches an image to show at full size, or a text file to read, without saving it. */
    openFile: (event: FileMessage) => files.download(event, true),
    textOf: (event: FileMessage) => files.textOf(event),
    cancelDownload: () => files.cancelDownload(),
    continueSharing: (event: FileMessage, file?: File) => files.continueSharing(event, file),
    stopSharing: (event: FileMessage) => files.stopSharing(event),
    shareAgain: (event: FileMessage) => files.shareAgain(event),
    removeTemporary: (id: string) => files.removeTemporary(id),
    /**
     * Has the relay download a file for this tab after the person confirmed it. The address,
     * the transfer key and the file stay out of the conversation and of every stored record.
     */
    async remoteFetch(request: RemoteFetchRequest, picked?: FileSystemFileHandle) {
      if (state.fetch) throw Error('A remote download is already running.')
      if (!current) throw Error('Waiting to rejoin the room.')
      if (!state.remoteFetch) throw Error('Remote fetch is not available on this site.')
      const control = stopFetch = new AbortController()
      state.fetch = { host: request.host, name: suggestedName(request.url), received: 0, size: null, phase: 'connecting' }
      try {
        return await remoteFetch({
          api, request, picked, progress: state.fetch, session: stop.signal,
          signal: AbortSignal.any([stop.signal, control.signal]),
        })
      } catch (e) {
        if (control.signal.aborted) throw new DOMException('Download canceled.', 'AbortError')
        throw e
      } finally {
        if (stopFetch === control) stopFetch = null
        state.fetch = null
      }
    },
    /** Cancels the remote download until it is being finished: the file may be saved by then. */
    cancelRemoteFetch: () => {
      if (state.fetch?.phase !== 'finishing') stopFetch?.abort()
    },
  }
}
