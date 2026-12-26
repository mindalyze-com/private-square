// `/remote-fetch <https-url>`: the relay downloads one file for this tab alone. The browser
// sends the address with a fresh transfer key and receives the file as sealed records over
// its own room connection. The room key never leaves the browser, and the room sees nothing.
import bs58 from 'bs58'
import { randomId } from './crypto.ts'
import { AUTHENTICATION_FAILED, CHUNK } from './chunk.ts'
import { MEMORY_LIMIT, downloadsDirectory, lockName, openSink, safeName, saveBlob } from './files.ts'
import { toBase64 } from './png.ts'
import { backoff, pause, statusOf, transient } from './retry.ts'
import type { Sink } from './files.ts'
import type { SinkTarget } from './receive.worker.ts'
import type { RoomRequest } from './transport.ts'
import type { Bytes, RemoteFetchProgress } from './types.ts'

export interface RemoteFetchRequest {
  /** The exact address the relay requests, without a fragment. */
  url: string
  host: string
}

const COMMAND = /^\s*\/remote-fetch(?=\s|$)/i
const MAX_URL = 4096
/** A record is a type byte, a 12-byte nonce, the sealed data and a 16-byte tag. */
const RECORD_OVERHEAD = 29
const DATA = 0
const END = 1
const END_AAD = new TextEncoder().encode('private-square remote-fetch end')
/** Records fetched ahead of the worker that decrypts and writes them. */
const AHEAD = 4
/** A record that fails for network reasons is asked for again this often in a row. */
const READ_ATTEMPTS = 6
/** The least time between two reads that the relay answered without a record. */
const EMPTY_READ_WAIT = 1000
/** A completed download in private storage stays this long for the browser to save it. */
const TEMPORARY_COPY = 10 * 60 * 1000
const ONE_ADDRESS = 'Enter one https:// address after /remote-fetch.'
const INVALID = 'The server sent an invalid download record. Download discarded.'
const INCOMPLETE = 'The download is incomplete. Download discarded.'

/**
 * Recognizes `/remote-fetch <url>`. The command is reserved even when its address is wrong,
 * so a typo is never published as a message. Returns null for any other text.
 */
/** The command as the composer suggests it. */
export const COMMAND_NAME = '/remote-fetch'

/**
 * What the composer offers for a draft: the command while a draft that starts with `/` could
 * still become it, and a usage line once the draft is the command.
 */
export function commandHint(draft: string): 'suggest' | 'usage' | '' {
  const text = draft.trimStart().toLowerCase()
  if (COMMAND.test(text)) return 'usage'
  return text.startsWith('/') && COMMAND_NAME.startsWith(text) ? 'suggest' : ''
}

export function parseRemoteFetch(text: string): RemoteFetchRequest | { error: string } | null {
  const match = COMMAND.exec(text)
  if (!match) return null
  const words = text.slice(match[0].length).trim().split(/\s+/).filter(Boolean)
  if (words.length !== 1) return { error: ONE_ADDRESS }
  let url: URL
  try {
    url = new URL(words[0])
  } catch {
    return { error: ONE_ADDRESS }
  }
  if (url.protocol !== 'https:') return { error: 'Only https:// addresses can be fetched.' }
  if (url.username || url.password) return { error: 'Addresses with a username or password cannot be fetched.' }
  if (!url.hostname) return { error: ONE_ADDRESS }
  url.hash = ''
  if (url.href.length > MAX_URL) return { error: 'The address is too long.' }
  return { url: url.href, host: url.hostname }
}

/** A filename from the address, for the save dialog before the website has answered. */
export function suggestedName(address: string) {
  const segment = new URL(address).pathname.split('/').filter(Boolean).pop() ?? ''
  let name = segment
  try {
    name = decodeURIComponent(segment)
  } catch {
    // Keep the encoded form.
  }
  return safeName(name.trim().replace(/^\.+/, '')) || 'download'
}

function readHead(value: unknown) {
  if (!value || typeof value !== 'object' || !('name' in value) || typeof value.name !== 'string' ||
      !value.name || value.name.length > 255 || !('size' in value) ||
      !(value.size === null || (typeof value.size === 'number' && Number.isSafeInteger(value.size) && value.size >= 0)))
    throw Error('The server sent an invalid answer.')
  return { name: value.name, size: value.size as number | null }
}

