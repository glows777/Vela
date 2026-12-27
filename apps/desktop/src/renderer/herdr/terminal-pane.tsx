/**
 * Embedded `@xterm/xterm` surface for Herdr terminals.
 * Always attaches passively (`observe: false`, `resizeNotifications: true`,
 * `cols: 0, rows: 0, resumed: true`) and applies the user's width policy:
 * - `shrink` (default): preserves remote PTY dimensions (`0` `RESIZE`) while
 *   dynamically scaling rendered `fontSize` down to fit horizontally.
 * - `original`: preserves remote PTY dimensions (`0` `RESIZE`) at 1:1 font size
 *   with scrollable overflow.
 * - `wrap`: fits xterm to this pane and emits `RESIZE`, yielding cleanly with
 *   `RESIZE(0, 0)` if another viewer later takes over PTY size.
 */

import '@xterm/xterm/css/xterm.css'
import { FitAddon } from '@xterm/addon-fit'
import { SearchAddon } from '@xterm/addon-search'
import { Unicode11Addon } from '@xterm/addon-unicode11'
import { WebLinksAddon } from '@xterm/addon-web-links'
import { Terminal } from '@xterm/xterm'
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'
import type { HerdrAttachHandle } from '../../shared/herdr.ts'
import {
  DEFAULT_TERMINAL_WIDTH_MODE,
  MAX_TERMINAL_FONT_SIZE,
  MIN_TERMINAL_FONT_SIZE,
  type TerminalWidthMode,
} from '../../shared/terminal-profile.ts'
import { savePreferences } from '../desktop-store.ts'
import { errorMessage } from '../errors.ts'
import { useI18n } from '../i18n.tsx'
import { cn } from '../ui/cn.ts'
import { useOverlayLayer } from '../ui/overlay-stack.ts'
import { vela } from '../vela.ts'
import { terminalStyles as styles } from './herdr-chat-styles.ts'
import { useTerminalAppearance } from './terminal-appearance-hook.ts'
import {
  type TerminalAttachStatus,
  useTerminalAttach,
} from './terminal-attach-hook.ts'
import { TerminalPaneChrome } from './terminal-chrome.tsx'
import {
  TERMINAL_FIND_HIGHLIGHT_LIMIT,
  TerminalFindBar,
  useTerminalFind,
} from './terminal-find-bar.tsx'
import { refreshTerminalFontMetrics } from './terminal-fonts.ts'
import {
  createAltModifierState,
  createTerminalKeyHandler,
  matchTerminalWrapperShortcut,
  resetAltModifierState,
  updateAltModifierState,
} from './terminal-keys.ts'
import { useTerminalLayout } from './terminal-layout-hook.ts'
import { applyLightPanelRescueToTerminal } from './terminal-light-panel.ts'
import { createTerminalWebLinkHandler } from './terminal-links.ts'
import type {
  ResolvedTerminalAppearance,
  ResolvedTerminalSurface,
} from './terminal-theme.ts'
import { formatTerminalFontSize } from './terminal-typography.ts'
import {
  captureTerminalScrollSnapshot,
  formatTerminalLinkError,
  type Ga1FollowState,
  getNavigatorKeyboard,
  isMacPlatform,
  isPointerOnElementScrollbar,
  isTerminalCursorVisible,
  isViewportWrapFollowing,
  type PendingLocalResize,
  readTerminalVisibleRows,
  restoreTerminalScrollOnShow,
  revealTerminalWrapCursor,
  type TerminalScrollSnapshot,
} from './terminal-viewport-helpers.ts'

export type TerminalPaneProps = {
  address: string
  compact?: boolean
  autoFocus?: boolean
  visible?: boolean
  className?: string
}

