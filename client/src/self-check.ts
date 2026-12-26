import { ref } from 'vue'
import { checkEncryption } from './encryption.ts'

export const warnings = ref<string[]>([])
const reported = new Set<string>()

function warn(message: string) {
  if (reported.has(message)) return
  reported.add(message)
  warnings.value.push(message)
}

const changed = 'The app code differs from the build. A proxy or browser extension may have changed it.'
const unexpected = 'This page contains an unexpected script. A proxy or browser extension may have added it.'
const unchecked = 'The browser could not check the app code.'

async function checkScript(url: string, expected: string) {
  // Prefer the cached copy of the immutable asset. Never fetch an injected script.
  const response = await fetch(url, {
    cache: 'force-cache', mode: 'same-origin', redirect: 'error', signal: AbortSignal.timeout(15000),
  })
  if (!response.ok) return warn(unchecked)
  const hash = await crypto.subtle.digest('SHA-256', await response.arrayBuffer())
  if (btoa(String.fromCharCode(...new Uint8Array(hash))) !== expected) warn(changed)
}

function watchScripts() {
  const hashes = new Map<string, string>()
  for (const tag of document.querySelectorAll<HTMLMetaElement>('meta[name="ps-script"]')) {
    const path = tag.dataset.src
    if (path?.startsWith('/assets/')) hashes.set(location.origin + path, tag.content)
  }

  if (document.scripts.length !== 1 || document.scripts[0].src !== import.meta.url) warn(unexpected)
  if (!hashes.has(import.meta.url)) return warn(unchecked)
  const checked = new Set<string>()
  function check(url: string) {
    if (checked.has(url)) return
    checked.add(url)
    const hash = hashes.get(url)
    if (!hash) return warn(unchecked)
    void checkScript(url, hash).catch(() => warn(unchecked))
  }
  check(import.meta.url)

  // Include lazy modules and workers as they load, without downloading unused code.
  const observer = new PerformanceObserver(list => {
    for (const entry of list.getEntries() as PerformanceResourceTiming[]) {
      if (hashes.has(entry.name)) check(entry.name)
      else if (entry.initiatorType === 'script') warn(unexpected)
    }
  })
  observer.observe({ type: 'resource', buffered: true })
}

/** Local, advisory checks. Neither sign-in nor room traffic waits for them. */
export function startSelfChecks() {
  if (!crypto.subtle) return warn('Browser encryption is unavailable. Open this site over HTTPS.')
  checkEncryption().then(ok => {
    if (!ok) warn('The encryption self-test failed.')
  }).catch(() => warn('The browser could not complete the encryption self-test.'))
  if (import.meta.env.PROD) {
    try {
      watchScripts()
    } catch {
      warn(unchecked)
    }
  }
}
