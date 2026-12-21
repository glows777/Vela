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
import { MoveHorizontal, X } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { HerdrAttachHandle } from '../../shared/herdr.ts'
import { errorMessage } from '../errors.ts'
import { cn } from '../ui/cn.ts'
import { vela } from '../vela.ts'
import { terminalStyles as styles } from './herdr-chat-styles.ts'
import { useTerminalAppearance } from './terminal-appearance-hook.ts'
import {
  TERMINAL_FIND_HIGHLIGHT_LIMIT,
  TerminalFindBar,
  useTerminalFind,
} from './terminal-find-bar.tsx'
import {
  createAltModifierState,
  createTerminalKeyHandler,
  matchTerminalWrapperShortcut,
  resetAltModifierState,
  updateAltModifierState,
} from './terminal-keys.ts'
import { createTerminalWebLinkHandler } from './terminal-links.ts'
import type { ResolvedTerminalSurface } from './terminal-theme.ts'

export type TerminalPaneProps = {
  address: string
  compact?: boolean
  autoFocus?: boolean
  className?: string
}

type AttachStatus = 'connecting' | 'attached' | 'closed' | 'error'

const OVERFLOW_THRESHOLD_PX = 4

type NavigatorKeyboardLike = {
  getLayoutMap?: () => Promise<ReadonlyMap<string, string>>
  addEventListener?: (type: 'layoutchange', listener: () => void) => void
  removeEventListener?: (type: 'layoutchange', listener: () => void) => void
}

function getNavigatorKeyboard(): NavigatorKeyboardLike | undefined {
  if (typeof navigator === 'undefined') return undefined
  return (navigator as Navigator & { keyboard?: NavigatorKeyboardLike })
    .keyboard
}

function isMacPlatform(): boolean {
  return (
    typeof navigator !== 'undefined' && navigator.platform.startsWith('Mac')
  )
}

function formatCloseReason(reason: Record<string, unknown> | null): string {
  if (!reason) return 'Disconnected'
  const text =
    typeof reason.message === 'string'
      ? reason.message
      : typeof reason.reason === 'string'
        ? reason.reason
        : ''
  return text ? `Disconnected: ${text}` : 'Disconnected'
}

