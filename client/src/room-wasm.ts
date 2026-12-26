import { binary } from '../generated/room-crypto.ts'
import type { Bytes } from './types.ts'

// Layout of Workspace in crypto/src/lib.rs.
const KEY = 32
const POSITION = 4
const NONCE_AT = KEY + POSITION
export const NONCE = 24
const DATA = NONCE_AT + NONCE
const TAG = 16
const MAX = 1024 * 1024
export const INNER_OVERHEAD = NONCE + TAG

interface RoomModule extends WebAssembly.Exports {
  memory: WebAssembly.Memory
  workspace(): number
  derive(length: number): number
  seal(length: number, aadLength: number): number
  open(length: number, aadLength: number): number
}

async function load() {
  const bytes = Uint8Array.from(atob(binary), c => c.charCodeAt(0))
  const { instance } = await WebAssembly.instantiate(bytes)
  const wasm = instance.exports as RoomModule
  const start = wasm.workspace()

  // One instance per page or worker. Never yield while its workspace is in use.
  function run(key: Bytes, length: number, operation: (work: Bytes) => Bytes) {
    if (key.length !== KEY || length < 0 || length > MAX) throw Error('Invalid key or payload size.')
    const work = new Uint8Array(wasm.memory.buffer, start, DATA + length + TAG)
    try {
      work.set(key)
      return operation(work)
    } finally {
      work.fill(0)
    }
  }

  function derive(root: Bytes, label: string) {
    const context = new TextEncoder().encode(label)
    return run(root, context.length, work => {
      work.set(context, DATA)
      if (!wasm.derive(context.length)) throw Error('Could not derive the room key.')
      return work.slice(0, KEY)
    })
  }

  function position(work: Bytes, aad?: Bytes) {
    if (!aad) return 0
    if (aad.length !== POSITION) throw Error('Invalid chunk position.')
    work.set(aad, KEY)
    return POSITION
  }

  function seal(key: Bytes, plain: Bytes, nonce: Bytes, aad?: Bytes) {
    if (nonce.length !== NONCE) throw Error('Invalid nonce.')
    return run(key, plain.length, work => {
      work.set(nonce, NONCE_AT)
      work.set(plain, DATA)
      if (!wasm.seal(plain.length, position(work, aad))) throw Error('Encryption failed.')
      return work.slice(NONCE_AT)
    })
  }

  function open(key: Bytes, sealed: Bytes, aad?: Bytes) {
    const length = sealed.length - INNER_OVERHEAD
    return run(key, length, work => {
      work.set(sealed, NONCE_AT)
      if (!wasm.open(length, position(work, aad))) throw Error('Authentication failed.')
      return work.slice(DATA, DATA + length)
    })
  }
  return { derive, seal, open }
}

let loaded: ReturnType<typeof load> | undefined
export const roomWasm = () => loaded ??= load()
