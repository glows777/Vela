/**
 * Embedded `@xterm/xterm` surface for Herdr terminals.
 * Uses a single always-interactive `terminal.attach` stream (`observe: false`,
 * `resizeNotifications: true`) with `herdr-core v0.1.23` safe size-leadership:
 * unfocused panes attach with `resumed: true` and follow the active viewer's
 * size without sending `RESIZE`; clicking, focusing, or typing engages immediately
 * with `RESIZE` + `FOCUS(1)` + `DATA` and zero reconnect flicker.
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
import { errorMessage } from '../errors.ts'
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
import { createTerminalWebLinkHandler } from './terminal-links.ts'
import type { ResolvedTerminalSurface } from './terminal-theme.ts'
import {
  captureTerminalScrollSnapshot,
  getNavigatorKeyboard,
  isMacPlatform,
  isPointerOnViewportScrollbar,
  isViewportWrapAtBottom,
  OVERFLOW_THRESHOLD_PX,
  restoreTerminalScrollOnShow,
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
  const engagedRef = useRef(Boolean(autoFocus && visible))
  const statusRef = useRef<TerminalAttachStatus>('connecting')
  const ptySizeRef = useRef<{ cols: number; rows: number } | null>(null)
  const measureRafRef = useRef<number | null>(null)
  const wrapScrollRafRef = useRef<number | null>(null)
  const stickWrapToBottomRef = useRef(true)
  const programmaticWrapScrollTopRef = useRef<number | null>(null)
  const pendingEngageFitRef = useRef<{
    followBottom: boolean
    preserveViewportY: number | null
  } | null>(null)
  const savedScrollRef = useRef<TerminalScrollSnapshot | null>(null)
  const fontsLoadedBeforeAttachRef = useRef(false)
  const surfaceRef = useRef<ResolvedTerminalSurface>(null!)

  autoFocusRef.current = Boolean(autoFocus)
  visibleRef.current = visible

  const paneId = useId()
  const [engaged, setEngaged] = useState(Boolean(autoFocus && visible))
  const [engageSeq, setEngageSeq] = useState(0)
  const [linkError, setLinkError] = useState('')
  const [overflowCols, setOverflowCols] = useState<number | null>(null)

  useOverlayLayer({
    id: `terminal-focus-${paneId}`,
    kind: 'terminal-focus',
    active: engaged,
    blocksAppShortcuts: false,
    passthroughEscape: true,
    onDismiss: () => {},
  })

  const cancelWrapBottomScroll = useCallback(() => {
    if (wrapScrollRafRef.current !== null) {
      cancelAnimationFrame(wrapScrollRafRef.current)
      wrapScrollRafRef.current = null
    }
  }, [])

  const scrollWrapToBottomNow = useCallback(() => {
    if (
      !visibleRef.current ||
      engagedRef.current ||
      !stickWrapToBottomRef.current
    ) {
      return
    }
    const wrap = viewportWrapRef.current
    if (!wrap) return
    const target = Math.max(0, wrap.scrollHeight - wrap.clientHeight)
    if (target <= 0 || Math.abs(wrap.scrollTop - target) <= 1) return
    programmaticWrapScrollTopRef.current = target
    wrap.scrollTop = target
  }, [])

  const scheduleWrapBottomScroll = useCallback(() => {
    if (
      !visibleRef.current ||
      engagedRef.current ||
      !stickWrapToBottomRef.current
    ) {
      return
    }
    scrollWrapToBottomNow()
    cancelWrapBottomScroll()
    wrapScrollRafRef.current = requestAnimationFrame(() => {
      wrapScrollRafRef.current = null
      scrollWrapToBottomNow()
    })
  }, [cancelWrapBottomScroll, scrollWrapToBottomNow])

  const measureOverflow = useCallback(() => {
    if (
      !visibleRef.current ||
      engagedRef.current ||
      statusRef.current !== 'attached'
    ) {
      setOverflowCols(null)
      return
    }
    const wrap = viewportWrapRef.current
    const term = termRef.current
    if (!wrap || !term) {
      setOverflowCols(null)
      return
    }
    if (
      wrap.clientWidth <= 0 ||
      wrap.scrollWidth <= wrap.clientWidth + OVERFLOW_THRESHOLD_PX
    ) {
      setOverflowCols(null)
      return
    }
    const cols = ptySizeRef.current?.cols ?? term.cols
    setOverflowCols(cols > 0 ? cols : null)
  }, [])

  const scheduleMeasureOverflow = useCallback(() => {
    if (measureRafRef.current !== null) {
      cancelAnimationFrame(measureRafRef.current)
      measureRafRef.current = null
    }
    if (
      !visibleRef.current ||
      engagedRef.current ||
      statusRef.current !== 'attached'
    ) {
      setOverflowCols(null)
      return
    }
    measureRafRef.current = requestAnimationFrame(() => {
      measureRafRef.current = null
      measureOverflow()
    })
  }, [measureOverflow])

  const syncPtySize = useCallback(
    (handle: HerdrAttachHandle | null, term: Terminal | null) => {
      if (!handle || !term || term.cols <= 0 || term.rows <= 0) return
      const cur = ptySizeRef.current
      if (!cur || cur.cols !== term.cols || cur.rows !== term.rows) {
        ptySizeRef.current = { cols: term.cols, rows: term.rows }
        handle.resize(term.cols, term.rows)
      }
    },
    [],
  )

  const fitInteractive = useCallback(() => {
    if (!visibleRef.current || pendingEngageFitRef.current !== null) return
    const container = containerRef.current
    const term = termRef.current
    const fitAddon = fitRef.current
    if (!container || !term || !fitAddon) return
    const rect = container.getBoundingClientRect()
    if (rect.width < 24 || rect.height < 24) return
    try {
      fitAddon.fit()
    } catch {
      return
    }
    if (!engagedRef.current) return
    syncPtySize(handleRef.current, term)
  }, [syncPtySize])

  const engage = useCallback(() => {
    if (!visibleRef.current || engagedRef.current) return
    const term = termRef.current
    const handle = handleRef.current
    const atTermBottom = term
      ? term.buffer.active.viewportY >= term.buffer.active.baseY
      : true
    const followBottom = atTermBottom && stickWrapToBottomRef.current
    pendingEngageFitRef.current = {
      followBottom,
      preserveViewportY: followBottom
        ? null
        : (term?.buffer.active.viewportY ?? null),
    }
    cancelWrapBottomScroll()
    engagedRef.current = true
    setEngaged(true)
    setEngageSeq((n) => n + 1)
    setOverflowCols(null)
    if (viewportWrapRef.current) {
      programmaticWrapScrollTopRef.current = null
      viewportWrapRef.current.scrollLeft = 0
      viewportWrapRef.current.scrollTop = 0
    }
    handle?.focus(true)
  }, [cancelWrapBottomScroll])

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
    engagedRef,
    visibleRef,
    fitInteractive,
    scheduleMeasureOverflow,
    refreshDecorations,
  })
  const {
    surface,
    fontLigatures,
    optionAsMetaRef,
    readAppearance,
    getProfileSnapshot,
    getEffectiveAppearanceMode,
    loadProfile,
    applyAppearance,
  } = appearance
  surfaceRef.current = surface

  // Mount and configure the xterm instance once per container lifecycle.
  useEffect(() => {
    const container = containerRef.current
    if (!container) return

    const initial = readAppearance()
    optionAsMetaRef.current = initial.optionAsMeta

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
          if (!disposed) {
            setLinkError(`Could not open ${url}: ${errorMessage(cause)}`)
          }
        },
      }),
    )
    term.loadAddon(webLinksAddon)

    const searchResultsSub =
      searchAddon.onDidChangeResults(handleResultsChanged)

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
        if (engagedRef.current) {
          fitInteractive()
        } else {
          term.refresh(0, Math.max(0, term.rows - 1))
          scheduleMeasureOverflow()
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
        sendData: (data) => {
          if (!visibleRef.current) return
          if (!engagedRef.current) engage()
          handleRef.current?.write(data)
        },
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

    const dataSub = term.onData((data) => {
      if (!visibleRef.current) return
      if (!engagedRef.current) engage()
      handleRef.current?.write(data)
    })

    const textarea = term.textarea
    const onFocus = () => {
      if (!visibleRef.current) {
        term.textarea?.blur()
        return
      }
      engage()
    }
    const onBlur = () => {
      if (!visibleRef.current) return
      const wasEngaged = engagedRef.current
      pendingEngageFitRef.current = null
      engagedRef.current = false
      setEngaged(false)
      if (wasEngaged) {
        handleRef.current?.focus(false)
      }
      scheduleMeasureOverflow()
    }
    textarea?.addEventListener('focus', onFocus)
    textarea?.addEventListener('blur', onBlur)

    const viewportWrap = viewportWrapRef.current
    const resizeObserver = new ResizeObserver(() => {
      if (!visibleRef.current) return
      // On herdr-core v0.1.23, RESIZE calls touch() immediately; only resize when actively engaged.
      if (!engagedRef.current) {
        scheduleMeasureOverflow()
        if (stickWrapToBottomRef.current) {
          scheduleWrapBottomScroll()
        }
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
      if (measureRafRef.current !== null) {
        cancelAnimationFrame(measureRafRef.current)
        measureRafRef.current = null
      }
      window.removeEventListener('keydown', onWindowKey, true)
      window.removeEventListener('keyup', onWindowKey, true)
      window.removeEventListener('blur', onWindowBlur)
      keyboard?.removeEventListener?.('layoutchange', refreshLayoutMap)
      resizeObserver.disconnect()
      textarea?.removeEventListener('focus', onFocus)
      textarea?.removeEventListener('blur', onBlur)
      searchResultsSub.dispose()
      dataSub.dispose()
      term.dispose()
      termRef.current = null
      fitRef.current = null
      searchRef.current = null
    }
  }, [
    cancelWrapBottomScroll,
    clearTerminalScreen,
    engage,
    fitInteractive,
    handleResultsChanged,
    isMac,
    openFind,
    optionAsMetaRef,
    readAppearance,
    scheduleMeasureOverflow,
    scheduleWrapBottomScroll,
  ])

  const { status, statusDetail, triggerReconnect } = useTerminalAttach({
    address,
    termRef,
    fitRef,
    viewportWrapRef,
    handleRef,
    autoFocusRef,
    visibleRef,
    engagedRef,
    statusRef,
    ptySizeRef,
    stickWrapToBottomRef,
    programmaticWrapScrollTopRef,
    savedScrollRef,
    fontsLoadedBeforeAttachRef,
    setEngaged,
    setOverflowCols,
    setLinkError,
    getProfileSnapshot,
    getEffectiveAppearanceMode,
    loadProfile,
    applyAppearance,
    syncPtySize,
    scheduleMeasureOverflow,
    scheduleWrapBottomScroll,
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
      )
      cancelWrapBottomScroll()
      if (measureRafRef.current !== null) {
        cancelAnimationFrame(measureRafRef.current)
        measureRafRef.current = null
      }
      pendingEngageFitRef.current = null
      engagedRef.current = false
      setEngaged(false)
      setOverflowCols(null)
      handleRef.current?.focus(false)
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

    const saved = savedScrollRef.current
    savedScrollRef.current = null
    restoreTerminalScrollOnShow({
      term,
      wrap,
      saved,
      autoFocus: autoFocusRef.current,
      stickWrapToBottom: stickWrapToBottomRef,
      programmaticWrapScrollTop: programmaticWrapScrollTopRef,
      engage,
      scheduleWrapBottomScroll,
      scheduleMeasureOverflow,
    })
  }, [
    cancelWrapBottomScroll,
    dismissFind,
    engage,
    scheduleMeasureOverflow,
    scheduleWrapBottomScroll,
    visible,
  ])

  // Fit & resize once AFTER `engaged` commits `overflow-hidden` to DOM (removing classic
  // scrollbar gutters before measuring so clicking or ⌘J-engaging emits strictly 1 RESIZE).
  useLayoutEffect(() => {
    void engageSeq
    const pending = pendingEngageFitRef.current
    if (!pending) return
    if (!visible || !engagedRef.current) {
      pendingEngageFitRef.current = null
      return
    }
    if (!engaged) return
    pendingEngageFitRef.current = null
    const term = termRef.current
    const fitAddon = fitRef.current
    if (!term || !fitAddon) return
    const rect = containerRef.current?.getBoundingClientRect()
    if (!rect || (rect.width >= 24 && rect.height >= 24)) {
      try {
        fitAddon.fit()
      } catch {
        // Ignore transient layout measurement failures.
      }
    }
    syncPtySize(handleRef.current, term)
    if (pending.followBottom) {
      term.scrollToBottom()
    } else if (pending.preserveViewportY !== null) {
      term.scrollToLine(pending.preserveViewportY)
    }
  }, [engaged, engageSeq, syncPtySize, visible])

  // Re-evaluate unfocused horizontal overflow whenever engagement or attach status changes.
  useEffect(() => {
    if (!visible || engaged || status !== 'attached') {
      setOverflowCols(null)
      return
    }
    scheduleMeasureOverflow()
  }, [visible, engaged, status, scheduleMeasureOverflow])

  // Engage cleanly when `autoFocus` flips to true on an already-mounted visible terminal pane.
  useEffect(() => {
    if (!autoFocus || !visible || engagedRef.current) return
    termRef.current?.focus()
    engage()
  }, [autoFocus, visible, engage])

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
        showFitPill={!find.open && visible && !engaged && status === 'attached'}
        overflowCols={overflowCols}
        onReconnect={triggerReconnect}
        onDismissLinkError={() => setLinkError('')}
        onFitWidth={() => {
          engage()
          termRef.current?.focus()
        }}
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
        aria-label="Terminal"
        tabIndex={-1}
        className={cn(
          styles.viewportWrap,
          !engaged && styles.viewportWrapScrollable,
        )}
        style={
          !engaged
            ? { scrollbarColor: `${surface.borderColor} transparent` }
            : undefined
        }
        data-terminal-engaged={engaged ? 'true' : 'false'}
        onScroll={(event) => {
          if (!visibleRef.current || engagedRef.current) return
          const wrap = event.currentTarget
          const programmaticTarget = programmaticWrapScrollTopRef.current
          if (
            programmaticTarget !== null &&
            Math.abs(wrap.scrollTop - programmaticTarget) <= 2
          ) {
            programmaticWrapScrollTopRef.current = null
            return
          }
          programmaticWrapScrollTopRef.current = null
          stickWrapToBottomRef.current = isViewportWrapAtBottom(wrap)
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
          const wrap = event.currentTarget
          if (
            isPointerOnViewportScrollbar(
              {
                rect: wrap.getBoundingClientRect(),
                clientLeft: wrap.clientLeft,
                clientTop: wrap.clientTop,
                clientWidth: wrap.clientWidth,
                clientHeight: wrap.clientHeight,
                scrollWidth: wrap.scrollWidth,
                scrollHeight: wrap.scrollHeight,
              },
              event.clientX,
              event.clientY,
            )
          ) {
            return
          }
          engage()
          termRef.current?.focus()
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
