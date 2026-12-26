import { reactive } from 'vue'
import { randomId } from './crypto.ts'
import { codeOf, messageOf } from './retry.ts'

export interface FilePart {
  id: string
  file: File
  handle?: FileSystemFileHandle
}

interface Bundle {
  id: string
  files: FilePart[]
  names: string[]
  caption: string
  captionId: string
  member: string
  accepted: number
  phase: 'sending' | 'failed' | 'expired'
  error: string
  until: number
}

const MAX_BUNDLES = 8
const EXPIRED = 'This send can no longer be retried. Discard it to clear the unsent parts.'

interface Options {
  signal: AbortSignal
  member: () => string
  retryWindow: () => number
  sendFile: (part: FilePart, signal: AbortSignal) => Promise<void>
  sendCaption: (text: string, id: string, owner: string, signal: AbortSignal) => Promise<void>
  forgetCaption: (id: string) => void
  releaseUnconfirmed: (files: FilePart[]) => void
}

export function roomOutbox({
  signal, member, retryWindow, sendFile, sendCaption, forgetCaption, releaseUnconfirmed,
}: Options) {
  const bundles = reactive<Bundle[]>([])
  const timers = new Map<string, ReturnType<typeof setTimeout>>()
  let tail: Promise<unknown> = Promise.resolve()

  function enqueue<T>(send: () => Promise<T>) {
    const next = tail.catch(() => {}).then(() => {
      signal.throwIfAborted()
      return send()
    })
    tail = next
    return next
  }

  function clearTimer(id: string) {
    clearTimeout(timers.get(id))
    timers.delete(id)
  }

  function expire(bundle: Bundle, error = EXPIRED) {
    clearTimer(bundle.id)
    releaseUnconfirmed(bundle.files.slice(bundle.accepted))
    bundle.files = []
    forgetCaption(bundle.captionId)
    bundle.phase = 'expired'
    bundle.error = error
  }

  function remove(id: string) {
    clearTimer(id)
    const index = bundles.findIndex((bundle) => bundle.id === id)
    if (index >= 0) {
      forgetCaption(bundles[index].captionId)
      bundles.splice(index, 1)
    }
  }

  function run(bundle: Bundle) {
    clearTimer(bundle.id)
    bundle.phase = 'sending'
    bundle.error = ''
    void enqueue(async () => {
      if (!bundle.until) bundle.until = Date.now() + (retryWindow() || 30000)
      if (member() !== bundle.member || bundle.until <= Date.now()) return expire(bundle)
      const attempt = AbortSignal.any([signal, AbortSignal.timeout(Math.max(1, bundle.until - Date.now()))])
      try {
        while (bundle.accepted < bundle.files.length) {
          if (member() !== bundle.member) return expire(bundle)
          await sendFile(bundle.files[bundle.accepted], attempt)
          bundle.accepted++
        }
        if (bundle.caption.trim()) await sendCaption(bundle.caption, bundle.captionId, bundle.member, attempt)
        remove(bundle.id)
      } catch (error) {
        if (signal.aborted) return
        if (codeOf(error) === 'message_quota_reached') return expire(bundle, messageOf(error))
        if (!retryWindow() || bundle.until <= Date.now() || member() !== bundle.member) return expire(bundle)
        bundle.phase = 'failed'
        bundle.error = messageOf(error)
        timers.set(bundle.id, setTimeout(() => expire(bundle), bundle.until - Date.now()))
      }
    }).catch(() => {})
  }

  function submit(files: { file: File; handle?: FileSystemFileHandle }[], caption: string) {
    if (bundles.length >= MAX_BUNDLES) throw Error('Retry or discard a previous attachment send first.')
    bundles.push({
      id: randomId(), files: files.map((part) => ({ ...part, id: randomId() })),
      names: files.map(({ file }) => file.name), caption, captionId: randomId(), member: member(),
      accepted: 0, phase: 'sending', error: '', until: 0,
    })
    run(bundles[bundles.length - 1])
  }

  function retry(id: string) {
    const bundle = bundles.find((item) => item.id === id && item.phase === 'failed')
    if (bundle) run(bundle)
  }

  function discard(id: string) {
    const bundle = bundles.find((item) => item.id === id && item.phase !== 'sending')
    if (!bundle) return
    releaseUnconfirmed(bundle.files.slice(bundle.accepted))
    remove(id)
  }

  signal.addEventListener('abort', () => {
    for (const id of timers.keys()) clearTimer(id)
    bundles.length = 0
  }, { once: true })

  return { bundles, enqueue, submit, retry, discard }
}
