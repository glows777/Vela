import { AnimatePresence, motion, useReducedMotion } from 'motion/react'
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'
import { createPortal } from 'react-dom'
import type {
  ChatTextSize,
  ThemeAppearance,
  ThemePreference,
  ThemePresetId,
} from '../../shared/bridge.ts'
import {
  CURATED_ACCENT_SWATCHES,
  DEFAULT_THEME_PRESET,
  THEME_PRESET_LIST,
} from '../../shared/theme-palettes.ts'
import { errorMessage } from '../errors.ts'
import { useResolvedThemeMode } from '../theme.ts'
import { cn } from '../ui/cn.ts'
import { MacSegmented } from '../ui/mac-segmented.tsx'
import { velaMotion } from '../ui/motion.ts'
import { Switch } from '../ui/switch.tsx'
import { styles } from './theme-popover-styles.ts'
import { useCustomAccent } from './use-custom-accent.ts'

const MODE_OPTIONS: readonly { value: ThemePreference; label: string }[] = [
  { value: 'system', label: 'Auto' },
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
  { value: 'high-contrast', label: 'HC' },
]

const CHAT_SIZE_OPTIONS: readonly {
  value: ChatTextSize
  label: string
  title: string
}[] = [
  { value: 'small', label: 'S', title: 'Small (12px)' },
  { value: 'default', label: 'M', title: 'Default (14px)' },
  { value: 'large', label: 'L', title: 'Large (16px)' },
  { value: 'xl', label: 'XL', title: 'Extra large (18px)' },
]

const CHAT_SIZE_PX: Record<ChatTextSize, number> = {
  small: 12,
  default: 14,
  large: 16,
  xl: 18,
}

const POPOVER_WIDTH = 280
const EDGE_MARGIN = 12

