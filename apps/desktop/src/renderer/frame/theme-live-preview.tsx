/**
 * Compact centered dim-free live theme preview picker (`Cmd+Opt+A` / `Ctrl+Alt+A`).
 * Renders over a completely transparent backdrop (zero background dimming) so the
 * user judges the live app directly behind it: arrow keys or pointer movement
 * preview instantaneously, Enter/click commits, and Escape/outside-click reverts.
 */

import { Check, Search } from 'lucide-react'
import {
  type KeyboardEvent as ReactKeyboardEvent,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react'
import { createPortal } from 'react-dom'
import type { ThemeAppearance } from '../../shared/bridge.ts'
import type { TranslateFn } from '../../shared/i18n/index.ts'
import {
  DEFAULT_THEME_PRESET,
  THEME_PRESET_LIST,
  type ThemeColorMode,
  type ThemePresetId,
} from '../../shared/theme-palettes.ts'
import { useI18n } from '../i18n.tsx'
import {
  applyAppearance,
  previewThemeAppearance,
  resolveRenderedThemeMode,
} from '../theme.ts'
import { useOverlayLayer } from '../ui/overlay-stack.ts'

export type ThemeLivePreviewItem = {
  id: string
  label: string
  description: string
  swatches: readonly [string, string, string, string]
  appearance: ThemeAppearance
  keywords: string
}

type ThemePreviewDescKey =
  | 'nav.theme.presetDesc.mono'
  | 'nav.theme.presetDesc.vela'
  | 'nav.theme.presetDesc.softDark'
  | 'nav.theme.presetDesc.linen'
  | 'nav.theme.presetDesc.pacific'
  | 'nav.theme.presetDesc.dusk'

const PRESET_DESC_KEYS: Readonly<Record<ThemePresetId, ThemePreviewDescKey>> = {
  mono: 'nav.theme.presetDesc.mono',
  vela: 'nav.theme.presetDesc.vela',
  'soft-dark': 'nav.theme.presetDesc.softDark',
  linen: 'nav.theme.presetDesc.linen',
  pacific: 'nav.theme.presetDesc.pacific',
  dusk: 'nav.theme.presetDesc.dusk',
}

export function buildThemeLivePreviewItems(
  mode: ThemeColorMode,
  t: TranslateFn,
): ThemeLivePreviewItem[] {
  const presets: ThemeLivePreviewItem[] = THEME_PRESET_LIST.map((preset) => {
    const targetMode = preset.preferredMode ?? mode
    const preview = preset.preview[targetMode]
    const description = t(PRESET_DESC_KEYS[preset.id])
    return {
      id: `preset:${preset.id}`,
      label: preset.label,
      description,
      swatches: [
        preview.canvas,
        preview.sidebar,
        preview.navSelected,
        preview.ink,
      ],
      appearance: {
        theme: targetMode,
        themePreset: preset.id,
        themeAccent: '',
      },
      keywords:
        `${preset.id} ${preset.label} ${preset.description} ${description} ${targetMode}`.toLowerCase(),
    }
  })

  presets.push({
    id: 'mode:high-contrast',
    label: t('nav.theme.livePreview.highContrast'),
    description: t('nav.theme.livePreview.highContrastDesc'),
    swatches: ['#ffffff', '#f0f0f0', '#c2efcf', '#0a2224'],
    appearance: {
      theme: 'high-contrast',
      themePreset: DEFAULT_THEME_PRESET,
      themeAccent: '',
    },
    keywords:
      `high contrast hc accessibility 7:1 ${t('nav.theme.livePreview.highContrast')}`.toLowerCase(),
  })

  return presets
}

export function filterThemeLivePreviewItems(
  items: readonly ThemeLivePreviewItem[],
  query: string,
): ThemeLivePreviewItem[] {
  const q = query.trim().toLowerCase()
  if (!q) return [...items]
  return items.filter(
    (item) =>
      item.label.toLowerCase().includes(q) ||
      item.description.toLowerCase().includes(q) ||
      item.keywords.includes(q),
  )
}

export function findActiveThemePreviewIndex(
  items: readonly ThemeLivePreviewItem[],
  appearance: ThemeAppearance,
): number {
  if (appearance.theme === 'high-contrast') {
    const idx = items.findIndex((item) => item.id === 'mode:high-contrast')
    return idx >= 0 ? idx : 0
  }
  const activePreset = appearance.themePreset ?? DEFAULT_THEME_PRESET
  const idx = items.findIndex((item) => item.id === `preset:${activePreset}`)
  return idx >= 0 ? idx : 0
}

const previewStyles = {
  backdrop: 'fixed inset-0 z-50 bg-transparent',
  panel:
    'fixed top-[15vh] left-1/2 z-51 flex w-[min(368px,calc(100vw-32px))] max-h-[min(420px,70dvh)] -translate-x-1/2 flex-col overflow-hidden rounded-[16px] border border-hairline bg-popover text-ink shadow-dialog backdrop-blur-[24px] backdrop-saturate-[1.6] select-none outline-none',
  head: 'flex items-center gap-2 px-3 py-2.5 border-b border-b-hairline',
  searchIcon: 'flex-none text-subtle',
  input:
    'min-w-0 flex-1 border-0 bg-transparent p-0 text-[length:var(--vela-text-sm)] text-ink placeholder:text-subtle outline-none',
  modeToggle:
    'inline-flex flex-none items-center gap-0.5 rounded-[var(--vela-radius-pill)] bg-fill-quiet p-[2px]',
  modeBtn:
    'h-[22px] px-2 border-0 rounded-[var(--vela-radius-pill)] bg-transparent text-[11px] font-medium text-muted cursor-default transition-[background-color,color] duration-micro ease-standard hover:text-ink aria-pressed:bg-paper aria-pressed:text-ink aria-pressed:shadow-tab',
  list: 'flex flex-1 flex-col gap-0.5 overflow-y-auto p-1.5 m-0 list-none overscroll-contain',
  row: 'relative flex w-full items-center gap-2.5 rounded-[9px] border-0 bg-transparent px-2.5 py-2 text-left text-[length:var(--vela-text-sm)] text-ink cursor-default transition-[background-color,color] duration-micro ease-standard data-[active=true]:bg-nav-selected data-[active=true]:text-on-nav-selected data-[active=true]:font-medium',
  swatches: 'flex flex-none items-center gap-[3px]',
  swatch:
    'size-[10px] rounded-[3px] shadow-[inset_0_0_0_0.5px_rgba(128,128,128,0.32)]',
  labelWrap: 'flex min-w-0 flex-1 items-baseline gap-2',
  label: 'truncate',
  desc: 'truncate text-[11px] text-subtle [[data-active=true]_&]:text-on-nav-selected-hint',
  check: 'flex-none text-teal [[data-active=true]_&]:text-inherit',
  empty: 'py-7 px-4 text-center text-[length:var(--vela-text-xs)] text-muted',
  footer:
    'flex items-center justify-between gap-2 px-3 py-1.5 border-t border-t-hairline text-[11px] text-subtle',
} as const

export function ThemeLivePreview({
  open,
  appearance,
  onCommit,
  onClose,
}: {
  open: boolean
  appearance: ThemeAppearance
  onCommit: (patch: Partial<ThemeAppearance>) => void
  onClose: () => void
}) {
  const { t } = useI18n()
  const listId = useId()
  const inputRef = useRef<HTMLInputElement>(null)
  const previousFocusRef = useRef<HTMLElement | null>(null)
  const latestAppearanceRef = useRef(appearance)
  latestAppearanceRef.current = appearance
  const latestTRef = useRef(t)
  latestTRef.current = t
  const snapshotRef = useRef<ThemeAppearance>(appearance)
  const committedRef = useRef(false)
  const pointerPosRef = useRef<{ x: number; y: number; known: boolean }>({
    x: 0,
    y: 0,
    known: false,
  })

  const [query, setQuery] = useState('')
  const [previewMode, setPreviewMode] = useState<ThemeColorMode>(() =>
    resolveRenderedThemeMode(appearance.theme) === 'dark' ? 'dark' : 'light',
  )
  const [selectedIndex, setSelectedIndex] = useState(0)

  const allItems = useMemo(
    () => buildThemeLivePreviewItems(previewMode, t),
    [previewMode, t],
  )
  const items = useMemo(
    () => filterThemeLivePreviewItems(allItems, query),
    [allItems, query],
  )
  const clampedIndex =
    items.length === 0 ? 0 : Math.min(selectedIndex, items.length - 1)
  const activeItem = items[clampedIndex]

  const restoreFocus = useCallback(() => {
    const prev = previousFocusRef.current
    previousFocusRef.current = null
    if (prev?.isConnected) {
      queueMicrotask(() => prev.focus())
    }
  }, [])

  const revertAndClose = useCallback(() => {
    if (!committedRef.current) {
      applyAppearance(snapshotRef.current, false, false)
    }
    onClose()
    restoreFocus()
  }, [onClose, restoreFocus])

  const commitItem = useCallback(
    (item: ThemeLivePreviewItem | undefined) => {
      if (!item) return
      committedRef.current = true
      applyAppearance(item.appearance, false, false)
      onCommit(item.appearance)
      onClose()
      restoreFocus()
    },
    [onCommit, onClose, restoreFocus],
  )

  useEffect(() => {
    if (!open) return
    const current = latestAppearanceRef.current
    committedRef.current = false
    snapshotRef.current = {
      theme: current.theme,
      themePreset: current.themePreset,
      themeAccent: current.themeAccent,
      themeSurfaceTint: current.themeSurfaceTint,
    }
    previousFocusRef.current =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null
    pointerPosRef.current = { x: 0, y: 0, known: false }
    const initialMode: ThemeColorMode =
      resolveRenderedThemeMode(current.theme) === 'dark' ? 'dark' : 'light'
    setPreviewMode(initialMode)
    setQuery('')
    const initialList = buildThemeLivePreviewItems(
      initialMode,
      latestTRef.current,
    )
    setSelectedIndex(findActiveThemePreviewIndex(initialList, current))
    const raf = requestAnimationFrame(() => {
      inputRef.current?.focus()
    })
    return () => {
      cancelAnimationFrame(raf)
      if (!committedRef.current) {
        applyAppearance(snapshotRef.current, false, false)
      }
    }
  }, [open])

  // Apply instantaneous live preview whenever active item changes while open.
  useEffect(() => {
    if (!open || !activeItem) return
    previewThemeAppearance(activeItem.appearance)
  }, [open, activeItem])

  useOverlayLayer({
    id: `theme-live-preview-${listId}`,
    kind: 'dialog',
    active: open,
    blocksAppShortcuts: true,
    onDismiss: revertAndClose,
  })

  if (!open || typeof document === 'undefined') return null

  const activePresetId =
    snapshotRef.current.theme === 'high-contrast'
      ? 'mode:high-contrast'
      : `preset:${snapshotRef.current.themePreset ?? DEFAULT_THEME_PRESET}`

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (
      event.nativeEvent.isComposing ||
      event.key === 'Process' ||
      event.keyCode === 229
    ) {
      return
    }
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      revertAndClose()
      return
    }
    if (items.length === 0) return
    if (
      event.key === 'ArrowDown' ||
      (event.ctrlKey && !event.metaKey && event.key.toLowerCase() === 'n')
    ) {
      event.preventDefault()
      setSelectedIndex((prev) => (prev + 1) % items.length)
      return
    }
    if (
      event.key === 'ArrowUp' ||
      (event.ctrlKey && !event.metaKey && event.key.toLowerCase() === 'p')
    ) {
      event.preventDefault()
      setSelectedIndex((prev) => (prev - 1 + items.length) % items.length)
      return
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      if (
        event.target instanceof HTMLButtonElement &&
        event.target.closest('fieldset')
      ) {
        return
      }
      event.preventDefault()
      commitItem(items[clampedIndex])
    }
  }

  return createPortal(
    <>
      <button
        type="button"
        tabIndex={-1}
        aria-label={t('common.action.close')}
        className={`${previewStyles.backdrop} border-0 p-0 cursor-default`}
        data-theme-live-preview-backdrop="true"
        onMouseDown={(event) => {
          event.preventDefault()
          revertAndClose()
        }}
      />
      <div
        role="dialog"
        aria-modal="false"
        aria-label={t('nav.theme.livePreview.title')}
        data-theme-live-preview="true"
        data-overlay-layer="true"
        className={previewStyles.panel}
        onKeyDown={handleKeyDown}
      >
        <div className={previewStyles.head}>
          <Search
            size={14}
            className={previewStyles.searchIcon}
            aria-hidden="true"
          />
          <input
            ref={inputRef}
            type="text"
            value={query}
            className={previewStyles.input}
            placeholder={t('nav.theme.livePreview.placeholder')}
            aria-label={t('nav.theme.livePreview.title')}
            aria-controls={listId}
            aria-activedescendant={
              activeItem ? `${listId}-${clampedIndex}` : undefined
            }
            onChange={(event) => {
              setQuery(event.target.value)
              setSelectedIndex(0)
            }}
          />
          <fieldset
            className={`${previewStyles.modeToggle} m-0 border-0`}
            aria-label={t('nav.theme.modeLabel')}
          >
            <button
              type="button"
              className={previewStyles.modeBtn}
              aria-pressed={previewMode === 'light'}
              onClick={() => {
                setPreviewMode('light')
                inputRef.current?.focus()
              }}
            >
              {t('nav.theme.livePreview.modeLight')}
            </button>
            <button
              type="button"
              className={previewStyles.modeBtn}
              aria-pressed={previewMode === 'dark'}
              onClick={() => {
                setPreviewMode('dark')
                inputRef.current?.focus()
              }}
            >
              {t('nav.theme.livePreview.modeDark')}
            </button>
          </fieldset>
        </div>

        {items.length === 0 ? (
          <div className={previewStyles.empty}>
            {t('nav.theme.livePreview.empty')}
          </div>
        ) : (
          <div
            id={listId}
            role="listbox"
            aria-label={t('nav.theme.livePreview.title')}
            className={previewStyles.list}
          >
            {items.map((item, idx) => {
              const active = idx === clampedIndex
              const isCurrent = item.id === activePresetId
              const [cCanvas, cSidebar, cNav, cInk] = item.swatches
              const swatchEntries = [
                ['canvas', cCanvas],
                ['sidebar', cSidebar],
                ['nav', cNav],
                ['ink', cInk],
              ] as const
              return (
                <button
                  key={item.id}
                  id={`${listId}-${idx}`}
                  type="button"
                  role="option"
                  aria-selected={active}
                  data-active={active ? 'true' : undefined}
                  data-theme-preview-option={item.id}
                  className={previewStyles.row}
                  onPointerMove={(event) => {
                    const prev = pointerPosRef.current
                    if (
                      prev.known &&
                      (prev.x !== event.clientX || prev.y !== event.clientY)
                    ) {
                      setSelectedIndex(idx)
                    }
                    pointerPosRef.current = {
                      x: event.clientX,
                      y: event.clientY,
                      known: true,
                    }
                  }}
                  onClick={() => commitItem(item)}
                >
                  <span className={previewStyles.swatches} aria-hidden="true">
                    {swatchEntries.map(([slot, color]) => (
                      <span
                        key={`${item.id}-${slot}`}
                        className={previewStyles.swatch}
                        style={{ background: color }}
                      />
                    ))}
                  </span>
                  <span className={previewStyles.labelWrap}>
                    <span className={previewStyles.label}>{item.label}</span>
                    <span className={previewStyles.desc}>
                      {item.description}
                    </span>
                  </span>
                  {isCurrent ? (
                    <Check
                      size={13}
                      className={previewStyles.check}
                      aria-label={t('nav.theme.livePreview.activeBadge')}
                    />
                  ) : null}
                </button>
              )
            })}
          </div>
        )}

        <div className={previewStyles.footer}>
          <span>{t('nav.theme.livePreview.footerHints')}</span>
        </div>
      </div>
    </>,
    document.body,
  )
}
