import * as DialogPrimitive from '@radix-ui/react-dialog'
import { ChevronRight, ExternalLink, ScrollText, Search, X } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import {
  OPEN_SOURCE_LICENSES,
  type OpenSourceCategory,
  type OpenSourceLicenseEntry,
  SPECIAL_THANKS,
  type SpecialThanksId,
} from '../../shared/open-source-licenses.generated.ts'
import { errorMessage } from '../errors.ts'
import { useI18n } from '../i18n.tsx'
import { Button } from '../ui/button.tsx'
import { cn } from '../ui/cn.ts'
import { Collapsible } from '../ui/collapsible.tsx'
import { CopyIcon } from '../ui/copy-icon.tsx'
import {
  buildSearchDialogContentHandlers,
  isImeComposingKeyEvent,
  useDialogPresence,
} from '../ui/dialog.tsx'
import { useOverlayLayer } from '../ui/overlay-stack.ts'
import { vela } from '../vela.ts'
import { styles as settingsStyles } from './settings-page-styles.ts'

const CATEGORY_ORDER: readonly OpenSourceCategory[] = [
  'desktop',
  'core',
  'native',
  'fonts',
]

const CATEGORY_LABEL_KEYS = {
  desktop: 'settings.licenses.category.desktop',
  core: 'settings.licenses.category.core',
  native: 'settings.licenses.category.native',
  fonts: 'settings.licenses.category.fonts',
} as const

const THANKS_NOTE_KEYS: Readonly<
  Record<
    SpecialThanksId,
    | 'settings.licenses.thanks.pi'
    | 'settings.licenses.thanks.herdrCore'
    | 'settings.licenses.thanks.alma'
  >
> = {
  pi: 'settings.licenses.thanks.pi',
  herdrCore: 'settings.licenses.thanks.herdrCore',
  alma: 'settings.licenses.thanks.alma',
}

function tokenizeQuery(query: string): string[] {
  return query.trim().toLowerCase().split(/\s+/).filter(Boolean)
}

function matchesSearchTokens(haystack: string, tokens: readonly string[]) {
  if (tokens.length === 0) return true
  const lower = haystack.toLowerCase()
  return tokens.every((token) => lower.includes(token))
}

/** Filters open-source entries by multi-token query (name, SPDX, description, version) and category. */
export function filterOpenSourceLicenses(
  entries: readonly OpenSourceLicenseEntry[],
  query: string,
  category: OpenSourceCategory | null,
): OpenSourceLicenseEntry[] {
  const tokens = tokenizeQuery(query)
  return entries.filter((entry) => {
    if (category && entry.category !== category) return false
    if (tokens.length === 0) return true
    const haystack = [
      entry.name,
      entry.license,
      entry.version,
      entry.description ?? '',
    ].join(' ')
    return matchesSearchTokens(haystack, tokens)
  })
}

/** Computes per-category package counts for the active search query. */
export function buildLicenseCategoryCounts(
  entries: readonly OpenSourceLicenseEntry[],
  query: string,
): {
  readonly total: number
  readonly byCategory: Readonly<Record<OpenSourceCategory, number>>
} {
  const matching = filterOpenSourceLicenses(entries, query, null)
  const counts: Record<OpenSourceCategory, number> = {
    desktop: 0,
    core: 0,
    native: 0,
    fonts: 0,
  }
  for (const entry of matching) {
    counts[entry.category] += 1
  }
  return { total: matching.length, byCategory: counts }
}

const FILTER_PILL_BASE =
  'inline-flex h-[24px] items-center gap-1.5 rounded-[var(--vela-radius-pill)] border-0 px-2.5 text-[11.5px] font-medium cursor-default transition-[background-color,color] duration-[120ms] ease-standard'
const FILTER_PILL_ACTIVE =
  'bg-nav-selected text-on-nav-selected dark:shadow-[inset_0_0_0_0.5px_var(--vela-nav-selected-edge)]'
const FILTER_PILL_IDLE =
  'bg-fill-quiet text-muted hover:bg-sidebar-hover hover:text-ink'

function CategoryPill({
  categoryKey,
  label,
  count,
  selected,
  onSelect,
}: {
  categoryKey: string
  label: string
  count: number
  selected: boolean
  onSelect: () => void
}) {
  return (
    <button
      type="button"
      aria-pressed={selected}
      data-licenses-category={categoryKey}
      className={cn(
        FILTER_PILL_BASE,
        selected ? FILTER_PILL_ACTIVE : FILTER_PILL_IDLE,
      )}
      onClick={onSelect}
    >
      <span>{label}</span>
      <span className="font-mono text-[10.5px] tabular-nums opacity-75">
        {count}
      </span>
    </button>
  )
}

