import { relayRoomId, roomName } from './crypto.ts'
import { cleanDisplayName } from './display-name.ts'
import { openInner } from './encryption.ts'
import type { Bytes } from './types.ts'

export type AccessStatus = 'saved' | 'legacy'

interface SavedRoom {
  version: 2
  device: CryptoKey
  sealed: Bytes
  name?: string
  label?: string
  lastUsed?: number
}
type RoomRecord = SavedRoom | { root: CryptoKey; version?: undefined }

export interface SavedRoomEntry {
  id: string
  label: string
  lastUsed: number
}

// Web Crypto signs only the room ID and domain. The root is wrapped in WebAssembly.
async function withWrappingKey<T>(device: CryptoKey, id: string, use: (key: Bytes) => T | Promise<T>) {
  const context = new TextEncoder().encode('private-square/v2/saved/' + id)
  const key = new Uint8Array(await crypto.subtle.sign('HMAC', device, context))
  try {
    return await use(key)
  } finally {
    key.fill(0)
  }
}

function accessRoom<T>(mode: IDBTransactionMode, operation: (rooms: IDBObjectStore) => IDBRequest<T>) {
  return new Promise<T>((resolve, reject) => {
    const open = indexedDB.open('private-square-room-access', 1)
    open.onupgradeneeded = () => open.result.createObjectStore('rooms')
    open.onerror = () => reject(open.error)
    open.onsuccess = () => {
      const db = open.result
      try {
        const transaction = db.transaction('rooms', mode)
        const request = operation(transaction.objectStore('rooms'))
        transaction.oncomplete = () => {
          db.close()
          resolve(request.result)
        }
        transaction.onabort = () => {
          db.close()
          reject(transaction.error)
        }
      } catch (error) {
        db.close()
        reject(error)
      }
    }
  })
}

// Saved access is kept under the ID the relay sees, so a name finds it however it is written.
function savedRoom(key: string) {
  return accessRoom<RoomRecord | undefined>('readonly', rooms => rooms.get(key))
}

function roomMetadata(id: string) {
  const name = roomName(id)
  const lastUsed = Date.now()
  return name ? { name, lastUsed } : { lastUsed }
}

// Older records have just the relay ID. A private label never replaces the ID.
export async function listSavedRooms() {
  const entries: SavedRoomEntry[] = []
  await accessRoom('readonly', rooms => {
    const request = rooms.openCursor()
    request.onsuccess = () => {
      const cursor = request.result
      if (!cursor) return
      const saved: RoomRecord = cursor.value
      if (saved?.version === 2 && typeof cursor.key === 'string') {
        entries.push({ id: saved.name ?? cursor.key, label: saved.label ?? '', lastUsed: saved.lastUsed ?? 0 })
      }
      cursor.continue()
    }
    return request
  })
  return entries.sort((a, b) => b.lastUsed - a.lastUsed)
}

// A rename or join must not restore a key another tab forgot.
async function updateRoom(key: string, update: (saved?: SavedRoom) => SavedRoom | undefined) {
  let changed = false
  await accessRoom('readwrite', rooms => {
    const request = rooms.get(key)
    request.onsuccess = () => {
      const saved: RoomRecord | undefined = request.result
      const next = update(saved?.version === 2 ? saved : undefined)
      if (!next) return
      rooms.put(next, key)
      changed = true
    }
    return request
  })
  return changed
}

export async function markRoomUsed(id: string) {
  await updateRoom(await relayRoomId(id), saved => saved && { ...saved, ...roomMetadata(id) })
}

export async function renameSavedRoom(id: string, value: string) {
  const label = cleanDisplayName(value)
  return updateRoom(await relayRoomId(id), saved => {
    if (!saved) return
    if (label) saved.label = label
    else delete saved.label
    return saved
  })
}

export async function roomAccessStatus(id: string): Promise<AccessStatus | undefined> {
  const saved = await savedRoom(await relayRoomId(id))
  if (!saved) return
  return saved.version === 2 ? 'saved' : 'legacy'
}

export async function rememberedRoom(id: string) {
  const key = await relayRoomId(id)
  const saved = await savedRoom(key)
  // A v1 HKDF key cannot be used for the new room protocol.
  if (saved?.version !== 2) return
  const root = await withWrappingKey(saved.device, key, wrap => openInner(wrap, saved.sealed))
  return { root }
}

export async function rememberRoom(id: string, wrap: (key: Bytes) => Bytes, value = '') {
  const key = await relayRoomId(id)
  const device = await crypto.subtle.generateKey({ name: 'HMAC', hash: 'SHA-256', length: 256 }, false, ['sign'])
  const sealed = await withWrappingKey(device, key, wrap)
  await updateRoom(key, previous => {
    const saved: SavedRoom = { version: 2, device, sealed, ...roomMetadata(id) }
    const label = cleanDisplayName(value) || previous?.label
    if (label) saved.label = label
    return saved
  })
  // Browsers may decline protection against storage eviction. The key is still saved.
  void navigator.storage?.persist?.().catch(() => {})
}

export const forgetRoom = async (id: string) => {
  const key = await relayRoomId(id)
  return accessRoom('readwrite', (rooms) => rooms.delete(key))
}
