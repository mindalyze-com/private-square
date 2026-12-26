import type { Bytes } from './types.ts'

// Room PNGs are a fixed grayscale pixel with one private ancillary chunk (psQX).
const fromBase64 = (value: string) => Uint8Array.from(atob(value), (c) => c.charCodeAt(0))
export const toBase64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes))
const prefix = fromBase64('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNoAAAAggCBd81ytg==')
const end = fromBase64('AAAAAElFTkSuQmCC')
const type = 0x70735158
const overhead = prefix.length + 12 + end.length
export const pngImageSize = (recordSize: number) => overhead + recordSize
const utf8 = new TextEncoder()
// Slicing-by-8 CRC-32. Set up the tables once, then check eight bytes per iteration.
const crcTable = new Uint32Array(8 * 256)
for (let i = 0; i < 256; i++) {
  let crc = i
  for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0)
  crcTable[i] = crc
}
for (let i = 256; i < crcTable.length; i++) {
  const previous = crcTable[i - 256]
  crcTable[i] = (previous >>> 8) ^ crcTable[previous & 255]
}

function crc32(bytes: Uint8Array, previous = 0) {
  let crc = previous ^ 0xffffffff, i = 0
  const words = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  for (; i + 8 <= bytes.length; i += 8) {
    crc ^= words.getUint32(i, true)
    crc = crcTable[7 * 256 + (crc & 255)] ^ crcTable[6 * 256 + ((crc >>> 8) & 255)] ^
      crcTable[5 * 256 + ((crc >>> 16) & 255)] ^ crcTable[4 * 256 + (crc >>> 24)] ^
      crcTable[3 * 256 + bytes[i + 4]] ^ crcTable[2 * 256 + bytes[i + 5]] ^
      crcTable[256 + bytes[i + 6]] ^ crcTable[bytes[i + 7]]
  }
  for (; i < bytes.length; i++) crc = (crc >>> 8) ^ crcTable[(crc ^ bytes[i]) & 255]
  return (crc ^ 0xffffffff) >>> 0
}

function imageParts<T extends ArrayBufferLike>(record: Uint8Array<T>, iv = new Uint8Array()): [Bytes, Uint8Array<T>, Bytes] {
  const header = new Uint8Array(prefix.length + 8 + iv.length)
  const view = new DataView(header.buffer)
  header.set(prefix)
  view.setUint32(prefix.length, iv.length + record.length)
  view.setUint32(prefix.length + 4, type)
  header.set(iv, prefix.length + 8)
  const footer = new Uint8Array(4 + end.length)
  const crc = crc32(record, crc32(header.subarray(prefix.length + 4)))
  new DataView(footer.buffer).setUint32(0, crc)
  footer.set(end, 4)
  return [header, record, footer]
}

export function pngImage(record: Uint8Array) {
  const [header, data, footer] = imageParts(record)
  const bytes = new Uint8Array(pngImageSize(data.length))
  bytes.set(header)
  bytes.set(data, header.length)
  bytes.set(footer, header.length + data.length)
  return bytes
}

export function pngRecord<T extends ArrayBufferLike>(bytes: Uint8Array<T>) {
  const size = bytes.length - overhead
  const at = prefix.length
  const crcAt = at + 8 + size
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (size < 28 || !prefix.every((b, i) => b === bytes[i]) ||
      !end.every((b, i) => b === bytes[crcAt + 4 + i]) ||
      view.getUint32(at) !== size || view.getUint32(at + 4) !== type ||
      view.getUint32(crcAt) !== crc32(bytes.subarray(at + 4, crcAt)))
    throw Error('Invalid room PNG.')
  return bytes.subarray(at + 8, crcAt)
}

export async function channelKey(privateKey: CryptoKey, serverKey: string) {
  const peer = await crypto.subtle.importKey('spki', fromBase64(serverKey),
    { name: 'ECDH', namedCurve: 'P-256' }, false, [])
  const secret = await crypto.subtle.deriveBits({ name: 'ECDH', public: peer }, privateKey, 256)
  const material = await crypto.subtle.importKey('raw', secret, 'HKDF', false, ['deriveKey'])
  return crypto.subtle.deriveKey({
    name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(), info: utf8.encode('private-square/png/v1'),
  }, material, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
}

// Bind each body and response to its request. Each encryption gets a fresh nonce, including retries.
function params(iv: Bytes, kind: number, requestNonce: Iterable<number>): AesGcmParams {
  return { name: 'AES-GCM', iv, additionalData: Uint8Array.of(kind, ...requestNonce) }
}

async function encrypt(key: CryptoKey, bytes: Bytes, kind: number, requestNonce: Iterable<number>) {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const cipher = await crypto.subtle.encrypt(params(iv, kind, requestNonce), key, bytes)
  return { iv, cipher: new Uint8Array(cipher) }
}

export async function seal(key: CryptoKey, bytes: Bytes, kind: number, requestNonce: Iterable<number> = []) {
  const { iv, cipher } = await encrypt(key, bytes, kind, requestNonce)
  const record = new Uint8Array(iv.length + cipher.length)
  record.set(iv)
  record.set(cipher, iv.length)
  return record
}

export async function sealChunkImage(key: CryptoKey, bytes: Bytes, requestNonce: Bytes) {
  const { iv, cipher } = await encrypt(key, bytes, 1, requestNonce)
  // Fetch can upload the cipher buffer as a Blob part without assembling another MiB-sized array.
  return new Blob(imageParts(cipher, iv), { type: 'image/png' })
}

export function open(key: CryptoKey, record: Bytes, kind: number, requestNonce: Bytes) {
  return crypto.subtle.decrypt(params(record.subarray(0, 12), kind, requestNonce), key, record.subarray(12))
}