export function TerminalPane({
  address,
  compact = false,
  autoFocus = false,
  className,
}: TerminalPaneProps) {
  const isMac = isMacPlatform()

  const viewportWrapRef = useRef<HTMLDivElement>(null)
  const containerRef = useRef<HTMLDivElement>(null)
  const termRef = useRef<Terminal | null>(null)
  const fitRef = useRef<FitAddon | null>(null)
  const searchRef = useRef<SearchAddon | null>(null)
  const handleRef = useRef<HerdrAttachHandle | null>(null)
  const autoFocusRef = useRef(Boolean(autoFocus))
  const engagedRef = useRef(Boolean(autoFocus))
  const statusRef = useRef<AttachStatus>('connecting')
  const ptySizeRef = useRef<{ cols: number; rows: number } | null>(null)
  const measureRafRef = useRef<number | null>(null)
  const disconnectedInBackgroundRef = useRef(false)
  const autoReattachedRef = useRef(false)
  const surfaceRef = useRef<ResolvedTerminalSurface>(null!)

  autoFocusRef.current = Boolean(autoFocus)

  const [engaged, setEngaged] = useState(Boolean(autoFocus))
  const [status, setStatus] = useState<AttachStatus>('connecting')
  const [statusDetail, setStatusDetail] = useState<string>('')
  const [linkError, setLinkError] = useState<string>('')
  const [overflowCols, setOverflowCols] = useState<number | null>(null)
  const [reconnectSeq, setReconnectSeq] = useState(0)

  const updateStatus = useCallback((next: AttachStatus) => {
    statusRef.current = next
    setStatus(next)
    if (next !== 'attached') setOverflowCols(null)
  }, [])

  const measureOverflow = useCallback(() => {
    if (engagedRef.current || statusRef.current !== 'attached') {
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
    if (engagedRef.current || statusRef.current !== 'attached') {
      setOverflowCols(null)
      return
    }
    measureRafRef.current = requestAnimationFrame(() => {
      measureRafRef.current = null
      measureOverflow()
    })
  }, [measureOverflow])

  const triggerReconnect = useCallback(() => {
    disconnectedInBackgroundRef.current = false
    autoReattachedRef.current = false
    setReconnectSeq((n) => n + 1)
  }, [])

  const fitInteractive = useCallback(() => {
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
    if (!engagedRef.current || term.cols <= 0 || term.rows <= 0) return
    const cur = ptySizeRef.current
    if (!cur || cur.cols !== term.cols || cur.rows !== term.rows) {
      ptySizeRef.current = { cols: term.cols, rows: term.rows }
      handleRef.current?.resize(term.cols, term.rows)
    }
  }, [])

  const engage = useCallback(() => {
    const term = termRef.current
    const fitAddon = fitRef.current
    const handle = handleRef.current
    const wasEngaged = engagedRef.current
    engagedRef.current = true
    setEngaged(true)
    setOverflowCols(null)
    if (viewportWrapRef.current) {
      viewportWrapRef.current.scrollLeft = 0
    }
    if (term && fitAddon) {
      const rect = containerRef.current?.getBoundingClientRect()
      if (!rect || (rect.width >= 24 && rect.height >= 24)) {
        try {
          fitAddon.fit()
        } catch {
          // Ignore transient layout measurement failures.
        }
      }
      if (handle && term.cols > 0 && term.rows > 0) {
        const cur = ptySizeRef.current
        if (!cur || cur.cols !== term.cols || cur.rows !== term.rows) {
          ptySizeRef.current = { cols: term.cols, rows: term.rows }
          handle.resize(term.cols, term.rows)
        }
      }
    }
    if (!wasEngaged && handle) {
      handle.focus(true)
    }
  }, [])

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
  const { openFind, handleResultsChanged, refreshDecorations } = find

  const appearance = useTerminalAppearance({
    compact,
    termRef,
    engagedRef,
    fitInteractive,
    scheduleMeasureOverflow,
    refreshDecorations,
  })
  const { surface, optionAsMetaRef, readAppearance } = appearance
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

    try {
      fitAddon.fit()
    } catch {
      // Container may not have layout dimensions on first paint.
    }

    void document.fonts?.ready.then(() => {
      if (disposed) return
      term.options.fontFamily = readAppearance().fontFamily
      if (engagedRef.current) {
        fitInteractive()
      } else {
        term.refresh(0, Math.max(0, term.rows - 1))
        scheduleMeasureOverflow()
      }
    })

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
          if (!engagedRef.current) engage()
          handleRef.current?.write(data)
        },
        clearTerminal: clearTerminalScreen,
        openFind,
      }),
    )

    const dataSub = term.onData((data) => {
      if (!engagedRef.current) engage()
      handleRef.current?.write(data)
    })

    const textarea = term.textarea
    const onFocus = () => engage()
    const onBlur = () => {
      engagedRef.current = false
      setEngaged(false)
      handleRef.current?.focus(false)
      scheduleMeasureOverflow()
    }
    textarea?.addEventListener('focus', onFocus)
    textarea?.addEventListener('blur', onBlur)

    const viewportWrap = viewportWrapRef.current
    const resizeObserver = new ResizeObserver(() => {
      // On herdr-core v0.1.23, RESIZE calls touch() immediately; only resize when actively engaged.
      if (!engagedRef.current) {
        scheduleMeasureOverflow()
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
    clearTerminalScreen,
    engage,
    fitInteractive,
    handleResultsChanged,
    isMac,
    openFind,
    optionAsMetaRef,
    readAppearance,
    scheduleMeasureOverflow,
  ])

  // Manage the single framed `terminal.attach` stream for (address, reconnectSeq).
  useEffect(() => {
    let cancelled = false
    let activeHandle: HerdrAttachHandle | null = null
    const term = termRef.current
    const fitAddon = fitRef.current
    if (!term) return

    const shouldAutoFocus = autoFocusRef.current && reconnectSeq === 0
    engagedRef.current = shouldAutoFocus
    setEngaged(shouldAutoFocus)
    ptySizeRef.current = null
    updateStatus('connecting')
    setStatusDetail('')
    setLinkError('')
    term.reset()

    if (fitAddon) {
      try {
        fitAddon.fit()
      } catch {
        // Use current cols/rows if container is not measurable yet.
      }
    }

    const cols = Math.max(1, term.cols || 80)
    const rows = Math.max(1, term.rows || 24)

    void vela.herdr
      .attach(
        {
          terminal: address,
          cols,
          rows,
          observe: false,
          resizeNotifications: true,
          resumed: !shouldAutoFocus,
        },
        (event) => {
          if (cancelled) return
          if (event.type === 'data') {
            const bytes = event.data
            const byteLength = bytes.byteLength
            term.write(bytes, () => {
              if (!cancelled && activeHandle) activeHandle.ack(byteLength)
            })
            return
          }
          if (event.type === 'resize') {
            if (event.cols > 0 && event.rows > 0) {
              ptySizeRef.current = { cols: event.cols, rows: event.rows }
              if (!engagedRef.current) {
                try {
                  term.resize(event.cols, event.rows)
                } catch {
                  // Ignore out-of-range resize from remote during teardown.
                }
                scheduleMeasureOverflow()
              }
            }
            return
          }
          if (event.type === 'closed') {
            activeHandle = null
            handleRef.current = null
            updateStatus('closed')
            setStatusDetail(formatCloseReason(event.reason))
            if (document.visibilityState !== 'visible') {
              disconnectedInBackgroundRef.current = true
            }
          }
        },
      )
      .then(
        (handle) => {
          if (cancelled) {
            void handle.close().catch(() => {})
            return
          }
          activeHandle = handle
          handleRef.current = handle
          ptySizeRef.current = {
            cols: handle.terminal.cols,
            rows: handle.terminal.rows,
          }
          disconnectedInBackgroundRef.current = false
          autoReattachedRef.current = false
          updateStatus('attached')
          setStatusDetail('')
          if (shouldAutoFocus || engagedRef.current) {
            engagedRef.current = true
            setEngaged(true)
            setOverflowCols(null)
            term.focus()
            if (
              term.cols > 0 &&
              term.rows > 0 &&
              (handle.terminal.cols !== term.cols ||
                handle.terminal.rows !== term.rows)
            ) {
              ptySizeRef.current = { cols: term.cols, rows: term.rows }
              handle.resize(term.cols, term.rows)
            }
            handle.focus(true)
          } else {
            const remoteCols = handle.terminal.cols
            const remoteRows = handle.terminal.rows
            if (
              remoteCols > 0 &&
              remoteRows > 0 &&
              (remoteCols !== term.cols || remoteRows !== term.rows)
            ) {
              try {
                term.resize(remoteCols, remoteRows)
              } catch {
                // Keep existing dimensions if resize fails.
              }
            }
            scheduleMeasureOverflow()
          }
        },
        (cause) => {
          if (cancelled) return
          updateStatus('error')
          setStatusDetail(errorMessage(cause))
          if (document.visibilityState !== 'visible') {
            disconnectedInBackgroundRef.current = true
          }
        },
      )

    return () => {
      cancelled = true
      const toClose = activeHandle
      activeHandle = null
      if (handleRef.current === toClose) handleRef.current = null
      if (toClose) void toClose.close().catch(() => {})
    }
  }, [address, reconnectSeq, scheduleMeasureOverflow, updateStatus])

  // Re-evaluate unfocused horizontal overflow whenever engagement or attach status changes.
  useEffect(() => {
    if (engaged || status !== 'attached') {
      setOverflowCols(null)
      return
    }
    scheduleMeasureOverflow()
  }, [engaged, status, scheduleMeasureOverflow])

  // Engage cleanly when `autoFocus` flips to true on an already-mounted terminal pane.
  useEffect(() => {
    if (!autoFocus) return
    termRef.current?.focus()
    engage()
  }, [autoFocus, engage])

  // Auto-reattach once when returning to visible after a background disconnect.
  useEffect(() => {
    const onVisibilityChange = () => {
      if (document.visibilityState !== 'visible') return
      if (
        disconnectedInBackgroundRef.current &&
        !autoReattachedRef.current &&
        !handleRef.current
      ) {
        autoReattachedRef.current = true
        disconnectedInBackgroundRef.current = false
        setReconnectSeq((n) => n + 1)
      }
    }
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }, [])

  return (
    <div
      className={cn(styles.root, compact && styles.rootCompact, className)}
      style={{
        backgroundColor: surface.background,
        borderColor: surface.borderColor,
        color: surface.foreground,
      }}
      data-terminal-pane="true"
      data-terminal-address={address}
      data-terminal-status={status}
      data-terminal-light={surface.isLight ? 'true' : 'false'}
    >
      {status !== 'attached' ? (
        <div
          className={styles.statusBar}
          role="status"
          style={{
            backgroundColor: surface.raisedBackground,
            borderBottomColor: surface.borderColor,
            color: surface.mutedForeground,
          }}
        >
          <span
            className={styles.statusText}
            style={{ color: surface.mutedForeground }}
          >
            {status === 'connecting'
              ? 'Connecting…'
              : statusDetail || 'Disconnected'}
          </span>
          {status === 'closed' || status === 'error' ? (
            <button
              type="button"
              className={styles.reconnectBtn}
              style={{
                borderColor: surface.borderColor,
                color: surface.foreground,
              }}
              onClick={triggerReconnect}
            >
              Reconnect
            </button>
          ) : null}
        </div>
      ) : null}
      {linkError ? (
        <div
          className={styles.statusBar}
          role="alert"
          data-terminal-link-error="true"
          style={{
            backgroundColor: surface.raisedBackground,
            borderBottomColor: surface.borderColor,
            color: surface.foreground,
          }}
        >
          <span
            className={styles.statusText}
            style={{ color: surface.foreground }}
          >
            {linkError}
          </span>
          <button
            type="button"
            className={styles.findBtn}
            style={{ color: surface.mutedForeground }}
            aria-label="Dismiss link error"
            onClick={() => setLinkError('')}
          >
            <X size={13} aria-hidden="true" />
          </button>
        </div>
      ) : null}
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
      {!find.open &&
      !engaged &&
      status === 'attached' &&
      overflowCols !== null ? (
        <button
          type="button"
          className={styles.fitPill}
          style={{
            backgroundColor: surface.raisedBackground,
            borderColor: surface.borderColor,
            color: surface.mutedForeground,
          }}
          data-terminal-fit-pill="true"
          data-terminal-overflow-cols={String(overflowCols)}
          title={`Terminal is ${overflowCols} columns wide — click to fit this pane`}
          aria-label={`Fit width (${overflowCols} columns)`}
          onPointerDown={(event) => event.stopPropagation()}
          onClick={() => {
            engage()
            termRef.current?.focus()
          }}
        >
          <MoveHorizontal size={11} aria-hidden="true" />
          <span>Fit width</span>
        </button>
      ) : null}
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
        onKeyDown={(event) => {
          if (event.defaultPrevented) return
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
          const wrap = event.currentTarget
          const rect = wrap.getBoundingClientRect()
          if (
            event.clientY > rect.top + wrap.clientHeight ||
            event.clientX > rect.left + wrap.clientWidth
          ) {
            return
          }
          engage()
          termRef.current?.focus()
        }}
      >
        <div ref={containerRef} className={styles.viewport} />
      </div>
    </div>
  )
}
