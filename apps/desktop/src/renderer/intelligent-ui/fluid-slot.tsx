/**
 * Critically damped `0fr -> 1fr` fluid slot reveal for live-streaming Intelligent UI
 * blocks, strictly gated by `LiveMotionContext` and `prefers-reduced-motion`.
 *
 * History views, session switches, scrolled-up transcripts (`!following`), remounts,
 * and `prefers-reduced-motion: reduce` render immediately in `0ms`.
 */

import { type ReactNode, useEffect, useRef, useState } from 'react'
import { useLiveMotionScope } from '../components/live-motion-context.ts'
import { useI18n } from '../i18n.tsx'

const SETTLE_FALLBACK_MS = 320

function prefersReducedMotion(): boolean {
  return (
    typeof window === 'undefined' ||
    Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches)
  )
}

export interface FluidSlotProps {
  /** Stable unique identifier for this slot (e.g. `${instanceId}:${node.key}`). */
  slotKey: string
  /** True only while the owning assistant turn is actively streaming. */
  live: boolean
  children: ReactNode
}

export function FluidSlot({ slotKey, live, children }: FluidSlotProps) {
  const liveMotion = useLiveMotionScope()
  const animateOnMountRef = useRef<boolean | null>(null)
  if (animateOnMountRef.current === null) {
    animateOnMountRef.current =
      live && liveMotion.allowLiveMotion && !prefersReducedMotion()
        ? liveMotion.claimToolEnter(`iui:${slotKey}`)
        : false
  }
  const animateOnMount = animateOnMountRef.current
  const [settled, setSettled] = useState(!animateOnMount)
  const slotRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!animateOnMount || settled) return
    const el = slotRef.current
    const markSettled = () => setSettled(true)
    const onTransitionEnd = (event: TransitionEvent) => {
      if (event.target === el && event.propertyName === 'grid-template-rows') {
        markSettled()
      }
    }
    el?.addEventListener('transitionend', onTransitionEnd)
    const timer = setTimeout(markSettled, SETTLE_FALLBACK_MS)
    return () => {
      el?.removeEventListener('transitionend', onTransitionEnd)
      clearTimeout(timer)
    }
  }, [animateOnMount, settled])

  return (
    <div
      ref={slotRef}
      className="vela-iui-slot min-w-0"
      data-vela-iui-slot="true"
      data-live-enter={animateOnMount ? 'true' : 'false'}
      data-settled={settled ? 'true' : 'false'}
    >
      <div className="vela-iui-slot-inner min-w-0">{children}</div>
    </div>
  )
}

/**
 * Calm single-line placeholder shown briefly while a live block is opening before
 * its first complete subtree arrives. Contains zero internal engine terminology.
 */
export function VelaUiPreparing({ label }: { label?: string }) {
  const { t } = useI18n()
  const resolvedLabel = label ?? t('artifacts.iui.preparing')
  return (
    <div
      className="inline-flex items-center gap-2 rounded-paper border border-hairline bg-surface-subtle px-3 py-2 text-[length:var(--vela-text-xs)] text-muted select-none"
      data-vela-ui-preparing="true"
      role="status"
      aria-live="polite"
    >
      <span className="inline-grid grid-cols-3 gap-[2.5px]" aria-hidden="true">
        <i className="vela-iui-dot block size-[3.5px] rounded-full bg-muted" />
        <i className="vela-iui-dot block size-[3.5px] rounded-full bg-muted" />
        <i className="vela-iui-dot block size-[3.5px] rounded-full bg-muted" />
      </span>
      <span>{resolvedLabel}</span>
    </div>
  )
}