function LicensePackageRow({
  entry,
  first,
  expanded,
  copied,
  onToggle,
  onCopy,
  onOpenRepo,
}: {
  entry: OpenSourceLicenseEntry
  first: boolean
  expanded: boolean
  copied: boolean
  onToggle: () => void
  onCopy: () => void
  onOpenRepo: (url: string) => void
}) {
  const { t } = useI18n()
  return (
    <div
      data-license-row={entry.id}
      className={cn(!first && 'border-t-[0.5px] border-t-hairline')}
    >
      <div className="flex items-center gap-2 px-3 py-2 transition-colors duration-[110ms] ease-standard hover:bg-menu-hover">
        <button
          type="button"
          aria-expanded={expanded}
          data-license-toggle={entry.id}
          className="flex min-w-0 flex-1 items-start gap-2 border-0 bg-transparent p-0 text-left cursor-default"
          onClick={onToggle}
        >
          <span
            className={cn(settingsStyles.disclosureChevron, 'mt-[3px]')}
            data-open={expanded ? 'true' : 'false'}
            aria-hidden="true"
          >
            <ChevronRight size={13} />
          </span>
          <span className="flex min-w-0 flex-1 flex-col gap-[2px]">
            <span className="flex flex-wrap items-center gap-1.5">
              <span className="truncate text-[13px] font-medium text-ink">
                {entry.name}
              </span>
              <span className="font-mono text-[11px] tabular-nums text-subtle">
                {entry.version}
              </span>
              <span className="inline-flex items-center rounded-[var(--vela-radius-pill)] bg-fill-quiet px-[7px] py-[0.5px] font-mono text-[10.5px] font-medium text-muted">
                {entry.license}
              </span>
            </span>
            {entry.description ? (
              <span className="truncate text-[11.5px] leading-[1.35] text-subtle">
                {entry.description}
              </span>
            ) : null}
          </span>
        </button>

        {entry.url ? (
          <button
            type="button"
            data-license-repo={entry.id}
            aria-label={t('settings.licenses.openRepoAria', {
              name: entry.name,
            })}
            title={entry.url}
            className="grid size-6 flex-none place-items-center rounded-[6px] border-0 bg-transparent p-0 text-subtle cursor-default transition-colors duration-[110ms] ease-standard hover:bg-fill-quiet hover:text-ink"
            onClick={() => onOpenRepo(entry.url!)}
          >
            <ExternalLink size={12.5} aria-hidden="true" />
          </button>
        ) : null}
      </div>

      <Collapsible open={expanded}>
        <div
          className="border-t-[0.5px] border-t-hairline bg-canvas px-3.5 py-2.5"
          data-license-text={entry.id}
        >
          <div className="mb-2 flex items-center justify-between gap-2">
            <span className="truncate font-mono text-[11px] text-subtle">
              {entry.name} · {entry.version} · {entry.license}
            </span>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              data-license-copy={entry.id}
              onClick={onCopy}
            >
              <CopyIcon copied={copied} size={12} />
              <span>
                {copied
                  ? t('settings.licenses.copiedLicense')
                  : t('settings.licenses.copyLicense')}
              </span>
            </Button>
          </div>
          <pre className="m-0 max-h-[240px] overflow-auto whitespace-pre-wrap break-words font-mono text-[11px] leading-[1.5] text-muted selectable">
            {entry.licenseText}
          </pre>
        </div>
      </Collapsible>
    </div>
  )
}

/**
 * Paper & Ink Mono Open-Source Licenses & Acknowledgements modal (`660×560px`).
 * Searchable, category-filterable, with Special Thanks and smooth `<Collapsible>`
 * verbatim license text disclosure.
 */
