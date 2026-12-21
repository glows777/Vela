import { useEffect, useRef } from 'react'
import { hasUnmanagedOpenDialog, overlayStack } from '../ui/overlay-stack.ts'
import { shouldToggleCommandPalette } from './command-palette-model.ts'

export const FIND_IN_SESSION_EVENT = 'vela:find-in-session'

function dispatchFindInActiveSession(): boolean {
  const active =
    document.activeElement instanceof Element
      ? document.activeElement.closest('[data-session-view]')
      : null
  const target =
    active ??
    document.querySelector('main [data-session-view]') ??
    document.querySelector('[data-session-view]')
  if (!target) return false
  target.dispatchEvent(new CustomEvent(FIND_IN_SESSION_EVENT))
  return true
}

/** Global keyboard shortcuts for the desktop frame (⌘K, ⌘., ⌘,, ⌘\, ⌘I, ⇧⌘I, ⌘N, ⌘F, ⌘[/⌘], ⌥⌘]). */
export function useAppShortcuts({
  ready,
  isMac,
  paletteOpen,
  hasSessionsRail,
  canInspect,
  onTogglePalette,
  onToggleSidebar,
  onOpenGeneralSettings,
  onToggleInspector,
  onTogglePanel,
  onNewSession,
  onGoBack,
  onGoForward,
  onStopSession,
  onJumpNextAttentionAgent,
}: {
  ready: boolean
  isMac: boolean
  paletteOpen: boolean
  hasSessionsRail: boolean
  canInspect: boolean
  onTogglePalette: () => void
  onToggleSidebar: () => void
  onOpenGeneralSettings: () => void
  onToggleInspector: () => void
  onTogglePanel: () => void
  onNewSession: () => void
  onGoBack: () => boolean
  onGoForward: () => boolean
  onStopSession?: () => boolean
  onJumpNextAttentionAgent?: () => boolean
}) {
  const stopSessionRef = useRef(onStopSession)
  stopSessionRef.current = onStopSession
  const jumpAttentionRef = useRef(onJumpNextAttentionAgent)
  jumpAttentionRef.current = onJumpNextAttentionAgent

  useEffect(() => {
    if (!ready) return
    const onShortcut = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.repeat) {
        return
      }
      const hasOpenDialog = overlayStack.isBlocked() || hasUnmanagedOpenDialog()
      const inEditable =
        event.target instanceof HTMLElement &&
        (event.target.isContentEditable ||
          event.target.tagName === 'INPUT' ||
          event.target.tagName === 'SELECT')
      const inTextarea =
        event.target instanceof HTMLElement &&
        event.target.tagName === 'TEXTAREA'

      if (
        !isMac &&
        event.altKey &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.shiftKey &&
        !paletteOpen &&
        !hasOpenDialog &&
        !inEditable &&
        !inTextarea
      ) {
        if (event.key === 'ArrowLeft') {
          event.preventDefault()
          onGoBack()
          return
        }
        if (event.key === 'ArrowRight') {
          event.preventDefault()
          onGoForward()
          return
        }
      }

      if (
        event.altKey &&
        !event.shiftKey &&
        event.metaKey === isMac &&
        event.ctrlKey !== isMac &&
        !paletteOpen &&
        !hasOpenDialog &&
        (event.code === 'BracketRight' || event.key === ']') &&
        jumpAttentionRef.current?.()
      ) {
        event.preventDefault()
        return
      }

      if (event.altKey || event.metaKey !== isMac || event.ctrlKey === isMac) {
        return
      }
      const key = event.key.toLowerCase()
      if (
        !event.shiftKey &&
        shouldToggleCommandPalette(key, paletteOpen, hasOpenDialog)
      ) {
        event.preventDefault()
        onTogglePalette()
        return
      }
      if (paletteOpen || hasOpenDialog) return
      if (event.shiftKey) {
        if (key === 'i' && hasSessionsRail && !inEditable) {
          event.preventDefault()
          onTogglePanel()
        }
        return
      }
      if (key === 'f' && dispatchFindInActiveSession()) {
        event.preventDefault()
        return
      }
      if (event.key === '[' && !inEditable) {
        event.preventDefault()
        onGoBack()
        return
      }
      if (event.key === ']' && !inEditable) {
        event.preventDefault()
        onGoForward()
        return
      }
      if (event.key === '.' && stopSessionRef.current?.()) {
        event.preventDefault()
        return
      }
      if (event.key === ',') {
        event.preventDefault()
        onOpenGeneralSettings()
        return
      }
      if (event.key === '\\') {
        event.preventDefault()
        onToggleSidebar()
        return
      }
      if (key === 'i' && (canInspect || hasSessionsRail) && !inEditable) {
        event.preventDefault()
        if (canInspect) {
          onToggleInspector()
        } else if (hasSessionsRail) {
          onTogglePanel()
        }
        return
      }
      if (key === 'n') {
        event.preventDefault()
        onNewSession()
      }
    }
    window.addEventListener('keydown', onShortcut)
    return () => window.removeEventListener('keydown', onShortcut)
  }, [
    ready,
    isMac,
    paletteOpen,
    hasSessionsRail,
    canInspect,
    onTogglePalette,
    onToggleSidebar,
    onOpenGeneralSettings,
    onToggleInspector,
    onTogglePanel,
    onNewSession,
    onGoBack,
    onGoForward,
  ])
}
