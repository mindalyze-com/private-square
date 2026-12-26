import type { LayerKeys } from './encryption.ts'
import { randomId, fileKey, openSealed, sealEvent } from './crypto.ts'
import { AUTHENTICATION_FAILED, CHUNK, CHUNK_OVERHEAD, partCount, partLength } from './chunk.ts'
import { backoff, codeOf, messageOf, pause, retry, statusOf, transient } from './retry.ts'
import { LOCAL_READS, inReadSlot, localMember, multiplexed } from './connections.ts'
import { fileSize, measureDownload } from './download-progress.ts'
import { describeImage } from './media.ts'
import { downloadKey, forgetDownload, forgetShare, liveStorage, saveDownload, saveShare, transfersOf } from './resume.ts'
import type { RoomKeys } from './crypto.ts'
import type { DigestReply, DigestRequest } from './digest.worker.ts'
import type { ResumePoint, SinkKey, SinkCommand, SinkReply, SinkTarget } from './receive.worker.ts'
import type { SealReply, SealRequest } from './seal.worker.ts'
import type { DownloadRecord, ShareRecord } from './resume.ts'
import type { RoomRequest } from './transport.ts'
import type { FilePart } from './outbox.ts'
import type { Bytes, ChunkDemand, DownloadProgress, FileMessage, ImageDetails, ReceiptState, RoomState, WireEvent } from './types.ts'

interface LiveFilesOptions {
  /** Room commands on the current membership; waits while the room is rejoined. */
  api: RoomRequest
  keys: RoomKeys
  room: string
  peer: string
  state: RoomState
  /** Ends with the room session, not with one membership. */
  signal: AbortSignal
  /** Chunk requests the relay lets one member keep open. */
  chunkWindow: () => number
  /** True once the page is going away; unfinished downloads then stay resumable. */
  unloading: () => boolean
  /** Asks the relay for pending chunk demands now, as after offering a file again. */
  refresh: () => void
}

interface TemporaryCopy {
  id: string
  timer: ReturnType<typeof setTimeout>
  revoke: () => void
  release: () => void
  removed: Promise<void>
}

interface Sealed {
  iv: Bytes
  cipher: ArrayBuffer
}

interface Offer {
  file: File
  key: LayerKeys
  /** The member ID that the offer, its checksum and its key are sealed for. */
  member: string
  image?: ImageDetails
  lastUsed: number
  /** Chunks read and encrypted ahead of their demand. */
  prepared: Map<number, Promise<Sealed>>
  /** The sealed offer and checksum events, sent again unchanged when the offer is renewed. */
  body: Bytes
  digest?: Bytes
  record?: ShareRecord
  /** The worker that reads the file for its checksum; canceled when the offer ends. */
  hashing?: ReturnType<typeof digestInWorker>
  /** Settles when the checksum has been sent, or could not be. */
  published?: Promise<void>
}

interface FileStatus {
  size: number
  sender: boolean
  audience?: string[]
}

declare global {
  interface Window {
    showSaveFilePicker?: (options?: { suggestedName?: string }) => Promise<FileSystemFileHandle>
    showOpenFilePicker?: (options?: { multiple?: boolean }) => Promise<FileSystemFileHandle[]>
  }
  interface FileSystemHandle {
    queryPermission?: (options: { mode: 'read' | 'readwrite' }) => Promise<PermissionState>
    requestPermission?: (options: { mode: 'read' | 'readwrite' }) => Promise<PermissionState>
  }
}

// Give the relay's six-hour idle window two extra minutes for request and poll delays.
const offerRetention = (6 * 60 + 2) * 60 * 1000
const temporaryDirectory = 'private-square-downloads'
export const lockName = (id: string) => 'private-square/download/' + id
/** Files up to this size are received in memory and saved at once. */
export const MEMORY_LIMIT = 8 * CHUNK
const UPLOADS = 6
const READ_AHEAD = 4
const PREPARED = 12
/** Delivered demands are remembered this long, so a poll sent before a delivery cannot repeat it. */
const DELIVERED_TTL = 120000
/** Each chunk request should finish within about a second; the window grows until it does. */
const TARGET_LATENCY = 1000
const MIN_WINDOW = 2
/** A chunk that keeps failing its integrity check is fetched this often before the download fails. */
const INTEGRITY_ATTEMPTS = 4
/** One chunk request, including the relay's wait for the sender. */
const ATTEMPT_TIME = 35000
const SB58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/
const SENDER_GONE = 'The sender went offline and no longer offers this file.'
/** Opened images and text files kept in memory; older images show their preview again. */
const KEPT_IMAGES = 24
/** Text files up to this size open in the conversation. */
export const TEXT_VIEW_LIMIT = 4 * CHUNK
const TEXT_NAME = new RegExp('\\.(?:txt|text|log|out|md|markdown|csv|tsv|json|jsonl|ndjson|xml|ya?ml|toml|ini|conf|cfg|' +
  'properties|env|sh|bash|zsh|ps1|bat|py|rb|pl|js|mjs|cjs|ts|tsx|jsx|vue|rs|go|java|kt|swift|c|h|cc|cpp|hpp|cs|' +
  'php|sql|html?|css|scss|diff|patch|srt|vtt)$', 'i')

/** A file that opens as text in the conversation, judged by its name and size. */
export const readable = (details: { name: string; size: number; image?: unknown }) =>
  !details.image && details.size <= TEXT_VIEW_LIMIT && TEXT_NAME.test(details.name)

export function readDigest(value: unknown) {
  if (!value || typeof value !== 'object' || !('sha256' in value) || typeof value.sha256 !== 'string' ||
      !SB58.test(value.sha256))
    throw Error('Invalid checksum.')
  return value.sha256
}

export const safeName = (name: string) => name.replace(/[\/\\\u0000-\u001f]/g, '_')

/** A chunk that arrived damaged or with the wrong length: fetching it again may help. */
function damaged(error: unknown) {
  const message = messageOf(error)
  return codeOf(error) === 'damaged_chunk' || message.startsWith('Invalid room PNG') ||
    (error instanceof DOMException && error.name === 'OperationError')
}

export async function downloadsDirectory(create = false) {
  const root = await navigator.storage.getDirectory()
  return root.getDirectoryHandle(temporaryDirectory, { create })
}

