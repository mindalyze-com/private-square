/// <reference lib="webworker" />
// Decrypts, hashes and writes one download in chunk order, off the page's main thread.
import { createSHA256 } from 'hash-wasm'
import bs58 from 'bs58'
import { open, type LayerKeys } from './encryption.ts'
import { roomWasm } from './room-wasm.ts'
import { CHUNK, chunkPosition } from './chunk.ts'
import { recordProgress } from './resume.ts'
import type { DownloadKey } from './resume.ts'
import type { Bytes } from './types.ts'

declare const self: DedicatedWorkerGlobalScope

/**
 * Where the plaintext goes: kept in memory for small files, a file the person picked
 * (committed only when its checksum matches), or a file in origin-private storage.
 */
export type SinkTarget =
  | { kind: 'memory' }
  | { kind: 'picked'; handle: FileSystemFileHandle }
  | { kind: 'private'; handle: FileSystemFileHandle }

/** A partial file in private storage and how far it got, from its download record. */
export interface ResumePoint {
  record: DownloadKey
  next: number
  /** The whole file's size. Its last chunk may be shorter than the others. */
  size: number
}

// Only the separate remote-fetch service sends single-layer chunks.
export type SinkKey = LayerKeys | { remote: CryptoKey }

export type SinkCommand =
  | { type: 'start'; key: SinkKey; target: SinkTarget; resume?: ResumePoint }
  | { type: 'chunk'; index: number; data: ArrayBuffer }
  | { type: 'finish'; sha256: string }
  | { type: 'abort' }

export type SinkReply =
  | { type: 'started'; next: number }
  | { type: 'written'; index: number }
  /** The chunk failed authentication; the page fetches it again. */
  | { type: 'corrupt'; index: number }
  | { type: 'error'; message: string }
  | { type: 'done'; ok: boolean; blob?: Blob }
  | { type: 'aborted' }

interface Writer {
  /** Chunks already in the file when the download resumes. */
  start: number
  /** Reads back the data already in the file, so it is hashed as it is now. */
  kept?(consume: (bytes: Bytes) => void): void
  write(bytes: Bytes): Promise<void> | void
  /** Makes the written data durable, where the target allows it. */
  flush(): void
  commit(): Promise<Blob | undefined>
  discard(): Promise<void>
}

async function openWriter(target: SinkTarget, resume?: ResumePoint): Promise<Writer> {
  if (target.kind === 'memory') {
    const parts: Bytes[] = []
    return {
      start: 0,
      flush: () => {},
      write: (bytes) => { parts.push(bytes) },
      commit: async () => new Blob(parts, { type: 'application/octet-stream' }),
      discard: async () => { parts.length = 0 },
    }
  }
  if (target.kind === 'picked') {
    // A writable stream writes to a swap file and replaces the target only on close.
    const stream = await target.handle.createWritable()
    return {
      start: 0,
      flush: () => {},
      write: (bytes) => stream.write(bytes),
      commit: async () => { await stream.close(); return undefined },
      discard: () => stream.abort(),
    }
  }
  const access = await target.handle.createSyncAccessHandle()
  // A resumed file keeps the chunks its record vouches for; anything after them is dropped.
  const end = resume ? Math.min(resume.next * CHUNK, resume.size) : 0
  const start = resume && resume.next > 0 && access.getSize() >= end ? resume.next : 0
  let offset = start ? end : 0
  access.truncate(offset)
  return {
    start,
    kept: (consume) => {
      const buffer = new Uint8Array(CHUNK)
      for (let at = 0; at < offset;) {
        const count = access.read(buffer.subarray(0, Math.min(CHUNK, offset - at)), { at })
        if (count <= 0) throw Error('Could not read the partial download.')
        consume(buffer.subarray(0, count))
        at += count
      }
    },
    flush: () => access.flush(),
    write: (bytes) => {
      for (let done = 0; done < bytes.length;) {
        const count = access.write(bytes.subarray(done), { at: offset + done })
        // Chrome reports a full quota as a short write rather than an error.
        if (count <= 0) throw Error('Not enough browser storage for this download.')
        done += count
      }
      offset += bytes.length
    },
    commit: async () => { access.flush(); access.close(); return undefined },
    discard: async () => { access.close() },
  }
}

