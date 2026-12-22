import { useReducedMotion } from 'motion/react'
import { useCallback, useEffect, useId, useRef, useState } from 'react'
import type {
  LocalePreference,
  SupportedLocale,
} from '../../shared/i18n/index.ts'
import { cn } from './cn.ts'
import { resolveBrowserSystemLocale } from './language-reel.tsx'
import { getScenicScene } from './scenic-scenes.tsx'

const SCENIC_DEFAULT_DURATION_MS = 2200

/** Shared state controller pairing a `LanguageReel` with a `<ScenicBackdrop>`. */
export function useScenicBackdropState() {
  const [previewLocale, setPreviewLocale] = useState<SupportedLocale | null>(
    null,
  )
  const [trigger, setTrigger] = useState<{
    locale: SupportedLocale | null
    key: number
  }>({ locale: null, key: 0 })

  const triggerForPreference = useCallback((pref: LocalePreference) => {
    setPreviewLocale(null)
    const resolved: SupportedLocale =
      pref === 'system' ? resolveBrowserSystemLocale() : pref
    setTrigger((prev) => ({ locale: resolved, key: prev.key + 1 }))
  }, [])

  const reset = useCallback(() => {
    setPreviewLocale(null)
    setTrigger({ locale: null, key: 0 })
  }, [])

  return {
    previewLocale,
    setPreviewLocale,
    reset,
    triggeredLocale: trigger.locale,
    triggerKey: trigger.key,
    triggerForPreference,
  }
}

export interface ScenicBackdropProps {
  /** Locale gently previewed while hovering or arrow-navigating inside the open reel. */
  previewLocale?: SupportedLocale | null
  /** Locale committed by selecting a language (plays full 2.2s backdrop then fades out). */
  triggeredLocale?: SupportedLocale | null
  /** Monotonic trigger counter incremented on each language selection. */
  triggerKey?: number
  /** Active display duration in milliseconds for committed language switches. */
  durationMs?: number
  /** Layout styling density: `'popover'` for `ThemePopover`, `'card'` for Settings card. */
  variant?: 'popover' | 'card'
  className?: string
}

/**
 * Animated multi-layer colorful scenic backdrop clipped neatly behind popover or card controls
 * with a soft theme-token scrim preserving WCAG text legibility in both Light and Dark modes.
 */
export function ScenicBackdrop({
  previewLocale = null,
  triggeredLocale = null,
  triggerKey = 0,
  durationMs = SCENIC_DEFAULT_DURATION_MS,
  variant = 'popover',
  className,
}: ScenicBackdropProps) {
  const uid = useId().replaceAll(':', '')
  const reduced = useReducedMotion() ?? false
  const [committed, setCommitted] = useState<{
    locale: SupportedLocale
    key: number
  } | null>(null)
  const lastLocaleRef = useRef<SupportedLocale | null>(null)
  const lastKeyRef = useRef(0)

  // Latch new trigger keys into `committed` state and clear cleanly on reset (`triggerKey <= 0`).
  useEffect(() => {
    if (triggerKey <= 0) {
      lastKeyRef.current = 0
      setCommitted(null)
      return
    }
    if (triggerKey === lastKeyRef.current) return
    lastKeyRef.current = triggerKey
    if (!triggeredLocale || !getScenicScene(triggeredLocale)) {
      setCommitted(null)
      return
    }
    setCommitted({ locale: triggeredLocale, key: triggerKey })
  }, [triggerKey, triggeredLocale])

  // Idempotent auto-clear timer keyed solely on `[committed, durationMs]` so StrictMode
  // remounts or prop updates can never leave `committed` stuck visible.
  useEffect(() => {
    if (!committed) return
    const activeKey = committed.key
    const timer = window.setTimeout(() => {
      setCommitted((current) =>
        current && current.key === activeKey ? null : current,
      )
    }, durationMs)
    return () => {
      window.clearTimeout(timer)
    }
  }, [committed, durationMs])

  const previewScene = getScenicScene(previewLocale)
  const committedScene = getScenicScene(committed?.locale)
  const activeLocale = previewScene
    ? previewScene.id
    : committedScene
      ? committedScene.id
      : null
  const mode: 'preview' | 'commit' | 'idle' = previewScene
    ? 'preview'
    : committedScene
      ? 'commit'
      : 'idle'

  if (activeLocale) {
    lastLocaleRef.current = activeLocale
  }

  const renderedLocale = activeLocale ?? lastLocaleRef.current
  const scene = getScenicScene(renderedLocale)
  const visible = activeLocale !== null
  const renderKey =
    mode === 'commit' && committed
      ? `commit-${committed.locale}-${committed.key}`
      : renderedLocale
        ? `preview-${renderedLocale}`
        : 'idle'

  return (
    <div
      aria-hidden="true"
      className={cn('vela-scenic-root', className)}
      data-scenic-backdrop="true"
      data-scenic-visible={visible ? 'true' : 'false'}
      data-scenic-locale={renderedLocale ?? ''}
      data-scenic-mode={mode}
      data-reduced-motion={reduced ? 'true' : undefined}
    >
      {scene ? (
        <div key={renderKey} className="vela-scenic-art">
          {scene.render({ uid, variant })}
        </div>
      ) : null}
      <div className="vela-scenic-scrim" data-variant={variant} />
    </div>
  )
}
