export { SEAL_OVERHEAD as CHUNK_OVERHEAD } from './encryption.ts'

export const CHUNK = 1024 * 1024
export const partCount = (size: number) => Math.max(1, Math.ceil(size / CHUNK))
export const partLength = (size: number, i: number) => Math.min(CHUNK, size - i * CHUNK)

// The chunk index is authenticated, so the relay cannot reorder chunks.
export function chunkPosition(index: number) {
  const position = new Uint8Array(4)
  new DataView(position.buffer).setUint32(0, index)
  return position
}

export const AUTHENTICATION_FAILED = 'Chunk authentication failed. Download discarded.'