export function TerminalPane({
  address,
  compact = false,
  autoFocus = false,
  visible = true,
  className,
}: TerminalPaneProps) {
  const { t } = useI18n()
  const isMac = isMacPlatform()

  const rootRef = useRef<HTMLDivElement>(null)
  const viewportWrapRef = useRef<HTMLDivElement>(null)
  const containerRef = useRef<HTMLDivElement>(null)
  const termRef = useRef<Terminal | null>(null)
  const fitRef = useRef<FitAddon | null>(null)
  const searchRef = useRef<SearchAddon | null>(null)
  const handleRef = useRef<HerdrAttachHandle | null>(null)
  const autoFocusRef = useRef(Boolean(autoFocus))
  const visibleRef = useRef(visible)
  const prevVisibleRef = useRef(visible)
  const focusedRef = useRef(Boolean(autoFocus && visible))
  const fittedRef = useRef(false)
  const widthModeRef = useRef<TerminalWidthMode>(DEFAULT_TERMINAL_WIDTH_MODE)
  const yieldedExternalRef = useRef(false)
  const statusRef = useRef<TerminalAttachStatus>('connecting')
  const ptySizeRef = useRef<{ cols: number; rows: number } | null>(null)
  const pendingLocalResizesRef = useRef<PendingLocalResize[]>([])
  const stickWrapToBottomRef = useRef(true)
  const programmaticWrapScrollTopRef = useRef<number | null>(null)
  const ga1StateRef = useRef<Ga1FollowState>({ lastInputAt: 0, prevRows: [] })
  const pendingFitRef = useRef<{
    followBottom: boolean
    preserveViewportY: number | null
  } | null>(null)
  const savedScrollRef = useRef<TerminalScrollSnapshot | null>(null)
  const fontsLoadedBeforeAttachRef = useRef(false)
  const surfaceRef = useRef<ResolvedTerminalSurface>(null!)
  const readAppearanceRef = useRef<() => ResolvedTerminalAppearance>(null!)

  autoFocusRef.current = Boolean(autoFocus)
  visibleRef.current = visible

  const paneId = useId()
  const [focused, setFocused] = useState(Boolean(autoFocus && visible))
  const [yieldedExternal, setYieldedExternal] = useState(false)
  const [ptySize, setPtySize] = useState<{ cols: number; rows: number } | null>(
    null,
  )
  const [linkError, setLinkError] = useState('')

  useOverlayLayer({
    id: `terminal-focus-${paneId}`,
    kind: 'terminal-focus',
    active: focused,
    blocksAppShortcuts: false,
    passthroughEscape: true,
    onDismiss: () => {},
  })

  const focusTerminal = useCallback(() => {
    if (!visibleRef.current) return
    const wasFocused = focusedRef.current
    focusedRef.current = true
    if (!wasFocused) {
      setFocused(true)
      handleRef.current?.focus(true)
    }
    termRef.current?.focus()
  }, [])

  const layout = useTerminalLayout({
    visible,
    termRef,
    fitRef,
    handleRef,
    viewportWrapRef,
    containerRef,
    visibleRef,
    fittedRef,
    widthModeRef,
    yieldedExternalRef,
    statusRef,
    ptySizeRef,
    pendingFitRef,
    pendingLocalResizesRef,
    stickWrapToBottomRef,
    programmaticWrapScrollTopRef,
    readAppearanceRef,
    focusTerminal,
    setPtySize,
    setYieldedExternal,
  })
  const {
    fitted,
    setFitted,
    renderedFontSize,
    setRenderedFontSize,
    cancelWrapBottomScroll,
    cancelShrinkRaf,
    resetLayoutState,
    scheduleWrapBottomScroll,
    resolveEffectiveFontSize,
    fitInteractive,
    applyShrinkLayoutNow,
    scheduleSyncLayout,
    fitToPane,
    leaveWrapMode,
    applyWidthModePreference,
  } = layout

  const clearTerminalScreen = useCallback(() => {
    const term = termRef.current
    if (!term) return
    term.clearSelection()
    term.clear()
  }, [])

  const find = useTerminalFind({
    address,
    termRef,
    searchRef,
    surfaceRef,
  })
  const { openFind, dismissFind, handleResultsChanged, refreshDecorations } =
    find

  const appearance = useTerminalAppearance({
    compact,
    termRef,
    fittedRef,
    visibleRef,
    resolveEffectiveFontSize,
    fitInteractive,
    scheduleSyncLayout,
    refreshDecorations,
  })
  const {
    surface,
    surfaceRef: appearanceSurfaceRef,
    fontLigatures,
    baseFontSize,
    autoFontSize,
    hasCustomFontSize,
    widthMode,
    optionAsMetaRef,
    readAppearance,
    getProfileSnapshot,
    getEffectiveAppearanceMode,
    loadProfile,
    applyAppearance,
  } = appearance
  // Compact approval panes never hijack/resize the live PTY; `'wrap'` degrades safely to `'shrink'`.
  const effectiveWidthMode: TerminalWidthMode =
    compact && widthMode === 'wrap' ? 'shrink' : widthMode
  surfaceRef.current = surface
  readAppearanceRef.current = readAppearance
  widthModeRef.current = effectiveWidthMode

  const persistPref = useCallback(
    (patch: Parameters<typeof savePreferences>[0], onError?: () => void) => {
      void savePreferences(patch).catch((cause) => {
        onError?.()
        setLinkError(errorMessage(cause))
      })
    },
    [],
  )

  const handleChangeFontSize = useCallback(
    (delta: -1 | 1) => {
      const next = Math.max(
        MIN_TERMINAL_FONT_SIZE,
        Math.min(MAX_TERMINAL_FONT_SIZE, baseFontSize + delta),
      )
      if (next === baseFontSize && hasCustomFontSize) return
      setLinkError('')
      persistPref({ terminalFontSize: next })
    },
    [baseFontSize, hasCustomFontSize, persistPref],
  )

  const handleResetFontSize = useCallback(() => {
    setLinkError('')
    persistPref({ terminalFontSize: null })
  }, [persistPref])

  const handleSelectWidthMode = useCallback(
    (nextMode: TerminalWidthMode) => {
      setLinkError('')
      const appliedMode: TerminalWidthMode =
        compact && nextMode === 'wrap' ? 'shrink' : nextMode
      widthModeRef.current = appliedMode
      if (appliedMode === 'wrap') {
        fitToPane({ focus: true })
      } else {
        leaveWrapMode()
      }
      if (nextMode !== widthMode) {
        persistPref({ terminalWidthMode: nextMode }, () => {
          widthModeRef.current = effectiveWidthMode
          applyWidthModePreference(effectiveWidthMode)
        })
      }
    },
    [
      applyWidthModePreference,
      compact,
      effectiveWidthMode,
      fitToPane,
      leaveWrapMode,
      persistPref,
      widthMode,
    ],
  )

  useEffect(() => {
    applyWidthModePreference(effectiveWidthMode)
  }, [applyWidthModePreference, effectiveWidthMode])

  // Mount and configure the xterm instance once per container lifecycle.
  useEffect(() => {
    const container = containerRef.current
    if (!container) return

    const initial = readAppearance()
    optionAsMetaRef.current = initial.optionAsMeta
    setRenderedFontSize(initial.fontSize)

    const term = new Terminal({
      allowProposedApi: true,
      cursorBlink: initial.cursorBlink,
      cursorStyle: initial.cursorStyle,
      fontFamily: initial.fontFamily,
      fontSize: initial.fontSize,
      fontWeight: initial.fontWeight,
      fontWeightBold: initial.fontWeightBold,
      lineHeight: initial.lineHeight,
      macOptionIsMeta: false,
      minimumContrastRatio: initial.minimumContrastRatio,
      scrollback: initial.scrollback,
      theme: initial.theme,
    })

    const fitAddon = new FitAddon()
    term.loadAddon(fitAddon)

    const unicode11 = new Unicode11Addon()
    term.loadAddon(unicode11)
    term.unicode.activeVersion = '11'

    const searchAddon = new SearchAddon({
      highlightLimit: TERMINAL_FIND_HIGHLIGHT_LIMIT,
    })
    term.loadAddon(searchAddon)

    let disposed = false
    let activeLayoutMap: ReadonlyMap<string, string> | null = null
    const keyboard = getNavigatorKeyboard()
    const refreshLayoutMap = () => {
      void keyboard
        ?.getLayoutMap?.()
        .then((map) => {
          if (!disposed) activeLayoutMap = map
        })
        .catch(() => {})
    }
    refreshLayoutMap()
    keyboard?.addEventListener?.('layoutchange', refreshLayoutMap)

    const webLinksAddon = new WebLinksAddon(
      createTerminalWebLinkHandler({
        isMac,
        openUrl: (url) => vela.openMessageLink(url),
        onOpenStart: () => {
          if (!disposed) setLinkError('')
        },
        onError: (cause, url) => {
          if (!disposed) setLinkError(formatTerminalLinkError(url, cause))
        },
      }),
    )
    term.loadAddon(webLinksAddon)

    const searchResultsSub =
      searchAddon.onDidChangeResults(handleResultsChanged)
    const renderSub = term.onRender(({ start, end }) =>
      applyLightPanelRescueToTerminal(
        term,
        appearanceSurfaceRef.current,
        start,
        end,
      ),
    )

    term.open(container)

    if (document.fonts && document.fonts.status !== 'loaded') {
      void document.fonts.ready.then(() => {
        if (
          disposed ||
          fontsLoadedBeforeAttachRef.current ||
          statusRef.current !== 'attached' ||
          !visibleRef.current
        ) {
          return
        }
        refreshTerminalFontMetrics(term, readAppearance().fontFamily)
        if (fittedRef.current) {
          fitInteractive()
        } else {
          applyShrinkLayoutNow()
          term.refresh(0, Math.max(0, term.rows - 1))
        }
      })
    }

    const altState = createAltModifierState()
    const onWindowKey = (ev: KeyboardEvent) =>
      updateAltModifierState(altState, ev)
    const onWindowBlur = () => resetAltModifierState(altState)
    window.addEventListener('keydown', onWindowKey, true)
    window.addEventListener('keyup', onWindowKey, true)
    window.addEventListener('blur', onWindowBlur)

    const forwardInput = (data: string) => {
      if (!visibleRef.current) return
      if (!focusedRef.current) focusTerminal()
      ga1StateRef.current.lastInputAt = Date.now()
      if (ga1StateRef.current.prevRows.length === 0) {
        ga1StateRef.current.prevRows = readTerminalVisibleRows(term)
      }
      if (
        !fittedRef.current &&
        (widthModeRef.current !== 'original' || isTerminalCursorVisible(term))
      ) {
        revealTerminalWrapCursor(
          viewportWrapRef.current,
          term,
          programmaticWrapScrollTopRef,
          stickWrapToBottomRef,
        )
      }
      handleRef.current?.write(data)
    }

    term.attachCustomKeyEventHandler(
      createTerminalKeyHandler({
        isMac,
        getOptionAsMeta: () => optionAsMetaRef.current,
        getLayoutMap: () => activeLayoutMap,
        altState,
        hasSelection: () => term.hasSelection(),
        getSelection: () => term.getSelection(),
        copyText: (text) => {
          void navigator.clipboard?.writeText(text)
        },
        sendData: forwardInput,
        clearTerminal: () => {
          if (!visibleRef.current) return
          clearTerminalScreen()
        },
        openFind: () => {
          if (!visibleRef.current) return
          openFind()
        },
      }),
    )

    const dataSub = term.onData(forwardInput)

    const textarea = term.textarea
    const onFocus = () => {
      if (!visibleRef.current) {
        term.textarea?.blur()
        return
      }
      const wasFocused = focusedRef.current
      focusedRef.current = true
      if (!wasFocused) {
        setFocused(true)
        handleRef.current?.focus(true)
      }
    }
    const onBlur = () => {
      if (!visibleRef.current) return
      const wasFocused = focusedRef.current
      focusedRef.current = false
      setFocused(false)
      if (wasFocused) {
        handleRef.current?.focus(false)
      }
    }
    textarea?.addEventListener('focus', onFocus)
    textarea?.addEventListener('blur', onBlur)

    const viewportWrap = viewportWrapRef.current
    const resizeObserver = new ResizeObserver(() => {
      if (!visibleRef.current) return
      if (!fittedRef.current) {
        scheduleSyncLayout()
        return
      }
      fitInteractive()
    })
    resizeObserver.observe(container)
    if (viewportWrap) resizeObserver.observe(viewportWrap)

    termRef.current = term
    fitRef.current = fitAddon
    searchRef.current = searchAddon

    return () => {
      disposed = true
      cancelWrapBottomScroll()
      cancelShrinkRaf()
      window.removeEventListener('keydown', onWindowKey, true)
      window.removeEventListener('keyup', onWindowKey, true)
      window.removeEventListener('blur', onWindowBlur)
      keyboard?.removeEventListener?.('layoutchange', refreshLayoutMap)
      resizeObserver.disconnect()
      textarea?.removeEventListener('focus', onFocus)
      textarea?.removeEventListener('blur', onBlur)
      searchResultsSub.dispose()
      renderSub.dispose()
      dataSub.dispose()
      term.dispose()
      termRef.current = null
      fitRef.current = null
      searchRef.current = null
    }
  }, [
    appearanceSurfaceRef,
    applyShrinkLayoutNow,
    cancelShrinkRaf,
    cancelWrapBottomScroll,
    clearTerminalScreen,
    fitInteractive,
    focusTerminal,
    handleResultsChanged,
    isMac,
    openFind,
    optionAsMetaRef,
    readAppearance,
    scheduleSyncLayout,
    setRenderedFontSize,
  ])

  const { status, statusDetail, triggerReconnect } = useTerminalAttach({
    address,
    termRef,
    viewportWrapRef,
    handleRef,
    autoFocusRef,
    visibleRef,
    focusedRef,
    fittedRef,
    widthModeRef,
    yieldedExternalRef,
    pendingFitRef,
    pendingLocalResizesRef,
    statusRef,
    ptySizeRef,
    stickWrapToBottomRef,
    programmaticWrapScrollTopRef,
    ga1StateRef,
    savedScrollRef,
    fontsLoadedBeforeAttachRef,
    setFocused,
    setFitted,
    setYieldedExternal,
    setPtySize,
    setLinkError,
    getProfileSnapshot,
    getEffectiveAppearanceMode,
    loadProfile,
    applyAppearance,
    resetLayoutState,
    requestWrapFit: fitToPane,
    syncShrinkLayout: applyShrinkLayoutNow,
    scheduleWrapBottomScroll,
    cancelWrapBottomScroll,
  })

  // Preserve live attach stream & scroll position across hidden <-> visible toggles.
  useLayoutEffect(() => {
    const wasVisible = prevVisibleRef.current
    prevVisibleRef.current = visible
    if (wasVisible === visible) return

    const term = termRef.current
    const wrap = viewportWrapRef.current

    if (!visible) {
      savedScrollRef.current = captureTerminalScrollSnapshot(
        term,
        wrap,
        stickWrapToBottomRef.current,
        fittedRef.current,
      )
      cancelWrapBottomScroll()
      cancelShrinkRaf()
      pendingFitRef.current = null
      const wasFocused = focusedRef.current
      focusedRef.current = false
      setFocused(false)
      if (wasFocused) {
        handleRef.current?.focus(false)
      }
      dismissFind()
      const activeEl = document.activeElement
      if (
        activeEl instanceof HTMLElement &&
        rootRef.current?.contains(activeEl)
      ) {
        activeEl.blur()
      }
      term?.textarea?.blur()
      return
    }

    if (
      widthModeRef.current === 'wrap' &&
      !yieldedExternalRef.current &&
      !fittedRef.current &&
      statusRef.current === 'attached'
    ) {
      savedScrollRef.current = null
      fitToPane({ focus: autoFocusRef.current })
      return
    }
    if (widthModeRef.current !== 'wrap' && fittedRef.current) {
      savedScrollRef.current = null
      leaveWrapMode()
      if (autoFocusRef.current) focusTerminal()
      return
    }

    const saved = savedScrollRef.current
    savedScrollRef.current = null
    if (!fittedRef.current) {
      applyShrinkLayoutNow()
    }
    restoreTerminalScrollOnShow({
      term,
      wrap,
      saved,
      autoFocus: autoFocusRef.current,
      fitted: fittedRef.current,
      stickWrapToBottom: stickWrapToBottomRef,
      programmaticWrapScrollTop: programmaticWrapScrollTopRef,
      focusTerminal,
      fitInteractive,
      scheduleWrapBottomScroll,
      scheduleSyncLayout,
    })
  }, [
    applyShrinkLayoutNow,
    cancelShrinkRaf,
    cancelWrapBottomScroll,
    dismissFind,
    fitInteractive,
    fitToPane,
    focusTerminal,
    leaveWrapMode,
    scheduleSyncLayout,
    scheduleWrapBottomScroll,
    visible,
  ])

  // Focus cleanly (without resizing PTY) when `autoFocus` flips to true on an already-mounted visible pane.
  useEffect(() => {
    if (!autoFocus || !visible || focusedRef.current) return
    focusTerminal()
  }, [autoFocus, visible, focusTerminal])

  return (
    <div
      ref={rootRef}
      className={cn(styles.root, compact && styles.rootCompact, className)}
      style={{
        backgroundColor: surface.background,
        borderColor: surface.borderColor,
        color: surface.foreground,
      }}
      data-terminal-pane="true"
      data-terminal-address={address}
      data-terminal-status={status}
      data-terminal-visible={visible ? 'true' : 'false'}
      data-terminal-light={surface.isLight ? 'true' : 'false'}
    >
      <TerminalPaneChrome
        status={status}
        statusDetail={statusDetail}
        linkError={linkError}
        surface={surface}
        showControls={
          !compact && !find.open && visible && status === 'attached'
        }
        baseFontSize={baseFontSize}
        autoFontSize={autoFontSize}
        renderedFontSize={renderedFontSize}
        hasCustomFontSize={hasCustomFontSize}
        widthMode={widthMode}
        yieldedExternal={yieldedExternal}
        ptySize={ptySize}
        onReconnect={triggerReconnect}
        onDismissLinkError={() => setLinkError('')}
        onChangeFontSize={handleChangeFontSize}
        onResetFontSize={handleResetFontSize}
        onSelectWidthMode={handleSelectWidthMode}
      />
      <TerminalFindBar
        open={find.open}
        focusSeq={find.focusSeq}
        query={find.query}
        resultIndex={find.resultIndex}
        resultCount={find.resultCount}
        hasSearched={find.hasSearched}
        surface={surface}
        isMac={isMac}
        onQueryChange={find.handleQueryChange}
        onFindNext={find.findNext}
        onFindPrevious={find.findPrevious}
        onClose={find.closeFind}
      />
      <div
        ref={viewportWrapRef}
        role="application"
        aria-label={t('herdr.terminal.paneAria')}
        tabIndex={-1}
        className={cn(
          styles.viewportWrap,
          !fitted && styles.viewportWrapScrollable,
        )}
        style={
          !fitted
            ? { scrollbarColor: `${surface.borderColor} transparent` }
            : undefined
        }
        data-terminal-fitted={fitted ? 'true' : 'false'}
        data-terminal-width-mode={effectiveWidthMode}
        data-terminal-font-size={String(baseFontSize)}
        data-terminal-rendered-font-size={formatTerminalFontSize(
          renderedFontSize,
        )}
        data-terminal-focused={focused ? 'true' : 'false'}
        onScroll={(event) => {
          if (!visibleRef.current || fittedRef.current) return
          const wrap = event.currentTarget
          const target = programmaticWrapScrollTopRef.current
          programmaticWrapScrollTopRef.current = null
          if (target !== null && Math.abs(wrap.scrollTop - target) <= 2) return
          stickWrapToBottomRef.current = isViewportWrapFollowing(
            wrap,
            termRef.current,
          )
        }}
        onKeyDown={(event) => {
          if (!visibleRef.current || event.defaultPrevented) return
          const action = matchTerminalWrapperShortcut(
            {
              key: event.key,
              keyCode: event.keyCode,
              metaKey: event.metaKey,
              ctrlKey: event.ctrlKey,
              altKey: event.altKey,
              shiftKey: event.shiftKey,
              isComposing: event.nativeEvent.isComposing,
            },
            isMac,
          )
          if (!action) return
          event.preventDefault()
          event.stopPropagation()
          if (event.repeat) return
          if (action === 'find') openFind()
          else clearTerminalScreen()
        }}
        onPointerDown={(event) => {
          if (!visibleRef.current) return
          const onScrollbar =
            !fittedRef.current &&
            isPointerOnElementScrollbar(
              event.currentTarget,
              event.clientX,
              event.clientY,
            )
          if (!onScrollbar) focusTerminal()
        }}
      >
        <div
          ref={containerRef}
          className={styles.viewport}
          style={
            fontLigatures
              ? undefined
              : {
                  fontVariantLigatures: 'none',
                  fontFeatureSettings: '"calt" 0, "clig" 0, "liga" 0',
                }
          }
        />
      </div>
    </div>
  )
}
