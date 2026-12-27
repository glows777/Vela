/**
 * Controller hook for Herdr main-stage `Chat ↔ Terminal` mode, side-by-side right
 * inspector drawer open/maximize state, Frame-0 smart `⌘J` tab selection, `+`
 * new-shell optimistic tab tracking, and per-tab LRU state preservation.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { HerdrSnapshot, HerdrTerminal } from '../../shared/herdr.ts'
import {
  evictInspectorScope,
  getHerdrTabState,
  type HerdrTabState,
  herdrScopeKey,
  resolveInitialHerdrTabState,
  setHerdrTabState,
  touchInspectorScope,
} from '../inspector/inspector-state-store.ts'
import {
  type HerdrDrawerSpaceContext,
  pickSmartSpaceTerminalAddress,
  resolveActiveDrawerTerminalAddress,
  resolveHerdrSpaceContext,
} from './herdr-drawer-terminal-tabs.tsx'
import type { HerdrDrawerTab, HerdrViewMode } from './view-helpers.ts'

/**
 * Global `⌘J` (macOS) / `Ctrl+J` (non-Mac outside `[data-terminal-pane]`) shortcut
 * to toggle the Herdr main-stage `Chat ↔ Terminal` view mode while viewing a GUI chat.
 */
function useHerdrTerminalModeShortcut({
  enabled,
  isMac,
  allowInDialog = false,
  onToggle,
}: {
  enabled: boolean
  isMac: boolean
  allowInDialog?: boolean
  onToggle: () => void
}) {
  useEffect(() => {
    if (!enabled) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.isComposing ||
        event.repeat ||
        event.altKey ||
        event.shiftKey ||
        event.metaKey !== isMac ||
        event.ctrlKey === isMac ||
        event.key.toLowerCase() !== 'j'
      ) {
        return
      }
      if (document.querySelector('[popover]:popover-open')) {
        return
      }
      if (
        !allowInDialog &&
        document.querySelector('[role="dialog"][data-state="open"]')
      ) {
        return
      }
      if (
        !isMac &&
        event.target instanceof Element &&
        event.target.closest('[data-terminal-pane]')
      ) {
        return
      }
      event.preventDefault()
      onToggle()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [enabled, isMac, allowInDialog, onToggle])
}

export type HerdrDrawerController = {
  effectiveViewMode: HerdrViewMode
  effectiveDrawer: HerdrDrawerTab | null
  isMaximized: boolean
  terminalAutoFocus: boolean
  spaceContext: HerdrDrawerSpaceContext
  activeTerminalAddress: string
  pendingSpawn: { address: string; title: string } | null
  setViewMode: (mode: HerdrViewMode) => void
  toggleViewMode: () => void
  toggleDrawer: (tab: HerdrDrawerTab) => void
  openDrawer: (tab: HerdrDrawerTab) => void
  openInteractiveTerminal: () => void
  closeDrawer: () => void
  toggleMaximize: () => void
  restoreSplit: () => void
  selectTerminalTab: (address: string) => void
  onSpawnedTerminal: (created: HerdrTerminal) => void
  onKilledAddress: (address: string) => void
}

/**
 * Owns main-stage `Chat ↔ Terminal` mode, side-by-side right inspector drawer
 * open/maximize state, Frame-0 smart `⌘J` tab selection, `+` new-shell optimistic
 * tab tracking, and per-tab state preservation across switches.
 */
