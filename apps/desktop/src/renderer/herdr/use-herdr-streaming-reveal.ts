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
  useSyncExternalStore,
} from 'react'
import { useStreamingPageGuards } from '../components/streaming-page-guards.ts'
import {
  computeMarkdownPrefixHandoff,
  HERDR_COMMIT_CATCH_UP_MS,
  HerdrStreamingRevealState,
  isStandaloneWordCodePoint,
  type RevealSyncInput,
  reconcileLivePreview,
  type StreamingRevealOutput,
  StreamingRevealPacer,
  safeRevealBoundary,
  snapWordRevealBoundary,
} from './streaming-reveal-pacer.ts'

export {
  computeMarkdownPrefixHandoff,
  HERDR_COMMIT_CATCH_UP_MS,
  HerdrStreamingRevealState,
  isStandaloneWordCodePoint,
  reconcileLivePreview,
  type StreamingRevealOutput,
  StreamingRevealPacer,
  safeRevealBoundary,
  snapWordRevealBoundary,
}

export type StreamingRevealInput = Omit<
  RevealSyncInput,
  'selecting' | 'hidden' | 'nowMs'
> & {
  containerRef?: RefObject<HTMLElement | null>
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
  private reducedMotion = false
  private pendingNotify = false
  private rafId = 0
  private lastTs = 0

  isReducedMotion = (): boolean => this.reducedMotion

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
    this.reducedMotion = Boolean(input.reducedMotion)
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
  const storeRef = useRef<HerdrRevealStore | null>(null)
  if (!storeRef.current) storeRef.current = new HerdrRevealStore()
  const store = storeRef.current
  const guards = useStreamingPageGuards(
    containerRef,
    () => store.markHidden(),
    reducedMotion,
  )

  store.sync({
    ...input,
    reducedMotion: guards.reducedMotion,
    selecting: guards.selecting,
    hidden: guards.hidden,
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
