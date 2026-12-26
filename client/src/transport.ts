import { channelKey, open, pngImage, pngImageSize, pngRecord, seal, sealChunkImage, toBase64 } from './png.ts'
import { RoomSocket } from './socket.ts'
import { relayFailure } from './retry.ts'
import type { Bytes, PollBatch, RoomPolicy, TransportName } from './types.ts'

type ResponseType = 'bytes' | 'json' | undefined
type RoomResponse<T, Json = PollBatch> = T extends 'bytes' ? Bytes : T extends 'json' ? Json : undefined

interface RequestOptions<T extends ResponseType> {
  headers?: Record<string, string | number>
  body?: Bytes
  chunk?: { iv: Bytes; cipher: ArrayBuffer }
  signal?: AbortSignal
  responseType?: T
  expectedSize?: number
  onProgress?: (fraction: number) => void
  /**
   * The member ID that the body was sealed for. The room session refuses to send it as
   * another member; a transport ignores it.
   */
  sealedFor?: string
}

interface Packet {
  url: string
  options: RequestInit
  nonce?: Bytes
}

export type AdmissionAction = 'create' | 'join' | 'open'

interface JoinOptions {
  id: string
  proof: string
  action?: AdmissionAction
  /** This participant's transport. Each member of a room may use a different one. */
  selected?: TransportName
  /** The browser tab's identity, which keeps its member ID and files across memberships. */
  peer?: string
  resumeTicket?: string
  theme?: string
  signal?: AbortSignal
}

interface Admission {
  transport?: TransportName
  token: string
  member: string
  cursor: number
  textCount?: number
  policy?: RoomPolicy
  lifetimeRemainingMs?: number
  messagesRemaining?: number
  resumeTicket?: string
  /** The oldest cursor the membership may read from; older relays leave it out. */
  floor?: number
  publicKey?: string
  chunkWindow?: number
  maxFileSize?: number
  textLimit?: number
  sendRetryMs?: number
  protocol?: number
  fileAudience?: boolean
  receipts?: boolean
  profiles?: boolean
  /** Present when this membership may start remote downloads. */
  remoteFetch?: boolean
  /** Present when the request created the room. */
  created?: boolean
  theme?: string
}

export type RoomRequest = RoomTransport['request']
export type JoinedRoom = Awaited<ReturnType<typeof joinTransport>>

const fetchRoom = (url: string, options: RequestInit) => fetch(url, {
  ...options, cache: 'no-store', credentials: 'same-origin', redirect: 'error',
})

async function checked(response: Response) {
  if (response.status === 401 && response.headers.get('X-Site-Access') === 'required')
    window.dispatchEvent(new Event('site-access-ended'))
  if (!response.ok)
    throw relayFailure(response.status, await response.text(), Number(response.headers.get('Retry-After')) || 0)
  return response
}

const damagedChunk = () => Object.assign(Error('Invalid encrypted chunk length.'), { code: 'damaged_chunk' })

// File chunks have a known encoded size in either transport, even without Content-Length.
async function readBytes(response: Response, expectedSize?: number, onProgress?: (fraction: number) => void) {
  if (!onProgress) return new Uint8Array(await response.arrayBuffer())
  if (!response.body || expectedSize === undefined) throw damagedChunk()
  const bytes = new Uint8Array(expectedSize)
  const reader = response.body.getReader()
  let offset = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (offset + value.length > expectedSize) {
        await reader.cancel()
        throw damagedChunk()
      }
      bytes.set(value, offset)
      offset += value.length
      onProgress(offset / expectedSize)
    }
  } finally {
    reader.releaseLock()
  }
  if (offset !== expectedSize) throw damagedChunk()
  return bytes
}

abstract class RoomTransport {
  protected readonly url: string
  protected readonly authorization: string
  private leavePacket?: Packet

  constructor(url: string, token: string) {
    this.url = url
    this.authorization = 'Bearer ' + token
  }

  protected abstract prepare(endpoint: string, method: string, options: RequestOptions<ResponseType>): Packet | Promise<Packet>
  protected abstract decode(response: Response, packet: Packet, options: RequestOptions<ResponseType>): Promise<RoomResponse<ResponseType>>

  async request<T extends ResponseType = undefined, Json = PollBatch>(endpoint: string, method = 'GET', options: RequestOptions<T> = {}) {
    const packet = await this.prepare(endpoint, method, options)
    const response = await fetchRoom(packet.url, { ...packet.options, signal: options.signal })
    return await this.decode(response, packet, options) as RoomResponse<T, Json>
  }

