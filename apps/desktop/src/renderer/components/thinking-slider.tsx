import {
  AnimatePresence,
  motion,
  useReducedMotion,
  useSpring,
  useTransform,
} from 'motion/react'
import {
  type PointerEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import {
  createTranslator,
  type SupportedLocale,
} from '../../shared/i18n/index.ts'
import { getLocaleState, useI18n } from '../i18n.tsx'
import { velaMotion } from '../ui/motion.ts'
import {
  computeIdealSliderWidth,
  computeStopLayout,
} from './thinking-slider-layout.ts'
import { styles } from './thinking-slider-styles.ts'

const TRACK_INSET = 8
const TRACK_SPRING = { stiffness: 520, damping: 42, mass: 0.62 } as const
const ELASTIC_SPRING = { stiffness: 460, damping: 32, mass: 0.5 } as const

const THINKING_LEVEL_KEYS = {
  off: 'common.thinking.off',
  minimal: 'common.thinking.minimal',
  low: 'common.thinking.low',
  medium: 'common.thinking.medium',
  high: 'common.thinking.high',
  xhigh: 'common.thinking.xhigh',
  max: 'common.thinking.max',
} as const

export function levelName(
  level: string,
  locale: SupportedLocale = getLocaleState().locale,
) {
  const key =
    THINKING_LEVEL_KEYS[level.toLowerCase() as keyof typeof THINKING_LEVEL_KEYS]
  if (key) return createTranslator(locale)(key)
  return level.charAt(0).toUpperCase() + level.slice(1)
}

function clamp(v: number, min: number, max: number) {
  return Math.max(min, Math.min(max, v))
}

type MeasuredStops = {
  key: string
  widths: number[]
  availableWidth: number
}

function sameMeasurements(a: MeasuredStops | null, b: MeasuredStops): boolean {
  if (!a || a.key !== b.key) return false
  if (Math.abs(a.availableWidth - b.availableWidth) >= 0.5) return false
  if (a.widths.length !== b.widths.length) return false
  for (let i = 0; i < a.widths.length; i++) {
    if (Math.abs(a.widths[i]! - b.widths[i]!) >= 0.25) return false
  }
  return true
}

/**
 * Elastic tactile discrete slider inspired by Apple controls and `uiarc/elastic-slider`.
 * Drives fill (`scaleX`) and thumb (`left`) through Motion spring values so dragging stays
 * silky with zero per-pixel React re-renders, while still syncing `aria-valuetext` on stop
 * crossings and supporting `ThinkingPicker` external `scrub` gestures.
 */
export function ThinkingSlider({
  levels,
  value,
  disabled,
  quick,
  scrub,
  onIdealWidthChange,
  onChange,
}: {
  levels: readonly string[]
  value?: string
  disabled?: boolean
  quick?: boolean
  scrub?: number
  onIdealWidthChange?: (idealSliderWidth: number) => void
  onChange: (level: string, close?: boolean) => void
}) {
  const { locale, t } = useI18n()
  const reduced = useReducedMotion() ?? false
  const input = useRef<HTMLInputElement>(null)
  const sliderRef = useRef<HTMLDivElement>(null)
  const drag = useRef<{ id: number; offset: number } | null>(null)
  const onIdealWidthChangeRef = useRef(onIdealWidthChange)
  onIdealWidthChangeRef.current = onIdealWidthChange
  const [dragging, setDragging] = useState(false)
  const [pendingIndex, setPendingIndex] = useState<number>()
  const [measured, setMeasured] = useState<MeasuredStops | null>(null)
  const last = Math.max(0, levels.length - 1)
  const current = levels.indexOf(value ?? '')
  const activePos = scrub ?? pendingIndex ?? current
  const index = Math.round(activePos)
  const selected = levels[index]
  const displayLabel = selected
    ? levelName(selected, locale)
    : t('common.status.default')
  const stopLabels = useMemo(
    () => levels.map((level) => levelName(level, locale)),
    [levels, locale],
  )
  const levelsKey = `${locale}\0${stopLabels.join('\0')}`

  const targetFraction =
    last > 0 && index >= 0 ? clamp(activePos / last, 0, 1) : 0
  const smoothFraction = useSpring(targetFraction, TRACK_SPRING)
  const thumbLeft = useTransform(smoothFraction, (v) => `${v * 100}%`)
  const hadSelectionRef = useRef(index >= 0)

  // Subtle rubber-band stretch when pulling past Low or Max.
  const smoothOver = useSpring(0, ELASTIC_SPRING)
  const trackX = useTransform(smoothOver, (v) => v * 6)
  const trackScaleX = useTransform(smoothOver, (v) => 1 + Math.abs(v) * 0.025)

  useEffect(() => {
    const hasSelection = index >= 0
    const appearing = hasSelection && !hadSelectionRef.current
    hadSelectionRef.current = hasSelection
    if (drag.current !== null || !hasSelection) return
    if (reduced || appearing) smoothFraction.jump(targetFraction)
    else smoothFraction.set(targetFraction)
  }, [index, targetFraction, reduced, smoothFraction])

  useEffect(() => {
    if (quick) input.current?.focus({ preventScroll: true })
  }, [quick])

  const measureStops = useCallback(() => {
    const sliderEl = sliderRef.current
    if (!sliderEl || levels.length < 2) return
    const stopEls = sliderEl.querySelectorAll<HTMLElement>('[data-stop]')
    if (stopEls.length !== levels.length) return

    // Compensate for popover enter-scale transforms (`@starting-style`) so label widths
    // are measured in true untransformed CSS pixels from frame 0.
    const sliderRectWidth = sliderEl.getBoundingClientRect().width
    const sliderLayoutWidth = sliderEl.offsetWidth
    const scaleX =
      sliderLayoutWidth > 0 && sliderRectWidth > 0
        ? sliderRectWidth / sliderLayoutWidth
        : 1

    const widths = Array.from(stopEls, (el) => {
      const rectW = el.getBoundingClientRect().width
      const unscaledW = scaleX > 0 ? rectW / scaleX : rectW
      return Math.max(el.offsetWidth, unscaledW)
    })
    if (widths.every((w) => w <= 0)) return

    const idealWidth = computeIdealSliderWidth(widths)
    if (onIdealWidthChangeRef.current) {
      onIdealWidthChangeRef.current(idealWidth)
    } else if (quick) {
      const quickPopover = sliderEl.closest<HTMLElement>('.vela-thinking-quick')
      if (quickPopover) {
        const cs = getComputedStyle(quickPopover)
        const chromeX =
          (Number.parseFloat(cs.paddingLeft) || 0) +
          (Number.parseFloat(cs.paddingRight) || 0) +
          (Number.parseFloat(cs.borderLeftWidth) || 0) +
          (Number.parseFloat(cs.borderRightWidth) || 0)
        const nextSize = `${Math.ceil(idealWidth + chromeX)}px`
        if (
          quickPopover.style.getPropertyValue('--vela-picker-size') !== nextSize
        ) {
          quickPopover.style.setProperty('--vela-picker-size', nextSize)
        }
      }
    }

    // Re-read available track width after quick-popover sizing has applied.
    const availableWidth = sliderEl.clientWidth || sliderEl.offsetWidth
    if (availableWidth <= 0) return

    const next: MeasuredStops = { key: levelsKey, widths, availableWidth }
    setMeasured((prev) => (sameMeasurements(prev, next) ? prev : next))
  }, [levels.length, levelsKey, quick])

  useLayoutEffect(() => {
    measureStops()
    const sliderEl = sliderRef.current
    if (!sliderEl || levels.length < 2) return
    let cancelled = false
    const ro =
      typeof ResizeObserver === 'function'
        ? new ResizeObserver(() => measureStops())
        : null
    ro?.observe(sliderEl)

    const fonts = typeof document !== 'undefined' ? document.fonts : undefined
    const onFonts = () => {
      if (!cancelled) measureStops()
    }
    fonts?.ready?.then(onFonts, () => {})
    fonts?.addEventListener?.('loadingdone', onFonts)

    return () => {
      cancelled = true
      ro?.disconnect()
      fonts?.removeEventListener?.('loadingdone', onFonts)
    }
  }, [measureStops, levels.length])

  const stopLayout = useMemo(() => {
    if (
      !measured ||
      measured.key !== levelsKey ||
      measured.widths.length !== levels.length
    ) {
      return null
    }
    return computeStopLayout(measured.widths, measured.availableWidth, index)
  }, [measured, levelsKey, levels.length, index])

  if (levels.length < 2) {
    return (
      <div className={styles.fixed}>
        {levels.length === 1
          ? t('chat.thinking.fixed', { level: levelName(levels[0], locale) })
          : t('chat.thinking.noneAvailable')}
      </div>
    )
  }

  function select(next: number) {
    if (quick) setPendingIndex(next)
    else onChange(levels[next])
  }

  function measure(event: PointerEvent<HTMLDivElement>, offset = 0) {
    const { left, width } = event.currentTarget.getBoundingClientRect()
    const span = Math.max(1, width - TRACK_INSET * 2)
    const raw = (event.clientX - left - TRACK_INSET - offset) / span
    const over =
      raw < 0 ? clamp(raw * 3, -1, 0) : raw > 1 ? clamp((raw - 1) * 3, 0, 1) : 0
    return { pos: clamp(raw, 0, 1) * last, fraction: clamp(raw, 0, 1), over }
  }

  const cancel = () => {
    drag.current = null
    setDragging(false)
    setPendingIndex(undefined)
    smoothOver.set(0)
  }

  return (
    <>
      {!quick && (
        <div className={styles.heading}>
          <span>{t('chat.thinking.levelAria')}</span>
          <span className={styles.valueWrap}>
            <AnimatePresence mode="wait" initial={false}>
              <motion.strong
                key={displayLabel}
                initial={reduced ? false : { opacity: 0, y: 4 }}
                animate={{ opacity: 1, y: 0 }}
                exit={
                  reduced
                    ? { opacity: 0, transition: velaMotion.instant }
                    : {
                        opacity: 0,
                        y: -4,
                        transition: { duration: 0.08 },
                      }
                }
                transition={
                  reduced
                    ? velaMotion.instant
                    : { duration: 0.12, ease: [...velaMotion.ease.out] }
                }
              >
                {displayLabel}
              </motion.strong>
            </AnimatePresence>
          </span>
        </div>
      )}
      <div
        ref={sliderRef}
        className={styles.slider}
        data-count={levels.length}
        data-crowded={stopLayout?.crowded ? 'true' : undefined}
        data-dragging={dragging || scrub !== undefined}
        data-disabled={disabled}
        onPointerDown={(e) => {
          if (disabled || !e.isPrimary || e.button !== 0) return
          e.preventDefault()
          input.current?.focus({ preventScroll: true })
          const target = e.target as HTMLElement
          const stopAttr = target.dataset.stop
          const hit = measure(e)
          let start = hit.pos
          if (stopAttr !== undefined) start = Number(stopAttr)
          else if (target.closest(`.${styles.thumb}`) && index >= 0)
            start = activePos
          const span = Math.max(
            1,
            e.currentTarget.offsetWidth - TRACK_INSET * 2,
          )
          const offset = ((hit.pos - start) * span) / last
          drag.current = { id: e.pointerId, offset }
          setDragging(true)
          e.currentTarget.setPointerCapture(e.pointerId)
          const frac = start / last
          const appearing = !hadSelectionRef.current
          hadSelectionRef.current = true
          if (reduced || appearing) smoothFraction.jump(frac)
          else smoothFraction.set(frac)
          setPendingIndex(Math.round(start))
        }}
        onPointerMove={(e) => {
          if (drag.current?.id !== e.pointerId) return
          const { pos, fraction, over } = measure(e, drag.current.offset)
          if (reduced) {
            smoothFraction.jump(fraction)
          } else {
            smoothFraction.set(fraction)
            smoothOver.set(over)
          }
          const rounded = Math.round(pos)
          setPendingIndex((prev) => (prev === rounded ? prev : rounded))
        }}
        onPointerUp={(e) => {
          if (drag.current?.id !== e.pointerId) return
          const { pos } = measure(e, drag.current.offset)
          const next = Math.round(pos)
          const snapped = next / last
          drag.current = null
          setDragging(false)
          smoothOver.set(0)
          if (reduced) smoothFraction.jump(snapped)
          else smoothFraction.set(snapped)
          setPendingIndex(undefined)
          if (!disabled) onChange(levels[next])
        }}
        onLostPointerCapture={cancel}
        onPointerCancel={cancel}
      >
        <input
          type="range"
          ref={input}
          min={0}
          max={last}
          disabled={disabled}
          aria-label={t('chat.thinking.levelAria')}
          aria-valuetext={displayLabel}
          value={index < 0 ? Math.max(0, levels.indexOf('medium')) : index}
          onChange={(e) => select(e.currentTarget.valueAsNumber)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') cancel()
            if (index < 0 && (e.key === 'Home' || e.key === 'End')) {
              e.preventDefault()
              select(e.key === 'Home' ? 0 : last)
            }
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault()
              if (quick && selected && !drag.current) {
                cancel()
                onChange(selected, true)
              }
            }
          }}
        />
        <motion.div
          className={styles.trackWrap}
          style={reduced ? undefined : { x: trackX, scaleX: trackScaleX }}
        >
          <div className={styles.rail}>
            {selected && (
              <motion.div
                className={styles.fill}
                style={{ scaleX: smoothFraction }}
              />
            )}
            <div className={styles.dots} aria-hidden="true">
              {levels.map((level, i) =>
                i === 0 || i === last ? null : (
                  <span
                    key={level}
                    className={styles.dot}
                    data-passed={selected && i <= index ? 'true' : undefined}
                    style={{ left: `${(100 * i) / last}%` }}
                  />
                ),
              )}
            </div>
          </div>
          {selected && (
            <motion.span
              className={styles.thumb}
              style={{ left: thumbLeft }}
              aria-hidden="true"
            />
          )}
        </motion.div>
        <div className={styles.stops} aria-hidden="true">
          {levels.map((level, i) => {
            const label = stopLabels[i] ?? levelName(level, locale)
            const hidden = stopLayout ? !stopLayout.visible[i] : false
            const clampMode = stopLayout?.clamp[i] ?? 'none'
            const stopLeft =
              clampMode === 'start'
                ? '0%'
                : clampMode === 'end'
                  ? '100%'
                  : `${(100 * i) / last}%`
            return (
              <span
                key={level}
                data-stop={i}
                data-label={label}
                data-selected={i === index}
                data-hidden={hidden ? 'true' : undefined}
                data-clamp={clampMode !== 'none' ? clampMode : undefined}
                style={{ left: stopLeft }}
              >
                {label}
              </span>
            )
          })}
        </div>
      </div>
    </>
  )
}
