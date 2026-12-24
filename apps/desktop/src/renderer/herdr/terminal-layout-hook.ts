/**
 * Width-mode, shrink-to-fit font sizing, wrap-fit PTY resizing, and unfitted
 * cursor-aware scroll controller for `TerminalPane`.
 */

import type { FitAddon } from '@xterm/addon-fit'
import type { Terminal } from '@xterm/xterm'
import {
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'
import type { HerdrAttachHandle } from '../../shared/herdr.ts'
import {
  MIN_TERMINAL_SHRINK_FONT_SIZE,
  type TerminalWidthMode,
} from '../../shared/terminal-profile.ts'
import type { TerminalAttachStatus } from './terminal-attach-hook.ts'
import type { ResolvedTerminalAppearance } from './terminal-theme.ts'
import {
  computeShrinkToFitFontSize,
  measureMonoAdvanceRatio,
} from './terminal-typography.ts'
import {
  computeTerminalWrapFollowScrollTop,
  type PendingLocalResize,
  readTerminalViewportInnerWidth,
} from './terminal-viewport-helpers.ts'

const MAX_PENDING_LOCAL_RESIZES = 64
const SHRINK_HYSTERESIS_PX = 18
const MAX_SHRINK_NUDGE_STEPS = 4

export function useTerminalLayout({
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
}: {
  visible: boolean
  termRef: RefObject<Terminal | null>
  fitRef: RefObject<FitAddon | null>
  handleRef: RefObject<HerdrAttachHandle | null>
  viewportWrapRef: RefObject<HTMLDivElement | null>
  containerRef: RefObject<HTMLDivElement | null>
  visibleRef: RefObject<boolean>
  fittedRef: RefObject<boolean>
  widthModeRef: RefObject<TerminalWidthMode>
  yieldedExternalRef: RefObject<boolean>
  statusRef: RefObject<TerminalAttachStatus>
  ptySizeRef: RefObject<{ cols: number; rows: number } | null>
  pendingFitRef: RefObject<{
    followBottom: boolean
    preserveViewportY: number | null
  } | null>
  pendingLocalResizesRef: RefObject<PendingLocalResize[]>
  stickWrapToBottomRef: RefObject<boolean>
  programmaticWrapScrollTopRef: RefObject<number | null>
  readAppearanceRef: RefObject<() => ResolvedTerminalAppearance>
  focusTerminal: () => void
  setPtySize: (size: { cols: number; rows: number } | null) => void
  setYieldedExternal: (yielded: boolean) => void
}) {
  const shrinkRafRef = useRef<number | null>(null)
  const wrapScrollRafRef = useRef<number | null>(null)
  const lastShrinkRef = useRef<{
    cols: number
    baseFontSize: number
    fontFamily: string
    fontWeight: number
    availableWidth: number
    appliedFontSize: number
    nudgeSteps: number
  } | null>(null)

  const [fitted, setFitted] = useState(false)
  const [fitSeq, setFitSeq] = useState(0)
  const [renderedFontSize, setRenderedFontSize] = useState(14)

  const cancelWrapBottomScroll = useCallback(() => {
    if (wrapScrollRafRef.current !== null) {
      cancelAnimationFrame(wrapScrollRafRef.current)
      wrapScrollRafRef.current = null
    }
  }, [])

  const cancelShrinkRaf = useCallback(() => {
    if (shrinkRafRef.current !== null) {
      cancelAnimationFrame(shrinkRafRef.current)
      shrinkRafRef.current = null
    }
  }, [])

  const scrollWrapToBottomNow = useCallback(() => {
    if (
      !visibleRef.current ||
      fittedRef.current ||
      !stickWrapToBottomRef.current
    ) {
      return
    }
    const wrap = viewportWrapRef.current
    if (!wrap) return
    const target = computeTerminalWrapFollowScrollTop(wrap, termRef.current)
    if (Math.abs(wrap.scrollTop - target) <= 1) return
    programmaticWrapScrollTopRef.current = target
    wrap.scrollTop = target
  }, [
    fittedRef,
    programmaticWrapScrollTopRef,
    stickWrapToBottomRef,
    termRef,
    viewportWrapRef,
    visibleRef,
  ])

  const scheduleWrapBottomScroll = useCallback(() => {
    if (
      !visibleRef.current ||
      fittedRef.current ||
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
  }, [
    cancelWrapBottomScroll,
    fittedRef,
    scrollWrapToBottomNow,
    stickWrapToBottomRef,
    visibleRef,
  ])

  const resetLayoutState = useCallback(() => {
    lastShrinkRef.current = null
    cancelWrapBottomScroll()
    cancelShrinkRaf()
  }, [cancelShrinkRaf, cancelWrapBottomScroll])

  const shouldUseShrink = useCallback(
    () =>
      !fittedRef.current &&
      (widthModeRef.current === 'shrink' || yieldedExternalRef.current),
    [fittedRef, widthModeRef, yieldedExternalRef],
  )

  const resolveEffectiveFontSize = useCallback(
    (
      next: ResolvedTerminalAppearance,
      options?: { forceRemeasure?: boolean },
    ): number => {
      if (options?.forceRemeasure) {
        lastShrinkRef.current = null
      }
      if (!shouldUseShrink()) {
        lastShrinkRef.current = null
        setRenderedFontSize((prev) =>
          prev === next.fontSize ? prev : next.fontSize,
        )
        return next.fontSize
      }
      const wrap = viewportWrapRef.current
      const cols = ptySizeRef.current?.cols ?? termRef.current?.cols ?? 0
      const availableWidth = readTerminalViewportInnerWidth(wrap)
      if (!wrap || cols <= 0 || availableWidth <= 0) {
        setRenderedFontSize((prev) =>
          prev === next.fontSize ? prev : next.fontSize,
        )
        return next.fontSize
      }
      const advanceRatio = measureMonoAdvanceRatio({
        fontFamily: next.fontFamily,
        fontWeight: next.fontWeight,
        sampleFontSize: next.fontSize,
      })
      let computed = computeShrinkToFitFontSize({
        availableWidthPx: availableWidth,
        cols,
        baseFontSize: next.fontSize,
        advanceRatio,
        devicePixelRatio:
          typeof window !== 'undefined' ? window.devicePixelRatio : 1,
      })
      // Avoid classic-scrollbar hide/show oscillation when width increases by <= scrollbar width,
      // while keeping the anchor fixed at `prev.availableWidth` so smooth widening unlocks once past the band.
      const prev = lastShrinkRef.current
      const sameFontSpec =
        prev !== null &&
        prev.cols === cols &&
        prev.baseFontSize === next.fontSize &&
        prev.fontFamily === next.fontFamily &&
        prev.fontWeight === next.fontWeight
      let anchorWidth = availableWidth
      const heldByHysteresis =
        sameFontSpec &&
        computed > prev.appliedFontSize &&
        availableWidth - prev.availableWidth > 0 &&
        availableWidth - prev.availableWidth <= SHRINK_HYSTERESIS_PX &&
        wrap.scrollHeight <= wrap.clientHeight + 24
      if (heldByHysteresis) {
        computed = prev.appliedFontSize
        anchorWidth = prev.availableWidth
      }
      const sameKey =
        sameFontSpec && Math.abs(prev.availableWidth - availableWidth) <= 1
      if (sameKey && prev.nudgeSteps > 0) {
        computed = Math.min(computed, prev.appliedFontSize)
      }
      lastShrinkRef.current = {
        cols,
        baseFontSize: next.fontSize,
        fontFamily: next.fontFamily,
        fontWeight: next.fontWeight,
        availableWidth: anchorWidth,
        appliedFontSize: computed,
        nudgeSteps: sameKey || heldByHysteresis ? prev.nudgeSteps : 0,
      }
      setRenderedFontSize((prevSize) =>
        prevSize === computed ? prevSize : computed,
      )
      return computed
    },
    [ptySizeRef, shouldUseShrink, termRef, viewportWrapRef],
  )

  const syncPtySize = useCallback(
    (handle: HerdrAttachHandle | null, term: Terminal | null) => {
      if (!handle || !term || term.cols <= 0 || term.rows <= 0) return
      const cur = ptySizeRef.current
      if (!cur || cur.cols !== term.cols || cur.rows !== term.rows) {
        const nextSize = { cols: term.cols, rows: term.rows }
        ptySizeRef.current = nextSize
        setPtySize(nextSize)
        const queue = pendingLocalResizesRef.current
        queue.push({ key: `${term.cols}x${term.rows}`, sentAt: Date.now() })
        if (queue.length > MAX_PENDING_LOCAL_RESIZES) {
          queue.splice(0, queue.length - MAX_PENDING_LOCAL_RESIZES)
        }
        handle.resize(term.cols, term.rows)
      }
    },
    [pendingLocalResizesRef, ptySizeRef, setPtySize],
  )

  const fitInteractive = useCallback(() => {
    if (
      !visibleRef.current ||
      !fittedRef.current ||
      pendingFitRef.current !== null
    ) {
      return
    }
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
    if (!fittedRef.current) return
    syncPtySize(handleRef.current, term)
  }, [
    containerRef,
    fitRef,
    fittedRef,
    handleRef,
    pendingFitRef,
    syncPtySize,
    termRef,
    visibleRef,
  ])

  const scheduleShrinkNudgeCheck = useCallback(() => {
    cancelShrinkRaf()
    shrinkRafRef.current = requestAnimationFrame(() => {
      shrinkRafRef.current = null
      const curWrap = viewportWrapRef.current
      const curTerm = termRef.current
      const last = lastShrinkRef.current
      if (
        !curWrap ||
        !curTerm ||
        !visibleRef.current ||
        fittedRef.current ||
        !shouldUseShrink() ||
        !last
      ) {
        return
      }
      if (
        curWrap.scrollWidth > curWrap.clientWidth + 2 &&
        last.appliedFontSize > MIN_TERMINAL_SHRINK_FONT_SIZE &&
        last.nudgeSteps < MAX_SHRINK_NUDGE_STEPS
      ) {
        const nudged = Math.max(
          MIN_TERMINAL_SHRINK_FONT_SIZE,
          Math.round((last.appliedFontSize - 0.25) * 4) / 4,
        )
        last.appliedFontSize = nudged
        last.nudgeSteps += 1
        curTerm.options.fontSize = nudged
        curTerm.refresh(0, Math.max(0, curTerm.rows - 1))
        setRenderedFontSize(nudged)
        if (curWrap.scrollWidth <= curWrap.clientWidth + 2) {
          curWrap.scrollLeft = 0
        } else if (
          nudged > MIN_TERMINAL_SHRINK_FONT_SIZE &&
          last.nudgeSteps < MAX_SHRINK_NUDGE_STEPS
        ) {
          scheduleShrinkNudgeCheck()
        }
        if (stickWrapToBottomRef.current) scheduleWrapBottomScroll()
      }
    })
  }, [
    cancelShrinkRaf,
    fittedRef,
    scheduleWrapBottomScroll,
    shouldUseShrink,
    stickWrapToBottomRef,
    termRef,
    viewportWrapRef,
    visibleRef,
  ])

  const applyShrinkLayoutNow = useCallback(() => {
    const term = termRef.current
    if (!term || fittedRef.current || !visibleRef.current) return
    const next = readAppearanceRef.current()
    const targetFontSize = resolveEffectiveFontSize(next)
    if (term.options.fontSize !== targetFontSize) {
      term.options.fontSize = targetFontSize
      term.refresh(0, Math.max(0, term.rows - 1))
    }
    if (shouldUseShrink() && viewportWrapRef.current) {
      const wrap = viewportWrapRef.current
      if (wrap.scrollLeft > 0 && wrap.scrollWidth <= wrap.clientWidth + 2) {
        wrap.scrollLeft = 0
      }
      // Bounded post-render safety check if font rounding caused 1-2px overflow.
      scheduleShrinkNudgeCheck()
    }
  }, [
    fittedRef,
    readAppearanceRef,
    resolveEffectiveFontSize,
    scheduleShrinkNudgeCheck,
    shouldUseShrink,
    termRef,
    viewportWrapRef,
    visibleRef,
  ])

  const scheduleSyncLayout = useCallback(() => {
    if (!visibleRef.current || fittedRef.current) return
    cancelShrinkRaf()
    shrinkRafRef.current = requestAnimationFrame(() => {
      shrinkRafRef.current = null
      applyShrinkLayoutNow()
      if (stickWrapToBottomRef.current) {
        scheduleWrapBottomScroll()
      }
    })
  }, [
    applyShrinkLayoutNow,
    cancelShrinkRaf,
    fittedRef,
    scheduleWrapBottomScroll,
    stickWrapToBottomRef,
    visibleRef,
  ])

  const fitToPane = useCallback(
    (options?: { focus?: boolean }) => {
      if (!visibleRef.current) return
      const shouldFocus = options?.focus ?? true
      yieldedExternalRef.current = false
      setYieldedExternal(false)
      lastShrinkRef.current = null
      const term = termRef.current
      if (term) {
        const baseSize = readAppearanceRef.current().fontSize
        if (term.options.fontSize !== baseSize) {
          term.options.fontSize = baseSize
        }
        setRenderedFontSize(baseSize)
      }
      if (fittedRef.current) {
        if (shouldFocus) focusTerminal()
        return
      }
      const atTermBottom = term
        ? term.buffer.active.viewportY >= term.buffer.active.baseY
        : true
      const followBottom = atTermBottom && stickWrapToBottomRef.current
      pendingFitRef.current = {
        followBottom,
        preserveViewportY: followBottom
          ? null
          : (term?.buffer.active.viewportY ?? null),
      }
      cancelWrapBottomScroll()
      cancelShrinkRaf()
      fittedRef.current = true
      setFitted(true)
      setFitSeq((n) => n + 1)
      if (viewportWrapRef.current) {
        programmaticWrapScrollTopRef.current = null
        viewportWrapRef.current.scrollLeft = 0
        viewportWrapRef.current.scrollTop = 0
      }
      if (shouldFocus) focusTerminal()
    },
    [
      cancelShrinkRaf,
      cancelWrapBottomScroll,
      fittedRef,
      focusTerminal,
      pendingFitRef,
      programmaticWrapScrollTopRef,
      readAppearanceRef,
      setYieldedExternal,
      stickWrapToBottomRef,
      termRef,
      viewportWrapRef,
      visibleRef,
      yieldedExternalRef,
    ],
  )

  const leaveWrapMode = useCallback(() => {
    const term = termRef.current
    const wasFitted = fittedRef.current
    pendingFitRef.current = null
    yieldedExternalRef.current = false
    setYieldedExternal(false)
    if (wasFitted) {
      stickWrapToBottomRef.current = term
        ? term.buffer.active.viewportY >= term.buffer.active.baseY
        : true
      fittedRef.current = false
      setFitted(false)
      handleRef.current?.resize(0, 0)
    }
    const pty = ptySizeRef.current
    if (term && pty && (term.cols !== pty.cols || term.rows !== pty.rows)) {
      try {
        term.resize(pty.cols, pty.rows)
      } catch {
        // Ignore out-of-range resize during teardown.
      }
    }
    if (visibleRef.current) {
      applyShrinkLayoutNow()
      if (stickWrapToBottomRef.current) {
        scheduleWrapBottomScroll()
      }
    }
  }, [
    applyShrinkLayoutNow,
    fittedRef,
    handleRef,
    pendingFitRef,
    ptySizeRef,
    scheduleWrapBottomScroll,
    setYieldedExternal,
    stickWrapToBottomRef,
    termRef,
    visibleRef,
    yieldedExternalRef,
  ])

  // Fit & resize once AFTER `fitted` commits `overflow-hidden` to DOM (removing classic
  // scrollbar gutters before measuring so entering Wrap emits strictly 1 RESIZE).
  useLayoutEffect(() => {
    void fitSeq
    const pending = pendingFitRef.current
    if (!pending) return
    if (!visible || !fittedRef.current) {
      pendingFitRef.current = null
      return
    }
    if (!fitted) return
    pendingFitRef.current = null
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
  }, [
    containerRef,
    fitRef,
    fitSeq,
    fitted,
    fittedRef,
    handleRef,
    pendingFitRef,
    syncPtySize,
    termRef,
    visible,
  ])

  // Apply live width-mode changes from Settings or sibling panes (including hidden fitted panes yielding Wrap).
  const applyWidthModePreference = useCallback(
    (nextMode: TerminalWidthMode) => {
      if (statusRef.current !== 'attached') return
      if (nextMode === 'wrap') {
        if (
          visibleRef.current &&
          !yieldedExternalRef.current &&
          !fittedRef.current
        ) {
          fitToPane({ focus: false })
        }
        return
      }
      leaveWrapMode()
    },
    [
      fitToPane,
      fittedRef,
      leaveWrapMode,
      statusRef,
      visibleRef,
      yieldedExternalRef,
    ],
  )

  useEffect(
    () => () => {
      cancelWrapBottomScroll()
      cancelShrinkRaf()
    },
    [cancelShrinkRaf, cancelWrapBottomScroll],
  )

  return {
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
  }
}
