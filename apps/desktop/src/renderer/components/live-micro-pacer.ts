/**
 * Low-latency `ByWord` locked-rate micro-pacer for Native Vela SSE streaming (`LiveStreamTurn`).
 * Smooths bursty SSE arrivals over `220ms` catch-up (with inter-burst gap EMA up to `1000ms`
 * and overdraft carry deduction) while guaranteeing:
 * - 0ms first-token paint (initial chunk paints immediately)
 * - 0ms snap on `reducedMotion`, `suspended`, `selecting`, `hidden`, or `!following`
 * - True native rAF stepping isolated to the streaming leaf
 */

import { type RefObject, useEffect, useRef, useState } from 'react'
import {
  DEFAULT_CATCH_UP_MS,
  StreamingRevealPacer,
} from '../herdr/streaming-reveal-pacer.ts'
import { useStreamingPageGuards } from './streaming-page-guards.ts'

export class NativeStreamMicroPacer {
  private readonly pacer = new StreamingRevealPacer('', {
    catchUpMs: DEFAULT_CATCH_UP_MS,
    initialWordPaint: false,
  })
  private key = ''

  get currentText(): string {
    return this.pacer.currentText
  }

  get isAnimating(): boolean {
    return this.pacer.isAnimating
  }

  get currentRateCps(): number {
    return this.pacer.currentRateCps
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
      this.pacer.reset(text, { nowMs, streaming: streaming && !snap })
      return this.pacer.currentText
    }
    if (snap || !text) {
      this.pacer.reset(text)
      return this.pacer.currentText
    }
    const prevLen = this.pacer.targetLength
    const deltaLen = text.length - prevLen
    // 0ms first-token paint on initial chunk; snap on edit/shrink/non-prefix replacement.
    if (
      prevLen === 0 ||
      deltaLen < 0 ||
      !text.startsWith(this.pacer.targetText)
    ) {
      this.pacer.reset(text, { nowMs, streaming })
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

/** React hook applying `ByWord` locked-rate pacing to a single Native Vela streaming text channel. */
export function useNativeStreamMicroPacer(input: {
  key: string
  text: string
  streaming: boolean
  disabled: boolean
  containerRef: RefObject<HTMLElement | null>
}): string {
  const { key, text, streaming, disabled, containerRef } = input
  const [, setTick] = useState(0)
  const pacerRef = useRef<NativeStreamMicroPacer | null>(null)
  if (!pacerRef.current) pacerRef.current = new NativeStreamMicroPacer()
  const rafRef = useRef(0)
  const {
    reducedMotion: sysReduced,
    selecting,
    hidden,
  } = useStreamingPageGuards(containerRef, () => pacerRef.current?.snap())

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
