/// <reference lib="webworker" />
import { argon2id } from 'hash-wasm'
import type { DeriveReply, DeriveRequest } from './crypto.ts'

declare const self: DedicatedWorkerGlobalScope

self.onmessage = async ({ data }: MessageEvent<DeriveRequest>) => {
  try {
    const hash = await argon2id({
      // A v1 root previously imported into Web Crypto cannot derive v2 keys.
      password: 'private-square/v2/room-secret\n' + data.secret.normalize('NFC'),
      salt: data.salt,
      iterations: 3,
      parallelism: 4,
      memorySize: 65536,
      hashLength: 32,
      outputType: 'binary',
    })
    const key = new Uint8Array(hash)
    self.postMessage({ key } satisfies DeriveReply, [key.buffer])
  } catch {
    self.postMessage({ error: 'Could not derive the key on this device.' } satisfies DeriveReply)
  }
}
