import { Monitor, Moon, Palette, RefreshCw, Search, Sun } from 'lucide-react'
import {
  AnimatePresence,
  LayoutGroup,
  motion,
  useReducedMotion,
} from 'motion/react'
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { createPortal } from 'react-dom'
import type { ThemeAppearance } from '../../shared/bridge.ts'
import type { LocalePreference } from '../../shared/i18n/index.ts'
import { savePreferences } from '../desktop-store.ts'
import { errorMessage } from '../errors.ts'
import { useI18n } from '../i18n.tsx'
import { cn } from '../ui/cn.ts'
import {
  buildLanguageOptions,
  LanguageReel,
  resolveBrowserSystemLocale,
} from '../ui/language-reel.tsx'
import { velaMotion } from '../ui/motion.ts'
import { NavPill } from '../ui/nav-pill.tsx'
import { hasUnmanagedOpenDialog, useOverlayLayer } from '../ui/overlay-stack.ts'
import {
  ScenicBackdrop,
  useScenicBackdropState,
} from '../ui/scenic-backdrop.tsx'
import { TurningText } from '../ui/turning-text.tsx'
import { styles } from './theme-popover-styles.ts'

const POPOVER_WIDTH = 264
const EDGE_MARGIN = 12

type QuickThemeMode = 'system' | 'light' | 'dark'

/** Compact sidebar footer quick menu: actions, 3-mode theme bar, and morphing language reel. */
export function ThemePopover({
  appearance,
  localePreference,
  collapsed = false,
  settingsShortcut,
  paletteShortcut,
  onUpdate,
  onUpdateLocale,
  onOpenSettings,
  onOpenPalette,
  onCheckUpdates,
}: {
  appearance: ThemeAppearance
  localePreference?: LocalePreference
  collapsed?: boolean
  settingsShortcut?: string
  paletteShortcut?: string
  onUpdate: (patch: Partial<ThemeAppearance>) => unknown
  onUpdateLocale?: (locale: LocalePreference) => unknown
  onOpenSettings?: () => void
  onOpenPalette?: () => void
  onCheckUpdates?: () => unknown
}) {
  const { preference: storeLocalePreference, t } = useI18n()
  const reduced = useReducedMotion() ?? false
  const modeGroupId = useId()
  const [open, setOpen] = useState(false)
  const [error, setError] = useState('')
  const scenic = useScenicBackdropState()
  const [position, setPosition] = useState<{ left: number; bottom: number }>({
    left: 14,
    bottom: 52,
  })
  const triggerRef = useRef<HTMLButtonElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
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
      scenic.reset()
      setOpen(false)
      if (restoreFocus && !collapsed) triggerRef.current?.focus()
    },
    [collapsed, scenic.reset],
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

  const quickModeOptions: readonly {
    value: QuickThemeMode
    label: string
    icon: typeof Monitor
  }[] = [
    { value: 'system', label: t('nav.theme.modeAuto'), icon: Monitor },
    { value: 'light', label: t('nav.theme.modeLight'), icon: Sun },
    { value: 'dark', label: t('nav.theme.modeDark'), icon: Moon },
  ]
  const hasActions = Boolean(onOpenSettings || onOpenPalette || onCheckUpdates)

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
                    triggeredLocale={scenic.triggeredLocale}
                    triggerKey={scenic.triggerKey}
                  />

                  <div className={styles.content}>
                    {hasActions ? (
                      <div className={styles.actions}>
                        {onOpenSettings ? (
                          <button
                            type="button"
                            className={styles.actionRow}
                            onClick={() => {
                              closePopover(false)
                              onOpenSettings()
                            }}
                          >
                            <span className={styles.actionMain}>
                              <Palette
                                size={14}
                                className={styles.actionIcon}
                                aria-hidden="true"
                              />
                              <span className={styles.actionLabel}>
                                <TurningText
                                  text={t('nav.theme.appearanceSettings')}
                                  delayMs={20}
                                />
                              </span>
                            </span>
                            {settingsShortcut ? (
                              <span
                                className={styles.actionShortcut}
                                aria-hidden="true"
                              >
                                {settingsShortcut}
                              </span>
                            ) : null}
                          </button>
                        ) : null}

                        {onOpenPalette ? (
                          <button
                            type="button"
                            className={styles.actionRow}
                            onClick={() => {
                              closePopover(false)
                              onOpenPalette()
                            }}
                          >
                            <span className={styles.actionMain}>
                              <Search
                                size={14}
                                className={styles.actionIcon}
                                aria-hidden="true"
                              />
                              <span className={styles.actionLabel}>
                                <TurningText
                                  text={t('nav.theme.commandPalette')}
                                  delayMs={45}
                                />
                              </span>
                            </span>
                            {paletteShortcut ? (
                              <span
                                className={styles.actionShortcut}
                                aria-hidden="true"
                              >
                                {paletteShortcut}
                              </span>
                            ) : null}
                          </button>
                        ) : null}

                        {onCheckUpdates ? (
                          <button
                            type="button"
                            className={styles.actionRow}
                            onClick={() => {
                              closePopover(false)
                              void Promise.resolve()
                                .then(() => onCheckUpdates())
                                .catch(() => {})
                            }}
                          >
                            <span className={styles.actionMain}>
                              <RefreshCw
                                size={14}
                                className={styles.actionIcon}
                                aria-hidden="true"
                              />
                              <span className={styles.actionLabel}>
                                <TurningText
                                  text={t('nav.theme.checkUpdates')}
                                  delayMs={70}
                                />
                              </span>
                            </span>
                          </button>
                        ) : null}
                      </div>
                    ) : null}

                    {error ? (
                      <p className={styles.error} role="alert">
                        {error}
                      </p>
                    ) : null}

                    {hasActions ? (
                      <div className={styles.divider} aria-hidden="true" />
                    ) : null}

                    <div className={styles.toolbar}>
                      <LayoutGroup id={modeGroupId}>
                        <div
                          role="radiogroup"
                          aria-label={t('nav.theme.modeLabel')}
                          className={styles.modeTrack}
                        >
                          {quickModeOptions.map((option) => {
                            const active = appearance.theme === option.value
                            const Icon = option.icon
                            return (
                              <label
                                key={option.value}
                                title={option.label}
                                className={cn(
                                  styles.modeBtn,
                                  active
                                    ? styles.modeBtnActive
                                    : styles.modeBtnIdle,
                                )}
                              >
                                {active ? (
                                  <NavPill
                                    layoutId="quick-theme-pill"
                                    dependency={appearance.theme}
                                    className={styles.modePill}
                                  />
                                ) : null}
                                <input
                                  type="radio"
                                  name={modeGroupId}
                                  value={option.value}
                                  checked={active}
                                  aria-label={option.label}
                                  className={styles.modeInput}
                                  onChange={() =>
                                    commitUpdate({ theme: option.value })
                                  }
                                />
                                <Icon
                                  size={14}
                                  strokeWidth={1.9}
                                  className={styles.modeIcon}
                                  aria-hidden="true"
                                />
                              </label>
                            )
                          })}
                        </div>
                      </LayoutGroup>

                      <LanguageReel
                        label={t('settings.general.language.group')}
                        value={activeLocalePreference}
                        options={languageOptions}
                        systemResolvedLocale={systemResolvedLocale}
                        expandDirection="up"
                        size="compact"
                        onChange={handleLocaleChange}
                      />
                    </div>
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
