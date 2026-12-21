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
import { Unicode11Addon } from '@xterm/addon-unicode11'
import { type ITheme, Terminal } from '@xterm/xterm'
import { MoveHorizontal } from 'lucide-react'
import { useCallback, useEffect, useId, useRef, useState } from 'react'
import type { HerdrAttachHandle } from '../../shared/herdr.ts'
import { errorMessage } from '../errors.ts'
import { cn } from '../ui/cn.ts'
import { useOverlayLayer } from '../ui/overlay-stack.ts'
import { vela } from '../vela.ts'
import { terminalStyles as styles } from './herdr-chat-styles.ts'

export type TerminalPaneProps = {
  address: string
  compact?: boolean
  autoFocus?: boolean
  className?: string
}

type AttachStatus = 'connecting' | 'attached' | 'closed' | 'error'

const OVERFLOW_THRESHOLD_PX = 4
const FALLBACK_MONO_FONT =
  '"Geist Mono", ui-monospace, "SF Mono", SFMono-Regular, Menlo, Consolas, monospace'

function readTokenColor(token: string, fallback: string): string {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return fallback
  }
  const value = getComputedStyle(document.documentElement)
    .getPropertyValue(token)
    .trim()
  return value || fallback
}

function resolveTerminalFontFamily(): string {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return FALLBACK_MONO_FONT
  }
  const value = getComputedStyle(document.documentElement)
    .getPropertyValue('--vela-family-mono')
    .trim()
  return value && !value.includes('var(') ? value : FALLBACK_MONO_FONT
}

/** Derives xterm font size from the active `--vela-chat-text-size` token. */
function resolveTerminalFontSize(compact: boolean): number {
  const offset = compact ? 2 : 1
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return 14 - offset
  }
  const raw = getComputedStyle(document.documentElement)
    .getPropertyValue('--vela-chat-text-size')
    .trim()
  const parsed = Number.parseFloat(raw)
  const chatPx = Number.isFinite(parsed) && parsed > 0 ? parsed : 14
  return Math.max(10, Math.round(chatPx) - offset)
}