// A crashed or closed tab releases its Web Locks. Only remove abandoned temporary files
// that no resumable download still needs.
export async function clearAbandonedDownloads() {
  // Records past their time go first: that needs neither partial files nor Web Locks.
  // Without the records, any partial file may still be needed: remove nothing.
  const keep = await liveStorage().catch(() => null)
  if (!keep || !navigator.storage?.getDirectory || !navigator.locks) return
  let dir
  try {
    dir = await downloadsDirectory()
  } catch (e) {
    if (e instanceof Error && e.name === 'NotFoundError') return
    throw e
  }
  for await (const id of dir.keys()) {
    if (keep.has(id)) continue
    await navigator.locks.request(lockName(id), { ifAvailable: true }, async (lock) => {
      if (lock) await dir.removeEntry(id).catch(() => {})
    })
  }
}

/** Hashes a file in a worker. Canceling ends the worker, which stops reading the file. */
function digestInWorker(file: File, progress: (percent: number) => void) {
  const worker = new Worker(new URL('./digest.worker.ts', import.meta.url), { type: 'module' })
  let stop!: (reason: Error) => void
  const result = new Promise<string>((resolve, reject) => {
    stop = reject
    worker.onmessage = ({ data }: MessageEvent<DigestReply>) => {
      if ('progress' in data) return progress(data.progress)
      worker.terminate()
      if ('sha256' in data) resolve(data.sha256)
      else reject(Error(data.error))
    }
    worker.onerror = () => {
      worker.terminate()
      reject(Error('Could not compute the checksum.'))
    }
  })
  worker.postMessage({ file } satisfies DigestRequest)
  result.catch(() => {})
  return {
    result,
    cancel: () => {
      worker.terminate()
      stop(Error('The checksum was canceled.'))
    },
  }
}

/** Reads and encrypts chunks in a worker, so sending a file does not hold up the page. */
function sealInWorker() {
  let worker: Worker | null = null
  let serial = 0
  const calls = new Map<number, { resolve: (sealed: Sealed) => void; reject: (e: Error) => void }>()
  function end(error: Error) {
    worker?.terminate()
    worker = null
    for (const call of calls.values()) call.reject(error)
    calls.clear()
  }
  function start() {
    const started = new Worker(new URL('./seal.worker.ts', import.meta.url), { type: 'module' })
    started.onmessage = ({ data }: MessageEvent<SealReply>) => {
      const call = calls.get(data.call)
      calls.delete(data.call)
      if ('error' in data) call?.reject(Error(data.error))
      else call?.resolve({ iv: data.iv, cipher: data.cipher })
    }
    // The next chunk starts a new worker.
    started.onerror = () => {
      if (worker === started) end(Error('Could not encrypt the file in this browser.'))
    }
    return started
  }
  return {
    /** Seals one chunk. The worker gets its own copy of the key and erases it afterwards. */
    seal(key: LayerKeys, part: Blob, index: number) {
      return new Promise<Sealed>((resolve, reject) => {
        const call = ++serial
        const active = worker ??= start()
        active.postMessage({ call, key, part, index } satisfies SealRequest)
        calls.set(call, { resolve, reject })
      })
    },
    /** Ends the worker; chunks still being sealed fail. */
    close: () => end(Error('This file offer has ended.')),
  }
}

/**
 * Asks where to save a download, where the browser has a save dialog; call it while the click
 * still counts as a user gesture. Rejects with AbortError when the person cancels the dialog.
 * When the browser refuses to show it, for example because file editing is blocked for the site,
 * by a policy or after a certificate warning, it resolves to nothing and the download takes the
 * usual path to the browser's downloads.
 */
export async function pickSaveFile(name: string): Promise<FileSystemFileHandle | undefined> {
  if (!window.showSaveFilePicker) return undefined
  try {
    return await window.showSaveFilePicker({ suggestedName: safeName(name) })
  } catch (e) {
    if (e instanceof DOMException && e.name === 'AbortError') throw e
    return undefined
  }
}

/** Hands a finished download to the browser's download manager; returns a release function. */
export function saveBlob(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob),
    anchor = document.createElement('a')
  anchor.href = url
  anchor.download = safeName(name)
  anchor.click()
  return () => URL.revokeObjectURL(url)
}

/** Decrypts, hashes and stores chunks in order in a worker. */
export function openSink(key: SinkKey, target: SinkTarget, resume?: ResumePoint) {
  const worker = new Worker(new URL('./receive.worker.ts', import.meta.url), { type: 'module' })
  let written = 0, failure: Error | null = null, listener = () => {}
  let corrupt: (index: number) => void = () => {}
  let settle: { resolve: (reply: SinkReply & { type: 'done' }) => void; reject: (e: Error) => void } | null = null
  let aborted: (() => void) | null = null
  let begin!: (next: number) => void
  const started = new Promise<number>((resolve) => { begin = resolve })
  const send = (command: SinkCommand, transfer: Transferable[] = []) => worker.postMessage(command, transfer)
  const failWith = (error: Error) => {
    failure ??= error
    settle?.reject(failure)
    listener()
  }
  worker.onmessage = ({ data }: MessageEvent<SinkReply>) => {
    if (data.type === 'started') {
      written = data.next
      begin(data.next)
    } else if (data.type === 'written') written = data.index + 1
    else if (data.type === 'corrupt') corrupt(data.index)
    else if (data.type === 'error') failWith(Error(data.message))
    else if (data.type === 'done') settle?.resolve(data)
    else if (data.type === 'aborted') aborted?.()
    listener()
  }
  worker.onerror = () => failWith(Error('Could not save the download.'))
  send({ type: 'start', key, target, resume })
  // The worker has its own copy of the key now.
  if ('inner' in key) key.inner.fill(0)
  return {
    /** The first chunk to fetch, after those a resumed file already holds. */
    started: Promise.race([started, new Promise<never>((_, reject) => {
      const check = setInterval(() => {
        if (!failure) return
        clearInterval(check)
        reject(failure)
      }, 100)
      void started.then(() => clearInterval(check))
    })]),
    /** Chunks written so far, which is also the index of the next one to write. */
    get written() { return written },
    get failure() { return failure },
    onChange(callback: () => void) { listener = callback },
    onCorrupt(callback: (index: number) => void) { corrupt = callback },
    push(index: number, bytes: Bytes) {
      const data = bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength ? bytes.buffer : bytes.slice().buffer
      send({ type: 'chunk', index, data }, [data])
    },
    finish(sha256: string) {
      return new Promise<SinkReply & { type: 'done' }>((resolve, reject) => {
        if (failure) return reject(failure)
        settle = { resolve, reject }
        send({ type: 'finish', sha256 })
      })
    },
    /** Discards partial output; a picked file keeps its previous content. */
    abort() {
      return new Promise<void>((resolve) => {
        aborted = resolve
        setTimeout(resolve, 5000)
        send({ type: 'abort' })
      })
    },
    close() { worker.terminate() },
  }
}
export type Sink = ReturnType<typeof openSink>