  async prepareLeave() {
    // Page navigation can cancel asynchronous crypto; prepare the final packet while the room is live.
    this.leavePacket = await this.prepare('session', 'DELETE', {})
  }

  leave() {
    if (!this.leavePacket) return
    const { url, options } = this.leavePacket
    fetchRoom(url, { ...options, keepalive: true }).catch(() => {})
  }
}

const fields = ['X-After', 'X-Presence', 'X-Work', 'X-Wait', 'X-File-Size']
const utf8 = new TextEncoder()
const decoder = new TextDecoder()
const chunkRoute = /^(?:files\/[^/]+\/chunks\/|remote-fetch\/[^/]+\/records\/)/

/**
 * File chunks and remote download records take HTTP requests by default even while a
 * WebSocket is open: they report progress while they stream, and a 1 MiB frame does not
 * hold up pushed events.
 */
function chunksOverSocket() {
  try {
    return localStorage.getItem('private-square/socket-chunks') === '1'
  } catch {
    return false
  }
}

class RawRoomTransport extends RoomTransport {
  /** While open, commands travel on the membership's WebSocket instead of HTTP. */
  socket: RoomSocket | null = null

  async request<T extends ResponseType = undefined, Json = PollBatch>(endpoint: string, method = 'GET', options: RequestOptions<T> = {}) {
    const socket = this.socket
    if (!socket?.open || (chunkRoute.test(endpoint) && !chunksOverSocket())) return super.request<T, Json>(endpoint, method, options)
    const { headers = {}, body, chunk, signal, responseType, expectedSize, onProgress } = options
    const header = [method, endpoint, ...fields.map((field) => String(headers[field] ?? ''))]
    const payload = chunk ? [chunk.iv, chunk.cipher] : body ? [body] : []
    const reply = await socket.call(header, payload, signal)
    if (reply.status >= 400) throw relayFailure(reply.status, decoder.decode(reply.body), reply.retryAfter)
    if (responseType === 'bytes') {
      if (expectedSize !== undefined && reply.body.byteLength !== expectedSize) throw damagedChunk()
      onProgress?.(1)
      return reply.body as RoomResponse<T, Json>
    }
    if (responseType === 'json') return JSON.parse(decoder.decode(reply.body)) as RoomResponse<T, Json>
    return undefined as RoomResponse<T, Json>
  }

  prepare(endpoint: string, method: string, { headers, body, chunk }: RequestOptions<ResponseType>) {
    const payload = chunk ? new Blob([chunk.iv, chunk.cipher]) : body
    const fields: Record<string, string> = {}
    for (const [name, value] of Object.entries(headers ?? {})) fields[name] = String(value)
    fields.Authorization = this.authorization
    fields['X-Room-Protocol'] = '2'
    if (payload) fields['Content-Type'] = 'application/octet-stream'
    return { url: this.url + endpoint, options: { method, headers: fields, body: payload } }
  }

  async decode(response: Response, _packet: Packet, { responseType, expectedSize, onProgress }: RequestOptions<ResponseType>) {
    await checked(response)
    if (responseType === 'bytes') return readBytes(response, expectedSize, onProgress)
    if (responseType === 'json') return await response.json() as PollBatch
  }
}

class PngRoomTransport extends RoomTransport {
  private readonly key: CryptoKey

  constructor(token: string, key: CryptoKey) {
    super('/api/room.png', token)
    this.key = key
  }

  async prepare(endpoint: string, method: string, { headers = {}, body, chunk }: RequestOptions<ResponseType>) {
    const descriptor = [method, endpoint, ...fields.map((field) => headers[field] ?? '')].join('\n')
    const command = await seal(this.key, utf8.encode(descriptor), 0)
    const nonce = command.subarray(0, 12)
    const options: RequestInit & { headers: Record<string, string> } = {
      method: method === 'GET' ? 'GET' : 'POST',
      headers: { Authorization: this.authorization, Accept: 'image/png', 'X-Room-Request': toBase64(command), 'X-Room-Protocol': '2' },
    }
    if (options.method === 'POST') {
      let bytes = body ?? new Uint8Array()
      if (chunk) {
        bytes = new Uint8Array(chunk.iv.byteLength + chunk.cipher.byteLength)
        bytes.set(chunk.iv)
        bytes.set(new Uint8Array(chunk.cipher), chunk.iv.byteLength)
      }
      options.headers['Content-Type'] = 'image/png'
      options.body = chunk ? await sealChunkImage(this.key, bytes, nonce) : pngImage(await seal(this.key, bytes, 1, nonce))
    }
    return { url: this.url, options, nonce }
  }