export function useHerdrDrawerController({
  terminal,
  snapshot,
  initialViewMode = 'chat',
  initialDrawer,
  isGuiChat,
  awaitingTranscript,
  startupActive,
  isMac,
  shortcutsDisabled = false,
  allowShortcutsInDialog = false,
}: {
  terminal: HerdrTerminal
  snapshot?: HerdrSnapshot
  initialViewMode?: HerdrViewMode
  initialDrawer: HerdrDrawerTab | null
  isGuiChat: boolean
  awaitingTranscript: boolean
  startupActive: boolean
  isMac: boolean
  shortcutsDisabled?: boolean
  allowShortcutsInDialog?: boolean
}): HerdrDrawerController {
  const [initState] = useState(() =>
    resolveInitialHerdrTabState(
      terminal.address,
      initialViewMode,
      initialDrawer,
    ),
  )
  const [viewMode, setViewModeState] = useState<HerdrViewMode>(
    initState.viewMode,
  )
  const [drawer, setDrawer] = useState<HerdrDrawerTab | null>(initState.drawer)
  const [maximized, setMaximized] = useState(initState.maximized)
  const [terminalAutoFocus, setTerminalAutoFocus] = useState(
    initState.autoFocus,
  )
  const [selectedAddress, setSelectedAddress] = useState<string | null>(
    initState.selectedAddress,
  )
  const [pendingSpawn, setPendingSpawn] = useState<{
    address: string
    title: string
  } | null>(null)
  const [trackedAddress, setTrackedAddress] = useState(terminal.address)
  const lastSpaceTerminalRef = useRef<string | null>(
    initState.lastSpaceTerminalAddress,
  )

  const addressChanged = trackedAddress !== terminal.address
  const restored = addressChanged
    ? resolveInitialHerdrTabState(
        terminal.address,
        initialViewMode,
        initialDrawer,
      )
    : null
  if (restored) {
    setTrackedAddress(terminal.address)
    setViewModeState(restored.viewMode)
    setDrawer(restored.drawer)
    setMaximized(restored.maximized)
    setTerminalAutoFocus(restored.autoFocus)
    setSelectedAddress(restored.selectedAddress)
    setPendingSpawn(null)
    lastSpaceTerminalRef.current = restored.lastSpaceTerminalAddress
  }

  const currentViewMode = restored ? restored.viewMode : viewMode
  const currentDrawer = restored ? restored.drawer : drawer
  const currentMaximized = restored ? restored.maximized : maximized
  const currentTerminalAutoFocus = restored
    ? restored.autoFocus
    : terminalAutoFocus
  const currentSelectedAddress = restored
    ? restored.selectedAddress
    : selectedAddress
  const currentPendingSpawn = addressChanged ? null : pendingSpawn

  const stateRef = useRef<HerdrTabState>({
    drawer: currentDrawer,
    maximized: currentMaximized,
    viewMode: currentViewMode,
    selectedAddress: currentSelectedAddress,
    lastSpaceTerminalAddress: lastSpaceTerminalRef.current,
  })
  stateRef.current = {
    drawer: currentDrawer,
    maximized: currentMaximized,
    viewMode: currentViewMode,
    selectedAddress: currentSelectedAddress,
    lastSpaceTerminalAddress: lastSpaceTerminalRef.current,
  }

  useEffect(() => {
    const scopeKey = herdrScopeKey(terminal.address)
    if (getHerdrTabState(scopeKey)) {
      touchInspectorScope(scopeKey)
      return
    }
    if (initialViewMode !== 'chat' || initialDrawer !== null) {
      setHerdrTabState(scopeKey, stateRef.current)
    }
  }, [terminal.address, initialViewMode, initialDrawer])

  const commitState = useCallback(
    (patch: Partial<HerdrTabState>) => {
      const next: HerdrTabState = { ...stateRef.current, ...patch }
      stateRef.current = next
      setHerdrTabState(herdrScopeKey(terminal.address), next)
    },
    [terminal.address],
  )

  const spaceContext = useMemo(
    () => resolveHerdrSpaceContext(terminal, snapshot),
    [terminal, snapshot],
  )

  useEffect(() => {
    if (!pendingSpawn) return
    const inSpaceTabs = spaceContext.spaceTerminals.some(
      (item) => item.terminal.address === pendingSpawn.address,
    )
    const deadInSnapshot = Boolean(
      snapshot?.terminals.some(
        (item) =>
          item.address === pendingSpawn.address && item.state === 'dead',
      ),
    )
    if (inSpaceTabs || deadInSnapshot) {
      setPendingSpawn(null)
    }
  }, [pendingSpawn, spaceContext.spaceTerminals, snapshot?.terminals])

  const isLive = terminal.state === 'live'
  const canUseTerminalMode =
    isLive && (isGuiChat || awaitingTranscript || startupActive)
  const effectiveViewMode: HerdrViewMode = canUseTerminalMode
    ? currentViewMode
    : 'chat'
  const effectiveDrawer: HerdrDrawerTab | null = currentDrawer

  const activeTerminalAddress = resolveActiveDrawerTerminalAddress(
    terminal.address,
    currentSelectedAddress,
    spaceContext.spaceTerminals,
    currentPendingSpawn?.address,
  )

  const setViewMode = useCallback(
    (mode: HerdrViewMode) => {
      if (mode === 'terminal' && !canUseTerminalMode) return
      const nextSelected =
        mode === 'terminal' && stateRef.current.selectedAddress === null
          ? terminal.address
          : stateRef.current.selectedAddress
      setMaximized(false)
      setTerminalAutoFocus(false)
      if (nextSelected !== stateRef.current.selectedAddress) {
        setSelectedAddress(nextSelected)
      }
      setViewModeState(mode)
      commitState({
        viewMode: mode,
        maximized: false,
        selectedAddress: nextSelected,
      })
    },
    [canUseTerminalMode, terminal.address, commitState],
  )

  const toggleDrawer = useCallback(
    (tab: HerdrDrawerTab) => {
      if (stateRef.current.drawer === tab) {
        setMaximized(false)
        setDrawer(null)
        commitState({ drawer: null, maximized: false })
        return
      }
      setDrawer(tab)
      commitState({ drawer: tab })
    },
    [commitState],
  )

  const openDrawer = useCallback(
    (tab: HerdrDrawerTab) => {
      setDrawer(tab)
      commitState({ drawer: tab })
    },
    [commitState],
  )

  const openInteractiveTerminal = useCallback(() => {
    if (!isLive) return
    setMaximized(false)
    setTerminalAutoFocus(true)
    setSelectedAddress(terminal.address)
    setViewModeState('terminal')
    commitState({
      viewMode: 'terminal',
      maximized: false,
      selectedAddress: terminal.address,
    })
  }, [isLive, terminal.address, commitState])

  const closeDrawer = useCallback(() => {
    setMaximized(false)
    setDrawer(null)
    commitState({ drawer: null, maximized: false })
  }, [commitState])

  const toggleMaximize = useCallback(() => {
    const next = !stateRef.current.maximized
    setMaximized(next)
    commitState({ maximized: next })
  }, [commitState])

  const restoreSplit = useCallback(() => {
    setMaximized(false)
    commitState({ maximized: false })
  }, [commitState])

  const selectTerminalTab = useCallback(
    (address: string) => {
      setSelectedAddress(address)
      setTerminalAutoFocus(true)
      const nextLastSpace =
        address !== terminal.address ? address : lastSpaceTerminalRef.current
      lastSpaceTerminalRef.current = nextLastSpace
      commitState({
        selectedAddress: address,
        lastSpaceTerminalAddress: nextLastSpace,
      })
    },
    [terminal.address, commitState],
  )

  const onSpawnedTerminal = useCallback(
    (created: HerdrTerminal) => {
      const title = created.name?.trim() || created.title?.trim() || 'zsh'
      setPendingSpawn({ address: created.address, title })
      setSelectedAddress(created.address)
      setTerminalAutoFocus(true)
      lastSpaceTerminalRef.current = created.address
      commitState({
        selectedAddress: created.address,
        lastSpaceTerminalAddress: created.address,
      })
    },
    [commitState],
  )

  const onKilledAddress = useCallback(
    (address: string) => {
      evictInspectorScope(herdrScopeKey(address))
      setPendingSpawn((cur) => (cur?.address === address ? null : cur))
      const nextLastSpace =
        lastSpaceTerminalRef.current === address
          ? null
          : lastSpaceTerminalRef.current
      lastSpaceTerminalRef.current = nextLastSpace
      const nextSelected =
        stateRef.current.selectedAddress === address
          ? terminal.address
          : stateRef.current.selectedAddress
      setSelectedAddress(nextSelected)
      if (address === terminal.address) return
      commitState({
        selectedAddress: nextSelected,
        lastSpaceTerminalAddress: nextLastSpace,
      })
    },
    [terminal.address, commitState],
  )

  const toggleViewMode = useCallback(() => {
    if (!canUseTerminalMode) return
    setMaximized(false)
    if (effectiveViewMode === 'terminal') {
      setTerminalAutoFocus(false)
      setViewModeState('chat')
      commitState({ viewMode: 'chat', maximized: false })
      return
    }
    const smart = pickSmartSpaceTerminalAddress(
      terminal.address,
      spaceContext.spaceTerminals,
      lastSpaceTerminalRef.current,
    )
    const nextLastSpace =
      smart !== terminal.address ? smart : lastSpaceTerminalRef.current
    lastSpaceTerminalRef.current = nextLastSpace
    setSelectedAddress(smart)
    setTerminalAutoFocus(true)
    setViewModeState('terminal')
    commitState({
      viewMode: 'terminal',
      maximized: false,
      selectedAddress: smart,
      lastSpaceTerminalAddress: nextLastSpace,
    })
  }, [
    canUseTerminalMode,
    effectiveViewMode,
    terminal.address,
    spaceContext.spaceTerminals,
    commitState,
  ])

  useHerdrTerminalModeShortcut({
    enabled: isGuiChat && isLive && !shortcutsDisabled,
    isMac,
    allowInDialog: allowShortcutsInDialog,
    onToggle: toggleViewMode,
  })

  return {
    effectiveViewMode,
    effectiveDrawer,
    isMaximized: Boolean(effectiveDrawer && currentMaximized),
    terminalAutoFocus: currentTerminalAutoFocus,
    spaceContext,
    activeTerminalAddress,
    pendingSpawn: currentPendingSpawn,
    setViewMode,
    toggleViewMode,
    toggleDrawer,
    openDrawer,
    openInteractiveTerminal,
    closeDrawer,
    toggleMaximize,
    restoreSplit,
    selectTerminalTab,
    onSpawnedTerminal,
    onKilledAddress,
  }
}
