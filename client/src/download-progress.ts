import type { DownloadProgress } from './types.ts'

// Sample both parallel reads together so chunk boundaries do not make the speed flicker.
export function measureDownload(progress: DownloadProgress, total: number, initial = 0) {
  let bytes = initial, sampledBytes = initial
  progress.received = initial
  let sampledAt = performance.now(), lastActivity = sampledAt
  const timer = setInterval(() => {
    const now = performance.now()
    const elapsed = (now - sampledAt) / 1000
    if (elapsed <= 0) return
    const rate = (bytes - sampledBytes) / elapsed
    progress.received = bytes
    if (bytes === total && total > 0) {
      progress.phase = 'finishing'
    } else if (now - lastActivity >= 2500) {
      progress.phase = 'waiting'
      progress.speed = 0
    } else {
      progress.phase = 'receiving'
      // A three-second moving average keeps the estimate responsive to a change of pace.
      const weight = 1 - Math.exp(-elapsed / 3)
      progress.speed = progress.speed ? progress.speed + weight * (rate - progress.speed) : rate
    }
    sampledBytes = bytes
    sampledAt = now
  }, 750)

  return {
    trackChunk(size: number) {
      let furthest = 0
      return (fraction: number) => {
        lastActivity = performance.now()
        // A retry starts at zero. Count each position only once across all attempts.
        const received = Math.floor(size * fraction)
        if (received > furthest) {
          bytes += received - furthest
          furthest = received
          // Show the first data at once rather than at the next sample.
          if (progress.received === initial) {
            progress.received = bytes
            progress.phase = 'receiving'
          }
        }
      }
    },
    stop() { clearInterval(timer) },
  }
}

const amount = new Intl.NumberFormat([], { maximumFractionDigits: 1 })
const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB']
export function fileSize(bytes: number) {
  let unit = 0
  while (bytes >= 1024 && unit < units.length - 1) {
    bytes /= 1024
    unit++
  }
  return amount.format(bytes) + ' ' + units[unit]
}

export function timeLeft(seconds: number) {
  if (seconds < 60) return 'About ' + Math.ceil(seconds) + ' sec left'
  if (seconds < 3600) return 'About ' + Math.round(seconds / 60) + ' min left'
  return 'About ' + amount.format(seconds / 3600) + ' hr left'
}
