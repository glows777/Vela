import { ArrowRight } from 'lucide-react'
import { AnimatePresence, motion, useReducedMotion } from 'motion/react'
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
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
import type { LocalePreference } from '../../shared/i18n/index.ts'
import { normalizeThemeAccent } from '../../shared/theme-engine.ts'
import {
  DEFAULT_THEME_PRESET,
  THEME_PRESET_LIST,
} from '../../shared/theme-palettes.ts'
import { errorMessage } from '../errors.ts'
import { useI18n } from '../i18n.tsx'
import { savePreferences } from '../store.ts'
import { useResolvedThemeMode } from '../theme.ts'
import {
  buildLanguageOptions,
  LanguageReel,
  resolveBrowserSystemLocale,
} from '../ui/language-reel.tsx'
import { MacSegmented } from '../ui/mac-segmented.tsx'
import { velaMotion } from '../ui/motion.ts'
import { hasUnmanagedOpenDialog, useOverlayLayer } from '../ui/overlay-stack.ts'
import {
  ScenicBackdrop,
  useScenicBackdropState,
} from '../ui/scenic-backdrop.tsx'
import { TurningText } from '../ui/turning-text.tsx'
import { styles } from './theme-popover-styles.ts'

const PRESET_DESC_KEYS = {
  mono: 'nav.theme.presetDesc.mono',
  vela: 'nav.theme.presetDesc.vela',
  linen: 'nav.theme.presetDesc.linen',
  pacific: 'nav.theme.presetDesc.pacific',
  dusk: 'nav.theme.presetDesc.dusk',
} as const

const CHAT_SIZE_PX: Record<ChatTextSize, number> = {
  small: 12,
  default: 14,
  large: 16,
  xl: 18,
}

const POPOVER_WIDTH = 264
const EDGE_MARGIN = 12

