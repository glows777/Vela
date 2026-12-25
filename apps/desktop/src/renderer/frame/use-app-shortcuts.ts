import { useEffect, useRef } from 'react'
import { hasUnmanagedOpenDialog, overlayStack } from '../ui/overlay-stack.ts'
import { shouldToggleCommandPalette } from './command-palette-model.ts'

export const FIND_IN_SESSION_EVENT = 'vela:find-in-session'
export const FOCUS_COMPOSER_EVENT = 'vela:focus-composer'
export const STASH_PROMPT_EVENT = 'vela:stash-prompt'

function isInsideTerminal(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false
  return Boolean(
    target.closest(
      '.xterm, [data-herdr-terminal-stage], [data-terminal-pane], [data-view-mode="terminal"]',
    ),
  )
}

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

function findActiveComposerForm(): HTMLFormElement | null {
  const active =
    document.activeElement instanceof Element
      ? (document.activeElement.closest<HTMLFormElement>(
          'form.vela-composer-anchor',
        ) ??
        document.activeElement
          .closest('[data-session-view]')
          ?.querySelector<HTMLFormElement>('form.vela-composer-anchor'))
      : null
  if (active?.isConnected && !active.closest('.hidden')) return active

  const candidates = [
    document.querySelector<HTMLFormElement>(
      'main[data-session-view="true"] form.vela-composer-anchor',
    ),
    document.querySelector<HTMLFormElement>(
      'main [data-session-view="true"] form.vela-composer-anchor',
    ),
    document.querySelector<HTMLFormElement>(
      '[data-session-view="true"] form.vela-composer-anchor',
    ),
    document.querySelector<HTMLFormElement>('main form.vela-composer-anchor'),
  ]
  for (const form of candidates) {
    if (
      form?.isConnected &&
      !form.closest('.hidden') &&
      !form.closest('[data-view-mode="terminal"]')
    ) {
      return form
    }
  }
  return null
}

function dispatchComposerEvent(eventName: string): boolean {
  const form = findActiveComposerForm()
  if (!form) return false
  form.dispatchEvent(new CustomEvent(eventName))
  return true
}

/** Global keyboard shortcuts for the desktop frame (⌘K, ⌘L, ⌘S, ⌘., ⌘,, ⌘\, ⌘I, ⇧⌘I, ⌘N, ⌘F, ⌘[/⌘], ⌥⌘]). */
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
      const inNonComposerTextarea =
        inTextarea &&
        !(
          event.target instanceof Element &&
          event.target.closest('form.vela-composer-anchor')
        )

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
      if (
        key === 'l' &&
        !isInsideTerminal(event.target) &&
        dispatchComposerEvent(FOCUS_COMPOSER_EVENT)
      ) {
        event.preventDefault()
        return
      }
      if (
        key === 's' &&
        !inEditable &&
        !inNonComposerTextarea &&
        !isInsideTerminal(event.target) &&
        dispatchComposerEvent(STASH_PROMPT_EVENT)
      ) {
        event.preventDefault()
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
