import {
  type ChatTextSize,
  type Event,
  isChatTextSize,
  THEME_PREFERENCES,
  type ThemePreference,
} from '../shared/bridge.ts'

const THEME_STORAGE_KEY = 'vela:theme'
const CHAT_SIZE_STORAGE_KEY = 'vela:chatTextSize'

let themeSwitchToken = 0

function isThemePreference(value: unknown): value is ThemePreference {
  return (
    typeof value === 'string' &&
    (THEME_PREFERENCES as readonly string[]).includes(value)
  )
}

/**
 * Suppresses CSS transitions across two animation frames so theme color switches
 * paint atomically without lagging chrome or inputs.
 */
function suppressThemeTransitionsOnce(
  root: HTMLElement | undefined = typeof document !== 'undefined'
    ? document.documentElement
    : undefined,
): void {
  if (!root) return
  themeSwitchToken += 1
  const token = themeSwitchToken
  root.classList.add('theme-switching')
  const finish = () => {
    if (token === themeSwitchToken) root.classList.remove('theme-switching')
  }
  if (typeof requestAnimationFrame !== 'function') {
    finish()
    return
  }
  requestAnimationFrame(() => {
    if (token !== themeSwitchToken) return
    requestAnimationFrame(finish)
  })
}

/** Wraps a synchronous theme DOM update inside a two-frame atomic transition freeze. */
export function withAtomicThemeSwitch(
  apply: () => void,
  root: HTMLElement | undefined = typeof document !== 'undefined'
    ? document.documentElement
    : undefined,
): void {
  if (!root) {
    apply()
    return
  }
  themeSwitchToken += 1
  const token = themeSwitchToken
  root.classList.add('theme-switching')
  try {
    apply()
  } finally {
    const finish = () => {
      if (token === themeSwitchToken) root.classList.remove('theme-switching')
    }
    if (typeof requestAnimationFrame !== 'function') {
      finish()
    } else {
      requestAnimationFrame(() => {
        if (token !== themeSwitchToken) return
        requestAnimationFrame(finish)
      })
    }
  }
}

/** Applies the chosen theme (`system` removes `data-theme` so media queries apply) and mirrors it to localStorage. */
export function applyTheme(
  theme: ThemePreference,
  persist = true,
  animateAtomically = persist,
): void {
  if (typeof document === 'undefined') return
  const root = document.documentElement
  const current = root.dataset.theme ?? 'system'
  if (current !== theme) {
    const writeDom = () => {
      if (theme === 'system') delete root.dataset.theme
      else root.dataset.theme = theme
    }
    if (animateAtomically) withAtomicThemeSwitch(writeDom, root)
    else writeDom()
  }
  if (!persist || typeof localStorage === 'undefined') return
  try {
    if (theme === 'system') localStorage.removeItem(THEME_STORAGE_KEY)
    else localStorage.setItem(THEME_STORAGE_KEY, theme)
  } catch {
    // Storage may be unavailable under restricted contexts; ignore safely.
  }
}

export function applyChatTextSize(size: ChatTextSize): void {
  if (typeof document === 'undefined') return
  const { dataset } = document.documentElement
  if (dataset.chatSize === size) return
  dataset.chatSize = size
  try {
    localStorage.setItem(CHAT_SIZE_STORAGE_KEY, size)
  } catch {
    // The host still supplies saved preferences before the conversation mounts.
  }
}

/** Restore cached appearance before first paint without an inline script. */
export function applyStoredAppearance(): void {
  if (typeof localStorage === 'undefined') return
  try {
    const stored = localStorage.getItem(THEME_STORAGE_KEY)
    if (isThemePreference(stored) && stored !== 'system') {
      applyTheme(stored, false, false)
    }
    const size = localStorage.getItem(CHAT_SIZE_STORAGE_KEY)
    if (isChatTextSize(size)) document.documentElement.dataset.chatSize = size
  } catch {
    // Ignore storage read errors before boot.
  }
}

/** Keeps OS theme & contrast changes atomic when running in `system` mode. */
export function installSystemThemeSync(
  subscribe?: (listener: (event: Event) => void) => () => void,
): () => void {
  if (typeof document === 'undefined' || typeof window === 'undefined') {
    return () => {}
  }
  const onSystemUpdate = () => {
    if (!document.documentElement.dataset.theme) {
      suppressThemeTransitionsOnce()
    }
  }
  const queries: MediaQueryList[] = []
  if (typeof window.matchMedia === 'function') {
    for (const query of [
      '(prefers-color-scheme: dark)',
      '(prefers-contrast: more)',
    ]) {
      const mql = window.matchMedia(query)
      mql.addEventListener?.('change', onSystemUpdate)
      queries.push(mql)
    }
  }
  const unsubscribeBridge = subscribe
    ? subscribe((event) => {
        if (event.type === 'system_theme_changed') onSystemUpdate()
      })
    : () => {}
  return () => {
    for (const mql of queries) {
      mql.removeEventListener?.('change', onSystemUpdate)
    }
    unsubscribeBridge()
  }
}