/** Compact one-click appearance and language switcher anchored to the sidebar footer next to Settings. */
export function ThemePopover({
  appearance,
  chatTextSize,
  localePreference,
  collapsed = false,
  onUpdate,
  onUpdateChatTextSize,
  onUpdateLocale,
  onOpenSettings,
}: {
  appearance: ThemeAppearance
  chatTextSize?: ChatTextSize
  localePreference?: LocalePreference
  collapsed?: boolean
  onUpdate: (patch: Partial<ThemeAppearance>) => unknown
  onUpdateChatTextSize?: (chatTextSize: ChatTextSize) => unknown
  onUpdateLocale?: (locale: LocalePreference) => unknown
  onOpenSettings?: () => void
}) {
  const { preference: storeLocalePreference, t } = useI18n()
  const reduced = useReducedMotion() ?? false
  const [open, setOpen] = useState(false)
  const [error, setError] = useState('')
  const scenic = useScenicBackdropState()
  const [position, setPosition] = useState<{ left: number; bottom: number }>({
    left: 14,
    bottom: 52,
  })
  const triggerRef = useRef<HTMLButtonElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const resolvedMode = useResolvedThemeMode(appearance.theme)
  const activeLocalePreference = localePreference ?? storeLocalePreference
  const systemResolvedLocale = resolveBrowserSystemLocale()
  const languageOptions = useMemo(() => buildLanguageOptions(t), [t])

  const commitUpdate = useCallback(
    (patch: Partial<ThemeAppearance>) => {
      setError('')
      void Promise.resolve(onUpdate(patch)).catch((cause) => {
        setError(errorMessage(cause))
      })
    },
    [onUpdate],
  )

  const handleLocaleChange = useCallback(
    (nextLocale: LocalePreference) => {
      setError('')
      scenic.triggerForPreference(nextLocale)
      const persist = onUpdateLocale
        ? onUpdateLocale(nextLocale)
        : savePreferences({ locale: nextLocale })
      void Promise.resolve(persist).catch((cause) => {
        setError(errorMessage(cause))
      })
    },
    [onUpdateLocale, scenic.triggerForPreference],
  )

  const closePopover = useCallback(
    (restoreFocus = false) => {
      setError('')
      scenic.clearPreview()
      setOpen(false)
      if (restoreFocus && !collapsed) triggerRef.current?.focus()
    },
    [collapsed, scenic.clearPreview],
  )

  useEffect(() => {
    if (collapsed && open) closePopover(false)
  }, [collapsed, open, closePopover])

  const updatePosition = useCallback(() => {
    const trigger = triggerRef.current
    if (!trigger) return
    const rect = trigger.getBoundingClientRect()
    const asideRect = trigger
      .closest('aside[data-vela-sidebar="true"], aside[aria-label="Sidebar"]')
      ?.getBoundingClientRect()
    const anchorLeft = asideRect ? asideRect.left + 8 : rect.left - 180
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

  useOverlayLayer({
    id: 'theme-popover',
    kind: 'popover',
    active: open,
    blocksAppShortcuts: false,
    canDismiss: () => !hasUnmanagedOpenDialog(),
    onDismiss: () => closePopover(true),
  })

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
    const onResize = () => updatePosition()
    document.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('resize', onResize)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('resize', onResize)
    }
  }, [open, closePopover, updatePosition])

  const activePreset: ThemePresetId =
    appearance.themePreset ?? DEFAULT_THEME_PRESET
  const activeAccent = normalizeThemeAccent(appearance.themeAccent) ?? ''
  const hasCustomAccent = Boolean(activeAccent)
  const isHighContrast = resolvedMode === 'high-contrast'
  const modeOptions: readonly { value: ThemePreference; label: string }[] = [
    { value: 'system', label: t('nav.theme.modeAuto') },
    { value: 'light', label: t('nav.theme.modeLight') },
    { value: 'dark', label: t('nav.theme.modeDark') },
    { value: 'high-contrast', label: t('nav.theme.modeHighContrastShort') },
  ]
  const chatSizeOptions: readonly {
    value: ChatTextSize
    label: string
    title: string
  }[] = [
    { value: 'small', label: 'S', title: t('nav.theme.textSizeSmall') },
    { value: 'default', label: 'M', title: t('nav.theme.textSizeDefault') },
    { value: 'large', label: 'L', title: t('nav.theme.textSizeLarge') },
    { value: 'xl', label: 'XL', title: t('nav.theme.textSizeXl') },
  ]
  const presetLabel =
    THEME_PRESET_LIST.find((item) => item.id === activePreset)?.label ?? 'Mono'
  const modeLabel = isHighContrast
    ? t('nav.theme.modeHighContrast')
    : resolvedMode === 'dark'
      ? t('nav.theme.modeDark')
      : t('nav.theme.modeLight')
  const summaryLabel = isHighContrast
    ? t('nav.theme.modeHighContrast')
    : hasCustomAccent
      ? t('nav.theme.summaryCustom', {
          hex: activeAccent.toUpperCase(),
          mode: modeLabel,
        })
      : `${presetLabel} · ${modeLabel}`

  const selectPreset = (presetId: ThemePresetId) => {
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
        aria-label={t('nav.theme.appearance')}
        aria-haspopup="dialog"
        aria-expanded={open}
        title={t('nav.theme.triggerTitle')}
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
                  aria-label={t('nav.theme.switcherAria')}
                  data-overlay-layer="popover"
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
                  <ScenicBackdrop
                    previewLocale={scenic.previewLocale}
                    triggeredLocale={scenic.triggeredLocale}
                    triggerKey={scenic.triggerKey}
                    variant="popover"
                  />

                  <div className={styles.content}>
                    <div className={styles.head}>
                      <TurningText
                        text={t('nav.theme.appearance')}
                        delayMs={20}
                      />
                      <span className={styles.summary}>
                        <TurningText text={summaryLabel} delayMs={45} />
                      </span>
                    </div>

                    <MacSegmented
                      label={t('nav.theme.modeLabel')}
                      value={appearance.theme}
                      options={modeOptions}
                      fullWidth
                      animateLocale
                      onChange={(theme) => commitUpdate({ theme })}
                    />

                    <fieldset
                      className={styles.presetRow}
                      aria-label={t('nav.theme.presetsAria')}
                    >
                      {THEME_PRESET_LIST.map((preset) => {
                        const selected =
                          resolvedMode !== 'high-contrast' &&
                          !hasCustomAccent &&
                          activePreset === preset.id
                        const descKey = PRESET_DESC_KEYS[preset.id]
                        const desc = descKey ? t(descKey) : preset.description
                        return (
                          <button
                            key={preset.id}
                            type="button"
                            className={styles.presetBtn}
                            aria-pressed={selected}
                            title={`${preset.label} — ${desc}`}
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

                    {error ? (
                      <p className={styles.error} role="alert">
                        {error}
                      </p>
                    ) : null}

                    {chatTextSize && onUpdateChatTextSize ? (
                      <>
                        <div className={styles.divider} aria-hidden="true" />
                        <div className={styles.sizeBlock}>
                          <div className={styles.sizeHead}>
                            <TurningText
                              text={t('nav.theme.textSize')}
                              delayMs={55}
                            />
                            <span className={styles.sizeValue}>
                              {CHAT_SIZE_PX[chatTextSize]}px
                            </span>
                          </div>
                          <MacSegmented
                            label={t('nav.theme.textSize')}
                            value={chatTextSize}
                            options={chatSizeOptions}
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

                    <div className={styles.divider} aria-hidden="true" />
                    <div className={styles.languageRow}>
                      <span className={styles.languageLabel}>
                        <TurningText
                          text={t('settings.general.language.group')}
                          delayMs={70}
                        />
                      </span>
                      <LanguageReel
                        label={t('settings.general.language.group')}
                        value={activeLocalePreference}
                        options={languageOptions}
                        systemResolvedLocale={systemResolvedLocale}
                        expandDirection="up"
                        size="compact"
                        onPreviewLocale={scenic.setPreviewLocale}
                        onChange={handleLocaleChange}
                      />
                    </div>

                    {onOpenSettings ? (
                      <>
                        <div className={styles.divider} aria-hidden="true" />
                        <button
                          type="button"
                          className={styles.settingsLink}
                          onClick={() => {
                            closePopover(false)
                            onOpenSettings()
                          }}
                        >
                          <TurningText
                            text={t('nav.theme.customColorLink')}
                            delayMs={90}
                          />
                          <ArrowRight size={12} aria-hidden="true" />
                        </button>
                      </>
                    ) : null}
                  </div>
                </motion.div>
              ) : null}
            </AnimatePresence>,
            document.body,
          )
        : null}
    </>
  )
}