/**
 * Keeps an adaptive window of chunk requests open and hands each chunk to the sink as it
 * arrives; the sink writes them in order. The window grows while chunks arrive within about
 * a second, which keeps roughly one second of data in flight, and shrinks when the relay or
 * sender pushes back. A chunk the sink finds damaged is fetched again on its own.
 */
function fetchWindowed(count: number, first: number, maxWindow: number, sink: Sink, signal: AbortSignal,
  fetchPart: (index: number, fresh: boolean, pushback: () => void) => Promise<Bytes>) {
  return new Promise<void>((resolve, reject) => {
    const repeats = new Map<number, number>()
    let next = first, active = 0, done = false
    let window = Math.min(4, maxWindow)
    // A relay that allows one request at a time gets one.
    const least = Math.min(MIN_WINDOW, maxWindow)
    const buffered = 2 * maxWindow
    const finish = (error?: unknown) => {
      if (done) return
      done = true
      if (error === undefined) resolve()
      else reject(error)
    }
    const pump = () => {
      if (done) return
      if (sink.failure) return finish(sink.failure)
      if (signal.aborted) return finish(signal.reason)
      if (sink.written >= count) return finish()
      // Wait for the writer when it falls behind the network.
      while (next < count && active < window && next - sink.written < buffered) start(next++, false)
    }
    const start = (index: number, fresh: boolean) => {
      active++
      const begun = performance.now()
      fetchPart(index, fresh, () => { window = Math.max(least, Math.floor(window / 2)) }).then((bytes) => {
        active--
        const latency = performance.now() - begun
        if (latency < TARGET_LATENCY) window = Math.min(maxWindow, window + 1)
        else if (latency > 2 * TARGET_LATENCY) window = Math.max(least, window - 1)
        if (!done) sink.push(index, bytes)
        pump()
      }, finish)
    }
    sink.onCorrupt((index) => {
      const attempt = (repeats.get(index) ?? 0) + 1
      repeats.set(index, attempt)
      if (attempt >= INTEGRITY_ATTEMPTS) finish(Error(AUTHENTICATION_FAILED))
      else if (!done) start(index, true)
    })
    sink.onChange(pump)
    signal.addEventListener('abort', pump, { once: true })
    pump()
  })
}