  async decode(response: Response, { nonce }: Packet, { responseType, expectedSize, onProgress }: RequestOptions<ResponseType>) {
    if (response.headers.get('Content-Type') !== 'image/png') {
      await checked(response) // Site gate, expired session, or upstream HTTP error.
      throw Error('Expected a room PNG.')
    }
    // The channel wraps the file chunk in its own 12-byte nonce and 16-byte authentication tag.
    const bytes = response.ok && onProgress && expectedSize !== undefined
      ? await readBytes(response, pngImageSize(expectedSize + 28), onProgress)
      : new Uint8Array(await response.arrayBuffer())
    if (!nonce) throw Error('Missing PNG request nonce.')
    const record = pngRecord(bytes)
    const plain = await open(this.key, record, 2, nonce)
    if (!response.ok) {
      // The decrypted failure keeps the wait that the relay asked for.
      const wait = response.headers.get('Retry-After')
      await checked(new Response(plain, { status: response.status, headers: wait ? { 'Retry-After': wait } : {} }))
    }
    if (responseType === 'bytes') return new Uint8Array(plain)
    if (responseType === 'json') return JSON.parse(decoder.decode(plain)) as PollBatch
  }
}

export async function joinTransport({ id, proof, action = 'open', selected, peer, resumeTicket, theme, signal }: JoinOptions) {
  const base = '/api/rooms/' + id + '/'
  const headers: Record<string, string> = { Authorization: 'Room ' + proof, 'X-Room-Protocol': '2' }
  headers['X-Room-Capabilities'] = 'file-audience,receipts,profiles,text-replay'
  if (resumeTicket) headers['X-Room-Resume'] = resumeTicket
  if (selected) headers['X-Room-Transport'] = selected
  if (peer) headers['X-Room-Peer'] = peer
  if (theme && action !== 'join') headers['X-Room-Theme'] = theme
  let pair: CryptoKeyPair | undefined
  if (selected === 'png' || !selected) {
    pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits'])
    headers['X-Room-Public-Key'] = toBase64(new Uint8Array(await crypto.subtle.exportKey('spki', pair.publicKey)))
  }
  const response = await checked(await fetchRoom(base + action, { method: 'POST', signal, headers }))
  const joined = await response.json() as Admission
  if (joined.protocol !== 2) throw relayFailure(426, 'Reload to use this version of Private Square.')
  const expiresAt = joined.lifetimeRemainingMs === undefined ? undefined : performance.now() + joined.lifetimeRemainingMs
  const name = joined.transport ?? 'raw' // Raw memberships from relays predating transport selection.
  if ((selected && name !== selected) || (name !== 'raw' && name !== 'png'))
    throw Error('The relay returned an unexpected room transport.')
  let transport: RoomTransport
  let raw: RawRoomTransport | null = null
  if (name === 'png') {
    if (!pair || !joined.publicKey) throw Error('The relay did not provide a PNG transport key.')
    transport = new PngRoomTransport(joined.token, await channelKey(pair.privateKey, joined.publicKey))
  } else {
    transport = raw = new RawRoomTransport(base, joined.token)
  }
  await transport.prepareLeave()
  const limit = (value: unknown) =>
    typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined
  return {
    member: joined.member, cursor: joined.cursor, name, transport,
    textCount: joined.textCount, resumeTicket: joined.resumeTicket,
    policy: joined.policy, expiresAt, messagesRemaining: joined.messagesRemaining,
    floor: typeof joined.floor === 'number' ? joined.floor : joined.cursor,
    chunkWindow: limit(joined.chunkWindow) ?? 2,
    maxFileSize: limit(joined.maxFileSize),
    textLimit: limit(joined.textLimit) ?? 64 * 1024,
    sendRetryMs: limit(joined.sendRetryMs) ?? 0,
    fileAudience: joined.fileAudience === true,
    receipts: joined.receipts === true,
    profiles: joined.profiles === true,
    remoteFetch: joined.remoteFetch === true,
    created: joined.created === true,
    theme: typeof joined.theme === 'string' ? joined.theme : undefined,
    /**
     * Opens the WebSocket channel of a Raw membership. Once the relay pushed its first
     * batch, room commands use it as well.
     */
    connectSocket: raw && ((after: number, presence: number, work: number) => {
      const url = new URL(base + 'socket', location.href)
      url.protocol = url.protocol === 'http:' ? 'ws:' : 'wss:'
      const socket = new RoomSocket(url.href, [joined.token, String(after), String(presence), String(work)])
      void socket.ready.then(() => { if (raw) raw.socket = socket }, () => {})
      void socket.closed.then(() => { if (raw?.socket === socket) raw.socket = null })
      return socket
    }),
  }
}
