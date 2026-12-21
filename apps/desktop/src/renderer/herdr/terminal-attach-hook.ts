/**
 * Framed `terminal.attach` stream lifecycle hook for `TerminalPane`.
 * Coordinates bounded cold-mount profile/font readiness before initial `fitAddon.fit()`
 * and `vela.herdr.attach()`, handles data/resize/close frames, and auto-reattaches
 * once after returning to foreground from a background disconnect.
 */

import type { FitAddon } from '@xterm/addon-fit'
import type { Terminal } from '@xterm/xterm'
import { type RefObject, useCallback, useEffect, useRef, useState } from 'react'
import type { HerdrAttachHandle } from '../../shared/herdr.ts'
import type {
  TerminalAppearanceMode,
  TerminalProfileSnapshot,
} from '../../shared/terminal-profile.ts'
import { errorMessage } from '../errors.ts'
import { vela } from '../vela.ts'
import {
  ensureTerminalBundledFonts,
  isTerminalBundledFontsSettled,
} from './terminal-fonts.ts'
import {
  formatCloseReason,
  type TerminalScrollSnapshot,
  waitForTerminalAttachReady,
} from './terminal-viewport-helpers.ts'

export type TerminalAttachStatus =
  | 'connecting'
  | 'attached'
  | 'closed'
  | 'error'