interface Destination {
  target: SinkTarget
  /** The most data this destination accepts; only memory has a cap. */
  cap: number
  /** Removes a file in private storage and its lock. */
  discard?: () => Promise<void>
  handle?: FileSystemFileHandle
}

/** Holds a Web Lock until the returned function is called, so cleanup leaves the file alone. */
async function holdLock(name: string) {
  let unlock!: () => void
  const held = new Promise<void>((resolve) => { unlock = resolve })
  await new Promise<void>((granted, refused) => {
    navigator.locks.request(name, () => {
      granted()
      return held
    }).catch(refused)
  })
  return unlock
}

async function destination(picked: FileSystemFileHandle | undefined, size: number | null): Promise<Destination> {
  if (picked) return { target: { kind: 'picked', handle: picked }, cap: Infinity }
  if (size !== null && size <= MEMORY_LIMIT) return { target: { kind: 'memory' }, cap: MEMORY_LIMIT }
  if (typeof navigator.storage?.getDirectory === 'function' && 'locks' in navigator) {
    const dir = await downloadsDirectory(true)
    // Not recorded for resumption: a tab that closes leaves an unlocked file that the app
    // removes when it opens next.
    const storage = randomId()
    const unlock = await holdLock(lockName(storage))
    const handle = await dir.getFileHandle(storage, { create: true })
    const discard = async () => {
      await dir.removeEntry(storage).catch(() => {})
      unlock()
    }
    return { target: { kind: 'private', handle }, cap: Infinity, discard, handle }
  }
  // Without private storage, a download of unknown length is held in memory up to the cap.
  if (size === null) return { target: { kind: 'memory' }, cap: MEMORY_LIMIT }
  throw Error('Large downloads require a browser with private file storage.')
}

/** Waits until the sink reports progress or a failure. */
function changed(sink: Sink, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    sink.onChange(() => {
      signal.removeEventListener('abort', abort)
      resolve()
    })
  })
}

/**
 * Reads one record. A repeated read of the same index returns the same bytes. While the
 * website is slow the relay holds a read for 20 seconds and then answers without a record:
 * the read is asked again. The relay ends the download itself when the website stops sending.
 */
async function readRecord(api: RoomRequest, route: string, index: number, signal: AbortSignal) {
  for (let failures = 0; ;) {
    let wait: number
    try {
      const asked = performance.now()
      const record = await api(route + '/records/' + index, 'GET', {
        responseType: 'bytes', signal: AbortSignal.any([signal, AbortSignal.timeout(35000)]),
      })
      if (record.length) return record
      // An answer without a record that did not wait at the relay is not asked again at once.
      if (performance.now() - asked >= EMPTY_READ_WAIT) continue
      wait = EMPTY_READ_WAIT
    } catch (e) {
      signal.throwIfAborted()
      // 502, 504: the website failed, or a proxy lost the relay and the download with it.
      const status = statusOf(e)
      if (status === 502 || status === 504 || !transient(e) || ++failures >= READ_ATTEMPTS) throw e
      wait = backoff(failures, e, 5000)
    }
    await pause(wait, signal)
  }
}

function endData(index: number) {
  const aad = new Uint8Array(END_AAD.length + 4)
  aad.set(END_AAD)
  new DataView(aad.buffer).setUint32(END_AAD.length, index)
  return aad
}

interface RemoteFetchOptions {
  api: RoomRequest
  request: RemoteFetchRequest
  /** The file chosen in the save dialog, where the browser has one. */
  picked?: FileSystemFileHandle
  progress: RemoteFetchProgress
  /** Cancel, leaving the room, signing out or closing the tab. Cancel ends with the 'finishing' phase. */
  signal: AbortSignal
  /** Ends with the room session; a temporary copy in private storage goes with it. */
  session: AbortSignal
}

/**
 * Runs one remote download and saves the file once the end record and the locally computed
 * length, record count and SHA-256 agree. Anything else discards the partial output.
 */
