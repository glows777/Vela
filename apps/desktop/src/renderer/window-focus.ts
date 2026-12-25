/**
 * Tracks OS window focus on `<html data-window-focused="true|false">` so
 * infinite ambient CSS animations pause when the window sits unfocused behind
 * other apps on macOS (where `document.visibilityState` remains `'visible'`).
 */

import type { Event } from '../shared/bridge.ts'

function applyWindowFocused(focused: boolean): void {
  if (typeof document === 'undefined') return
  document.documentElement.dataset.windowFocused = focused ? 'true' : 'false'
}

export function installWindowFocusSync(
  onEvent?: (listener: (event: Event) => void) => () => void,
): () => void {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return () => {}
  }

  let mainDriven = false
  applyWindowFocused(
    document.visibilityState !== 'hidden' && document.hasFocus(),
  )

  const onWindowFocus = () => {
    if (document.visibilityState !== 'hidden') {
      applyWindowFocused(true)
    }
  }
  const onWindowBlur = () => {
    // Clicking inside a cross-origin artifact iframe blurs the outer window
    // while `document.hasFocus()` stays true; defer to BrowserWindow focus IPC
    // when active unless the document itself has lost focus.
    if (!mainDriven || !document.hasFocus()) {
      applyWindowFocused(document.hasFocus())
    }
  }
  const onVisibilityChange = () => {
    if (document.visibilityState === 'hidden') {
      applyWindowFocused(false)
    } else if (document.hasFocus()) {
      applyWindowFocused(true)
    }
  }

  window.addEventListener('focus', onWindowFocus)
  window.addEventListener('blur', onWindowBlur)
  document.addEventListener('visibilitychange', onVisibilityChange)

  const offEvent = onEvent?.((event) => {
    if (event.type === 'window_focus_changed') {
      mainDriven = true
      applyWindowFocused(event.focused)
    }
  })

  return () => {
    window.removeEventListener('focus', onWindowFocus)
    window.removeEventListener('blur', onWindowBlur)
    document.removeEventListener('visibilitychange', onVisibilityChange)
    offEvent?.()
  }
}