export function useTerminalAttach({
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
}: {
  address: string
  termRef: RefObject<Terminal | null>
  fitRef: RefObject<FitAddon | null>
  viewportWrapRef: RefObject<HTMLDivElement | null>
  handleRef: RefObject<HerdrAttachHandle | null>
  autoFocusRef: RefObject<boolean>
  visibleRef: RefObject<boolean>
  engagedRef: RefObject<boolean>
  statusRef: RefObject<TerminalAttachStatus>
  ptySizeRef: RefObject<{ cols: number; rows: number } | null>
  stickWrapToBottomRef: RefObject<boolean>
  programmaticWrapScrollTopRef: RefObject<number | null>
  savedScrollRef: RefObject<TerminalScrollSnapshot | null>
  fontsLoadedBeforeAttachRef: RefObject<boolean>
  setEngaged: (engaged: boolean) => void
  setOverflowCols: (cols: number | null) => void
  setLinkError: (error: string) => void
  getProfileSnapshot: () => TerminalProfileSnapshot | null
  getEffectiveAppearanceMode: (
    snapshot?: TerminalProfileSnapshot | null,
  ) => TerminalAppearanceMode
  loadProfile: () => Promise<TerminalProfileSnapshot | null>
  applyAppearance: (
    overrideSnapshot?: TerminalProfileSnapshot | null,
    options?: {
      skipLayout?: boolean
      forceFontRemeasure?: boolean
      bundledFontsApplied?: boolean
    },
  ) => void
  syncPtySize: (handle: HerdrAttachHandle | null, term: Terminal | null) => void
  scheduleMeasureOverflow: () => void
  scheduleWrapBottomScroll: () => void
}) {
  const disconnectedInBackgroundRef = useRef(false)
  const autoReattachedRef = useRef(false)
  const [status, setStatus] = useState<TerminalAttachStatus>('connecting')
  const [statusDetail, setStatusDetail] = useState('')
  const [reconnectSeq, setReconnectSeq] = useState(0)

  const updateStatus = useCallback(
    (next: TerminalAttachStatus) => {
      statusRef.current = next
      setStatus(next)
      if (next !== 'attached') setOverflowCols(null)
    },
    [setOverflowCols, statusRef],
  )

  const triggerReconnect = useCallback(() => {
    disconnectedInBackgroundRef.current = false
    autoReattachedRef.current = false
    setReconnectSeq((n) => n + 1)
  }, [])

  // Manage the single framed `terminal.attach` stream for (address, reconnectSeq).
  useEffect(() => {
    let cancelled = false
    let activeHandle: HerdrAttachHandle | null = null
    let cancelReadyWait: (() => void) | null = null
    const term = termRef.current
    const fitAddon = fitRef.current
    if (!term) return

    const shouldAutoFocus = autoFocusRef.current && reconnectSeq === 0
    const initialEngage = shouldAutoFocus && visibleRef.current
    engagedRef.current = initialEngage
    setEngaged(initialEngage)
    ptySizeRef.current = null
    stickWrapToBottomRef.current = true
    programmaticWrapScrollTopRef.current = null
    savedScrollRef.current = null
    fontsLoadedBeforeAttachRef.current = false
    updateStatus('connecting')
    setStatusDetail('')
    setLinkError('')
    term.reset()

    const startAttach = (
      resolvedSnapshot: TerminalProfileSnapshot | null,
      fontsReady: boolean,
      options?: {
        forceFontRemeasure?: boolean
        bundledFontsApplied?: boolean
      },
    ) => {
      if (cancelled) return
      fontsLoadedBeforeAttachRef.current = fontsReady
      applyAppearance(resolvedSnapshot, {
        skipLayout: true,
        forceFontRemeasure: options?.forceFontRemeasure,
        bundledFontsApplied: options?.bundledFontsApplied,
      })

      if (fitAddon) {
        try {
          fitAddon.fit()
        } catch {
          // Use current cols/rows if container is not measurable yet.
        }
      }

      const cols = Math.max(1, term.cols || 80)
      const rows = Math.max(1, term.rows || 24)
      const engageOnAttach =
        visibleRef.current && (shouldAutoFocus || engagedRef.current)

      void vela.herdr
        .attach(
          {
            terminal: address,
            cols,
            rows,
            observe: false,
            resizeNotifications: true,
            resumed: !engageOnAttach,
          },
          (event) => {
            if (cancelled) return
            if (event.type === 'data') {
              const bytes = event.data
              const byteLength = bytes.byteLength
              term.write(bytes, () => {
                if (!cancelled && activeHandle) activeHandle.ack(byteLength)
                if (
                  !cancelled &&
                  visibleRef.current &&
                  !engagedRef.current &&
                  stickWrapToBottomRef.current
                ) {
                  scheduleWrapBottomScroll()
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
                  if (visibleRef.current) {
                    scheduleMeasureOverflow()
                    if (stickWrapToBottomRef.current) {
                      scheduleWrapBottomScroll()
                    }
                  }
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
            if (visibleRef.current && (shouldAutoFocus || engagedRef.current)) {
              engagedRef.current = true
              setEngaged(true)
              setOverflowCols(null)
              if (viewportWrapRef.current) {
                viewportWrapRef.current.scrollLeft = 0
                viewportWrapRef.current.scrollTop = 0
              }
              term.focus()
              syncPtySize(handle, term)
              handle.focus(true)
            } else {
              engagedRef.current = false
              setEngaged(false)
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
              if (visibleRef.current) {
                scheduleMeasureOverflow()
                if (stickWrapToBottomRef.current) {
                  scheduleWrapBottomScroll()
                }
              } else {
                handle.focus(false)
              }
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
    }

    const bundledAppIdFor = (snap: TerminalProfileSnapshot | null) =>
      snap && getEffectiveAppearanceMode(snap) === 'system'
        ? (snap.profile?.sourceAppId ?? null)
        : null

    const currentSnapshot = getProfileSnapshot()
    const fontsLoaded =
      typeof document === 'undefined' ||
      !document.fonts ||
      document.fonts.status === 'loaded'
    const currentBundledAppId = bundledAppIdFor(currentSnapshot)
    const bundledReady =
      !currentBundledAppId || isTerminalBundledFontsSettled(currentBundledAppId)

    if (currentSnapshot !== null && fontsLoaded && bundledReady) {
      startAttach(currentSnapshot, true, {
        forceFontRemeasure: Boolean(currentBundledAppId),
        bundledFontsApplied: Boolean(currentBundledAppId),
      })
    } else {
      const ready = waitForTerminalAttachReady({
        getSnapshot: getProfileSnapshot,
        loadProfile,
        loadBundledFonts: async (snap) => {
          const appId = bundledAppIdFor(snap)
          if (!appId) return false
          return ensureTerminalBundledFonts(appId)
        },
        fontsReady:
          typeof document !== 'undefined' ? document.fonts?.ready : null,
        fontsLoaded,
      })
      cancelReadyWait = ready.cancel
      void ready.promise.then(
        ({ snapshot, fontsReady, bundledFontsLoaded }) => {
          cancelReadyWait = null
          startAttach(snapshot, fontsReady, {
            forceFontRemeasure: Boolean(bundledFontsLoaded || fontsReady),
            bundledFontsApplied: Boolean(bundledFontsLoaded),
          })
        },
      )
    }

    return () => {
      cancelled = true
      cancelReadyWait?.()
      cancelReadyWait = null
      const toClose = activeHandle
      activeHandle = null
      if (handleRef.current === toClose) handleRef.current = null
      if (toClose) void toClose.close().catch(() => {})
    }
  }, [
    address,
    applyAppearance,
    autoFocusRef,
    engagedRef,
    fitRef,
    fontsLoadedBeforeAttachRef,
    getEffectiveAppearanceMode,
    getProfileSnapshot,
    handleRef,
    loadProfile,
    programmaticWrapScrollTopRef,
    ptySizeRef,
    reconnectSeq,
    savedScrollRef,
    scheduleMeasureOverflow,
    scheduleWrapBottomScroll,
    setEngaged,
    setLinkError,
    setOverflowCols,
    stickWrapToBottomRef,
    syncPtySize,
    termRef,
    updateStatus,
    viewportWrapRef,
    visibleRef,
  ])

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
  }, [handleRef])

  return {
    status,
    statusDetail,
    triggerReconnect,
  }
}
