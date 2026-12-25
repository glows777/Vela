/**
 * Framed `terminal.attach` stream lifecycle hook for `TerminalPane`.
 * Coordinates bounded cold-mount profile/font readiness before `vela.herdr.attach()`,
 * attaches with `cols: 0, rows: 0, resumed: true` so opening, focusing, `⌘J`, or typing
 * never steals PTY size leadership or emits `SIGWINCH`, handles data/resize/close frames
 * (yielding cleanly when another viewer resizes the PTY while unfocused/hidden), and
 * auto-reattaches once after returning to foreground from a background disconnect.
 */

import type { Terminal } from '@xterm/xterm'
import { type RefObject, useCallback, useEffect, useRef, useState } from 'react'
import type { HerdrAttachHandle } from '../../shared/herdr.ts'
import type {
  TerminalAppearanceMode,
  TerminalProfileSnapshot,
  TerminalWidthMode,
} from '../../shared/terminal-profile.ts'
import { errorMessage } from '../errors.ts'
import { vela } from '../vela.ts'
import {
  ensureTerminalBundledFonts,
  isTerminalBundledFontsSettled,
} from './terminal-fonts.ts'
import {
  applyGa1FollowOnWrite,
  formatCloseReason,
  type Ga1FollowState,
  PENDING_LOCAL_RESIZE_TTL_MS,
  type PendingLocalResize,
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
  requestWrapFit,
  syncShrinkLayout,
  scheduleWrapBottomScroll,
  cancelWrapBottomScroll,
}: {
  address: string
  termRef: RefObject<Terminal | null>
  viewportWrapRef: RefObject<HTMLDivElement | null>
  handleRef: RefObject<HerdrAttachHandle | null>
  autoFocusRef: RefObject<boolean>
  visibleRef: RefObject<boolean>
  focusedRef: RefObject<boolean>
  fittedRef: RefObject<boolean>
  widthModeRef: RefObject<TerminalWidthMode>
  yieldedExternalRef: RefObject<boolean>
  pendingFitRef: RefObject<{
    followBottom: boolean
    preserveViewportY: number | null
  } | null>
  pendingLocalResizesRef: RefObject<PendingLocalResize[]>
  statusRef: RefObject<TerminalAttachStatus>
  ptySizeRef: RefObject<{ cols: number; rows: number } | null>
  stickWrapToBottomRef: RefObject<boolean>
  programmaticWrapScrollTopRef: RefObject<number | null>
  ga1StateRef: RefObject<Ga1FollowState>
  savedScrollRef: RefObject<TerminalScrollSnapshot | null>
  fontsLoadedBeforeAttachRef: RefObject<boolean>
  setFocused: (focused: boolean) => void
  setFitted: (fitted: boolean) => void
  setYieldedExternal: (yielded: boolean) => void
  setPtySize: (size: { cols: number; rows: number } | null) => void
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
  requestWrapFit: (options?: { focus?: boolean }) => void
  resetLayoutState: () => void
  syncShrinkLayout: () => void
  scheduleWrapBottomScroll: () => void
  cancelWrapBottomScroll: () => void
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
    },
    [statusRef],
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
    if (!term) return

    const shouldAutoFocus = autoFocusRef.current && reconnectSeq === 0
    const initialFocus = shouldAutoFocus && visibleRef.current
    focusedRef.current = initialFocus
    setFocused(initialFocus)
    fittedRef.current = false
    setFitted(false)
    yieldedExternalRef.current = false
    setYieldedExternal(false)
    resetLayoutState()
    pendingFitRef.current = null
    pendingLocalResizesRef.current.length = 0
    ptySizeRef.current = null
    setPtySize(null)
    stickWrapToBottomRef.current = true
    programmaticWrapScrollTopRef.current = null
    ga1StateRef.current = { lastInputAt: 0, prevRows: [] }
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

      void vela.herdr
        .attach(
          {
            terminal: address,
            cols: 0,
            rows: 0,
            observe: false,
            resizeNotifications: true,
            resumed: true,
          },
          (event) => {
            if (cancelled) return
            if (event.type === 'data') {
              const bytes = event.data
              const byteLength = bytes.byteLength
              term.write(bytes, () => {
                if (!cancelled && activeHandle) activeHandle.ack(byteLength)
                if (!cancelled && visibleRef.current && !fittedRef.current) {
                  if (
                    widthModeRef.current === 'original' &&
                    applyGa1FollowOnWrite({
                      wrap: viewportWrapRef.current,
                      term,
                      ga1State: ga1StateRef.current,
                      programmaticWrapScrollTop: programmaticWrapScrollTopRef,
                      stickWrapToBottom: stickWrapToBottomRef,
                      cancelWrapBottomScroll,
                    })
                  ) {
                    return
                  }
                  if (stickWrapToBottomRef.current) {
                    scheduleWrapBottomScroll()
                  }
                }
              })
              return
            }
            if (event.type === 'resize') {
              if (event.cols > 0 && event.rows > 0) {
                const now = Date.now()
                const pending = pendingLocalResizesRef.current
                while (
                  pending.length > 0 &&
                  now - pending[0]!.sentAt > PENDING_LOCAL_RESIZE_TTL_MS
                ) {
                  pending.shift()
                }
                const resizeKey = `${event.cols}x${event.rows}`
                const pendingIdx = pending.findIndex(
                  (entry) => entry.key === resizeKey,
                )
                const isLocalEcho = pendingIdx >= 0
                if (isLocalEcho) {
                  pending.splice(0, pendingIdx + 1)
                }
                if (!isLocalEcho || pending.length === 0) {
                  const nextSize = { cols: event.cols, rows: event.rows }
                  ptySizeRef.current = nextSize
                  setPtySize(nextSize)
                }
                const externalTakeover =
                  fittedRef.current &&
                  !isLocalEcho &&
                  (event.cols !== term.cols || event.rows !== term.rows)
                if (externalTakeover) {
                  pendingFitRef.current = null
                  pending.length = 0
                  stickWrapToBottomRef.current =
                    term.buffer.active.viewportY >= term.buffer.active.baseY
                  fittedRef.current = false
                  setFitted(false)
                  yieldedExternalRef.current = true
                  setYieldedExternal(true)
                  activeHandle?.resize(0, 0)
                }
                if (!fittedRef.current) {
                  try {
                    term.resize(event.cols, event.rows)
                  } catch {
                    // Ignore out-of-range resize from remote during teardown.
                  }
                  if (visibleRef.current) {
                    syncShrinkLayout()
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
            const remoteCols = handle.terminal.cols
            const remoteRows = handle.terminal.rows
            if (remoteCols > 0 && remoteRows > 0) {
              const nextSize = { cols: remoteCols, rows: remoteRows }
              ptySizeRef.current = nextSize
              setPtySize(nextSize)
              if (
                !fittedRef.current &&
                (remoteCols !== term.cols || remoteRows !== term.rows)
              ) {
                try {
                  term.resize(remoteCols, remoteRows)
                } catch {
                  // Keep existing dimensions if resize fails.
                }
              }
            }
            disconnectedInBackgroundRef.current = false
            autoReattachedRef.current = false
            updateStatus('attached')
            setStatusDetail('')
            if (visibleRef.current && (shouldAutoFocus || focusedRef.current)) {
              focusedRef.current = true
              setFocused(true)
              term.focus()
              handle.focus(true)
            } else {
              focusedRef.current = false
              setFocused(false)
              if (!visibleRef.current) {
                handle.focus(false)
              }
            }
            if (visibleRef.current) {
              if (
                widthModeRef.current === 'wrap' &&
                !yieldedExternalRef.current
              ) {
                requestWrapFit({ focus: false })
              } else if (!fittedRef.current) {
                syncShrinkLayout()
                if (stickWrapToBottomRef.current) {
                  scheduleWrapBottomScroll()
                }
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
    cancelWrapBottomScroll,
    fittedRef,
    focusedRef,
    fontsLoadedBeforeAttachRef,
    ga1StateRef,
    getEffectiveAppearanceMode,
    getProfileSnapshot,
    handleRef,
    loadProfile,
    pendingFitRef,
    pendingLocalResizesRef,
    programmaticWrapScrollTopRef,
    ptySizeRef,
    reconnectSeq,
    requestWrapFit,
    resetLayoutState,
    savedScrollRef,
    scheduleWrapBottomScroll,
    setFitted,
    setFocused,
    setLinkError,
    setPtySize,
    setYieldedExternal,
    stickWrapToBottomRef,
    syncShrinkLayout,
    termRef,
    updateStatus,
    viewportWrapRef,
    visibleRef,
    widthModeRef,
    yieldedExternalRef,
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
