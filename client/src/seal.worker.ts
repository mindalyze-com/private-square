/// <reference lib="webworker" />
// Reads and encrypts file chunks for upload, off the page's main thread.
import { seal, type LayerKeys } from './encryption.ts'
import { chunkPosition } from './chunk.ts'
import type { Bytes } from './types.ts'

declare const self: DedicatedWorkerGlobalScope

export interface SealRequest {
  call: number
  key: LayerKeys
  /** The chunk's plaintext, as a slice of the shared file. */
  part: Blob
  index: number
}

export type SealReply = { call: number; iv: Bytes; cipher: ArrayBuffer } | { call: number; error: string }

self.onmessage = async ({ data }: MessageEvent<SealRequest>) => {
  const { call, key, part, index } = data
  try {
    const plain = new Uint8Array(await part.arrayBuffer())
    const { iv, cipher } = await seal(key, plain, chunkPosition(index))
    self.postMessage({ call, iv, cipher } satisfies SealReply, [iv.buffer, cipher])
  } catch (e) {
    const error = e instanceof Error && e.message ? e.message : 'Could not encrypt the chunk.'
    self.postMessage({ call, error } satisfies SealReply)
  } finally {
    // This copy of the key came with the request.
    key.inner.fill(0)
  }
}
