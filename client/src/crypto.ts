import bs58 from 'bs58'
import { expandRoomKeys, open, pack, seal } from './encryption.ts'
import type { Bytes, ImageDetails, ReceiptState, WireEvent } from './types.ts'

export interface DeriveRequest {
  secret: string
  salt: Bytes
}

export type DeriveReply = { key: Bytes } | { error: string }
export type RoomKeys = Awaited<ReturnType<typeof roomKeys>>

const utf8 = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true })
export const randomId = (bytes = 16) => bs58.encode(crypto.getRandomValues(new Uint8Array(bytes)))

/** A hand-picked room name: 1 to 16 letters, digits, `-` or `_`. */
const ROOM_NAME = /^[\p{L}\p{N}_-]{1,16}$/u

/** The 16 bytes of a room ID in the form this app makes, or null. */
function randomRoomBytes(room: string) {
  const bytes = room.length <= 22 ? bs58.decodeUnsafe(room) : undefined
  return bytes?.length === 16 ? new Uint8Array(bytes) : null
}

/**
 * A hand-picked room name in the form every device compares: trimmed, NFC and lower case.
 * Null for a room ID this app made, and for anything that is neither.
 */
export function roomName(room: string) {
  if (randomRoomBytes(room)) return null
  const name = room.trim().normalize('NFC').toLowerCase()
  return ROOM_NAME.test(name) ? name : null
}

/** True for a room ID this app made (16 random bytes in Base58) and for a hand-picked name. */
export function validRoomId(room: string) {
  return !!randomRoomBytes(room) || !!roomName(room)
}

/** The room ID as the room shows it: a hand-picked name in its compared form. */
export const shownRoomId = (room: string) => roomName(room) ?? room

/**
 * The 16 bytes behind a room ID: the salt of the room keys and, in Base58, the ID the relay sees.
 * A hand-picked name maps to the first 16 bytes of its SHA-256, so a name always leads to the same room.
 */
async function roomBytes(room: string) {
  const bytes = randomRoomBytes(room)
  if (bytes) return bytes
  const name = roomName(room)
  if (!name) throw Error('Enter a valid room ID.')
  if (!crypto.subtle) throw Error('Open private-square over HTTPS to use browser encryption.')
  const hash = await crypto.subtle.digest('SHA-256', utf8.encode('private-square/v1/room-name\n' + name))
  return new Uint8Array(hash).slice(0, 16)
}

/** The ID the relay knows a room by. For a hand-picked name, the relay never sees the name. */
export async function relayRoomId(room: string) {
  return randomRoomBytes(room) ? room : bs58.encode(await roomBytes(room))
}

const deriveWorker = () => new Worker(new URL('./derive.worker.ts', import.meta.url), { type: 'module' })
/** A worker that has loaded the key derivation code and waits for its first request. */
let spare: Worker | null = null

/** Loads the key derivation code ahead of time, so a join does not wait for its download. */
export function warmKeyDerivation() {
  if (spare || typeof Worker === 'undefined') return
  const worker = spare = deriveWorker()
  worker.onerror = () => {
    worker.terminate()
    if (spare === worker) spare = null
  }
}

/** Derives the root secret in a worker. Canceling ends the worker and frees its memory. */
function deriveSecret(secret: string, salt: Bytes) {
  const worker = spare ?? deriveWorker()
  spare = null
  let cancel!: () => void
  const key = new Promise<Bytes>((resolve, reject) => {
    cancel = () => {
      worker.terminate()
      reject(Error('Key derivation was canceled.'))
    }
    worker.onmessage = ({ data }: MessageEvent<DeriveReply>) => {
      worker.terminate()
      if ('error' in data) reject(Error(data.error))
      else resolve(data.key)
    }
    worker.onerror = () => {
      worker.terminate()
      reject(Error('Could not derive the room key.'))
    }
    worker.postMessage({ secret, salt } satisfies DeriveRequest)
  })
  return { key, cancel }
}

function roomRoot(secret: string, salt: Bytes | Promise<Bytes>) {
  let canceled = false
  let cancel = () => { canceled = true }
  const root = Promise.resolve(salt).then((bytes) => {
    if (canceled) throw Error('Key derivation was canceled.')
    const job = deriveSecret(secret, bytes)
    cancel = job.cancel
    return job.key
  })
  root.catch(() => {})
  return { root, cancel: () => cancel() }
}

/** A room key derived while the person was still filling in the form. */
let prepared: { room: string; secret: string; root: Promise<Bytes>; cancel: () => void } | null = null

/**
 * Starts deriving a room's key before the person joins, so the join need not wait for it.
 * roomKeys takes the result when the room ID and secret are still the same.
 */
export function prepareRoomKey(room: string, secret: string) {
  if (prepared?.room === room && prepared.secret === secret) return
  forgetPreparedKey()
  if (!secret || !crypto.subtle || !validRoomId(room)) return
  prepared = { room, secret, ...roomRoot(secret, roomBytes(room)) }
}

export function forgetPreparedKey() {
  prepared?.cancel()
  prepared?.root.then(key => key.fill(0), () => {})
  prepared = null
}

export async function roomKeys(room: string, secret: string, rememberedRoot?: Bytes) {
  if (!crypto.subtle) throw Error('Open private-square over HTTPS to use browser encryption.')
  const salt = await roomBytes(room)
  const early = !rememberedRoot && prepared?.room === room && prepared.secret === secret ? prepared : null
  if (!early) forgetPreparedKey()
  prepared = null
  let root = rememberedRoot
  if (!root && !secret) throw Error('Enter the room secret.')
  if (early) root = await early.root.catch(() => undefined)
  // Without an early key, or when deriving it failed, derive it now.
  root ??= await roomRoot(secret, salt).root
  return expandRoomKeys(root, salt)
}

// Each event has a fresh random ID and a purpose-specific key. Bind the envelope to its author and kind.
function envelope(keys: RoomKeys, from: string, id: string, kind: WireEvent['kind']) {
  return keys.layers(`event/${from}/${id}/${kind}`)
}

export type EventValue = { text: string } | { name: string; size: number; image?: ImageDetails } | { sha256: string }
  | { file: string; attempt: number; state: ReceiptState } | { name: string }

export async function sealEvent(
  keys: RoomKeys, from: string, id: string, kind: WireEvent['kind'], value: EventValue,
) {
  const key = await envelope(keys, from, id, kind)
  try {
    return pack(await seal(key, utf8.encode(JSON.stringify(value))))
  } finally {
    key.inner.fill(0)
  }
}

export function openEvent(keys: RoomKeys, event: WireEvent): Promise<unknown> {
  const bytes = Uint8Array.from(atob(event.body), (c) => c.charCodeAt(0))
  return openSealed(keys, event.from, event.id, event.kind, bytes)
}

export async function openSealed(keys: RoomKeys, from: string, id: string, kind: WireEvent['kind'], bytes: Bytes) {
  const key = await envelope(keys, from, id, kind)
  try {
    const plain = await open(key, bytes)
    return JSON.parse(decoder.decode(plain)) as unknown
  } finally {
    key.inner.fill(0)
  }
}

export function fileKey(keys: RoomKeys, from: string, id: string) {
  return keys.layers(`file/${from}/${id}`)
}
