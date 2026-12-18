/**
 * Layer 2 React store & hook: native 60/120fps rAF reveal pacer + seamless Layer 1 -> Layer 2 handoff.
 * Isolates per-frame rAF subscriptions into an external store (`useHerdrRevealStore` +
 * `useHerdrRevealSnapshot`) so reveal ticks ONLY re-render the bottom active streaming leaf,
 * never the entire `HerdrTranscriptBody` and its historical messages.
 */

import {
  type RefObject,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import type { HerdrLivePreviewPhase } from '../../shared/herdr.ts'
import {
  computeMarkdownPrefixHandoff,
  HerdrStreamingRevealState,
  type RevealSyncInput,
  reconcileLivePreview,
  type StreamingRevealOutput,
  StreamingRevealPacer,
  safeRevealBoundary,
} from './streaming-reveal-pacer.ts'

export {
  computeMarkdownPrefixHandoff,
  HerdrStreamingRevealState,
  reconcileLivePreview,
  type StreamingRevealOutput,
  StreamingRevealPacer,
  safeRevealBoundary,
}

export type StreamingRevealInput = {
  sessionKey: string
  loading?: boolean
  loadingEarlier?: boolean
  revalidating?: boolean
  silentSyncSeq?: number
  committedMessageId: string | null
  committedText: string
  livePreviewText: string | null
  livePreviewThinking?: string | null
  livePreviewPhase?: HerdrLivePreviewPhase
  following: boolean
  reducedMotion?: boolean
  containerRef?: RefObject<HTMLElement | null>
}

function hasActiveSelection(container?: HTMLElement | null): boolean {
  if (
    typeof window === 'undefined' ||
    typeof window.getSelection !== 'function'
  )
    return false
  const sel = window.getSelection()
  if (!sel || sel.isCollapsed || !sel.rangeCount) return false
  if (!container) return true
  return (
    (sel.anchorNode !== null && container.contains(sel.anchorNode)) ||
    (sel.focusNode !== null && container.contains(sel.focusNode))
  )
}

function outputsEqual(
  a: StreamingRevealOutput,
  b: StreamingRevealOutput,
): boolean {
  return (
    a.previewText === b.previewText &&
    a.previewThinking === b.previewThinking &&
    a.committedVisibleText === b.committedVisibleText &&
    a.isRevealingCommitted === b.isRevealingCommitted &&
    a.isAnimating === b.isAnimating
  )
}

const useBeforePaint =
  typeof window === 'undefined' ? useEffect : useLayoutEffect

/**
 * External store driving native-rAF reveal steps so only subscribed leaf components
 * re-render on 60/120fps animation frames.
 */
export class HerdrRevealStore {
  private readonly machine = new HerdrStreamingRevealState()
  private readonly listeners = new Set<() => void>()
  private current: StreamingRevealOutput = this.machine.snapshot()
  private pendingNotify = false
  private rafId = 0
  private lastTs = 0

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  getSnapshot = (): StreamingRevealOutput => this.current

  private emit(): void {
    for (const listener of this.listeners) listener()
  }

  private cancelRaf(): void {
    if (this.rafId !== 0) {
      cancelAnimationFrame(this.rafId)
      this.rafId = 0
    }
  }

  ensureRaf(): void {
    if (
      !this.current.isAnimating ||
      typeof requestAnimationFrame !== 'function'
    ) {
      this.cancelRaf()
      return
    }
    if (this.rafId !== 0) return
    this.lastTs =
      typeof performance !== 'undefined' ? performance.now() : Date.now()
    const frame = (now: number) => {
      this.rafId = 0
      const dt = now - this.lastTs
      this.lastTs = now
      const { done, output } = this.machine.step(dt)
      if (!outputsEqual(this.current, output)) {
        this.current = output
        this.emit()
      }
      if (!done && this.current.isAnimating) {
        this.rafId = requestAnimationFrame(frame)
      }
    }
    this.rafId = requestAnimationFrame(frame)
  }

  sync(input: RevealSyncInput): StreamingRevealOutput {
    const next = this.machine.sync({
      ...input,
      nowMs:
        input.nowMs ??
        (typeof performance !== 'undefined' ? performance.now() : Date.now()),
    })
    if (!outputsEqual(this.current, next)) {
      this.current = next
      this.pendingNotify = true
    }
    return this.current
  }

  flushAndEnsureRaf(): void {
    if (this.pendingNotify) {
      this.pendingNotify = false
      this.emit()
    }
    this.ensureRaf()
  }

  markHidden(): void {
    this.machine.markHidden()
    const next = this.machine.snapshot()
    this.cancelRaf()
    if (!outputsEqual(this.current, next)) {
      this.current = next
      this.pendingNotify = false
      this.emit()
    }
  }

  dispose(): void {
    this.cancelRaf()
    this.listeners.clear()
  }
}

/**
 * Synchronizes a `HerdrRevealStore` with transcript/preview inputs without subscribing
 * the host component to per-frame rAF ticks. Leaf components subscribe via
 * `useHerdrRevealSnapshot(store)`.
 */
export function useHerdrRevealStore(
  input: StreamingRevealInput,
): HerdrRevealStore {
  const { reducedMotion, containerRef } = input
  const [sysReduced, setSysReduced] = useState(
    () =>
      typeof window !== 'undefined' &&
      Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches),
  )
  const [selecting, setSelecting] = useState(false)
  const [hidden, setHidden] = useState(
    () =>
      typeof document !== 'undefined' && document.visibilityState === 'hidden',
  )
  const storeRef = useRef<HerdrRevealStore | null>(null)
  if (!storeRef.current) storeRef.current = new HerdrRevealStore()
  const store = storeRef.current

  useEffect(() => {
    if (
      reducedMotion !== undefined ||
      typeof window === 'undefined' ||
      !window.matchMedia
    )
      return
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)')
    const onChange = () => setSysReduced(mq.matches)
    mq.addEventListener?.('change', onChange)
    return () => mq.removeEventListener?.('change', onChange)
  }, [reducedMotion])

  useEffect(() => {
    if (typeof document === 'undefined') return
    const onSelection = () =>
      setSelecting(hasActiveSelection(containerRef?.current))
    const onVisibility = () => {
      const isHidden = document.visibilityState === 'hidden'
      setHidden(isHidden)
      if (isHidden) store.markHidden()
    }
    document.addEventListener('selectionchange', onSelection)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      document.removeEventListener('selectionchange', onSelection)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [containerRef, store])

  store.sync({
    ...input,
    reducedMotion: reducedMotion ?? sysReduced,
    selecting,
    hidden,
  })

  // Flush snapshot updates to memoized leaf subscribers before paint and keep rAF active.
  useBeforePaint(() => {
    store.flushAndEnsureRaf()
  })

  useEffect(() => () => store.dispose(), [store])

  return store
}

const NOOP_SUBSCRIBE = () => () => {}
const RETURN_NULL = () => null

/** Leaf-level subscription to per-frame reveal state (only the leaf re-renders on rAF). */
export function useHerdrRevealSnapshot(
  store: HerdrRevealStore,
): StreamingRevealOutput
export function useHerdrRevealSnapshot(
  store: HerdrRevealStore | null,
): StreamingRevealOutput | null
export function useHerdrRevealSnapshot(
  store: HerdrRevealStore | null,
): StreamingRevealOutput | null {
  return useSyncExternalStore(
    store ? store.subscribe : NOOP_SUBSCRIBE,
    store ? store.getSnapshot : RETURN_NULL,
    store ? store.getSnapshot : RETURN_NULL,
  )
}

/** Convenience hook combining store sync + subscription (used by tests & standalone callers). */
export function useHerdrStreamingReveal(
  input: StreamingRevealInput,
): StreamingRevealOutput {
  const store = useHerdrRevealStore(input)
  return useHerdrRevealSnapshot(store)
}
