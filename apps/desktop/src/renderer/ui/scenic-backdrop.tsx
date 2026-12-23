import { useReducedMotion } from 'motion/react'
import { useCallback, useEffect, useId, useRef, useState } from 'react'
import type {
  LocalePreference,
  SupportedLocale,
} from '../../shared/i18n/index.ts'
import { cn } from './cn.ts'
import { resolveBrowserSystemLocale } from './language-reel.tsx'
import { getScenicScene } from './scenic-scenes.tsx'

const SCENIC_DEFAULT_DURATION_MS = 2400

interface ScenicPlaybackState {
  readonly locale: SupportedLocale
  readonly key: number
  readonly visible: boolean
}

/** Shared commit-only state controller pairing `ThemePopover`'s `LanguageReel` with `<ScenicBackdrop>`. */
export function useScenicBackdropState() {
  const [trigger, setTrigger] = useState<{
    locale: SupportedLocale | null
    key: number
  }>({ locale: null, key: 0 })

  const triggerForPreference = useCallback((pref: LocalePreference) => {
    const resolved: SupportedLocale =
      pref === 'system' ? resolveBrowserSystemLocale() : pref
    setTrigger((prev) => ({ locale: resolved, key: prev.key + 1 }))
  }, [])

  const reset = useCallback(() => {
    setTrigger({ locale: null, key: 0 })
  }, [])

  return {
    reset,
    triggeredLocale: trigger.locale,
    triggerKey: trigger.key,
    triggerForPreference,
  }
}

export interface ScenicBackdropProps {
  /** Locale committed by selecting a language (plays once on commit, holds, then softly fades out). */
  triggeredLocale?: SupportedLocale | null
  /** Monotonic trigger counter incremented on each language commit. */
  triggerKey?: number
  /** Active display duration in milliseconds before soft fade-out begins. */
  durationMs?: number
  className?: string
}

/**
 * Commit-only multi-layer Paper-Cut Woodblock scenic backdrop clipped neatly behind
 * `ThemePopover` controls with a calibrated scrim preserving WCAG AA legibility.
 */
export function ScenicBackdrop({
  triggeredLocale = null,
  triggerKey = 0,
  durationMs = SCENIC_DEFAULT_DURATION_MS,
  className,
}: ScenicBackdropProps) {
  const uid = useId().replaceAll(':', '')
  const reduced = useReducedMotion() ?? false
  const initialActive =
    triggerKey > 0 && triggeredLocale && getScenicScene(triggeredLocale)
      ? { locale: triggeredLocale, key: triggerKey, visible: true }
      : null
  const [playback, setPlayback] = useState<ScenicPlaybackState | null>(
    initialActive,
  )
  const lastKeyRef = useRef(initialActive ? initialActive.key : 0)

  // Latch new commit trigger keys into playback state and clear cleanly on reset (`triggerKey <= 0`).
  useEffect(() => {
    if (triggerKey <= 0) {
      lastKeyRef.current = 0
      setPlayback(null)
      return
    }
    if (triggerKey === lastKeyRef.current) return
    lastKeyRef.current = triggerKey
    if (!triggeredLocale || !getScenicScene(triggeredLocale)) {
      setPlayback(null)
      return
    }
    setPlayback({ locale: triggeredLocale, key: triggerKey, visible: true })
  }, [triggerKey, triggeredLocale])

  // Idempotent hold timer: keeps `renderKey` stable while fading out so layers never remount mid-fade.
  useEffect(() => {
    if (!playback?.visible) return
    const activeKey = playback.key
    const timer = window.setTimeout(() => {
      setPlayback((current) =>
        current && current.key === activeKey
          ? { ...current, visible: false }
          : current,
      )
    }, durationMs)
    return () => {
      window.clearTimeout(timer)
    }
  }, [playback?.key, playback?.visible, durationMs])

  const scene = getScenicScene(playback?.locale)
  const visible = Boolean(playback?.visible && scene)
  const mode: 'commit' | 'idle' = visible ? 'commit' : 'idle'

  return (
    <div
      aria-hidden="true"
      className={cn('vela-scenic-root', className)}
      data-scenic-backdrop="true"
      data-scenic-visible={visible ? 'true' : 'false'}
      data-scenic-locale={playback?.locale ?? ''}
      data-scenic-mode={mode}
      data-reduced-motion={reduced ? 'true' : undefined}
    >
      {scene && playback ? (
        <div
          key={`commit-${playback.locale}-${playback.key}`}
          className="vela-scenic-art"
        >
          {scene.render({ uid })}
        </div>
      ) : null}
      <div className="vela-scenic-scrim" />
    </div>
  )
}
