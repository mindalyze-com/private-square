import { ref } from 'vue'
import { findTheme, themes, type Theme } from './registry.ts'

// The choice is kept on this device only. The background is kept too, so the next visit can
// paint it before the theme's styles arrive.
const KEY = 'ps-theme'
const BG = 'ps-theme-bg'
const root = document.documentElement

function stored(key: string): string | null {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}
function store(key: string, value: string) {
  try {
    localStorage.setItem(key, value)
  } catch {
    // Private browsing can refuse storage. The theme still applies until the page closes.
  }
}
/** The operator's default for people who have not picked a theme (PS_DEFAULT_THEME at build time). */
function siteDefault(): string {
  return document.querySelector<HTMLMetaElement>('meta[name="ps-default-theme"]')?.content ?? ''
}

/** The ID of the theme on screen. */
export const currentTheme = ref(findTheme(null).id)
let preferredTheme = stored(KEY)
let picking: Promise<void> | undefined
let roomDefault: string | undefined

const stylesheets = new Map<string, { failures: number; ready?: Promise<void> }>()

function loadStylesheet(url: string): Promise<void> {
  const state = stylesheets.get(url) ?? { failures: 0 }
  if (state.ready) return state.ready
  stylesheets.set(url, state)

  const link = document.createElement('link')
  // Preload without blocking the page or another theme.
  link.rel = 'preload'
  link.as = 'style'
  const href = new URL(url, document.baseURI)
  // Browsers can reuse a failed preload for the rest of the page.
  if (state.failures) href.searchParams.set('retry', String(state.failures))
  link.href = href.href
  state.ready = new Promise<void>((resolve, reject) => {
    link.onload = () => {
      if (link.rel === 'preload') link.rel = 'stylesheet'
      else resolve()
    }
    link.onerror = () => {
      state.ready = undefined
      state.failures++
      link.remove()
      reject(new Error('Theme stylesheet could not be loaded'))
    }
  })
  document.head.append(link)
  return state.ready
}

let latest = 0
/** Loads a theme's styles and fonts, then shows it. If it cannot load, the current theme stays. */
async function applyTheme(theme: Theme, remember: boolean): Promise<void> {
  const request = ++latest
  try {
    const asset = await theme.load?.()
    if (request !== latest) return
    if (asset) await loadStylesheet(asset.default)
  } catch {
    return
  }
  if (request !== latest) return
  root.dataset.theme = theme.id
  root.style.removeProperty('background-color')
  document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')?.setAttribute('content', theme.themeColor)
  currentTheme.value = theme.id
  if (remember) {
    preferredTheme = theme.id
    store(KEY, theme.id)
    store(BG, theme.swatch[0])
  }
}

/** Shows a theme now and keeps it for the next visit. */
export function chooseTheme(id: string): Promise<void> {
  const choice = applyTheme(findTheme(id), true).finally(() => {
    if (picking === choice) picking = undefined
  })
  return picking = choice
}

/** Uses a room's theme as a temporary default. An explicit choice takes priority. */
export async function showRoomTheme(id?: string): Promise<void> {
  roomDefault = id
  while (picking) await picking
  if (preferredTheme || roomDefault !== id) return
  const theme = themes.find((theme) => theme.id === id) ?? findTheme(siteDefault())
  await applyTheme(theme, false)
}

/**
 * Runs before the app mounts. It paints the kept background at once, then waits for the theme,
 * but not for more than a moment: a slow theme still applies when it arrives.
 */
export async function startTheme(): Promise<void> {
  const theme = findTheme(preferredTheme ?? siteDefault())
  const bg = stored(BG)
  root.dataset.theme = currentTheme.value
  if (bg === theme.swatch[0] && theme.id !== currentTheme.value) root.style.backgroundColor = bg
  await Promise.race([applyTheme(theme, false), new Promise<void>((done) => setTimeout(done, 2500))])
  root.style.removeProperty('background-color')
}