function buildTerminalTheme(): ITheme {
  const background = readTokenColor('--vela-inverse', '#141918')
  const foreground = readTokenColor('--vela-on-inverse', '#f5f5f0')
  const cursor = readTokenColor('--vela-mint', '#b8e8c8')
  const selectionBackground = readTokenColor(
    '--vela-terminal-border',
    '#2e3b38',
  )
  return {
    background,
    foreground,
    cursor,
    cursorAccent: background,
    selectionBackground,
  }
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
  const viewportWrapRef = useRef<HTMLDivElement>(null)
  const containerRef = useRef<HTMLDivElement>(null)
  const termRef = useRef<Terminal | null>(null)
  const fitRef = useRef<FitAddon | null>(null)
  const handleRef = useRef<HerdrAttachHandle | null>(null)
  const autoFocusRef = useRef(Boolean(autoFocus))
  const engagedRef = useRef(Boolean(autoFocus))
  const statusRef = useRef<AttachStatus>('connecting')
  const ptySizeRef = useRef<{ cols: number; rows: number } | null>(null)
  const measureRafRef = useRef<number | null>(null)
  const disconnectedInBackgroundRef = useRef(false)
  const autoReattachedRef = useRef(false)

  autoFocusRef.current = Boolean(autoFocus)

  const paneId = useId()
  const [engaged, setEngaged] = useState(Boolean(autoFocus))
  const [status, setStatus] = useState<AttachStatus>('connecting')
  const [statusDetail, setStatusDetail] = useState<string>('')
  const [overflowCols, setOverflowCols] = useState<number | null>(null)
  const [reconnectSeq, setReconnectSeq] = useState(0)

  useOverlayLayer({
    id: `terminal-focus-${paneId}`,
    kind: 'terminal-focus',
    active: engaged,
    blocksAppShortcuts: false,
    passthroughEscape: true,
    onDismiss: () => {},
  })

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

  // Mount and configure the xterm instance once per container lifecycle.
  useEffect(() => {
    const container = containerRef.current
    if (!container) return

    const term = new Terminal({
      allowProposedApi: true,
      cursorBlink: true,
      fontFamily: resolveTerminalFontFamily(),
      fontSize: resolveTerminalFontSize(compact),
      lineHeight: 1.35,
      scrollback: 5_000,
      theme: buildTerminalTheme(),
    })

    const fitAddon = new FitAddon()
    term.loadAddon(fitAddon)

    const unicode11 = new Unicode11Addon()
    term.loadAddon(unicode11)
    term.unicode.activeVersion = '11'

    term.open(container)

    try {
      fitAddon.fit()
    } catch {
      // Container may not have layout dimensions on first paint.
    }

    let disposed = false
    void document.fonts?.ready.then(() => {
      if (disposed) return
      term.options.fontFamily = resolveTerminalFontFamily()
      if (engagedRef.current) {
        fitInteractive()
      } else {
        term.refresh(0, Math.max(0, term.rows - 1))
        scheduleMeasureOverflow()
      }
    })

    // Keep terminal colors and font size aligned with theme and text-size switches.
    const syncAppearance = () => {
      if (disposed) return
      term.options.theme = buildTerminalTheme()
      const nextFontSize = resolveTerminalFontSize(compact)
      if (term.options.fontSize !== nextFontSize) {
        term.options.fontSize = nextFontSize
        if (engagedRef.current) {
          fitInteractive()
        } else {
          term.refresh(0, Math.max(0, term.rows - 1))
          scheduleMeasureOverflow()
        }
      }
    }
    const themeObserver = new MutationObserver(syncAppearance)
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: [
        'data-theme',
        'data-theme-preset',
        'data-chat-size',
        'style',
      ],
    })
    const colorSchemeQuery =
      typeof window.matchMedia === 'function'
        ? window.matchMedia('(prefers-color-scheme: dark)')
        : null
    const contrastQuery =
      typeof window.matchMedia === 'function'
        ? window.matchMedia('(prefers-contrast: more)')
        : null
    const forcedColorsQuery =
      typeof window.matchMedia === 'function'
        ? window.matchMedia('(forced-colors: active)')
        : null
    colorSchemeQuery?.addEventListener('change', syncAppearance)
    contrastQuery?.addEventListener('change', syncAppearance)
    forcedColorsQuery?.addEventListener('change', syncAppearance)

    // IME-safe key handling: never interfere with composition; handle macOS ⌘C / ⌘V cleanly.
    term.attachCustomKeyEventHandler((ev) => {
      if (ev.isComposing || ev.key === 'Process' || ev.keyCode === 229) {
        return true
      }
      if (ev.metaKey && !ev.ctrlKey && !ev.altKey) {
        const key = ev.key.toLowerCase()
        if (key === 'c') {
          if (ev.type === 'keydown' && term.hasSelection()) {
            void navigator.clipboard?.writeText(term.getSelection())
          }
          return false
        }
        if (key === 'v') {
          // Return false so Electron/Chromium fires the native paste event into xterm's textarea.
          return false
        }
        if (key === 'j' && !ev.shiftKey) {
          // Let ⌘J bubble to HerdrChatView so it cleanly closes the Terminal drawer.
          return false
        }
      }
      return true
    })

    const dataSub = term.onData((data) => {
      if (!engagedRef.current) engage()
      handleRef.current?.write(data)
    })

    const textarea = term.textarea
    const onFocus = () => {
      engage()
    }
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

    return () => {
      disposed = true
      if (measureRafRef.current !== null) {
        cancelAnimationFrame(measureRafRef.current)
        measureRafRef.current = null
      }
      themeObserver.disconnect()
      colorSchemeQuery?.removeEventListener('change', syncAppearance)
      contrastQuery?.removeEventListener('change', syncAppearance)
      forcedColorsQuery?.removeEventListener('change', syncAppearance)
      resizeObserver.disconnect()
      textarea?.removeEventListener('focus', onFocus)
      textarea?.removeEventListener('blur', onBlur)
      dataSub.dispose()
      term.dispose()
      termRef.current = null
      fitRef.current = null
    }
  }, [compact, engage, fitInteractive, scheduleMeasureOverflow])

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
    const shouldResume = !shouldAutoFocus

    void vela.herdr
      .attach(
        {
          terminal: address,
          cols,
          rows,
          observe: false,
          resizeNotifications: true,
          resumed: shouldResume,
        },
        (event) => {
          if (cancelled) return
          if (event.type === 'data') {
            const bytes = event.data
            const byteLength = bytes.byteLength
            term.write(bytes, () => {
              if (!cancelled && activeHandle) {
                activeHandle.ack(byteLength)
              }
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
      if (toClose) {
        void toClose.close().catch(() => {})
      }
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
      data-terminal-pane="true"
      data-terminal-address={address}
      data-terminal-status={status}
    >
      {status !== 'attached' ? (
        <div className={styles.statusBar} role="status">
          <span className={styles.statusText}>
            {status === 'connecting'
              ? 'Connecting…'
              : statusDetail || 'Disconnected'}
          </span>
          {status === 'closed' || status === 'error' ? (
            <button
              type="button"
              className={styles.reconnectBtn}
              onClick={triggerReconnect}
            >
              Reconnect
            </button>
          ) : null}
        </div>
      ) : null}
      {!engaged && status === 'attached' && overflowCols !== null ? (
        <button
          type="button"
          className={styles.fitPill}
          data-terminal-fit-pill="true"
          data-terminal-overflow-cols={String(overflowCols)}
          title={`Terminal is ${overflowCols} columns wide — click to fit this pane`}
          aria-label={`Fit width (${overflowCols} columns)`}
          onPointerDown={(event) => {
            event.stopPropagation()
          }}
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
        data-terminal-engaged={engaged ? 'true' : 'false'}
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
