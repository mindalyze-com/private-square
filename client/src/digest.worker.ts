/// <reference lib="webworker" />
// Computes a shared file's SHA-256 while its transfer is already running.
import { createSHA256 } from 'hash-wasm'
import bs58 from 'bs58'

declare const self: DedicatedWorkerGlobalScope

export interface DigestRequest {
  file: File
}

export type DigestReply = { progress: number } | { sha256: string } | { error: string }

const STEP = 4 * 1024 * 1024

self.onmessage = async ({ data }: MessageEvent<DigestRequest>) => {
  try {
    const { file } = data
    const hash = await createSHA256()
    let reported = -1
    for (let offset = 0; offset < file.size; offset += STEP) {
      hash.update(new Uint8Array(await file.slice(offset, offset + STEP).arrayBuffer()))
      const progress = Math.floor((100 * Math.min(offset + STEP, file.size)) / file.size)
      if (progress !== reported) self.postMessage({ progress } satisfies DigestReply)
      reported = progress
    }
    self.postMessage({ sha256: bs58.encode(hash.digest('binary')) } satisfies DigestReply)
  } catch {
    self.postMessage({ error: 'Could not read the file to compute its checksum.' } satisfies DigestReply)
  }
}
