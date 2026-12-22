import { useReducedMotion } from 'motion/react'
import {
  type CSSProperties,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'
import { LOCALE_SPECS, type SupportedLocale } from '../../shared/i18n/index.ts'
import { useI18n } from '../i18n.tsx'
import { cn } from './cn.ts'

const useIsomorphicLayoutEffect =
  typeof window !== 'undefined' ? useLayoutEffect : useEffect

function matchesReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  )
}

function splitTurningChars(
  text: string,
  prefix: string,
): Array<{ key: string; char: string; index: number }> {
  const result: Array<{ key: string; char: string; index: number }> = []
  let index = 0
  for (const char of Array.from(text)) {
    result.push({
      key: `${prefix}-${index}-${char.codePointAt(0) ?? 0}`,
      char,
      index,
    })
    index += 1
  }
  return result
}

interface TurningTransition {
  readonly id: number
  readonly fromText: string
  readonly fromLocale: SupportedLocale
  readonly toText: string
  readonly toLocale: SupportedLocale
}

export interface TurningTextProps {
  text: string
  /** Optional wave stagger delay in milliseconds when switching locales. */
  delayMs?: number
  /** Optional explicit locale override (primarily for isolated tests). */
  locale?: SupportedLocale
  className?: string
}

/**
 * Renders plain text at rest (zero per-character DOM spans when idle) and plays a
 * staggered per-character blur/turn transition strictly when `text` changes due to
 * a locale switch. Cleans up outgoing DOM automatically after completion and snaps
 * immediately under `prefers-reduced-motion: reduce`.
 */
export function TurningText({
  text,
  delayMs = 0,
  locale: localeOverride,
  className,
}: TurningTextProps) {
  const { locale: activeLocale } = useI18n()
  const locale = localeOverride ?? activeLocale
  const motionReduced = useReducedMotion() ?? false
  const hostRef = useRef<HTMLSpanElement>(null)
  const outRef = useRef<HTMLSpanElement>(null)
  const inRef = useRef<HTMLSpanElement>(null)
  const prevRef = useRef<{ text: string; locale: SupportedLocale }>({
    text,
    locale,
  })
  const seqRef = useRef(0)
  const [transition, setTransition] = useState<TurningTransition | null>(null)

  useIsomorphicLayoutEffect(() => {
    const prev = prevRef.current
    if (prev.text === text && prev.locale === locale) return

    const localeChanged = prev.locale !== locale
    const textChanged = prev.text !== text
    prevRef.current = { text, locale }

    if (
      !localeChanged ||
      !textChanged ||
      motionReduced ||
      matchesReducedMotion()
    ) {
      setTransition(null)
      if (hostRef.current) hostRef.current.style.width = ''
      return
    }

    seqRef.current += 1
    setTransition({
      id: seqRef.current,
      fromText: prev.text,
      fromLocale: prev.locale,
      toText: text,
      toLocale: locale,
    })
  }, [text, locale, motionReduced])

  useIsomorphicLayoutEffect(() => {
    if (!transition) return
    const host = hostRef.current
    const outEl = outRef.current
    const inEl = inRef.current

    if (host && outEl && inEl) {
      const oldWidth = outEl.getBoundingClientRect().width
      const newWidth = inEl.getBoundingClientRect().width
      if (oldWidth > 0 && newWidth > 0 && Math.abs(oldWidth - newWidth) > 0.5) {
        host.style.transition = 'none'
        host.style.width = `${oldWidth}px`
        void host.offsetWidth
        host.style.transition = ''
        host.style.width = `${newWidth}px`
      }
    }

    const inLen = Array.from(transition.toText).length
    const outLen = Array.from(transition.fromText).length
    const totalMs =
      Math.max(0, delayMs) + 560 + Math.max(inLen * 17, outLen * 12) + 80
    const timer = window.setTimeout(() => {
      if (hostRef.current) hostRef.current.style.width = ''
      setTransition((current) =>
        current && current.id === transition.id ? null : current,
      )
    }, totalMs)

    return () => {
      window.clearTimeout(timer)
    }
  }, [transition, delayMs])

  if (!transition) {
    return (
      <span ref={hostRef} className={className}>
        {text}
      </span>
    )
  }

  const outChars = splitTurningChars(transition.fromText, `o-${transition.id}`)
  const inChars = splitTurningChars(transition.toText, `i-${transition.id}`)

  return (
    <span
      ref={hostRef}
      className={cn('vela-turning-word', className)}
      data-turning="true"
      style={
        delayMs > 0
          ? ({ '--vela-turn-delay': `${delayMs}ms` } as CSSProperties)
          : undefined
      }
    >
      <span className="vela-turning-sr">{text}</span>
      <span
        ref={outRef}
        key={`out-${transition.id}`}
        className="vela-turning-letters"
        lang={LOCALE_SPECS[transition.fromLocale].htmlLang}
        data-turn-state="out"
        aria-hidden="true"
      >
        {outChars.map((entry) => (
          <span
            key={entry.key}
            style={{ '--vela-turn-i': entry.index } as CSSProperties}
          >
            {entry.char}
          </span>
        ))}
      </span>
      <span
        ref={inRef}
        key={`in-${transition.id}`}
        className="vela-turning-letters"
        lang={LOCALE_SPECS[transition.toLocale].htmlLang}
        data-turn-state="in"
        aria-hidden="true"
      >
        {inChars.map((entry) => (
          <span
            key={entry.key}
            style={{ '--vela-turn-i': entry.index } as CSSProperties}
          >
            {entry.char}
          </span>
        ))}
      </span>
    </span>
  )
}
