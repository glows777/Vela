/**
 * Embedded `@xterm/xterm` escape hatch for Herdr terminals.
 * Defaults to `observe` mode (`observe: true, resizeNotifications: true`) so it
 * never steals `Herdr.app` column width; clicking or toggling switches to
 * `interactive` mode with `DATA`/`RESIZE`/`FOCUS` framing, post-parse `CREDIT`
 * acks, crisp DOM rendering with live theme sync, Unicode 11 CJK widths, and
 * IME-safe keys.
 */

import '@xterm/xterm/css/xterm.css'
import { FitAddon } from '@xterm/addon-fit'
import { Unicode11Addon } from '@xterm/addon-unicode11'
import { type ITheme, Terminal } from '@xterm/xterm'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { HerdrAttachHandle, HerdrAttachMode } from '../../shared/herdr.ts'
import { errorMessage } from '../errors.ts'
import { cn } from '../ui/cn.ts'
import { vela } from '../vela.ts'
import { terminalStyles as styles } from './herdr-chat-styles.ts'

export type TerminalPaneProps = {
  address: string
  defaultMode?: HerdrAttachMode
  compact?: boolean
  className?: string
}

type AttachStatus = 'connecting' | 'attached' | 'closed' | 'error'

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
  defaultMode = 'observe',
  compact = false,
  className,
}: TerminalPaneProps) {
  const containerRef = useRef<HTMLDivElement>(null)
  const termRef = useRef<Terminal | null>(null)
  const fitRef = useRef<FitAddon | null>(null)
  const handleRef = useRef<HerdrAttachHandle | null>(null)
  const modeRef = useRef<HerdrAttachMode>(defaultMode)
  const disconnectedInBackgroundRef = useRef(false)
  const autoReattachedRef = useRef(false)

  const [mode, setMode] = useState<HerdrAttachMode>(defaultMode)
  const [trackedKey, setTrackedKey] = useState(`${address}:${defaultMode}`)
  const [status, setStatus] = useState<AttachStatus>('connecting')
  const [statusDetail, setStatusDetail] = useState<string>('')
  const [reconnectSeq, setReconnectSeq] = useState(0)

  const nextTrackedKey = `${address}:${defaultMode}`
  if (trackedKey !== nextTrackedKey) {
    setTrackedKey(nextTrackedKey)
    setMode(defaultMode)
  }

  modeRef.current = mode

  const triggerReconnect = useCallback(() => {
    disconnectedInBackgroundRef.current = false
    autoReattachedRef.current = false
    setReconnectSeq((n) => n + 1)
  }, [])

  // Mount and configure the xterm instance once per container lifecycle.
  useEffect(() => {
    const container = containerRef.current
    if (!container) return

    const term = new Terminal({
      allowProposedApi: true,
      cursorBlink: true,
      fontFamily: resolveTerminalFontFamily(),
      fontSize: compact ? 12 : 13,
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

    const fitInteractive = () => {
      const rect = container.getBoundingClientRect()
      if (rect.width < 24 || rect.height < 24) return
      try {
        fitAddon.fit()
        if (
          modeRef.current === 'interactive' &&
          term.cols > 0 &&
          term.rows > 0
        ) {
          handleRef.current?.resize(term.cols, term.rows)
        }
      } catch {
        // Ignore transient layout measurement failures.
      }
    }

    try {
      fitAddon.fit()
    } catch {
      // Container may not have layout dimensions on first paint.
    }

    let disposed = false
    void document.fonts?.ready.then(() => {
      if (disposed) return
      term.options.fontFamily = resolveTerminalFontFamily()
      if (modeRef.current === 'interactive') {
        fitInteractive()
      } else {
        term.refresh(0, Math.max(0, term.rows - 1))
      }
    })

    // Keep terminal colors aligned with Light / Dark / High-contrast theme switches.
    const syncTheme = () => {
      if (disposed) return
      term.options.theme = buildTerminalTheme()
    }
    const themeObserver = new MutationObserver(syncTheme)
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme', 'class'],
    })
    const colorSchemeQuery =
      typeof window.matchMedia === 'function'
        ? window.matchMedia('(prefers-color-scheme: dark)')
        : null
    colorSchemeQuery?.addEventListener('change', syncTheme)

    // IME-safe key handling: never interfere with composition; handle macOS ⌘C / ⌘V cleanly.
    term.attachCustomKeyEventHandler((ev) => {
      if (ev.isComposing || ev.key === 'Process' || ev.keyCode === 229) {
        return true
      }
      if (modeRef.current === 'observe') {
        if (
          ev.metaKey &&
          !ev.ctrlKey &&
          !ev.altKey &&
          ev.key.toLowerCase() === 'c'
        ) {
          if (term.hasSelection()) {
            void navigator.clipboard?.writeText(term.getSelection())
          }
          return false
        }
        return false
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
      }
      return true
    })

    const dataSub = term.onData((data) => {
      if (modeRef.current !== 'interactive') return
      handleRef.current?.write(data)
    })

    const textarea = term.textarea
    const onFocus = () => {
      if (modeRef.current === 'interactive') handleRef.current?.focus(true)
    }
    const onBlur = () => {
      if (modeRef.current === 'interactive') handleRef.current?.focus(false)
    }
    textarea?.addEventListener('focus', onFocus)
    textarea?.addEventListener('blur', onBlur)

    const resizeObserver = new ResizeObserver(() => {
      if (modeRef.current !== 'interactive') return
      fitInteractive()
    })
    resizeObserver.observe(container)

    termRef.current = term
    fitRef.current = fitAddon

    return () => {
      disposed = true
      themeObserver.disconnect()
      colorSchemeQuery?.removeEventListener('change', syncTheme)
      resizeObserver.disconnect()
      textarea?.removeEventListener('focus', onFocus)
      textarea?.removeEventListener('blur', onBlur)
      dataSub.dispose()
      term.dispose()
      termRef.current = null
      fitRef.current = null
    }
  }, [compact])

  // Manage the framed `terminal.attach` stream for (address, mode, reconnectSeq).
  useEffect(() => {
    let cancelled = false
    let activeHandle: HerdrAttachHandle | null = null
    const term = termRef.current
    const fitAddon = fitRef.current

    if (!term) return

    setStatus('connecting')
    setStatusDetail('')
    term.reset()

    if (mode === 'interactive' && fitAddon) {
      try {
        fitAddon.fit()
      } catch {
        // Use current cols/rows if container is not measurable yet.
      }
    }

    const cols = Math.max(1, term.cols || 80)
    const rows = Math.max(1, term.rows || 24)
    const isResumed = reconnectSeq > 0

    void vela.herdr
      .attach(
        {
          terminal: address,
          cols,
          rows,
          observe: mode === 'observe',
          resizeNotifications: true,
          resumed: isResumed || undefined,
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
            if (mode === 'observe' && event.cols > 0 && event.rows > 0) {
              try {
                term.resize(event.cols, event.rows)
              } catch {
                // Ignore out-of-range resize from remote during teardown.
              }
            }
            return
          }
          if (event.type === 'closed') {
            activeHandle = null
            handleRef.current = null
            setStatus('closed')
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
          disconnectedInBackgroundRef.current = false
          autoReattachedRef.current = false
          setStatus('attached')
          setStatusDetail('')
          if (mode === 'observe') {
            const remoteCols = handle.terminal.cols
            const remoteRows = handle.terminal.rows
            if (remoteCols > 0 && remoteRows > 0) {
              try {
                term.resize(remoteCols, remoteRows)
              } catch {
                // Keep existing dimensions if resize fails.
              }
            }
          } else {
            term.focus()
            handle.focus(true)
          }
        },
        (cause) => {
          if (cancelled) return
          setStatus('error')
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
  }, [address, mode, reconnectSeq])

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

  const handleViewportClick = () => {
    if (mode === 'observe') {
      setMode('interactive')
    } else {
      termRef.current?.focus()
    }
  }

  return (
    <div
      className={cn(styles.root, compact && styles.rootCompact, className)}
      data-terminal-address={address}
      data-terminal-mode={mode}
    >
      <div className={styles.toolbar}>
        <div className={styles.toolbarLeft}>
          <fieldset className={styles.modeGroup} aria-label="Terminal mode">
            <button
              type="button"
              className={styles.modeBtn}
              data-active={mode === 'observe' ? 'true' : undefined}
              aria-pressed={mode === 'observe'}
              onClick={() => setMode('observe')}
            >
              Observe
            </button>
            <button
              type="button"
              className={styles.modeBtn}
              data-active={mode === 'interactive' ? 'true' : undefined}
              aria-pressed={mode === 'interactive'}
              onClick={() => setMode('interactive')}
            >
              Interactive
            </button>
          </fieldset>
          {status !== 'attached' ? (
            <span className={styles.statusText}>
              {status === 'connecting'
                ? 'Connecting…'
                : statusDetail || 'Disconnected'}
            </span>
          ) : null}
        </div>
        <div className={styles.toolbarRight}>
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
      </div>
      <div
        role="application"
        aria-label="Terminal"
        tabIndex={-1}
        className={styles.viewportWrap}
        onClick={handleViewportClick}
        onKeyDown={(ev) => {
          if (mode === 'observe' && (ev.key === 'Enter' || ev.key === ' ')) {
            setMode('interactive')
          }
        }}
      >
        <div ref={containerRef} className={styles.viewport} />
        {mode === 'observe' && status === 'attached' ? (
          <span className={styles.observeHint}>Click to interact</span>
        ) : null}
      </div>
    </div>
  )
}
