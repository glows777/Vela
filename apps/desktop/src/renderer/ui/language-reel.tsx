import { Check } from 'lucide-react'
import {
  type KeyboardEvent as ReactKeyboardEvent,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react'
import {
  LOCALE_COVERAGE,
  LOCALE_SPEC_LIST,
  type LocaleCoverageSnapshot,
  type LocalePreference,
  resolveSystemLocale,
  type SupportedLocale,
  type TranslateFn,
} from '../../shared/i18n/index.ts'
import { useI18n } from '../i18n.tsx'
import { cn } from './cn.ts'
import { LanguageGlobe } from './language-globe.tsx'
import { useOverlayLayer } from './overlay-stack.ts'
import type { SelectOption } from './select.tsx'
import { TurningText } from './turning-text.tsx'

const ROW_HEIGHT = 32
const LIST_PAD = 4
const MAX_VISIBLE_ROWS = 6

/** Resolves the browser's current system language list to a supported Vela Desktop locale. */
export function resolveBrowserSystemLocale(): SupportedLocale {
  if (typeof navigator === 'undefined') return 'en'
  const langs =
    Array.isArray(navigator.languages) && navigator.languages.length > 0
      ? navigator.languages
      : navigator.language
        ? [navigator.language]
        : []
  return resolveSystemLocale(langs)
}

/**
 * Builds the quiet-mode language options (`System` + clean autonyms for 100% locales,
 * and `· XX%` suffix only for in-progress locales below 100%).
 */
export function buildLanguageOptions(
  t: TranslateFn,
  coverage: Readonly<
    Record<SupportedLocale, LocaleCoverageSnapshot>
  > = LOCALE_COVERAGE,
): SelectOption<LocalePreference>[] {
  return [
    { value: 'system', label: t('settings.general.language.system') },
    ...LOCALE_SPEC_LIST.map((spec) => {
      const percent = coverage[spec.id].percent
      return {
        value: spec.id,
        label:
          percent < 100
            ? t('settings.general.language.inProgress', {
                autonym: spec.autonym,
                percent,
              })
            : spec.autonym,
      }
    }),
  ]
}

function estimateLabelWidth(text: string): number {
  let width = 0
  for (const ch of Array.from(text)) {
    width += (ch.codePointAt(0) ?? 0) > 0x2e7f ? 13.5 : 7.8
  }
  return Math.ceil(width)
}

export interface LanguageReelProps {
  id?: string
  label: string
  value: LocalePreference
  options: readonly SelectOption<LocalePreference>[]
  /** Resolved locale when `value === 'system'`, used for hover/select scenic previews. */
  systemResolvedLocale?: SupportedLocale
  onChange: (value: LocalePreference) => void
  onPreviewLocale?: (locale: SupportedLocale | null) => void
  disabled?: boolean
  /** Direction the expanded listbox grows from the collapsed pill. */
  expandDirection?: 'up' | 'down'
  /** Visual width profile: `'compact'` for `ThemePopover`, `'settings'` for Settings › General. */
  size?: 'compact' | 'settings'
  className?: string
}

/**
 * Morphing in-place Language Reel picker: collapsed pill (current label + 3D meridian globe)
 * smoothly expands into a floating listbox with a spring-sliding selection highlight,
 * animated checkmark, keyboard navigation, and `useOverlayLayer` Escape stacking.
 */
export function LanguageReel({
  id,
  label,
  value,
  options,
  systemResolvedLocale,
  onChange,
  onPreviewLocale,
  disabled = false,
  expandDirection = 'up',
  size = 'compact',
  className,
}: LanguageReelProps) {
  const { locale: activeLocale } = useI18n()
  const listId = useId()
  const rootRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const viewportRef = useRef<HTMLDivElement>(null)
  const prevLocaleRef = useRef<SupportedLocale>(activeLocale)
  const pendingSpinLocaleRef = useRef<SupportedLocale | null>(null)
  const [open, setOpen] = useState(false)
  const [spinKey, setSpinKey] = useState(0)
  const [scrollMask, setScrollMask] = useState({ top: false, bottom: false })

  const selectedIdx = Math.max(
    0,
    options.findIndex((item) => item.value === value),
  )
  const [activeIdx, setActiveIdx] = useState(selectedIdx)

  const resolveOptionLocale = useCallback(
    (pref: LocalePreference): SupportedLocale =>
      pref === 'system' ? (systemResolvedLocale ?? activeLocale) : pref,
    [systemResolvedLocale, activeLocale],
  )

  useEffect(() => {
    if (!open) setActiveIdx(selectedIdx)
  }, [open, selectedIdx])

  useEffect(() => {
    if (prevLocaleRef.current === activeLocale) return
    prevLocaleRef.current = activeLocale
    if (pendingSpinLocaleRef.current === activeLocale) {
      pendingSpinLocaleRef.current = null
      return
    }
    pendingSpinLocaleRef.current = null
    setSpinKey((count) => count + 1)
  }, [activeLocale])

  const closeReel = useCallback(
    (restoreFocus = false) => {
      setOpen(false)
      onPreviewLocale?.(null)
      if (restoreFocus) triggerRef.current?.focus({ preventScroll: true })
    },
    [onPreviewLocale],
  )

  useOverlayLayer({
    id: `language-reel-${listId}`,
    kind: 'popover',
    active: open,
    blocksAppShortcuts: false,
    onDismiss: () => closeReel(true),
  })

  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null
      if (!target || rootRef.current?.contains(target)) return
      closeReel(false)
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
    }
  }, [open, closeReel])

  const updateScrollMasks = useCallback(() => {
    const el = viewportRef.current
    if (!el) return
    const maxScroll = el.scrollHeight - el.clientHeight
    if (maxScroll <= 1) {
      setScrollMask((prev) =>
        prev.top || prev.bottom ? { top: false, bottom: false } : prev,
      )
      return
    }
    const top = el.scrollTop > 2
    const bottom = el.scrollTop < maxScroll - 2
    setScrollMask((prev) =>
      prev.top === top && prev.bottom === bottom ? prev : { top, bottom },
    )
  }, [])

  useEffect(() => {
    if (!open) {
      setScrollMask({ top: false, bottom: false })
      return
    }
    updateScrollMasks()
  }, [open, updateScrollMasks])

  const { collapsedWidth, expandedWidth, contentHeight, maxOpenHeight } =
    useMemo(() => {
      const currentLabel = options[selectedIdx]?.label ?? ''
      const maxOptionWidth = options.reduce(
        (max, opt) => Math.max(max, estimateLabelWidth(opt.label)),
        0,
      )
      const collapsedW =
        size === 'settings'
          ? Math.max(142, Math.min(204, estimateLabelWidth(currentLabel) + 60))
          : Math.max(104, Math.min(156, estimateLabelWidth(currentLabel) + 58))
      const expandedW =
        size === 'settings'
          ? Math.max(204, Math.min(248, maxOptionWidth + 64))
          : Math.max(168, Math.min(220, maxOptionWidth + 62))
      const totalH = Math.max(1, options.length) * ROW_HEIGHT + LIST_PAD * 2
      const viewportCap =
        typeof window !== 'undefined' && window.innerHeight > 120
          ? window.innerHeight - 48
          : MAX_VISIBLE_ROWS * ROW_HEIGHT + LIST_PAD * 2
      const maxH = Math.min(
        MAX_VISIBLE_ROWS * ROW_HEIGHT + LIST_PAD * 2,
        viewportCap,
      )
      return {
        collapsedWidth: collapsedW,
        expandedWidth: expandedW,
        contentHeight: totalH,
        maxOpenHeight: maxH,
      }
    }, [options, selectedIdx, size])

  const scrollable = contentHeight > maxOpenHeight
  const openHeight = scrollable ? maxOpenHeight : contentHeight
  const optionId = (index: number) => `${listId}-opt-${index}`

  const highlightIndex = (nextIndex: number) => {
    const clamped = Math.max(0, Math.min(options.length - 1, nextIndex))
    setActiveIdx(clamped)
    const option = options[clamped]
    if (option) onPreviewLocale?.(resolveOptionLocale(option.value))
    document
      .getElementById(optionId(clamped))
      ?.scrollIntoView?.({ block: 'nearest' })
  }

  const openReel = (initialIndex = selectedIdx) => {
    if (disabled || options.length === 0) return
    const clamped = Math.max(0, Math.min(options.length - 1, initialIndex))
    setActiveIdx(clamped)
    setOpen(true)
    triggerRef.current?.focus({ preventScroll: true })
  }

  const selectIndex = (index: number) => {
    const option = options[index]
    if (!option) return
    const targetLocale = resolveOptionLocale(option.value)
    pendingSpinLocaleRef.current =
      targetLocale !== activeLocale ? targetLocale : null
    setSpinKey((count) => count + 1)
    closeReel(true)
    onChange(option.value)
  }

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    const { key } = event
    if (disabled || options.length === 0) return

    if (key === 'Tab') {
      if (open) closeReel(false)
      return
    }
    if (key === 'Escape' && open) {
      event.preventDefault()
      event.stopPropagation()
      closeReel(true)
      return
    }
    if (key === 'Enter' || key === ' ') {
      event.preventDefault()
      if (!open) openReel(selectedIdx)
      else selectIndex(activeIdx)
      return
    }
    if (
      key === 'ArrowDown' ||
      key === 'ArrowUp' ||
      key === 'Home' ||
      key === 'End'
    ) {
      event.preventDefault()
      if (!open) {
        const next =
          key === 'Home' ? 0 : key === 'End' ? options.length - 1 : selectedIdx
        openReel(next)
        const opt = options[next]
        if (opt) onPreviewLocale?.(resolveOptionLocale(opt.value))
        return
      }
      if (key === 'Home') highlightIndex(0)
      else if (key === 'End') highlightIndex(options.length - 1)
      else highlightIndex(activeIdx + (key === 'ArrowDown' ? 1 : -1))
    }
  }

  const selectedOption = options[selectedIdx]
  const anchorWidth = size === 'settings' ? 204 : collapsedWidth

  return (
    <div
      ref={rootRef}
      className={cn('vela-lang-reel-anchor', className)}
      style={{ width: anchorWidth }}
      onPointerLeave={() => {
        if (open) onPreviewLocale?.(null)
      }}
    >
      <div
        className="vela-lang-reel"
        data-language-reel="true"
        data-open={open ? 'true' : 'false'}
        data-expand={expandDirection}
        data-scrollable={scrollable ? 'true' : 'false'}
        data-disabled={disabled ? 'true' : undefined}
        style={{
          width: open ? expandedWidth : collapsedWidth,
          height: open ? openHeight : ROW_HEIGHT,
        }}
      >
        <button
          ref={triggerRef}
          id={id}
          type="button"
          role="combobox"
          className="vela-lang-reel-trigger"
          aria-label={label}
          aria-expanded={open}
          aria-haspopup="listbox"
          aria-controls={listId}
          aria-activedescendant={
            open && options[activeIdx] ? optionId(activeIdx) : undefined
          }
          disabled={disabled || options.length === 0}
          onClick={() => {
            if (!open) openReel(selectedIdx)
          }}
          onKeyDown={handleKeyDown}
        >
          <span className="sr-only">{selectedOption?.label ?? ''}</span>
        </button>

        <div
          ref={viewportRef}
          className="vela-lang-reel-viewport"
          data-mask-top={scrollMask.top ? 'true' : undefined}
          data-mask-bottom={scrollMask.bottom ? 'true' : undefined}
          onScroll={scrollable ? updateScrollMasks : undefined}
        >
          <div
            id={listId}
            role="listbox"
            aria-label={label}
            aria-hidden={!open}
            inert={!open ? true : undefined}
            className="vela-lang-reel-names"
            style={{
              transform: open
                ? 'translateY(0px)'
                : `translateY(${-(selectedIdx * ROW_HEIGHT + LIST_PAD)}px)`,
            }}
          >
            <div
              className="vela-lang-reel-over"
              data-visible={open ? 'true' : 'false'}
              style={{ transform: `translateY(${activeIdx * ROW_HEIGHT}px)` }}
              aria-hidden="true"
            />
            {options.map((opt, idx) => {
              const isSelected = idx === selectedIdx
              const isActive = open && idx === activeIdx
              return (
                <button
                  key={opt.value}
                  id={optionId(idx)}
                  type="button"
                  role="option"
                  tabIndex={-1}
                  aria-selected={isSelected}
                  data-value={opt.value}
                  data-selected={isSelected ? 'true' : 'false'}
                  data-active={isActive ? 'true' : 'false'}
                  className="vela-lang-reel-item"
                  onPointerDown={(event) => event.preventDefault()}
                  onPointerEnter={() => {
                    if (!open) return
                    setActiveIdx(idx)
                    onPreviewLocale?.(resolveOptionLocale(opt.value))
                  }}
                  onClick={(event) => {
                    event.stopPropagation()
                    if (!open) {
                      openReel(selectedIdx)
                      return
                    }
                    selectIndex(idx)
                  }}
                >
                  <span className="vela-lang-reel-item-label">
                    <TurningText text={opt.label} delayMs={idx * 25} />
                  </span>
                  <Check
                    size={14}
                    strokeWidth={2.2}
                    className="vela-lang-reel-check"
                    aria-hidden="true"
                  />
                </button>
              )
            })}
          </div>
        </div>

        <LanguageGlobe
          spinKey={spinKey}
          size={14}
          className="vela-lang-reel-globe"
        />
      </div>
    </div>
  )
}
