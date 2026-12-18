/**
 * Lightweight low-latency micro-pacer for Native Vela SSE streaming (`LiveStreamTurn`).
 * Smooths out ~65-85ms network/proxy jitter while guaranteeing:
 * - 0ms first-token paint (initial chunk paints immediately)
 * - 0ms snap on `reducedMotion`, `suspended`, `selecting`, `hidden`, `!following`, or large dumps
 * - True native rAF stepping isolated to the streaming leaf
 */

import { type RefObject, useEffect, useRef, useState } from 'react'
import { StreamingRevealPacer } from '../herdr/streaming-reveal-pacer.ts'

const NATIVE_CUSHION_SEC = 0.075
const NATIVE_DRAIN_SEC = 0.095
const NATIVE_MAX_BURST_SEC = 0.16
const NATIVE_SOFT_FLOOR_CPS = 32
const NATIVE_MAX_STEADY_CPS = 1400
const NATIVE_TINY_TOKEN_CHARS = 8
const NATIVE_SNAP_DELTA_CHARS = 180

export class NativeStreamMicroPacer {
  private readonly pacer = new StreamingRevealPacer('', {
    softFloorCps: NATIVE_SOFT_FLOOR_CPS,
    maxSteadyCps: NATIVE_MAX_STEADY_CPS,
    cushionSec: NATIVE_CUSHION_SEC,
    drainSec: NATIVE_DRAIN_SEC,
    maxBurstSec: NATIVE_MAX_BURST_SEC,
    initialPaintChars: 0,
  })
  private key = ''

  get currentText(): string {
    return this.pacer.currentText
  }

  get isAnimating(): boolean {
    return this.pacer.isAnimating
  }

  sync(input: {
    key: string
    text: string
    streaming: boolean
    snap: boolean
    nowMs?: number
  }): string {
    const { key, text, streaming, snap, nowMs } = input
    if (key !== this.key) {
      this.key = key
      this.pacer.reset(text)
      return this.pacer.currentText
    }
    if (snap || !text) {
      this.pacer.reset(text)
      return this.pacer.currentText
    }
    const prevLen = this.pacer.targetLength
    const deltaLen = text.length - prevLen
    // 0ms first-token paint on initial chunk, tiny idle single-token appends (<= 8 chars),
    // and instant snap on large single-shot dumps.
    if (
      prevLen === 0 ||
      deltaLen < 0 ||
      !text.startsWith(this.pacer.targetText) ||
      deltaLen > NATIVE_SNAP_DELTA_CHARS ||
      (!this.pacer.isAnimating && deltaLen <= NATIVE_TINY_TOKEN_CHARS)
    ) {
      this.pacer.reset(text)
      return this.pacer.currentText
    }
    this.pacer.setTarget(text, { streaming, nowMs })
    return this.pacer.currentText
  }

  step(dtMs: number): { text: string; done: boolean } {
    const res = this.pacer.step(dtMs)
    return { text: res.text, done: res.done }
  }

  snap(): string {
    return this.pacer.snap()
  }
}

function hasSelectionIn(node: HTMLElement | null): boolean {
  if (
    typeof window === 'undefined' ||
    typeof window.getSelection !== 'function'
  )
    return false
  const sel = window.getSelection()
  if (!sel || sel.isCollapsed || !sel.rangeCount) return false
  if (!node) return true
  return (
    (sel.anchorNode !== null && node.contains(sel.anchorNode)) ||
    (sel.focusNode !== null && node.contains(sel.focusNode))
  )
}

function isConversationFollowing(node: HTMLElement | null): boolean {
  if (!node) return true
  const wrap = node.closest('[data-following]')
  return wrap ? wrap.getAttribute('data-following') !== 'false' : true
}

/** Tracks the enclosing `Conversation`'s `data-following` attribute reactively. */
export function useConversationFollowing(
  containerRef: RefObject<HTMLElement | null>,
): boolean {
  const [following, setFollowing] = useState(true)

  useEffect(() => {
    const node = containerRef.current
    const wrap = node?.closest('[data-following]')
    if (!wrap) return
    const sync = () =>
      setFollowing(wrap.getAttribute('data-following') !== 'false')
    sync()
    if (typeof MutationObserver !== 'function') return
    const observer = new MutationObserver(sync)
    observer.observe(wrap, {
      attributes: true,
      attributeFilter: ['data-following'],
    })
    return () => observer.disconnect()
  }, [containerRef])

  return following && isConversationFollowing(containerRef.current)
}

/** React hook applying low-latency micro-pacing to a single Native Vela streaming text channel. */
export function useNativeStreamMicroPacer(input: {
  key: string
  text: string
  streaming: boolean
  disabled: boolean
  containerRef: RefObject<HTMLElement | null>
}): string {
  const { key, text, streaming, disabled, containerRef } = input
  const [, setTick] = useState(0)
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
  const pacerRef = useRef<NativeStreamMicroPacer | null>(null)
  if (!pacerRef.current) pacerRef.current = new NativeStreamMicroPacer()
  const rafRef = useRef(0)

  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)')
    const onChange = () => setSysReduced(mq.matches)
    mq.addEventListener?.('change', onChange)
    return () => mq.removeEventListener?.('change', onChange)
  }, [])

  useEffect(() => {
    if (typeof document === 'undefined') return
    const onSelection = () => setSelecting(hasSelectionIn(containerRef.current))
    const onVisibility = () => {
      const nextHidden = document.visibilityState === 'hidden'
      setHidden(nextHidden)
      if (nextHidden) pacerRef.current?.snap()
    }
    document.addEventListener('selectionchange', onSelection)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      document.removeEventListener('selectionchange', onSelection)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [containerRef])

  const following = isConversationFollowing(containerRef.current)
  const snap = disabled || sysReduced || selecting || hidden || !following
  const visible = pacerRef.current.sync({
    key,
    text,
    streaming,
    snap,
    nowMs: typeof performance !== 'undefined' ? performance.now() : Date.now(),
  })

  useEffect(() => {
    const pacer = pacerRef.current!
    if (!pacer.isAnimating || typeof requestAnimationFrame !== 'function') {
      if (rafRef.current !== 0) {
        cancelAnimationFrame(rafRef.current)
        rafRef.current = 0
      }
      return
    }
    if (rafRef.current !== 0) return
    let lastTs = performance.now()
    const frame = (now: number) => {
      rafRef.current = 0
      if (!isConversationFollowing(containerRef.current)) {
        pacer.snap()
        setTick((t) => (t + 1) & 0x3fffffff)
        return
      }
      const dt = now - lastTs
      lastTs = now
      const prev = pacer.currentText
      const { done, text: next } = pacer.step(dt)
      if (next !== prev || done) {
        setTick((t) => (t + 1) & 0x3fffffff)
      }
      if (!done) rafRef.current = requestAnimationFrame(frame)
    }
    rafRef.current = requestAnimationFrame(frame)
  })

  useEffect(
    () => () => {
      if (rafRef.current !== 0) {
        cancelAnimationFrame(rafRef.current)
        rafRef.current = 0
      }
    },
    [],
  )

  return visible
}