export async function remoteFetch({ api, request, picked, progress, signal, session }: RemoteFetchOptions) {
  const id = randomId()
  const route = 'remote-fetch/' + id
  const raw = crypto.getRandomValues(new Uint8Array(32))
  const key = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['decrypt'])
  const body: Bytes = new TextEncoder().encode(toBase64(raw) + '\n' + request.url)
  raw.fill(0)
  let started = false, sink: Sink | null = null, target: Destination | null = null, kept = false
  try {
    let answer: unknown
    try {
      answer = await api(route, 'PUT', { body, responseType: 'json', signal })
    } finally {
      body.fill(0)
    }
    started = true
    const { name, size } = readHead(answer)
    progress.name = name
    progress.size = size
    progress.phase = 'receiving'
    target = await destination(picked, size)
    signal.throwIfAborted()
    const active = sink = openSink({ remote: key }, target.target)
    // A destination that cannot be opened fails here, before any record is read.
    await active.started
    let corrupt = false
    active.onCorrupt(() => { corrupt = true })
    let index = 0, received = 0
    for (;;) {
      while (!active.failure && !corrupt && index - active.written >= AHEAD) await changed(active, signal)
      if (active.failure) throw active.failure
      if (corrupt) throw Error(AUTHENTICATION_FAILED)
      const record = await readRecord(api, route, index, signal)
      if (record.length < RECORD_OVERHEAD) throw Error(INVALID)
      if (record[0] === DATA) {
        const length = record.length - RECORD_OVERHEAD
        if (length > CHUNK) throw Error(INVALID)
        received += length
        if (size !== null && received > size) throw Error(INCOMPLETE)
        if (received > target.cap)
          throw Error('This download is too large to keep in memory. Use a browser with private file storage.')
        active.push(index, record.slice(1))
        progress.received = received
        index++
        continue
      }
      if (record[0] !== END) throw Error(INVALID)
      let end: Bytes
      try {
        end = new Uint8Array(await crypto.subtle.decrypt(
          { name: 'AES-GCM', iv: record.subarray(1, 13), additionalData: endData(index) }, key, record.subarray(13)))
      } catch {
        throw Error(AUTHENTICATION_FAILED)
      }
      if (end.length !== 44) throw Error(INVALID)
      const view = new DataView(end.buffer)
      const total = view.getBigUint64(0), count = view.getUint32(8)
      if (total !== BigInt(received) || count !== index || (size !== null && size !== received)) throw Error(INCOMPLETE)
      // The last moment to cancel. Finishing writes the file where the person chose to save
      // it, which cannot be taken back, so the page offers no cancel from here on.
      signal.throwIfAborted()
      progress.phase = 'finishing'
      const result = await active.finish(bs58.encode(end.subarray(12)))
      if (corrupt) throw Error(AUTHENTICATION_FAILED)
      if (!result.ok) throw Error('File checksum mismatch. Download discarded.')
      // A copy that the browser has yet to save is not handed over after the room was left.
      if (target.target.kind !== 'picked') signal.throwIfAborted()
      // The relay keeps the last record until it knows the browser has the file.
      void api(route, 'DELETE', { signal: AbortSignal.timeout(5000) }).catch(() => {})
      if (target.target.kind === 'memory') {
        if (!result.blob) throw Error('Could not save the download.')
        const revoke = saveBlob(result.blob, name)
        setTimeout(revoke, 60000)
      } else if (target.handle) {
        const blob = await target.handle.getFile()
        const revoke = saveBlob(blob, name)
        kept = true
        const discard = target.discard
        const remove = () => {
          clearTimeout(timer)
          session.removeEventListener('abort', remove)
          revoke()
          void discard?.()
        }
        const timer = setTimeout(remove, TEMPORARY_COPY)
        session.addEventListener('abort', remove, { once: true })
      }
      return { name, size: received }
    }
  } catch (e) {
    if (sink) await sink.abort()
    // A start that failed on the relay left nothing there; anything else is canceled.
    if (started || signal.aborted)
      void api(route, 'DELETE', { signal: AbortSignal.timeout(5000) }).catch(() => {})
    throw e
  } finally {
    sink?.close()
    if (!kept) await target?.discard?.()
  }
}
