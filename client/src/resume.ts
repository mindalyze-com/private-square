// Unfinished transfers kept across page loads, so a reloaded or restarted browser can
// continue them. Only this origin can read them; file contents stay encrypted on the wire.
import type { ImageDetails } from './types.ts'

/** A download into origin-private storage, recorded after each flush of its partial file. */
export interface DownloadRecord {
  id: string
  room: string
  peer: string
  scope: string
  from: string
  name: string
  size: number
  sha256?: string
  /** The partial file's name in the private downloads directory. */
  storage: string
  /** Chunks written and flushed. A resumed download hashes them again. */
  next: number
  updated: number
}

/** A shared file whose handle lets a reloaded page offer it again. */
export interface ShareRecord {
  id: string
  room: string
  peer: string
  scope: string
  name: string
  size: number
  lastModified: number
  /** An image's sealed details, so a reloaded page shows it again. */
  image?: ImageDetails
  handle?: FileSystemFileHandle
  /** The sealed offer and checksum events, sent again unchanged when the offer is renewed. */
  offer: Uint8Array<ArrayBuffer>
  digest?: Uint8Array<ArrayBuffer>
  updated: number
}

/**
 * Identifies a download record: two tabs, or two rooms, may download the same file each into
 * their own partial file.
 */
export type DownloadKey = [room: string, peer: string, id: string]
export const downloadKey = (record: Pick<DownloadRecord, 'room' | 'peer' | 'id'>): DownloadKey =>
  [record.room, record.peer, record.id]

type Store = 'downloads' | 'shares'
const KEEP = 24 * 60 * 60 * 1000
const DOWNLOAD_KEY = ['room', 'peer', 'id']

function upgrade(open: IDBOpenDBRequest, oldVersion: number) {
  const db = open.result
  if (oldVersion < 1) {
    db.createObjectStore('downloads', { keyPath: DOWNLOAD_KEY })
    db.createObjectStore('shares', { keyPath: 'id' })
    return
  }
  // Version 1 keyed downloads by file ID alone. Move its records to the new key.
  const old = open.transaction!.objectStore('downloads').getAll()
  old.onsuccess = () => {
    db.deleteObjectStore('downloads')
    const downloads = db.createObjectStore('downloads', { keyPath: DOWNLOAD_KEY })
    for (const record of old.result as DownloadRecord[]) downloads.put(record)
  }
}

function access<T>(store: Store, mode: IDBTransactionMode, operation: (records: IDBObjectStore) => IDBRequest<T>) {
  return new Promise<T>((resolve, reject) => {
    if (typeof indexedDB === 'undefined') return reject(Error('No persistent storage.'))
    const open = indexedDB.open('private-square-transfers', 2)
    open.onupgradeneeded = ({ oldVersion }) => upgrade(open, oldVersion)
    open.onerror = () => reject(open.error)
    open.onsuccess = () => {
      const db = open.result
      try {
        const transaction = db.transaction(store, mode)
        const request = operation(transaction.objectStore(store))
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

const fresh = <T extends { updated: number }>(records: T[]) => records.filter((r) => Date.now() - r.updated < KEEP)

export const saveDownload = (record: DownloadRecord) => access('downloads', 'readwrite', (s) => s.put(record))
export const forgetDownload = (key: DownloadKey) => access('downloads', 'readwrite', (s) => s.delete(key))
export const allDownloads = async () => await access<DownloadRecord[]>('downloads', 'readonly', (s) => s.getAll())
export const saveShare = (record: ShareRecord) => access('shares', 'readwrite', (s) => s.put(record))
export const forgetShare = (id: string) => access('shares', 'readwrite', (s) => s.delete(id))
const allShares = async () => fresh(await access<ShareRecord[]>('shares', 'readonly', (s) => s.getAll()))

/** Records the progress of a download, as its worker flushes the partial file. */
export async function recordProgress(key: DownloadKey, next: number) {
  const record = await access<DownloadRecord | undefined>('downloads', 'readonly', (s) => s.get(key))
  if (!record) return
  await saveDownload({ ...record, next, updated: Date.now() })
}

export async function transfersOf(room: string, peer: string) {
  const [downloads, shares] = await Promise.all([allDownloads(), allShares()])
  return {
    downloads: fresh(downloads).filter((r) => r.room === room && r.peer === peer),
    shares: shares.filter((r) => r.room === room && r.peer === peer),
  }
}

/** Tab identities with unfinished transfers, for a browser that lost its session storage. */
export async function resumablePeers() {
  const [downloads, shares] = await Promise.all([allDownloads(), allShares()])
  return [...new Set([...fresh(downloads), ...shares.filter((s) => s.handle)].map((r) => r.peer))]
}

/** Partial files that a resumable download still needs, and records past their time. */
export async function liveStorage() {
  const downloads = await allDownloads()
  for (const old of downloads.filter((r) => Date.now() - r.updated >= KEEP)) await forgetDownload(downloadKey(old))
  for (const old of (await access<ShareRecord[]>('shares', 'readonly', (s) => s.getAll()))
    .filter((r) => Date.now() - r.updated >= KEEP)) await forgetShare(old.id)
  return new Set(fresh(downloads).map((r) => r.storage))
}
