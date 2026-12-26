interface RetryOptions {
  /** Total time for all attempts; Infinity retries until the operation succeeds or fails for good. */
  budget?: number
  attempts?: number
  attemptTimeout?: number
  /** The longest pause between attempts. */
  cap?: number
  retryable?: (error: unknown) => boolean
  onRetry?: (error: unknown) => void
}

export function pause(ms: number, signal: AbortSignal) {
  signal.throwIfAborted()
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort)
      resolve()
    }, ms)
    function abort() {
      clearTimeout(timer)
      reject(signal.reason)
    }
    signal.addEventListener('abort', abort, { once: true })
  })
}

export function statusOf(error: unknown) {
  return error && typeof error === 'object' && 'status' in error && typeof error.status === 'number' ? error.status : 0
}

const relayMessages = new Map([
  ['room_not_open', 'This room is not open.'],
  ['secret_mismatch', 'This room is open, but the secret does not match.'],
  ['session_ended', 'Session ended. Join the room again.'],
  ['room_full', 'The room is full.'],
  ['sender_away', 'Waiting for the sender to reconnect.'],
  ['checksum_not_ready', 'Checksum is not ready.'],
  ['transfer_busy', 'Transfer slots are busy.'],
  ['file_too_large', 'The file is larger than this relay allows.'],
  ['site_sign_in_required', 'Sign in to private-square.'],
  ['upgrade_required', 'Reload to use this version of Private Square.'],
])

export const expiredRoomMessage = 'This room has expired.'

export function codeOf(error: unknown) {
  if (error && typeof error === 'object' && 'code' in error && typeof error.code === 'string') return error.code
  return statusOf(error) === 410 && error instanceof Error && error.message === expiredRoomMessage ? 'room_expired' : ''
}

export function relayFailure(status: number, body: string, retryAfter = 0) {
  let code: string | undefined
  let message = body.slice(0, 180)
  if (body.length <= 1024 && body.startsWith('{')) {
    try {
      const value = JSON.parse(body)
      if (typeof value.code === 'string' && typeof value.message === 'string') {
        code = value.code
        message = relayMessages.get(value.code) ?? value.message.slice(0, 180)
      }
    } catch {
      // Older relays and proxies send plain text.
    }
  }
  return Object.assign(Error(message || 'The relay could not complete the request.'), { code, status, retryAfter })
}

export function messageOf(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

export function transient(error: unknown) {
  const status = statusOf(error)
  if (['room_expired', 'creator_hourly_limit'].includes(codeOf(error)))
    return false
  return error instanceof TypeError || (error instanceof Error && error.name === 'TimeoutError') ||
    status === 408 || status === 429 || status >= 500
}

/** Seconds the relay asked a client to wait before retrying, from Retry-After. */
export function retryAfterOf(error: unknown) {
  return error && typeof error === 'object' && 'retryAfter' in error && typeof error.retryAfter === 'number'
    ? error.retryAfter : 0
}

/**
 * Exponential backoff with full jitter: a random pause up to a doubling ceiling, so many
 * clients that failed together do not retry together. Retry-After raises the pause.
 */
export function backoff(attempt: number, error: unknown, cap = 10000) {
  const ceiling = Math.min(cap, 250 * 2 ** Math.min(attempt, 16))
  return Math.max(Math.random() * ceiling, 1000 * retryAfterOf(error))
}

// Include the request and body read in the deadline, as well as the time between attempts.
export async function retry<T>(operation: (signal: AbortSignal) => Promise<T>, signal: AbortSignal,
  { budget = 90000, attempts = Infinity, attemptTimeout = 35000, cap = 5000, retryable = transient, onRetry }: RetryOptions = {}) {
  const deadline = performance.now() + budget
  for (let attempt = 1; ; attempt++) {
    signal.throwIfAborted()
    const remaining = Math.ceil(deadline - performance.now())
    if (remaining <= 0) throw Error('Timed out waiting for the relay.')
    const timeout = AbortSignal.timeout(Math.min(remaining, attemptTimeout))
    try {
      return await operation(AbortSignal.any([signal, timeout]))
    } catch (e) {
      signal.throwIfAborted()
      const delay = backoff(attempt, e, cap)
      if (!retryable(e) || attempt >= attempts || deadline - performance.now() <= delay) throw e
      onRetry?.(e)
      await pause(delay, signal)
    }
  }
}