let key: SinkKey
let writer: Promise<Writer>
let hash: ReturnType<typeof createSHA256>
let record: DownloadKey | null = null
let next = 0
let saved = 0
let savedAt = 0
let failed = false
/** Chunks that arrived ahead of the next one to write. */
const waiting = new Map<number, ArrayBuffer>()
// Commands run strictly in order. A failure stops the rest; only an abort still runs.
let queue: Promise<unknown> = Promise.resolve()

/** Erases this worker's copy of the file key once no chunk needs it. */
function forgetKey() {
  if (key && 'inner' in key) key.inner.fill(0)
}

function fail(message: string) {
  if (failed) return
  failed = true
  self.postMessage({ type: 'error', message } satisfies SinkReply)
}

/** Makes the written chunks durable and records how far the download got. */
async function checkpoint(output: Writer, force = false) {
  if (!record || next === saved || (!force && next - saved < 16 && performance.now() - savedAt < 1000)) return
  output.flush()
  saved = next
  savedAt = performance.now()
  await recordProgress(record, next).catch(() => {})
}

async function run(command: SinkCommand) {
  if (command.type === 'start') {
    key = command.key
    // Without the decryption module no chunk opens. Say so, instead of calling each one damaged.
    if (!('remote' in key))
      await roomWasm().catch(() => { throw Error('Could not start decryption in this browser.') })
    hash = createSHA256()
    writer = openWriter(command.target, command.resume)
    const [hasher, output] = await Promise.all([hash, writer])
    // Hash the kept data again rather than trusting the saved hash state: verification must
    // cover the bytes the file holds now.
    if (output.start) output.kept?.((bytes) => hasher.update(bytes))
    record = command.resume?.record ?? null
    next = saved = output.start
    savedAt = performance.now()
    self.postMessage({ type: 'started', next } satisfies SinkReply)
  } else if (command.type === 'chunk') {
    if (command.index < next) return
    waiting.set(command.index, command.data)
    const output = await writer
    for (let data = waiting.get(next); data; data = waiting.get(next)) {
      waiting.delete(next)
      const bytes = new Uint8Array(data)
      let plain: Bytes
      try {
        const additionalData = chunkPosition(next)
        plain = 'remote' in key
          ? new Uint8Array(await crypto.subtle.decrypt(
            { name: 'AES-GCM', iv: bytes.subarray(0, 12), additionalData }, key.remote, bytes.subarray(12),
          ))
          : await open(key, bytes, additionalData)
      } catch {
        self.postMessage({ type: 'corrupt', index: next } satisfies SinkReply)
        break
      }
      ;(await hash).update(plain)
      await output.write(plain)
      self.postMessage({ type: 'written', index: next++ } satisfies SinkReply)
    }
    await checkpoint(output)
  } else if (command.type === 'finish') {
    const output = await writer
    await checkpoint(output, true)
    const ok = bs58.encode((await hash).digest('binary')) === command.sha256
    forgetKey()
    if (!ok) {
      await output.discard()
      self.postMessage({ type: 'done', ok } satisfies SinkReply)
      return
    }
    const blob = await output.commit()
    self.postMessage({ type: 'done', ok, blob } satisfies SinkReply)
  }
}

self.onmessage = ({ data }: MessageEvent<SinkCommand>) => {
  if (data.type === 'abort') {
    queue = queue.then(async () => {
      await (await writer?.catch(() => null))?.discard().catch(() => {})
      forgetKey()
      self.postMessage({ type: 'aborted' } satisfies SinkReply)
    })
    return
  }
  queue = queue.then(() => (failed ? undefined : run(data))).catch((e) => {
    fail(e instanceof Error ? e.message : 'Could not save the download.')
  })
}
