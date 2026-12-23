import { useReducedMotion } from 'motion/react'
import { useEffect, useRef } from 'react'

const GLOBE_MERIDIANS = [25, -25, 155, 205] as const
const GLOBE_SPIN_DELAY_MS = 220
const GLOBE_SPIN_DURATION_MS = 2070
const BACK_MERIDIAN_OPACITY = 0.28

interface MeridianArc {
  readonly d: string
  readonly near: boolean
  readonly opacity: number
}

/** Projects a sphere meridian at longitude `deg + offsetDeg` onto the 24x24 SVG plane. */
function computeMeridianArc(deg: number, offsetDeg: number): MeridianArc {
  const rad = ((deg + offsetDeg) * Math.PI) / 180
  const sinVal = Math.sin(rad)
  const rx = Math.max(0.01, 9 * Math.abs(sinVal))
  const sweep = sinVal > 0 ? 1 : 0
  const near = Math.cos(rad) > 0
  return {
    d: `M12 3A${rx.toFixed(3)} 9 0 0 ${sweep} 12 21`,
    near,
    opacity: near ? 1 : BACK_MERIDIAN_OPACITY,
  }
}

/** Smooth 360-degree spin easing curve over normalized time `t` in `[0, 1]`. */
function globeSpinAngle(t: number): number {
  const clamped = Math.max(0, Math.min(1, t))
  if (clamped >= 1) return 0
  const progress =
    clamped < 0.3
      ? (clamped * clamped) / 0.51
      : 1 - ((1 - clamped) ** 3 * (1 - 0.09 / 0.51)) / 0.343
  return 360 * progress
}

function matchesReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  )
}

export interface LanguageGlobeProps {
  /** Monotonic trigger; incrementing above 0 smoothly spins the globe 360 degrees. */
  spinKey: number
  /** Resting longitude rotation offset in degrees (default `0`). */
  offsetDeg?: number
  size?: number
  className?: string
}

/**
 * Pure mathematical 3D-projected meridian SVG globe.
 * Updates meridian paths via direct SVG refs during `requestAnimationFrame` for 60fps
 * motion with zero React re-renders, and stays static under `prefers-reduced-motion`.
 */
export function LanguageGlobe({
  spinKey,
  offsetDeg = 0,
  size = 14,
  className,
}: LanguageGlobeProps) {
  const motionReduced = useReducedMotion() ?? false
  const pathRefs = useRef<(SVGPathElement | null)[]>([])
  const lastSpinKeyRef = useRef(spinKey)

  useEffect(() => {
    if (spinKey === lastSpinKeyRef.current) return
    lastSpinKeyRef.current = spinKey
    if (spinKey <= 0 || motionReduced || matchesReducedMotion()) return
    if (typeof requestAnimationFrame !== 'function') return

    let rafId = 0
    let delayTimer = 0
    let start = 0

    const applyOffset = (angle: number) => {
      GLOBE_MERIDIANS.forEach((deg, idx) => {
        const el = pathRefs.current[idx]
        if (!el) return
        const arc = computeMeridianArc(deg, offsetDeg + angle)
        el.setAttribute('d', arc.d)
        el.setAttribute('opacity', String(arc.opacity))
      })
    }

    const step = (now: number) => {
      if (start === 0) start = now
      const t = Math.min(1, (now - start) / GLOBE_SPIN_DURATION_MS)
      applyOffset(t < 1 ? globeSpinAngle(t) : 0)
      if (t < 1) {
        rafId = requestAnimationFrame(step)
      }
    }

    // Wait one animation frame before starting the 220ms reveal delay so synchronous
    // locale-switch layout reflows never eat into the globe's post-collapse reveal window.
    rafId = requestAnimationFrame(() => {
      rafId = 0
      delayTimer = window.setTimeout(() => {
        delayTimer = 0
        rafId = requestAnimationFrame(step)
      }, GLOBE_SPIN_DELAY_MS)
    })

    return () => {
      if (delayTimer) window.clearTimeout(delayTimer)
      if (rafId) cancelAnimationFrame(rafId)
      applyOffset(0)
    }
  }, [spinKey, offsetDeg, motionReduced])

  return (
    <svg
      className={className}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      aria-hidden="true"
      data-language-globe="true"
      data-spin-key={spinKey}
    >
      <circle cx="12" cy="12" r="9" />
      <path d="M3 12h18" />
      {GLOBE_MERIDIANS.map((deg, idx) => {
        const initial = computeMeridianArc(deg, offsetDeg)
        return (
          <path
            key={deg}
            ref={(node) => {
              pathRefs.current[idx] = node
            }}
            d={initial.d}
            opacity={initial.opacity}
          />
        )
      })}
    </svg>
  )
}
