import {
  type CSSProperties,
  type PointerEvent,
  useEffect,
  useRef,
  useState,
} from 'react'
import { THINKING_LEVELS } from '../../shared/bridge.ts'
import type { EngineModels } from '../../shared/engine.ts'
import '../../styles/primitives-comp.css'
import { styles } from './thinking-slider-styles.ts'

export function levelsFor(
  choices: EngineModels,
  driver: string,
  model?: string,
): readonly string[] {
  const levels = choices.models.find(
    (item) => item.id === model,
  )?.thinkingLevels
  if (levels) return levels
  return driver === 'vela' && !choices.thinkingLevels.length
    ? THINKING_LEVELS
    : choices.thinkingLevels
}

export function levelName(level: string) {
  return level === 'xhigh'
    ? 'XHigh'
    : level.charAt(0).toUpperCase() + level.slice(1)
}

// A single stretchable screen shared by the ink and the unfilled rail.
function inkMask() {
  const dots = []
  for (let x = 0; x < 96; x++) {
    const lift = 0.51 - 0.39 * Math.cos((Math.PI * x) / 95)
    for (let y = 0; y < 7; y++) {
      const ink = Math.max(0, Math.min(1, 0.58 + 1.58 * (lift - (6 - y) / 6)))
      const radius = (0.38 + 1.7 * ink).toFixed(2)
      dots.push(
        `<circle cx="${3 * x + 1.5}" cy="${3 * y + 1.5}" r="${radius}"/>`,
      )
    }
  }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 288 21" preserveAspectRatio="none">${dots.join('')}</svg>`
  return `url("data:image/svg+xml,${encodeURIComponent(svg)}")`
}
const maskImage = inkMask()

export function ThinkingSlider({
  levels,
  value,
  disabled,
  quick,
  scrub,
  onChange,
}: {
  levels: readonly string[]
  value?: string
  disabled?: boolean
  quick?: boolean
  scrub?: number
  onChange: (level: string, close?: boolean) => void
}) {
  const input = useRef<HTMLInputElement>(null)
  const drag = useRef<{ id: number; offset: number } | null>(null)
  const [position, setPosition] = useState<number>()
  const last = levels.length - 1
  const current = levels.indexOf(value ?? '')
  const pos = scrub ?? position ?? current
  const index = Math.round(pos)
  const selected = levels[index]
  useEffect(() => {
    if (quick) input.current?.focus({ preventScroll: true })
  }, [quick])

  if (last < 1)
    return (
      <div className={styles.fixed}>
        {last === 0
          ? `Thinking level: ${levelName(levels[0])} (fixed)`
          : 'No thinking levels available.'}
      </div>
    )

  function select(next: number) {
    if (quick) setPosition(next)
    else onChange(levels[next])
  }
  const point = (event: PointerEvent<HTMLDivElement>, offset = 0) => {
    const { left, width } = event.currentTarget.getBoundingClientRect()
    const fraction = (event.clientX - left - 7.5 - offset) / (width - 15)
    return Math.max(0, Math.min(last, fraction * last))
  }
  const cancel = () => {
    drag.current = null
    setPosition(undefined)
  }

  return (
    <>
      {!quick && (
        <div className={styles.heading}>
          Thinking level{' '}
          <strong>{selected ? levelName(selected) : 'Default'}</strong>
        </div>
      )}
      <div
        className={styles.slider}
        data-count={levels.length}
        data-dragging={drag.current !== null || scrub !== undefined}
        data-disabled={disabled}
        style={
          { '--vela-slider-position': Math.max(0, pos) / last } as CSSProperties
        }
        onPointerDown={(e) => {
          if (disabled || !e.isPrimary || e.button !== 0) return
          e.preventDefault()
          input.current?.focus({ preventScroll: true })
          const target = e.target as HTMLElement
          const label = target.dataset.stop
          let start = point(e)
          if (label !== undefined) start = Number(label)
          else if (target.classList.contains(styles.thumb)) start = pos
          const offset =
            ((point(e) - start) * (e.currentTarget.offsetWidth - 15)) / last
          drag.current = { id: e.pointerId, offset }
          e.currentTarget.setPointerCapture(e.pointerId)
          setPosition(start)
        }}
        onPointerMove={(e) => {
          if (drag.current?.id === e.pointerId)
            setPosition(point(e, drag.current.offset))
        }}
        onPointerUp={(e) => {
          if (drag.current?.id !== e.pointerId) return
          const next = Math.round(point(e, drag.current.offset))
          cancel()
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
          aria-label="Thinking level"
          aria-valuetext={selected ? levelName(selected) : 'Default'}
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
        <div className={styles.rail}>
          <div className={styles.screen} style={{ maskImage }} />
          {selected && (
            <div className={styles.fill}>
              <div className={styles.screen} style={{ maskImage }} />
            </div>
          )}
        </div>
        <div className={styles.stops} aria-hidden="true">
          {levels.map((level, i) => (
            <span
              key={level}
              data-stop={i}
              data-selected={i === index}
              style={{ left: `${(100 * i) / last}%` }}
            >
              {levelName(level)}
            </span>
          ))}
          {selected && <span className={styles.thumb} />}
        </div>
      </div>
    </>
  )
}
