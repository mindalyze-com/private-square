import bs58 from 'bs58'
import { INNER_OVERHEAD, NONCE, roomWasm } from './room-wasm.ts'
import type { Bytes } from './types.ts'

const IV = 12
const EMPTY = new Uint8Array()
export const SEAL_OVERHEAD = INNER_OVERHEAD + IV + 16

export interface LayerKeys {
  inner: Bytes
  outer: CryptoKey
}

export async function expandRoomKeys(root: Bytes, salt: Bytes) {
  const wasm = await roomWasm()
  if (root.length !== 32) throw Error('Invalid room key.')
  const prefix = 'private-square/v2/' + bs58.encode(salt) + '/'
  let active = true
  function currentRoot() {
    if (!active) throw Error('Room access ended.')
    return root
  }
  function destroy() {
    active = false
    root.fill(0)
  }
  const wrap = (key: Bytes) => wasm.seal(key, currentRoot(), randomNonce())
  const derive = (label: string) => wasm.derive(currentRoot(), prefix + label)
  const proof = bs58.encode(derive('join'))
  const transferScope = bs58.encode(derive('local-transfers'))

  async function layers(label: string): Promise<LayerKeys> {
    const raw = derive('outer/' + label)
    try {
      const outer = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt'])
      return { inner: derive('inner/' + label), outer }
    } finally {
      raw.fill(0)
    }
  }
  return { proof, transferScope, layers, wrap, destroy }
}

const randomNonce = () => crypto.getRandomValues(new Uint8Array(NONCE))

export async function openInner(key: Bytes, bytes: Bytes, aad?: Bytes) {
  return (await roomWasm()).open(key, bytes, aad)
}

async function sealOuter(key: CryptoKey, inner: Bytes, iv: Bytes, aad?: Bytes) {
  const cipher = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad ?? EMPTY }, key, inner)
  return { iv, cipher }
}

export async function seal(keys: LayerKeys, plain: Bytes, aad?: Bytes) {
  const wasm = await roomWasm()
  const inner = wasm.seal(keys.inner, plain, randomNonce(), aad)
  return sealOuter(keys.outer, inner, crypto.getRandomValues(new Uint8Array(IV)), aad)
}

export function pack({ iv, cipher }: { iv: Bytes; cipher: ArrayBuffer }) {
  const bytes = new Uint8Array(IV + cipher.byteLength)
  bytes.set(iv)
  bytes.set(new Uint8Array(cipher), IV)
  return bytes
}

export async function open(keys: LayerKeys, bytes: Bytes, aad?: Bytes) {
  const inner = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: bytes.subarray(0, IV), additionalData: aad ?? EMPTY }, keys.outer, bytes.subarray(IV),
  )
  return openInner(keys.inner, new Uint8Array(inner), aad)
}

/** Only the public test vector uses fixed nonces. */
export async function checkEncryption(): Promise<boolean> {
  const root = Uint8Array.from({ length: 32 }, (_, i) => i)
  const keys = await expandRoomKeys(root, new Uint8Array(16))
  if (keys.proof !== '8jeig3yB12nxp5r4d8g5diyvybhpfno4vkmAMkhgF1Lc') return false

  const pair = await keys.layers('event/member/message/text')
  const text = '{"text":"test"}'
  const inner = (await roomWasm()).seal(pair.inner, new TextEncoder().encode(text), new Uint8Array(NONCE).fill(7))
  const body = pack(await sealOuter(pair.outer, inner, new Uint8Array(IV).fill(7)))
  if (btoa(String.fromCharCode(...body)) !==
    'BwcHBwcHBwcHBwcHnx3/BtYm8bbioEz8aMZzrDLLsJjR/nwV/S45y4U74wh6GwW1iKME5zAK+JAJ3pwQtmt3EfhctMKhAPWq/lRFmnlr7V96nZU=') return false
  if (new TextDecoder().decode(await open(pair, body)) !== text) return false

  // Each layer must reject a damaged tag.
  inner[inner.length - 1] ^= 1
  body[body.length - 1] ^= 1
  const [a, b] = await Promise.allSettled([openInner(pair.inner, inner), open(pair, body)])
  return a.status === 'rejected' && b.status === 'rejected' &&
    b.reason instanceof DOMException && b.reason.name === 'OperationError'
}