/** Compact one-click theme switcher anchored to the sidebar footer next to Settings. */
export function ThemePopover({
  appearance,
  chatTextSize,
  collapsed = false,
  onUpdate,
  onUpdateChatTextSize,
}: {
  appearance: ThemeAppearance
  chatTextSize?: ChatTextSize
  collapsed?: boolean
  onUpdate: (patch: Partial<ThemeAppearance>) => unknown
  onUpdateChatTextSize?: (chatTextSize: ChatTextSize) => unknown
}) {
  const reduced = useReducedMotion() ?? false
  const [open, setOpen] = useState(false)
  const [error, setError] = useState('')
  const [position, setPosition] = useState<{ left: number; bottom: number }>({
    left: 14,
    bottom: 52,
  })
  const triggerRef = useRef<HTMLButtonElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const resolvedMode = useResolvedThemeMode(appearance.theme)

  const commitUpdate = useCallback(
    (patch: Partial<ThemeAppearance>) => {
      setError('')
      void Promise.resolve(onUpdate(patch)).catch((cause) => {
        setError(errorMessage(cause))
      })
    },
    [onUpdate],
  )

  const {
    activeAccent,
    pickerHex,
    draftHex,
    hasCustomAccent,
    previewAccent,
    handleHexChange,
    handleHexBlur,
    resetAccent,
    cancelAndClear,
    updateWithPending,
    flush,
    settle,
  } = useCustomAccent({ appearance, resolvedMode, onUpdate: commitUpdate })

  const closePopover = useCallback(
    (restoreFocus = false) => {
      settle()
      setError('')
      setOpen(false)
      if (restoreFocus && !collapsed) triggerRef.current?.focus()
    },
    [collapsed, settle],
  )

  useEffect(() => {
    if (collapsed && open) closePopover(false)
  }, [collapsed, open, closePopover])

  const updatePosition = useCallback(() => {
    const trigger = triggerRef.current
    if (!trigger) return
    const rect = trigger.getBoundingClientRect()
    const asideRect = trigger
      .closest('aside[aria-label="Sidebar"]')
      ?.getBoundingClientRect()
    const anchorLeft = asideRect ? asideRect.left + 8 : rect.left - 200
    const left = Math.max(
      EDGE_MARGIN,
      Math.min(anchorLeft, window.innerWidth - POPOVER_WIDTH - EDGE_MARGIN),
    )
    const bottom = Math.max(
      EDGE_MARGIN,
      Math.min(window.innerHeight - rect.top + 8, window.innerHeight - 120),
    )
    setPosition({ left, bottom })
  }, [])

  useLayoutEffect(() => {
    if (!open) return
    updatePosition()
    panelRef.current?.focus({ preventScroll: true })
  }, [open, updatePosition])

  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null
      if (
        !target ||
        panelRef.current?.contains(target) ||
        triggerRef.current?.contains(target)
      ) {
        return
      }
      closePopover(false)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      // Yield to any open modal dialog or Command Palette layered above this popover.
      if (
        event.defaultPrevented ||
        document.querySelector('[role="dialog"][data-state="open"]')
      ) {
        return
      }
      event.preventDefault()
      event.stopPropagation()
      closePopover(true)
    }
    const onResize = () => updatePosition()
    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('keydown', onKeyDown)
    window.addEventListener('resize', onResize)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('resize', onResize)
    }
  }, [open, closePopover, updatePosition])

  const activePreset: ThemePresetId =
    appearance.themePreset ?? DEFAULT_THEME_PRESET
  const isHighContrast = resolvedMode === 'high-contrast'
  const presetLabel =
    THEME_PRESET_LIST.find((item) => item.id === activePreset)?.label ?? 'Mono'
  const modeLabel = isHighContrast
    ? 'High contrast'
    : resolvedMode === 'dark'
      ? 'Dark'
      : 'Light'
  const summaryLabel = isHighContrast
    ? 'High contrast'
    : hasCustomAccent
      ? `Custom ${activeAccent.toUpperCase()} · ${modeLabel}`
      : `${presetLabel} · ${modeLabel}`

  const selectPreset = (presetId: ThemePresetId) => {
    cancelAndClear()
    commitUpdate({
      ...(isHighContrast ? { theme: 'light' } : {}),
      themePreset: presetId,
      themeAccent: '',
    })
  }

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={styles.trigger}
        aria-label="Appearance"
        aria-haspopup="dialog"
        aria-expanded={open}
        title="Appearance & theme"
        onClick={() => {
          if (open) closePopover(false)
          else setOpen(true)
        }}
      >
        <span className={styles.orb} aria-hidden="true" />
      </button>
      {typeof document !== 'undefined'
        ? createPortal(
            <AnimatePresence>
              {open ? (
                <motion.div
                  ref={panelRef}
                  role="dialog"
                  aria-label="Appearance switcher"
                  data-update-blocked="false"
                  tabIndex={-1}
                  className={styles.panel}
                  style={{ left: position.left, bottom: position.bottom }}
                  initial={
                    reduced ? { opacity: 0 } : { opacity: 0, y: 6, scale: 0.97 }
                  }
                  animate={{
                    opacity: 1,
                    y: 0,
                    scale: 1,
                    pointerEvents: 'auto',
                  }}
                  exit={
                    reduced
                      ? {
                          opacity: 0,
                          pointerEvents: 'none',
                          transition: velaMotion.instant,
                        }
                      : {
                          opacity: 0,
                          y: 4,
                          scale: 0.98,
                          pointerEvents: 'none',
                          transition: {
                            duration: velaMotion.duration.micro,
                            ease: [...velaMotion.ease.standard],
                          },
                        }
                  }
                  transition={
                    reduced
                      ? velaMotion.instant
                      : { duration: 0.16, ease: [...velaMotion.ease.out] }
                  }
                >
                  <div className={styles.head}>
                    <span>Appearance</span>
                    <span className={styles.summary}>{summaryLabel}</span>
                  </div>

                  <MacSegmented
                    label="Theme mode"
                    value={appearance.theme}
                    options={MODE_OPTIONS}
                    fullWidth
                    onChange={(theme) => updateWithPending({ theme })}
                  />

                  <fieldset
                    className={styles.presetRow}
                    aria-label="Theme presets"
                  >
                    {THEME_PRESET_LIST.map((preset) => {
                      const selected =
                        resolvedMode !== 'high-contrast' &&
                        !hasCustomAccent &&
                        activePreset === preset.id
                      return (
                        <button
                          key={preset.id}
                          type="button"
                          className={styles.presetBtn}
                          aria-pressed={selected}
                          data-accent-cancel="true"
                          title={`${preset.label} — ${preset.description}`}
                          onClick={() => selectPreset(preset.id)}
                        >
                          <span
                            className={styles.swatch}
                            style={{ background: preset.swatch }}
                            aria-hidden="true"
                          />
                          <span className={styles.presetName}>
                            {preset.label}
                          </span>
                        </button>
                      )
                    })}
                  </fieldset>

                  <div className={styles.divider} aria-hidden="true" />

                  <div className={styles.customBlock}>
                    <div className={styles.customHead}>
                      <span>Custom color</span>
                      <fieldset
                        className={styles.accentPicks}
                        aria-label="Quick accent colors"
                      >
                        {CURATED_ACCENT_SWATCHES.map((swatch) => (
                          <button
                            key={swatch.hex}
                            type="button"
                            className={styles.accentDot}
                            style={{ backgroundColor: swatch.hex }}
                            data-accent-cancel="true"
                            aria-label={`Use ${swatch.label} accent`}
                            aria-pressed={
                              !isHighContrast && activeAccent === swatch.hex
                            }
                            title={`${swatch.label} (${swatch.hex.toUpperCase()})`}
                            onClick={() => previewAccent(swatch.hex, true)}
                          />
                        ))}
                      </fieldset>
                    </div>

                    <div className={styles.customRow}>
                      <label
                        className={styles.colorWell}
                        title="Pick custom theme color"
                      >
                        <input
                          type="color"
                          className={styles.colorInput}
                          aria-label="Pick custom theme color"
                          value={pickerHex}
                          onChange={(event) =>
                            previewAccent(event.target.value, false)
                          }
                          onBlur={(event) => flush(event.relatedTarget)}
                        />
                      </label>
                      <input
                        type="text"
                        className={styles.hexInput}
                        aria-label="Custom theme hex color"
                        placeholder="#HEX"
                        maxLength={7}
                        spellCheck={false}
                        value={draftHex}
                        onChange={(event) =>
                          handleHexChange(event.target.value)
                        }
                        onBlur={(event) => handleHexBlur(event.relatedTarget)}
                        onKeyDown={(event) => {
                          if (event.key === 'Enter') {
                            event.preventDefault()
                            handleHexBlur()
                          }
                        }}
                      />
                      <button
                        type="button"
                        className={styles.resetBtn}
                        data-accent-cancel="true"
                        disabled={!hasCustomAccent}
                        onClick={resetAccent}
                      >
                        Reset
                      </button>
                    </div>

                    <div
                      className={cn(
                        styles.tintRow,
                        (!hasCustomAccent || isHighContrast) && 'opacity-55',
                      )}
                    >
                      <Switch
                        className={styles.tintSwitch}
                        label="Tinted surfaces"
                        disabled={!hasCustomAccent || isHighContrast}
                        checked={appearance.themeSurfaceTint !== false}
                        onCheckedChange={(checked) =>
                          updateWithPending({ themeSurfaceTint: checked })
                        }
                      />
                    </div>
                    {error ? (
                      <p className={styles.error} role="alert">
                        {error}
                      </p>
                    ) : null}
                  </div>
                  {chatTextSize && onUpdateChatTextSize ? (
                    <>
                      <div className={styles.divider} aria-hidden="true" />
                      <div className={styles.sizeBlock}>
                        <div className={styles.customHead}>
                          <span>Text size</span>
                          <span className={styles.sizeValue}>
                            {CHAT_SIZE_PX[chatTextSize]}px
                          </span>
                        </div>
                        <MacSegmented
                          label="Text size"
                          value={chatTextSize}
                          options={CHAT_SIZE_OPTIONS}
                          fullWidth
                          onChange={(next) => {
                            setError('')
                            void Promise.resolve(
                              onUpdateChatTextSize(next),
                            ).catch((cause) => {
                              setError(errorMessage(cause))
                            })
                          }}
                        />
                      </div>
                    </>
                  ) : null}
                </motion.div>
              ) : null}
            </AnimatePresence>,
            document.body,
          )
        : null}
    </>
  )
}