export function OpenSourceLicensesDialog({
  open,
  onOpenChange,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const { t } = useI18n()
  const inputRef = useRef<HTMLInputElement>(null)
  const imeActiveRef = useRef(false)
  const openedAtRef = useRef(0)
  const wasOpenRef = useRef(false)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  )

  const [query, setQuery] = useState('')
  const queryRef = useRef(query)
  queryRef.current = query

  const [categoryFilter, setCategoryFilter] =
    useState<OpenSourceCategory | null>(null)
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({})
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)

  const { present, contentRef } = useDialogPresence(open, 125)

  if (open && !wasOpenRef.current) {
    openedAtRef.current = performance.now()
    imeActiveRef.current = false
  } else if (!open && wasOpenRef.current) {
    imeActiveRef.current = false
  }
  wasOpenRef.current = open

  // Reset IME composition state on open/close so closing mid-composition never jams Escape.
  useEffect(() => {
    if (open) imeActiveRef.current = false
    else imeActiveRef.current = false
  }, [open])

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
    }
  }, [])

  useEffect(() => {
    if (open || present) return
    setQuery('')
    setCategoryFilter(null)
    setExpandedIds({})
    setCopiedId(null)
    setActionError(null)
  }, [open, present])

  const clearQueryOnEscape = (event: KeyboardEvent) => {
    if (!queryRef.current) return false
    event.preventDefault()
    event.stopPropagation()
    setQuery('')
    inputRef.current?.focus({ preventScroll: true })
    return true
  }

  useOverlayLayer({
    id: 'open-source-licenses-dialog',
    kind: 'dialog',
    active: open,
    blocksAppShortcuts: true,
    canDismiss: (event) =>
      !isImeComposingKeyEvent(event, imeActiveRef.current) &&
      !clearQueryOnEscape(event),
    onDismiss: () => onOpenChange(false),
  })

  const categoryCounts = useMemo(
    () => buildLicenseCategoryCounts(OPEN_SOURCE_LICENSES, query),
    [query],
  )
  const filteredEntries = useMemo(
    () => filterOpenSourceLicenses(OPEN_SOURCE_LICENSES, query, categoryFilter),
    [query, categoryFilter],
  )
  const queryTokens = useMemo(() => tokenizeQuery(query), [query])

  const visibleThanks = useMemo(() => {
    if (categoryFilter !== null) return []
    if (queryTokens.length === 0) return SPECIAL_THANKS
    return SPECIAL_THANKS.filter((item) => {
      const note = t(THANKS_NOTE_KEYS[item.id])
      return matchesSearchTokens(
        `${item.name} ${item.license ?? ''} ${note}`,
        queryTokens,
      )
    })
  }, [categoryFilter, queryTokens, t])

  const openExternal = async (url: string) => {
    setActionError(null)
    try {
      await vela.openMessageLink(url)
    } catch (cause) {
      setActionError(errorMessage(cause))
    }
  }

  const copyLicenseText = async (entry: OpenSourceLicenseEntry) => {
    setActionError(null)
    try {
      await vela.copyMessageCode(entry.licenseText)
      setCopiedId(entry.id)
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
      copyTimerRef.current = setTimeout(() => setCopiedId(null), 1600)
    } catch (cause) {
      setActionError(errorMessage(cause))
    }
  }

  const dialogHandlers = buildSearchDialogContentHandlers({
    inputRef,
    openedAtRef,
    composingRef: imeActiveRef,
    onEscape: (event) => {
      clearQueryOnEscape(event)
    },
  })

  const dialogSurfaceClass =
    'vela-dialog-content fixed top-1/2 left-1/2 z-51 flex h-[min(560px,calc(100dvh-56px))] w-[min(660px,calc(100vw-32px))] -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden rounded-dialog border border-paper-edge bg-paper text-ink shadow-dialog focus:outline-none'

  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
      {present ? (
        <DialogPrimitive.Portal forceMount>
          <DialogPrimitive.Overlay
            forceMount
            className="vela-dialog-overlay fixed inset-0 z-50 bg-scrim"
          />
          <DialogPrimitive.Content
            {...dialogHandlers}
            ref={contentRef}
            forceMount
            className={dialogSurfaceClass}
            data-open-source-licenses-dialog="true"
            data-overlay-layer="dialog"
          >
            <DialogPrimitive.Description className="sr-only">
              {t('settings.licenses.description')}
            </DialogPrimitive.Description>

            <header className="flex flex-none flex-col gap-3 border-b border-hairline px-5 pt-4 pb-3">
              <div className="flex items-center justify-between gap-3">
                <div className="flex min-w-0 items-center gap-2">
                  <ScrollText
                    size={15}
                    className="flex-none text-muted"
                    aria-hidden="true"
                  />
                  <DialogPrimitive.Title className="m-0 truncate text-[15px] leading-[1.3] font-semibold tracking-[-0.015em] text-ink">
                    {t('settings.licenses.title')}
                  </DialogPrimitive.Title>
                  <span
                    className="inline-flex flex-none items-center rounded-[var(--vela-radius-pill)] bg-fill-quiet px-2 py-[1px] font-mono text-[11px] font-medium tabular-nums text-subtle"
                    data-licenses-header-count="true"
                  >
                    {filteredEntries.length === OPEN_SOURCE_LICENSES.length
                      ? OPEN_SOURCE_LICENSES.length
                      : `${filteredEntries.length} / ${OPEN_SOURCE_LICENSES.length}`}
                  </span>
                </div>

                <DialogPrimitive.Close
                  className="grid size-7 place-items-center rounded-[var(--vela-radius-round)] border-0 bg-transparent p-0 text-muted cursor-default hover:bg-fill-quiet hover:text-ink active:bg-surface-active"
                  aria-label={t('common.dialog.close')}
                  data-licenses-close="true"
                >
                  <X size={16} aria-hidden="true" />
                </DialogPrimitive.Close>
              </div>

              <div className="flex h-[34px] items-center gap-2 rounded-[var(--vela-radius-md)] border border-hairline bg-canvas px-2.5 focus-within:border-line focus-within:ring-2 focus-within:ring-focus-ring/50">
                <Search
                  size={14}
                  className="flex-none text-subtle"
                  aria-hidden="true"
                />
                <input
                  ref={inputRef}
                  type="text"
                  aria-label={t('settings.licenses.searchAria')}
                  placeholder={t('settings.licenses.searchPlaceholder')}
                  className="min-w-0 flex-1 border-0 bg-transparent p-0 text-[13px] text-ink placeholder:text-subtle focus-visible:outline-none focus-visible:shadow-none selectable"
                  data-licenses-search="true"
                  value={query}
                  onCompositionStart={() => {
                    imeActiveRef.current = true
                  }}
                  onCompositionEnd={() => {
                    imeActiveRef.current = false
                  }}
                  onChange={(event) => setQuery(event.target.value)}
                />
                {query ? (
                  <button
                    type="button"
                    className="grid size-5 flex-none place-items-center rounded-[var(--vela-radius-round)] border-0 bg-transparent p-0 text-subtle cursor-default hover:bg-fill-quiet hover:text-ink"
                    aria-label={t('settings.licenses.clearSearchAria')}
                    data-licenses-clear-search="true"
                    onClick={() => {
                      setQuery('')
                      inputRef.current?.focus({ preventScroll: true })
                    }}
                  >
                    <X size={12} aria-hidden="true" />
                  </button>
                ) : null}
              </div>

              <fieldset
                className="m-0 flex flex-wrap items-center gap-1.5 border-0 p-0"
                aria-label={t('settings.licenses.filterCategoriesAria')}
                data-licenses-category-pills="true"
              >
                <CategoryPill
                  categoryKey="all"
                  label={t('settings.licenses.category.all')}
                  count={categoryCounts.total}
                  selected={categoryFilter === null}
                  onSelect={() => setCategoryFilter(null)}
                />
                {CATEGORY_ORDER.map((category) => (
                  <CategoryPill
                    key={category}
                    categoryKey={category}
                    label={t(CATEGORY_LABEL_KEYS[category])}
                    count={categoryCounts.byCategory[category]}
                    selected={categoryFilter === category}
                    onSelect={() =>
                      setCategoryFilter((prev) =>
                        prev === category ? null : category,
                      )
                    }
                  />
                ))}
              </fieldset>
            </header>

            {actionError ? (
              <div
                className="flex flex-none items-center justify-between gap-2 border-b border-hairline bg-surface-subtle px-5 py-2 text-[12px] text-accent-ink"
                role="alert"
              >
                <span className="min-w-0 truncate">{actionError}</span>
                <button
                  type="button"
                  className="grid size-5 flex-none place-items-center rounded-[var(--vela-radius-sm)] border-0 bg-transparent p-0 text-accent-ink cursor-default hover:bg-fill-quiet"
                  aria-label={t('common.action.close')}
                  onClick={() => setActionError(null)}
                >
                  <X size={12} aria-hidden="true" />
                </button>
              </div>
            ) : null}

            <div className="flex flex-1 flex-col gap-3 overflow-y-auto px-5 py-3">
              {visibleThanks.length > 0 ? (
                <section
                  aria-label={t('settings.licenses.specialThanks')}
                  data-licenses-special-thanks="true"
                  className="flex flex-none flex-col gap-1.5"
                >
                  <h3 className="m-0 text-[11px] font-semibold tracking-[0.02em] text-subtle">
                    {t('settings.licenses.specialThanks')}
                  </h3>
                  <div className="grid grid-cols-3 gap-2 [@media(width<=560px)]:grid-cols-1">
                    {visibleThanks.map((item) => {
                      const note = t(THANKS_NOTE_KEYS[item.id])
                      const inner = (
                        <>
                          <div className="flex items-center justify-between gap-1.5">
                            <span className="truncate text-[12.5px] font-semibold text-ink">
                              {item.name}
                            </span>
                            <div className="flex flex-none items-center gap-1">
                              {item.license ? (
                                <span className="rounded-[var(--vela-radius-pill)] bg-paper px-1.5 py-[0.5px] font-mono text-[10px] text-muted shadow-[0_0_0_0.5px_var(--vela-hairline)]">
                                  {item.license}
                                </span>
                              ) : null}
                              {item.url ? (
                                <ExternalLink
                                  size={11}
                                  className="text-subtle"
                                  aria-hidden="true"
                                />
                              ) : null}
                            </div>
                          </div>
                          <span className="line-clamp-2 text-[11px] leading-[1.4] text-subtle">
                            {note}
                          </span>
                        </>
                      )
                      if (item.url) {
                        const targetUrl = item.url
                        return (
                          <button
                            key={item.id}
                            type="button"
                            data-thanks-item={item.id}
                            aria-label={t('settings.licenses.openRepoAria', {
                              name: item.name,
                            })}
                            className="flex min-w-0 flex-col gap-1 rounded-[10px] border-[0.5px] border-hairline bg-canvas px-2.5 py-2 text-left cursor-default transition-colors duration-[110ms] ease-standard hover:bg-menu-hover"
                            onClick={() => void openExternal(targetUrl)}
                          >
                            {inner}
                          </button>
                        )
                      }
                      return (
                        <div
                          key={item.id}
                          data-thanks-item={item.id}
                          className="flex min-w-0 flex-col gap-1 rounded-[10px] border-[0.5px] border-hairline bg-canvas px-2.5 py-2"
                        >
                          {inner}
                        </div>
                      )
                    })}
                  </div>
                </section>
              ) : null}

              {filteredEntries.length === 0 ? (
                <div
                  className="flex flex-1 flex-col items-center justify-center gap-2 py-10 text-center"
                  data-licenses-empty="true"
                >
                  <p className="m-0 text-[13.5px] font-medium text-ink">
                    {t('settings.licenses.emptyTitle')}
                  </p>
                  <p className="m-0 text-[12px] text-subtle">
                    {t('settings.licenses.emptySub')}
                  </p>
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    onClick={() => {
                      setQuery('')
                      setCategoryFilter(null)
                      inputRef.current?.focus({ preventScroll: true })
                    }}
                  >
                    {t('settings.licenses.resetFilters')}
                  </Button>
                </div>
              ) : (
                <section
                  aria-label={t('settings.licenses.openSourceLibraries')}
                  data-licenses-list="true"
                  className="flex-none overflow-hidden rounded-[10px] border-[0.5px] border-hairline bg-paper"
                >
                  {filteredEntries.map((entry, index) => (
                    <LicensePackageRow
                      key={entry.id}
                      entry={entry}
                      first={index === 0}
                      expanded={Boolean(expandedIds[entry.id])}
                      copied={copiedId === entry.id}
                      onToggle={() =>
                        setExpandedIds((prev) => ({
                          ...prev,
                          [entry.id]: !prev[entry.id],
                        }))
                      }
                      onCopy={() => void copyLicenseText(entry)}
                      onOpenRepo={(url) => void openExternal(url)}
                    />
                  ))}
                </section>
              )}
            </div>

            <footer className="flex h-[32px] flex-none items-center justify-between gap-2 border-t border-hairline px-5 text-[11px] tabular-nums text-subtle">
              <span className="truncate">
                {t('settings.licenses.footerHint')}
              </span>
              <span className="flex-none">
                {t('settings.licenses.footerSummary', {
                  count: filteredEntries.length,
                })}
              </span>
            </footer>
          </DialogPrimitive.Content>
        </DialogPrimitive.Portal>
      ) : null}
    </DialogPrimitive.Root>
  )
}