export function liveFiles({ api, keys, room, peer, state, signal, chunkWindow, unloading, refresh }: LiveFilesOptions) {
  const offers = new Map<string, Offer>()
  const sealer = sealInWorker()
  // Tickets are chunks being uploaded; delivered maps demands already supplied to their time.
  const queue: ChunkDemand[] = [], tickets = new Set<string>(), delivered = new Map<string, number>()
  /** Downloads a reloaded page can continue, by file ID. */
  const resumable = new Map<string, DownloadRecord>()
  /** Files this tab shared before a reload, by file ID. */
  const restorable = new Map<string, ShareRecord>()
  let uploading = 0, hashing = 0, downloading = false
  let temporary: TemporaryCopy | null = null
  let stopDownload: AbortController | null = null
  /** Object URLs of whole images by file ID: files this tab shares, and verified downloads. */
  const views = new Map<string, string>()
  /** Downloaded images and text files, oldest first, for saving without another download. */
  const kept = new Map<string, { blob: Blob; event: FileMessage }>()
  const confirmations = new Map<string, number>()
  let attemptNumber = 0
  let reconciling = false
  const member = () => state.member
  // A fresh room under the same name changes the member ID, even if the secret stays the same.
  const transferScope = (owner: string) => keys.transferScope + '/' + owner

  function rememberAudience(id: string, members: string[]) {
    const current = state.audiences.get(id)
    if (current) current.members = members
    else state.audiences.set(id, { members, receipts: new Map() })
  }

  function fileStatus(id: string) {
    return api<'json', FileStatus>('files/' + id, 'GET', { responseType: 'json', signal: AbortSignal.timeout(10000) })
  }

  function releaseUnconfirmed(parts: FilePart[]) {
    for (const { id } of parts) {
      const offer = offers.get(id)
      if (!offer) continue
      void fileStatus(id).then((status) => {
        if (status.audience && offers.get(id) === offer) rememberAudience(id, status.audience)
      }, (failure) => {
        if (statusOf(failure) !== 404 || offers.get(id) !== offer) return
        endedOffer(id, offer.member)
        retire(id)
        void forgetShare(id).catch(() => {})
      })
    }
  }

  async function shareAgain(event: FileMessage) {
    const audience = state.audiences.get(event.id)
    if (!state.fileAudience || !audience || audience.sharing || !event.available) return
    audience.sharing = true
    const operation = audience.operation ??= randomId()
    try {
      await retry((attempt) => api('files/' + event.id + '/recipients/' + operation, 'PUT', { signal: attempt }),
        signal, { attempts: 3, budget: 30000, attemptTimeout: 8000 })
      const status = await fileStatus(event.id)
      if (status.audience) rememberAudience(event.id, status.audience)
      audience.operation = undefined
    } catch (error) {
      if (!transient(error)) audience.operation = undefined
      if (statusOf(error) === 404) endedOffer(event.id, event.from)
      throw error
    } finally {
      audience.sharing = false
    }
  }

  function resetReceipts() {
    for (const audience of state.audiences.values()) {
      for (const [id, receipt] of audience.receipts) {
        if (receipt.state === 'started') audience.receipts.set(id, { ...receipt, state: 'interrupted' })
      }
    }
  }

  async function receiveReceipt(event: WireEvent) {
    const value = await openSealed(keys, event.from, event.id, 'receipt', Uint8Array.from(atob(event.body), (c) => c.charCodeAt(0)))
    if (!value || typeof value !== 'object' || !('file' in value) || typeof value.file !== 'string' ||
      !('attempt' in value) || typeof value.attempt !== 'number' || !Number.isSafeInteger(value.attempt) || value.attempt < 1 ||
      !('state' in value) || !['started', 'confirmed', 'failed', 'canceled', 'interrupted'].includes(String(value.state))) return
    const audience = state.audiences.get(value.file)
    if (!audience?.members.includes(event.from)) return
    const old = audience.receipts.get(event.from)
    const next = value.state as ReceiptState
    if (old?.state === 'confirmed' || (old && next !== 'confirmed' &&
      (old.attempt > value.attempt || (old.attempt === value.attempt && next === 'started')))) return
    audience.receipts.set(event.from, { attempt: value.attempt, state: next })
  }

  async function reportReceipt(file: string, attempt: number, phase: ReceiptState) {
    if (!state.receipts || signal.aborted) return
    const id = randomId(), sealedFor = member()
    try {
      const body = await sealEvent(keys, sealedFor, id, 'receipt', { file, attempt, state: phase })
      await retry((next) => api('receipts/' + file + '/' + id, 'PUT', { body, sealedFor, signal: next }),
        signal, { attempts: 3, budget: 12000, attemptTimeout: 4000 })
    } catch {
      // A missing report leaves the sender's confirmation unknown.
    }
  }

  function showImage(id: string, file: Blob) {
    const old = views.get(id)
    if (old) URL.revokeObjectURL(old)
    const url = URL.createObjectURL(file)
    views.set(id, url)
    return url
  }

  /**
   * Keeps a verified download of an image or a text file, so it shows at once and saves
   * without another download.
   */
  function keep(event: FileMessage, blob: Blob) {
    const image = event.value.image
    const copy = image ? new Blob([blob], { type: image.type }) : blob
    kept.delete(event.id)
    kept.set(event.id, { blob: copy, event })
    event.kept = true
    if (image) event.view = showImage(event.id, copy)
    for (const [id, old] of kept) {
      if (kept.size <= KEPT_IMAGES) break
      kept.delete(id)
      old.event.kept = false
      old.event.view = undefined
      const url = views.get(id)
      if (url) URL.revokeObjectURL(url)
      views.delete(id)
    }
  }

  /**
   * The text of a file that opens in the conversation: this tab's own from the shared file,
   * another's once it was downloaded. Null when it still needs a download.
   */
  async function textOf(event: FileMessage) {
    const blob = offers.get(event.id)?.file ?? kept.get(event.id)?.blob
    if (!blob) return null
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(await blob.arrayBuffer())
    } catch {
      throw Error('This file is not plain text. Download it to open it in another app.')
    }
  }

  function removeTemporary(id: string) {
    if (!temporary || temporary.id !== id) return
    const copy = temporary
    temporary = null
    state.temporaryId = ''
    clearTimeout(copy.timer)
    copy.revoke()
    copy.release()
    return copy.removed
  }

  /** Ends an offer in this tab: its file is read no further, for chunks or for the checksum. */
  function retire(id: string) {
    const offer = offers.get(id)
    offers.delete(id)
    state.outstandingOffers.delete(id)
    offer?.hashing?.cancel()
    offer?.prepared.clear()
    offer?.key.inner.fill(0)
    if (!offers.size) sealer.close()
  }

  signal.addEventListener('abort', () => {
    for (const id of [...offers.keys()]) retire(id)
    queue.length = 0
    for (const url of views.values()) URL.revokeObjectURL(url)
    views.clear()
    for (const { event } of kept.values()) event.kept = false
    kept.clear()
    if (temporary) void removeTemporary(temporary.id)
  }, { once: true })

  /** Sends an offer's sealed checksum. Sending it again is harmless. */
  async function sendDigest(id: string, offer: Offer) {
    const body = offer.digest
    if (!body || offers.get(id) !== offer) return
    try {
      await retry((requestSignal) => api('files/' + id + '/digest', 'PUT', { body, signal: requestSignal }), signal,
        { budget: Infinity })
    } catch (e) {
      // 404: the relay does not have the offer, or no longer.
      if (!signal.aborted && offers.get(id) === offer && statusOf(e) !== 404)
        state.warning = 'Could not send the checksum. ' + messageOf(e)
    }
  }

  /** Seals and sends the checksum once the worker has read the file. */
  async function publishDigest(id: string, offer: Offer) {
    if (!offer.hashing) return
    hashing++
    try {
      const sha256 = await offer.hashing.result
      // The person may have left the room or stopped sharing while the file was hashed.
      if (offers.get(id) !== offer) return
      const body = await sealEvent(keys, offer.member, id, 'digest', { sha256 })
      if (offers.get(id) !== offer) return
      offer.digest = body
      if (offer.record) void saveShare(offer.record = { ...offer.record, digest: body, updated: Date.now() }).catch(() => {})
    } catch (e) {
      // A retired offer's worker was canceled.
      if (!signal.aborted && offers.get(id) === offer) state.warning = 'Could not send the checksum. ' + messageOf(e)
      return
    } finally {
      if (--hashing === 0) state.hashing = ''
    }
    await sendDigest(id, offer)
  }

  function hashFile(file: File) {
    return digestInWorker(file, (percent) => {
      state.hashing = 'Computing checksum ' + percent + '%'
    })
  }

  /** Seals a new offer for this member and starts reading the file for its checksum. */
  async function sealOffer(id: string, file: File) {
    const sender = member()
    const hashing = hashFile(file)
    try {
      const image = await describeImage(file)
      const [key, body] = await Promise.all([
        fileKey(keys, sender, id),
        sealEvent(keys, sender, id, 'file', { name: file.name, size: file.size, ...(image && { image }) }),
      ])
      const offer: Offer = { file, key, member: sender, image, lastUsed: Date.now(), prepared: new Map(), body, hashing }
      offers.set(id, offer)
      // The relay may echo the offer before it answers; the conversation then shows the file itself.
      if (image) showImage(id, file)
      return offer
    } catch (e) {
      hashing.cancel()
      throw e
    }
  }

  /**
   * Remembers an offer, so a reloaded page can continue it or tell the person to share again,
   * and has its checksum follow.
   */
  function follow(id: string, offer: Offer, handle?: FileSystemFileHandle) {
    state.outstandingOffers.add(id)
    const { file } = offer
    if (!offer.record) {
      offer.record = {
        id, room, peer, scope: transferScope(offer.member), name: file.name, size: file.size,
        lastModified: file.lastModified, handle, image: offer.image,
        offer: offer.body, digest: offer.digest, updated: Date.now(),
      }
      void saveShare(offer.record).catch(() => {})
    }
    // After a lost answer the relay may not have had the offer when the checksum first went out.
    if (offer.published) void offer.published.then(() => sendDigest(id, offer))
    else offer.published = publishDigest(id, offer)
  }

  // The transfer starts at once; the checksum follows when the worker has read the file.
  async function share({ id, file, handle }: FilePart, attempt: AbortSignal) {
    const { maxFileSize } = state
    if (maxFileSize !== undefined && file.size > maxFileSize)
      throw Error('This relay accepts files up to ' + fileSize(maxFileSize) + '.')
    if (!file.name || file.name.length > 255) throw Error('Use a filename of 1 to 255 characters.')
    // An offer whose answer was lost goes out again as it is: the relay may already have
    // published it, and a second offer of the same file would leave the first one unusable.
    let offer = offers.get(id)
    const known = state.events.find((entry) => entry.kind === 'file' && entry.own && entry.id === id)
    if (known?.kind === 'file' && !known.available) throw Error('This file offer has ended.')
    state.upload = 'Sharing ' + file.name + '…'
    try {
      attempt.throwIfAborted()
      if (!offer) offer = await sealOffer(id, file)
      const { body, member: sealedFor } = offer
      await retry(async (requestSignal) => {
        const route = 'files/' + id + '/offer'
        const command = { body, headers: { 'X-File-Size': file.size }, sealedFor, signal: requestSignal }
        if (!state.fileAudience) return api(route, 'PUT', command)
        const { audience } = await api<'json', FileStatus>(route, 'PUT', { ...command, responseType: 'json' })
        if (audience) rememberAudience(id, audience)
      }, attempt, { attempts: 3, budget: 30000, attemptTimeout: 8000 })
    } catch (e) {
      const status = statusOf(e)
      if (offer && offers.get(id) === offer && !signal.aborted && (!status || status >= 500)) {
        // No answer: the relay may have published the offer. This tab keeps serving it, and
        // sending the file again sends the same offer.
        follow(id, offer, handle)
      } else if (offer && !offer.record && offers.get(id) === offer) {
        retire(id)
        const url = views.get(id)
        if (url) URL.revokeObjectURL(url)
        views.delete(id)
      }
      throw e
    } finally {
      state.upload = ''
    }
    // The room may have been left while the offer was on its way.
    if (offers.get(id) !== offer) throw Error('This file offer has ended.')
    follow(id, offer, handle)
  }

  /**
   * Renews this tab's offers after a new membership. An offer the relay has ended is not
   * created again: it would reach people who joined after it was shared.
   */
  async function renewOffers() {
    for (const [id, offer] of offers) {
      try {
        const status = await fileStatus(id)
        if (status.audience) rememberAudience(id, status.audience)
        if (offer.digest) await api('files/' + id + '/digest', 'PUT', { body: offer.digest })
      } catch (e) {
        // 409: the relay still has the offer or its checksum.
        if (signal.aborted) return
        if (statusOf(e) === 404) {
          endedOffer(id, offer.member)
          retire(id)
          void forgetShare(id).catch(() => {})
          state.warning = 'A file offer ended while you were away. Share the file again to offer it.'
        } else if (statusOf(e) !== 409) state.warning = 'Could not renew a file offer. ' + messageOf(e)
      }
    }
  }

  function endedOffer(id: string, from: string, reason: 'stopped' | 'expired' = 'expired') {
    const event = state.events.find((entry) => entry.kind === 'file' && entry.id === id && entry.from === from)
    const own = from === member() && (offers.has(id) || restorable.has(id))
    if (event?.kind !== 'file' && !own) return
    if (event?.kind === 'file') {
      event.available = false
      event.restore = undefined
      event.ended = reason
    }
    state.audiences.delete(id)
    restorable.delete(id)
    retire(id)
    if (own || event?.own) void forgetShare(id).catch(() => {})
    if (state.download?.id === id) stopDownload?.abort(Error('This file offer has ended.'))
  }

  async function reconcile() {
    if (reconciling) return
    reconciling = true
    try {
      const cards = state.events.filter((entry): entry is FileMessage => entry.kind === 'file' &&
        (entry.available || !!entry.restore) && !offers.has(entry.id))
      for (let offset = 0; offset < cards.length && !signal.aborted; offset += 4) {
        await Promise.all(cards.slice(offset, offset + 4).map(async (card) => {
          try {
            const status = await fileStatus(card.id)
            if (status.audience && card.own) rememberAudience(card.id, status.audience)
          } catch (error) {
            if (statusOf(error) === 404) endedOffer(card.id, card.from)
          }
        }))
      }
    } finally {
      reconciling = false
    }
  }

  async function repeatReceipts() {
    for (const [file, attempt] of confirmations) {
      if (signal.aborted) return
      await reportReceipt(file, attempt, 'confirmed')
    }
  }

  /** Ends every offer of this tab, as when the person leaves the room. */
  async function withdraw() {
    const ids = [...offers.keys(), ...restorable.keys()]
    for (const id of [...offers.keys()]) retire(id)
    restorable.clear()
    for (const id of ids) await forgetShare(id).catch(() => {})
    for (const record of resumable.values()) await discardRecord(record).catch(() => {})
    resumable.clear()
  }

  function sealChunk(id: string, offer: Offer, index: number): Promise<Sealed> {
    // A retired offer's key is erased.
    if (offers.get(id) !== offer) return Promise.reject(Error('This file offer has ended.'))
    const start = index * CHUNK
    return sealer.seal(offer.key, offer.file.slice(start, start + CHUNK), index)
  }

  function prepare(id: string, offer: Offer, index: number) {
    let sealed = offer.prepared.get(index)
    if (!sealed) {
      sealed = sealChunk(id, offer, index)
      offer.prepared.set(index, sealed)
      sealed.catch(() => offer.prepared.delete(index))
      // Keep the read-ahead bounded; the oldest entries are the least likely to be wanted.
      for (const old of offer.prepared.keys()) {
        if (offer.prepared.size <= PREPARED) break
        offer.prepared.delete(old)
      }
    }
    return sealed
  }

  const demandKey = (demand: ChunkDemand) => demand.file + '/' + demand.index + '/' + demand.serial

  async function supply(demand: ChunkDemand) {
    const { file: id, index } = demand
    const offer = offers.get(id)
    if (!offer) return
    offer.lastUsed = Date.now()
    try {
      const chunk = await prepare(id, offer, index)
      offer.prepared.delete(index)
      for (let ahead = index + 1; ahead <= index + READ_AHEAD && ahead < partCount(offer.file.size); ahead++)
        void prepare(id, offer, ahead).catch(() => {})
      // The relay asks again with a new demand if this upload never arrives.
      await retry((requestSignal) =>
        api('files/' + id + '/chunks/' + index, 'PUT', { chunk, signal: requestSignal }), signal,
      { budget: 120000, cap: 10000 })
      if (demand.serial !== undefined) delivered.set(demandKey(demand), performance.now())
    } catch (e) {
      const status = statusOf(e)
      // 409: the relay no longer wants this chunk for this request.
      if (status === 409 && demand.serial !== undefined) delivered.set(demandKey(demand), performance.now())
      // An offer that ended meanwhile no longer supplies chunks.
      if (!signal.aborted && status !== 409 && status !== 404 && offers.get(id) === offer)
        state.warning = 'Could not supply a requested chunk. ' + messageOf(e)
    }
  }

  // Upload in the order the relay lists demands, a few at a time.
  function pumpUploads() {
    while (uploading < UPLOADS && queue.length) {
      const demand = queue.shift()!, ticket = demand.file + '/' + demand.index
      uploading++
      state.sendingChunks = true
      void supply(demand).finally(() => {
        uploading--
        state.sendingChunks = uploading > 0
        tickets.delete(ticket)
        pumpUploads()
      })
    }
  }

  function onPoll(demands: ChunkDemand[]) {
    for (const [id, offer] of offers) {
      if (Date.now() - offer.lastUsed <= offerRetention) continue
      endedOffer(id, offer.member)
      retire(id)
      void forgetShare(id).catch(() => {})
    }
    const now = performance.now()
    for (const [key, at] of delivered) if (now - at >= DELIVERED_TTL) delivered.delete(key)
    for (const demand of demands) {
      const offer = offers.get(demand.file), ticket = demand.file + '/' + demand.index
      if (!offer || !Number.isInteger(demand.index) || demand.index < 0 ||
          demand.index >= partCount(offer.file.size) || tickets.has(ticket) || delivered.has(demandKey(demand)))
        continue
      tickets.add(ticket)
      queue.push(demand)
    }
    pumpUploads()
  }

  /**
   * Fetches one chunk until it arrives. Network failures, an absent sender and relay pushback
   * are waited out for as long as the offer lives; damaged data is fetched fresh a few times.
   */
  async function getPart(event: FileMessage, index: number, fresh: boolean, transferSignal: AbortSignal,
    progress: DownloadProgress, onProgress: (fraction: number) => void, pushback: () => void, local: boolean) {
    const size = partLength(event.value.size, index)
    let failures = 0, repeats = 0
    for (;;) {
      const route = 'files/' + event.id + '/chunks/' + index + (fresh ? '/fresh' : '')
      try {
        const attempt = AbortSignal.any([transferSignal, AbortSignal.timeout(ATTEMPT_TIME)])
        const read = () => api(route, 'GET', {
          signal: attempt, responseType: 'bytes', expectedSize: size + CHUNK_OVERHEAD, onProgress,
        })
        const bytes = await (local ? inReadSlot(read, attempt) : read())
        progress.stalled = ''
        return bytes
      } catch (e) {
        transferSignal.throwIfAborted()
        if (damaged(e)) {
          if (++repeats >= INTEGRITY_ATTEMPTS) throw e
          fresh = true
          continue
        }
        const status = statusOf(e)
        if (status === 404) throw Error(SENDER_GONE)
        if (!transient(e)) throw e
        // 503: the sender's membership ended and the relay waits for it to return. 504: the
        // sender is online but slow to deliver.
        progress.stalled = status === 503 ? 'sender' : status === 429 || status === 504 ? '' : 'connection'
        if (status === 429 || status === 504) pushback()
        await pause(backoff(++failures, e, 10000), transferSignal)
      }
    }
  }

  // The checksum event usually arrives during the transfer. Ask the relay if it was missed.
  async function checksumOf(event: FileMessage, transferSignal: AbortSignal) {
    for (let attempt = 1; !event.value.sha256; attempt++) {
      if (attempt % 12 === 0) {
        try {
          const body = await api('files/' + event.id + '/digest', 'GET', { responseType: 'bytes', signal: transferSignal })
          event.value.sha256 = readDigest(await openSealed(keys, event.from, event.id, 'digest', body))
          break
        } catch (e) {
          if (statusOf(e) === 404 && codeOf(e) !== 'checksum_not_ready' && messageOf(e) !== 'Checksum is not ready.')
            throw Error('The sender left before the checksum was ready.')
          if (statusOf(e) !== 404 && !transient(e)) throw e
        }
      }
      await pause(250, transferSignal)
    }
    return event.value.sha256
  }

  async function receive(event: FileMessage, progress: DownloadProgress, target: SinkTarget, resume?: ResumePoint) {
    const cancel = new AbortController()
    const transferSignal = AbortSignal.any([signal, cancel.signal, stopDownload!.signal])
    const sink = openSink(await fileKey(keys, event.from, event.id), target, resume)
    let meter: ReturnType<typeof measureDownload> | null = null
    try {
      // A new download starts fetching while the worker loads; a resumed one first learns how
      // much of its partial file is usable. A failed start stops the transfer through the sink.
      const first = resume?.next ? await sink.started : 0
      void sink.started.catch(() => {})
      const resumed = first > 0
      meter = measureDownload(progress, event.value.size, Math.min(event.value.size, first * CHUNK))
      const active = meter
      // One progress counter per chunk, kept across its retries and fresh fetches until it is written.
      const trackers = new Map<number, (fraction: number) => void>()
      const trackerOf = (index: number) => {
        for (const written of trackers.keys()) if (written < sink.written) trackers.delete(written)
        let tracker = trackers.get(index)
        if (!tracker) trackers.set(index, tracker = active.trackChunk(partLength(event.value.size, index)))
        return tracker
      }
      // A sender in this browser needs free HTTP/1.1 connections to upload what is read.
      const local = !multiplexed() && await localMember(room, event.from)
      const reads = Math.min(chunkWindow(), local ? LOCAL_READS : Infinity)
      await fetchWindowed(partCount(event.value.size), first, reads, sink,
        transferSignal, (index, fresh, pushback) =>
          getPart(event, index, fresh, transferSignal, progress, trackerOf(index), pushback, local))
      meter.stop()
      progress.received = event.value.size
      progress.phase = event.value.sha256 ? 'finishing' : 'checksum'
      const sha256 = await checksumOf(event, transferSignal)
      progress.phase = 'finishing'
      const result = await sink.finish(sha256)
      if (!result.ok) {
        throw Error(resumed
          ? 'File checksum mismatch: the file changed while the download was paused. Download discarded.'
          : 'File checksum mismatch. Download discarded.')
      }
      return result.blob
    } catch (e) {
      cancel.abort()
      // A page that is going away keeps its partial file for a resumed download.
      if (!unloading()) await sink.abort()
      throw e
    } finally {
      meter?.stop()
      cancel.abort()
      sink.close()
    }
  }

  const save = (blob: Blob, event: FileMessage) => saveBlob(blob, event.value.name)

  async function discardRecord(record: DownloadRecord) {
    await forgetDownload(downloadKey(record)).catch(() => {})
    const dir = await downloadsDirectory().catch(() => null)
    await dir?.removeEntry(record.storage).catch(() => {})
  }

  async function receiveOnDisk(event: FileMessage, progress: DownloadProgress, record?: DownloadRecord) {
    const dir = await downloadsDirectory(true)
    const storage = record?.storage ?? randomId()
    const current: DownloadRecord = record ?? {
      id: event.id, room, peer, scope: transferScope(member()), from: event.from,
      name: event.value.name, size: event.value.size,
      sha256: event.value.sha256, storage, next: 0, updated: Date.now(),
    }
    // Without a record the download still works; it just cannot continue after a reload.
    const recorded = await saveDownload(current).then(() => true, () => false)
    // Keep the backing file locked until the completed temporary copy is released.
    let ready!: () => void
    let fail!: (reason: unknown) => void
    const result = new Promise<void>((resolve, reject) => {
      ready = resolve
      fail = reject
    })
    const removed = navigator.locks
      .request(lockName(storage), async () => {
        let keep = false
        try {
          const handle = await dir.getFileHandle(storage, { create: true })
          await receive(event, progress, { kind: 'private', handle },
            recorded
              ? { record: downloadKey(current), next: current.next, size: current.size }
              : undefined)
          resumable.delete(event.id)
          await forgetDownload(downloadKey(current)).catch(() => {})
          signal.throwIfAborted()
          const blob = await handle.getFile()
          signal.throwIfAborted()
          const revoke = save(blob, event)
          let release!: () => void
          const held = new Promise<void>((resolve) => { release = resolve })
          const timer = setTimeout(() => removeTemporary(event.id), 600000)
          temporary = { id: event.id, release, removed, revoke, timer }
          state.temporaryId = event.id
          ready()
          await held
        } catch (e) {
          keep = unloading()
          if (!keep) {
            resumable.delete(event.id)
            await forgetDownload(downloadKey(current)).catch(() => {})
          }
          fail(e)
        } finally {
          if (!keep) await dir.removeEntry(storage).catch(() => {})
        }
      })
      .catch(fail)
    return result
  }

  /**
   * Downloads a file and saves it. With open, an image of up to MEMORY_LIMIT or a readable
   * text file is only shown in the conversation; saving it later needs no second download.
   */
  async function download(event: FileMessage, open = false) {
    if (state.download || state.downloadPicking) return
    const image = kept.get(event.id)
    if (image) {
      if (!open) setTimeout(saveBlob(image.blob, event.value.name), 60000)
      return
    }
    const record = resumable.get(event.id)
    const large = event.value.size > MEMORY_LIMIT
    if (open && (large || !(event.value.image || readable(event.value)) || event.view)) return
    // Ask where to save while the click still counts as a user gesture. A resumed download
    // continues in private storage, where its partial file is.
    state.downloadPicking = event.id
    let picked: FileSystemFileHandle | undefined
    try {
      picked = large && !record ? await pickSaveFile(event.value.name) : undefined
    } finally {
      state.downloadPicking = ''
    }
    signal.throwIfAborted()
    if (!event.available || !state.members.includes(event.from)) throw Error('The sender is unavailable.')
    const attempt = attemptNumber = Math.max(Date.now(), attemptNumber + 1)
    state.download = { id: event.id, received: 0, speed: 0, phase: 'receiving', stalled: '' }
    const progress = state.download
    stopDownload = new AbortController()
    event.verified = false
    event.downloadOutcome = undefined
    downloading = true
    void reportReceipt(event.id, attempt, 'started')
    try {
      if (!large) {
        const blob = await receive(event, progress, { kind: 'memory' })
        if (!blob) throw Error('Could not save the download.')
        if (event.value.image || readable(event.value)) keep(event, blob)
        if (!open) setTimeout(save(blob, event), 60000)
      } else if (picked) {
        await receive(event, progress, { kind: 'picked', handle: picked })
      } else {
        if (!navigator.storage?.getDirectory || !navigator.locks)
          throw Error('Large downloads require a browser with private file storage.')
        if (temporary) await removeTemporary(temporary.id)
        signal.throwIfAborted()
        await receiveOnDisk(event, progress, record)
      }
      event.verified = true
      event.resumeFrom = undefined
      confirmations.set(event.id, attempt)
      if (confirmations.size > 128) confirmations.delete(confirmations.keys().next().value!)
      void reportReceipt(event.id, attempt, 'confirmed')
    } catch (e) {
      if (stopDownload.signal.aborted) {
        event.resumeFrom = undefined
        if (stopDownload.signal.reason instanceof Error && stopDownload.signal.reason.name !== 'AbortError')
          throw stopDownload.signal.reason
        event.downloadOutcome = 'canceled'
        void reportReceipt(event.id, attempt, 'canceled')
        throw new DOMException('Download canceled.', 'AbortError')
      }
      event.downloadOutcome = 'failed'
      void reportReceipt(event.id, attempt, 'failed')
      throw e
    } finally {
      downloading = false
      stopDownload = null
      state.download = null
    }
  }

  /** Stops the running download and discards what it received. */
  function cancelDownload() {
    stopDownload?.abort()
  }

  /** Restores the original offer only after verifying the reselected file. */
  async function continueSharing(event: FileMessage, selected?: File) {
    const record = restorable.get(event.id)
    if (!record || (!record.handle && !selected)) throw Error('Choose the original file.')
    let file = selected
    if (!file && record.handle) {
      const allowed = (await record.handle.queryPermission?.({ mode: 'read' })) === 'granted' ||
        (await record.handle.requestPermission?.({ mode: 'read' })) === 'granted'
      if (!allowed) {
        event.restore = 'lost'
        throw Error('Choose the original file to keep sharing it.')
      }
      file = await record.handle.getFile().catch(() => undefined)
      if (!file) {
        event.restore = 'lost'
        throw Error('Choose the original file to keep sharing it.')
      }
    }
    if (!file) return
    const owner = member()
    const status = await fileStatus(record.id).catch((error: unknown) => {
      if (statusOf(error) === 404) endedOffer(record.id, owner)
      throw error
    })
    if (file.name !== record.name || file.size !== record.size || file.lastModified !== record.lastModified)
      throw Error('This file differs from the original. Choose the original file or start a new offer.')
    let digest = record.digest
    if (!digest) digest = await api('files/' + record.id + '/digest', 'GET', { responseType: 'bytes' }).catch(() => undefined)
    if (!digest) throw Error('The original checksum is unavailable. Stop this offer and send a new one.')
    const expected = readDigest(await openSealed(keys, owner, record.id, 'digest', digest))
    const hashing = hashFile(file)
    signal.addEventListener('abort', hashing.cancel, { once: true })
    let actual: string
    try {
      actual = await hashing.result
    } finally {
      signal.removeEventListener('abort', hashing.cancel)
      state.hashing = ''
    }
    if (actual !== expected) throw Error('The checksum differs from the original. Choose the original file or start a new offer.')
    await fileStatus(record.id)
    if (restorable.get(record.id) !== record || member() !== owner) throw Error('This file offer has ended.')
    const offer: Offer = {
      file, key: await fileKey(keys, owner, record.id), member: owner, image: record.image,
      lastUsed: Date.now(), prepared: new Map(), body: record.offer, digest, record,
    }
    if (restorable.get(record.id) !== record || member() !== owner || signal.aborted) throw Error('This file offer has ended.')
    offers.set(record.id, offer)
    state.outstandingOffers.add(record.id)
    if (status.audience) rememberAudience(record.id, status.audience)
    restorable.delete(record.id)
    event.restore = undefined
    event.available = true
    if (record.image) event.view = showImage(record.id, file)
    void sendDigest(record.id, offer)
    refresh()
  }

  /** Ends one offer, such as one the page can no longer read after a reload. */
  async function stopSharing(event: FileMessage) {
    try {
      await retry((next) => api('files/' + event.id, 'DELETE', { signal: next }), signal,
        { attempts: 3, budget: 12000, attemptTimeout: 4000 })
    } catch (error) {
      if (statusOf(error) !== 404) throw error
    }
    endedOffer(event.id, event.from, 'stopped')
  }

  /** Shows the transfers this tab left unfinished before a reload. */
  async function restore() {
    const owner = member()
    const { downloads, shares } = await transfersOf(room, peer).catch(() => ({ downloads: [], shares: [] }))
    const known = (id: string) => state.events.some((e) => e.kind === 'file' && e.id === id)
    async function live(record: ShareRecord | DownloadRecord, discard: () => Promise<unknown>) {
      if (signal.aborted || owner !== member() || known(record.id)) return
      if (record.scope !== transferScope(owner)) {
        await discard().catch(() => {})
        return
      }
      try {
        const status = await fileStatus(record.id)
        if (signal.aborted || owner !== member() || known(record.id)) return
        if (status.size === record.size) return status
      } catch (e) {
        if (statusOf(e) !== 404) return
      }
      await discard().catch(() => {})
    }
    for (const record of shares) {
      const status = await live(record, () => forgetShare(record.id))
      if (!status) continue
      restorable.set(record.id, record)
      state.outstandingOffers.add(record.id)
      if (status.audience) rememberAudience(record.id, status.audience)
      const event: FileMessage = {
        id: record.id, from: state.member, received: record.updated, own: true, kind: 'file',
        value: { name: record.name, size: record.size, ...(record.image && { image: record.image }) },
        available: false,
        restore: record.handle ? 'handle' : 'lost',
      }
      state.events.push(event)
    }
    for (const record of downloads) {
      if (!await live(record, () => discardRecord(record))) continue
      resumable.set(record.id, record)
      const event: FileMessage = {
        id: record.id, from: record.from, received: record.updated, own: false, kind: 'file',
        value: { name: record.name, size: record.size, sha256: record.sha256 }, available: true,
        resumeFrom: Math.min(record.size, record.next * CHUNK),
      }
      state.events.push(event)
    }
  }

  /** True while this member sends or receives file data. */
  const busy = () => downloading || uploading > 0 || queue.length > 0 || hashing > 0

  return {
    share, onPoll, download, cancelDownload, removeTemporary, busy, renewOffers, withdraw, restore,
    continueSharing, stopSharing, textOf, viewOf: (id: string) => views.get(id), endedOffer, reconcile,
    resetReceipts, receiveReceipt, repeatReceipts, shareAgain, releaseUnconfirmed,
  }
}
