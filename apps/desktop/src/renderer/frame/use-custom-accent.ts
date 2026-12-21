import { useCallback, useEffect, useRef, useState } from 'react'
import type { ThemeAppearance } from '../../shared/bridge.ts'
import {
  hexToOklch,
  normalizeThemeAccent,
  oklchToHex,
} from '../../shared/theme-engine.ts'
import {
  DEFAULT_THEME_PRESET,
  type ResolvedThemeMode,
  THEME_PRESET_LIST,
} from '../../shared/theme-palettes.ts'
import { previewThemeAppearance } from '../theme.ts'

const COMMIT_DELAY_MS = 180

/**
 * Coordinates 60fps live accent preview (color picker, hue slider, hex input)
 * with debounced preference persistence, cancellation on preset switch, and
 * atomic merging with concurrent mode / surface-tint changes.
 */
export function useCustomAccent({
  appearance,
  resolvedMode,
  onUpdate,
}: {
  appearance: ThemeAppearance
  resolvedMode: ResolvedThemeMode
  onUpdate: (patch: Partial<ThemeAppearance>) => void
}) {
  const preset = appearance.themePreset ?? DEFAULT_THEME_PRESET
  const presetMeta =
    THEME_PRESET_LIST.find((item) => item.id === preset) ??
    THEME_PRESET_LIST[0]!
  const committedAccent = normalizeThemeAccent(appearance.themeAccent) ?? ''
  const [draftHex, setDraftHex] = useState(
    committedAccent ? committedAccent.toUpperCase() : '',
  )
  const [liveAccent, setLiveAccent] = useState(committedAccent)
  const pendingRef = useRef<Partial<ThemeAppearance> | undefined>(undefined)
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const appearanceRef = useRef(appearance)
  appearanceRef.current = appearance
  const onUpdateRef = useRef(onUpdate)
  onUpdateRef.current = onUpdate

  useEffect(() => {
    setLiveAccent(committedAccent)
    setDraftHex(committedAccent ? committedAccent.toUpperCase() : '')
  }, [committedAccent])

  const clearTimer = useCallback(() => {
    if (timerRef.current !== undefined) {
      clearTimeout(timerRef.current)
      timerRef.current = undefined
    }
    pendingRef.current = undefined
  }, [])

  const restoreCommittedPreview = useCallback(() => {
    const current = appearanceRef.current
    previewThemeAppearance({
      theme: current.theme,
      themePreset: current.themePreset ?? DEFAULT_THEME_PRESET,
      themeAccent: normalizeThemeAccent(current.themeAccent) ?? '',
      themeSurfaceTint: current.themeSurfaceTint !== false,
    })
  }, [])

  const flush = useCallback(
    (relatedTarget?: EventTarget | null) => {
      if (
        relatedTarget instanceof Element &&
        relatedTarget.closest('[data-accent-cancel="true"]')
      ) {
        return
      }
      const patch = pendingRef.current
      clearTimer()
      if (patch) onUpdateRef.current(patch)
    },
    [clearTimer],
  )

  /** Flushes any pending commit, or reverts stranded live previews back to committed appearance. */
  const settle = useCallback(() => {
    const patch = pendingRef.current
    clearTimer()
    if (patch) {
      onUpdateRef.current(patch)
      return
    }
    const committed =
      normalizeThemeAccent(appearanceRef.current.themeAccent) ?? ''
    setLiveAccent(committed)
    setDraftHex(committed ? committed.toUpperCase() : '')
    restoreCommittedPreview()
  }, [clearTimer, restoreCommittedPreview])

  useEffect(() => settle, [settle])

  /** Discards any uncommitted drag/hex debounce and resets local state to empty. */
  const cancelAndClear = useCallback(() => {
    clearTimer()
    setLiveAccent('')
    setDraftHex('')
  }, [clearTimer])

  /** Merges any pending debounced accent into a single IPC alongside mode/tint updates. */
  const updateWithPending = useCallback(
    (patch: Partial<ThemeAppearance>) => {
      const pending = pendingRef.current
      clearTimer()
      if (!pending) {
        onUpdateRef.current(patch)
        return
      }
      // Explicit caller fields (e.g. chosen theme mode) override pending auto-exit fields.
      onUpdateRef.current({ ...pending, ...patch })
    },
    [clearTimer],
  )

  const scheduleCommit = useCallback((patch: Partial<ThemeAppearance>) => {
    pendingRef.current = { ...pendingRef.current, ...patch }
    if (timerRef.current !== undefined) clearTimeout(timerRef.current)
    timerRef.current = setTimeout(() => {
      timerRef.current = undefined
      const next = pendingRef.current
      pendingRef.current = undefined
      if (next) onUpdateRef.current(next)
    }, COMMIT_DELAY_MS)
  }, [])

  const previewAccent = useCallback(
    (rawHex: string, immediate = false) => {
      const normalized = normalizeThemeAccent(rawHex)
      if (!normalized) return
      const patch: Partial<ThemeAppearance> = {
        ...(resolvedMode === 'high-contrast' ? { theme: 'light' } : {}),
        themeAccent: normalized,
      }
      setLiveAccent(normalized)
      setDraftHex(normalized.toUpperCase())
      if (immediate) {
        clearTimer()
        onUpdateRef.current(patch)
      } else {
        previewThemeAppearance(patch)
        scheduleCommit(patch)
      }
    },
    [clearTimer, resolvedMode, scheduleCommit],
  )

  const handleHexChange = useCallback(
    (raw: string) => {
      setDraftHex(raw)
      const normalized = normalizeThemeAccent(raw)
      if (!normalized) {
        // Cancel any earlier debounced commit so partial edits or cleared text never get clobbered.
        clearTimer()
        return
      }
      const patch: Partial<ThemeAppearance> = {
        ...(resolvedMode === 'high-contrast' ? { theme: 'light' } : {}),
        themeAccent: normalized,
      }
      setLiveAccent(normalized)
      previewThemeAppearance(patch)
      scheduleCommit(patch)
    },
    [clearTimer, resolvedMode, scheduleCommit],
  )

  const handleHexBlur = useCallback(
    (relatedTarget?: EventTarget | null) => {
      const cancellingTarget =
        relatedTarget instanceof Element &&
        Boolean(relatedTarget.closest('[data-accent-cancel="true"]'))
      const normalized = normalizeThemeAccent(draftHex)
      if (normalized) {
        if (cancellingTarget) {
          // Let the imminent preset / quick-swatch / reset click cancel or replace the pending debounce in one IPC.
          return
        }
        const pending = pendingRef.current
        clearTimer()
        setDraftHex(normalized.toUpperCase())
        if (pending || normalized !== committedAccent) {
          onUpdateRef.current({
            ...(pending ?? {}),
            ...(resolvedMode === 'high-contrast' ? { theme: 'light' } : {}),
            themeAccent: normalized,
          })
        }
        return
      }
      if (draftHex.trim() === '') {
        if (cancellingTarget) return
        clearTimer()
        setLiveAccent('')
        setDraftHex('')
        if (committedAccent) {
          onUpdateRef.current({ themeAccent: '' })
        } else {
          restoreCommittedPreview()
        }
        return
      }
      clearTimer()
      setLiveAccent(committedAccent)
      setDraftHex(committedAccent ? committedAccent.toUpperCase() : '')
      restoreCommittedPreview()
    },
    [
      clearTimer,
      committedAccent,
      draftHex,
      resolvedMode,
      restoreCommittedPreview,
    ],
  )

  const handleHueChange = useCallback(
    (hue: number) => {
      previewAccent(oklchToHex(0.55, 0.125, hue), false)
    },
    [previewAccent],
  )

  const resetAccent = useCallback(() => {
    cancelAndClear()
    onUpdateRef.current({ themeAccent: '' })
  }, [cancelAndClear])

  const pickerHex = liveAccent || presetMeta.defaultSeed
  const hueValue = Math.round(hexToOklch(pickerHex).H)

  return {
    activeAccent: liveAccent,
    pickerHex,
    draftHex,
    hueValue,
    hasCustomAccent: Boolean(liveAccent),
    previewAccent,
    handleHexChange,
    handleHexBlur,
    handleHueChange,
    resetAccent,
    cancelAndClear,
    updateWithPending,
    flush,
    settle,
  }
}
