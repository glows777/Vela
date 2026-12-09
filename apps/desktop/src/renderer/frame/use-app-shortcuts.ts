import { useEffect } from 'react'
import { shouldToggleCommandPalette } from './command-palette-model.ts'

/** Global keyboard shortcuts for the desktop frame (⌘K, ⌘,, ⌘\, ⌘I, ⇧⌘I, ⌘N). */
export function useAppShortcuts({
  ready,
  isMac,
  paletteOpen,
  hasSessionsRail,
  canInspect,
  isQuickView,
  activeWorkspaceCwd,
  activeLocalProjectId,
  onTogglePalette,
  onToggleSidebar,
  onOpenGeneralSettings,
  onToggleInspector,
  onTogglePanel,
  onNewWorkspaceSession,
  onNewProjectThread,
  onNewSession,
}: {
  ready: boolean
  isMac: boolean
  paletteOpen: boolean
  hasSessionsRail: boolean
  canInspect: boolean
  isQuickView: boolean
  activeWorkspaceCwd?: string
  activeLocalProjectId?: string
  onTogglePalette: () => void
  onToggleSidebar: () => void
  onOpenGeneralSettings: () => void
  onToggleInspector: () => void
  onTogglePanel: () => void
  onNewWorkspaceSession: (cwd: string) => void
  onNewProjectThread: (projectId: string) => void
  onNewSession: () => void
}) {
  useEffect(() => {
    if (!ready) return
    const onShortcut = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.isComposing ||
        event.repeat ||
        event.altKey ||
        event.metaKey !== isMac ||
        event.ctrlKey === isMac
      ) {
        return
      }
      const key = event.key.toLowerCase()
      const hasOpenDialog = Boolean(
        document.querySelector('[role="dialog"][data-state="open"]'),
      )
      if (
        !event.shiftKey &&
        shouldToggleCommandPalette(key, paletteOpen, hasOpenDialog)
      ) {
        event.preventDefault()
        onTogglePalette()
        return
      }
      if (paletteOpen || hasOpenDialog) return
      const inEditable =
        event.target instanceof HTMLElement &&
        (event.target.isContentEditable ||
          event.target.tagName === 'INPUT' ||
          event.target.tagName === 'SELECT')
      if (event.shiftKey) {
        if (key === 'i' && hasSessionsRail && !inEditable) {
          event.preventDefault()
          onTogglePanel()
        }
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
        if (isQuickView && activeWorkspaceCwd) {
          onNewWorkspaceSession(activeWorkspaceCwd)
        } else if (activeLocalProjectId) {
          onNewProjectThread(activeLocalProjectId)
        } else {
          onNewSession()
        }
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
    isQuickView,
    activeWorkspaceCwd,
    activeLocalProjectId,
    onTogglePalette,
    onToggleSidebar,
    onOpenGeneralSettings,
    onToggleInspector,
    onTogglePanel,
    onNewWorkspaceSession,
    onNewProjectThread,
    onNewSession,
  ])
}
