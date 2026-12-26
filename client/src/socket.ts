import type { Bytes, PollBatch } from './types.ts'

/**
 * The WebSocket channel of a Raw membership. The relay pushes an event batch whenever the
 * room changes, and room commands travel on the same connection. Every frame is binary: a
 * 4-byte big-endian header length, an ASCII header of newline-separated fields and a payload.
 */
export interface SocketReply {
  status: number
  retryAfter: number
  body: Bytes
}

interface Call {
  resolve: (reply: SocketReply) => void
  reject: (error: unknown) => void
}

const encoder = new TextEncoder()
const decoder = new TextDecoder()

function frame(header: string, payload: (Bytes | ArrayBuffer)[] = []) {
  const head = encoder.encode(header)
  const length = 4 + head.length + payload.reduce((sum, part) => sum + part.byteLength, 0)
  const bytes = new Uint8Array(length)
  new DataView(bytes.buffer).setUint32(0, head.length)
  bytes.set(head, 4)
  let offset = 4 + head.length
  for (const part of payload) {
    bytes.set(part instanceof Uint8Array ? part : new Uint8Array(part), offset)
    offset += part.byteLength
  }
  return bytes
}

function parse(data: ArrayBuffer) {
  if (data.byteLength < 4) throw Error('Invalid relay frame.')
  const length = new DataView(data).getUint32(0)
  if (4 + length > data.byteLength) throw Error('Invalid relay frame.')
  const fields = decoder.decode(new Uint8Array(data, 4, length)).split('\n')
  return { fields, body: new Uint8Array(data, 4 + length) }
}

/** An error of the connection itself, which callers retry like a network failure. */
export class SocketClosed extends TypeError {
  readonly status: number
  constructor(code: number, reason: string) {
    super(reason || 'The WebSocket connection closed.')
    // Close codes from 4000 carry the HTTP status of the failure, such as 4410.
    this.status = code >= 4000 && code < 5000 ? code - 4000 : 0
  }
}

export class RoomSocket {
  readonly ready: Promise<void>
  readonly closed: Promise<SocketClosed>
  private readonly ws: WebSocket
  private readonly calls = new Map<number, Call>()
  private readonly batches: PollBatch[] = []
  private waiting: { resolve: (batch: PollBatch) => void; reject: (e: unknown) => void } | null = null
  private failure: SocketClosed | null = null
  private serial = 0
  private live = false

  constructor(url: string, hello: string[]) {
    this.ws = new WebSocket(url)
    this.ws.binaryType = 'arraybuffer'
    let started!: () => void, refused!: (e: unknown) => void, ended!: (e: SocketClosed) => void
    this.ready = new Promise((resolve, reject) => { started = resolve; refused = reject })
    this.ready.catch(() => {})
    this.closed = new Promise((resolve) => { ended = resolve })
    this.ws.onopen = () => this.ws.send(frame(['hello', ...hello].join('\n')))
    this.ws.onmessage = ({ data }: MessageEvent<ArrayBuffer>) => {
      try {
        const { fields, body } = parse(data)
        if (fields[0] === 'batch') {
          const batch = JSON.parse(decoder.decode(body)) as PollBatch
          if (!this.live) {
            this.live = true
            started()
          }
          if (this.waiting) {
            this.waiting.resolve(batch)
            this.waiting = null
          } else if (this.batches.length < 16) this.batches.push(batch)
          else this.ws.close(4503, 'Room updates are arriving too fast.')
        } else if (fields[0] === 'reply') {
          const call = this.calls.get(Number(fields[1]))
          this.calls.delete(Number(fields[1]))
          call?.resolve({ status: Number(fields[2]), retryAfter: Number(fields[3]) || 0, body: body.slice() })
        }
      } catch {
        this.ws.close(4400, 'Invalid relay frame.')
      }
    }
    this.ws.onclose = ({ code, reason }) => {
      const failure = new SocketClosed(code, reason)
      this.failure = failure
      refused(failure)
      for (const call of this.calls.values()) call.reject(failure)
      this.calls.clear()
      this.waiting?.reject(failure)
      this.waiting = null
      ended(failure)
    }
  }

  /** True once the relay accepted the session and until the connection closes. */
  get open() {
    return this.live && !this.failure
  }

  /** The next batch the relay pushed, in order. */
  next(signal: AbortSignal): Promise<PollBatch> {
    const queued = this.batches.shift()
    if (queued) return Promise.resolve(queued)
    if (this.failure) return Promise.reject(this.failure)
    signal.throwIfAborted()
    return new Promise((resolve, reject) => {
      const abort = () => {
        this.waiting = null
        reject(signal.reason)
      }
      signal.addEventListener('abort', abort, { once: true })
      this.waiting = {
        resolve: (batch) => { signal.removeEventListener('abort', abort); resolve(batch) },
        reject: (e) => { signal.removeEventListener('abort', abort); reject(e) },
      }
    })
  }

  /** Sends a room command; the relay answers it on this connection. */
  call(header: string[], payload: (Bytes | ArrayBuffer)[], signal?: AbortSignal) {
    if (!this.open) return Promise.reject(this.failure ?? new SocketClosed(0, 'The WebSocket is not open.'))
    signal?.throwIfAborted()
    const id = ++this.serial
    return new Promise<SocketReply>((resolve, reject) => {
      const abort = () => {
        this.calls.delete(id)
        reject(signal?.reason)
      }
      signal?.addEventListener('abort', abort, { once: true })
      this.calls.set(id, {
        resolve: (reply) => { signal?.removeEventListener('abort', abort); resolve(reply) },
        reject: (e) => { signal?.removeEventListener('abort', abort); reject(e) },
      })
      this.ws.send(frame(['call', id, ...header].join('\n'), payload))
    })
  }

  close() {
    if (this.ws.readyState <= WebSocket.OPEN) this.ws.close(1000)
  }
}
