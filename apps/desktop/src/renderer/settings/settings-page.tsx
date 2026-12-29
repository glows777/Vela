import {
  Bell,
  Blocks,
  ChevronRight,
  Info,
  type LucideIcon,
  Palette,
  Search,
  SlidersHorizontal,
  Smartphone,
  Sparkles,
  X,
} from 'lucide-react'
import { LayoutGroup, motion, useReducedMotion } from 'motion/react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { SettingsState } from '../../shared/bridge.ts'
import { useI18n } from '../i18n.tsx'
import { cn } from '../ui/cn.ts'
import { velaMotion } from '../ui/motion.ts'
import { NavPill } from '../ui/nav-pill.tsx'
import { hasUnmanagedOpenDialog, overlayStack } from '../ui/overlay-stack.ts'
import { TurningText } from '../ui/turning-text.tsx'
import { About } from './about.tsx'
import { General } from './general.tsx'
import {
  getIntegrationsAttentionCount,
  useIntegrationsBadge,
} from './integrations-badge-store.ts'
import { IntegrationsRuntimeSupplement } from './integrations-runtime-supplement.tsx'
import { SettingsAgents } from './settings-agents.tsx'
import { SettingsAppearance } from './settings-appearance.tsx'
import { SettingsDevices } from './settings-devices.tsx'
import { SettingsIntegrations } from './settings-integrations.tsx'
import { SettingsNotifications } from './settings-notifications.tsx'
import { styles } from './settings-page-styles.ts'
import { filterSettingsSearchEntries } from './settings-search.ts'
import {
  type CanonicalSettingsSection,
  normalizeSettingsSection,
  SETTINGS_CLUSTERS,
  SETTINGS_SECTION_ORDER,
  type SettingsSection,
} from './settings-section.ts'

export type { CanonicalSettingsSection, SettingsSection }

const SECTION_ICONS: Record<CanonicalSettingsSection, LucideIcon> = {
  general: SlidersHorizontal,
  appearance: Palette,
  notifications: Bell,
  agents: Sparkles,
  devices: Smartphone,
  integrations: Blocks,
  about: Info,
}

const isMac =
  typeof navigator !== 'undefined' && navigator.platform.startsWith('Mac')

const INTEGRATIONS_ROW_SELECTORS: Record<string, string> = {
  'row-skill-iui': '[data-integrations-intelligent-ui="true"]',
  'row-oa-plugins': '[data-settings-artifacts-agents="true"]',
  'row-hooks': '[data-integrations-hooks="true"]',
  'row-cli-launcher': '[data-integrations-cli="true"]',
}

/** Full-page Settings: sticky 3-cluster 7-tab rail with `⌘F` instant bilingual search. */
export function SettingsPage({
  settings,
  requestedSection,
}: {
  settings: SettingsState
  requestedSection?: { section: SettingsSection; seq: number }
}) {
  const { t } = useI18n()
  const reduced = useReducedMotion() ?? false
  const integrationsBadge = useIntegrationsBadge()
  const integrationsAttention = getIntegrationsAttentionCount(integrationsBadge)
  const searchInputRef = useRef<HTMLInputElement>(null)
  const pageRef = useRef<HTMLDivElement>(null)
  const panelRef = useRef<HTMLElement>(null)
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  )

  const [{ section, direction }, setNav] = useState<{
    section: CanonicalSettingsSection
    direction: 1 | -1
  }>(() => ({
    section: requestedSection?.seq
      ? normalizeSettingsSection(requestedSection.section)
      : 'general',
    direction: 1,
  }))
  const [search, setSearch] = useState('')
  const [highlightTarget, setHighlightTarget] = useState<{
    rowId: string
    seq: number
  } | null>(null)
  const highlightRowId = highlightTarget?.rowId ?? null

  const selectSection = useCallback((nextRaw: SettingsSection) => {
    const next = normalizeSettingsSection(nextRaw)
    setSearch('')
    setHighlightTarget(null)
    if (pageRef.current) pageRef.current.scrollTop = 0
    setNav((prev) => {
      if (prev.section === next) return prev
      const prevIndex = SETTINGS_SECTION_ORDER.indexOf(prev.section)
      const nextIndex = SETTINGS_SECTION_ORDER.indexOf(next)
      return { section: next, direction: nextIndex >= prevIndex ? 1 : -1 }
    })
  }, [])

  useEffect(() => {
    if (requestedSection && requestedSection.seq > 0) {
      selectSection(requestedSection.section)
    }
  }, [requestedSection, selectSection])

  useEffect(() => {
    return () => {
      if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current)
    }
  }, [])

  // `⌘F` / `Ctrl+F` focuses the Settings instant search input; `Esc` clears search.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return
      if (overlayStack.isBlocked() || hasUnmanagedOpenDialog()) return
      if (
        !event.altKey &&
        !event.shiftKey &&
        event.metaKey === isMac &&
        event.ctrlKey !== isMac &&
        event.key.toLowerCase() === 'f'
      ) {
        event.preventDefault()
        searchInputRef.current?.focus()
        searchInputRef.current?.select()
        return
      }
      if (event.key === 'Escape' && search.length > 0) {
        event.preventDefault()
        setSearch('')
        searchInputRef.current?.blur()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [search])

  // Scroll jumped row into view (observing async panel mounts up to 2s) and clear highlight after 1.8s.
  useEffect(() => {
    if (!highlightTarget) return
    const { rowId, seq } = highlightTarget
    let externalTarget: HTMLElement | null = null
    let observer: MutationObserver | null = null
    let waitTimer: ReturnType<typeof setTimeout> | undefined
    let settled = false

    const findTarget = (): {
      target: HTMLElement
      external: boolean
    } | null => {
      const direct = document.getElementById(rowId)
      if (direct) return { target: direct, external: false }
      const fallbackSelector = INTEGRATIONS_ROW_SELECTORS[rowId]
      if (!fallbackSelector) return null
      const fallback = document.querySelector<HTMLElement>(fallbackSelector)
      return fallback ? { target: fallback, external: true } : null
    }

    const applyHit = (found: { target: HTMLElement; external: boolean }) => {
      if (settled) return
      settled = true
      observer?.disconnect()
      observer = null
      if (waitTimer) {
        clearTimeout(waitTimer)
        waitTimer = undefined
      }
      if (found.external) {
        externalTarget = found.target
        found.target.dataset.searchHit = 'true'
      }
      found.target.scrollIntoView?.({ block: 'center' })
      if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current)
      highlightTimerRef.current = setTimeout(() => {
        if (externalTarget) delete externalTarget.dataset.searchHit
        setHighlightTarget((cur) => (cur?.seq === seq ? null : cur))
      }, 1800)
    }

    const frameId = requestAnimationFrame(() => {
      const found = findTarget()
      if (found) {
        applyHit(found)
        return
      }
      const root = panelRef.current ?? document.body
      if (typeof MutationObserver !== 'undefined' && root) {
        observer = new MutationObserver(() => {
          const next = findTarget()
          if (next) applyHit(next)
        })
        observer.observe(root, {
          childList: true,
          subtree: true,
          attributes: true,
        })
      }
      waitTimer = setTimeout(() => {
        if (settled) return
        settled = true
        observer?.disconnect()
        observer = null
        setHighlightTarget((cur) => (cur?.seq === seq ? null : cur))
      }, 2000)
    })

    return () => {
      settled = true
      cancelAnimationFrame(frameId)
      observer?.disconnect()
      if (waitTimer) clearTimeout(waitTimer)
      if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current)
      if (externalTarget) delete externalTarget.dataset.searchHit
    }
  }, [highlightTarget])

  const trimmedSearch = search.trim()
  const hasSearch = trimmedSearch.length > 0
  const searchHits = useMemo(
    () => (hasSearch ? filterSettingsSearchEntries(trimmedSearch, t) : []),
    [hasSearch, trimmedSearch, t],
  )

  useEffect(() => {
    if (hasSearch && pageRef.current) {
      pageRef.current.scrollTop = 0
    }
  }, [hasSearch])

  const handleJumpHit = useCallback(
    (targetSection: CanonicalSettingsSection, rowId: string) => {
      setSearch('')
      setNav((prev) => {
        if (prev.section === targetSection) return prev
        const prevIndex = SETTINGS_SECTION_ORDER.indexOf(prev.section)
        const nextIndex = SETTINGS_SECTION_ORDER.indexOf(targetSection)
        return {
          section: targetSection,
          direction: nextIndex >= prevIndex ? 1 : -1,
        }
      })
      setHighlightTarget((prev) => ({ rowId, seq: (prev?.seq ?? 0) + 1 }))
    },
    [],
  )

  let navDelayIndex = 0

  return (
    <div ref={pageRef} data-settings-page="true" className={styles.page}>
      <div className={styles.column}>
        <h1 className={styles.title}>
          <TurningText text={t('settings.page.title')} delayMs={20} />
        </h1>
        <div className={styles.body}>
          <div className={styles.rail}>
            <div className={styles.searchWrap}>
              <span className={styles.searchIcon} aria-hidden="true">
                <Search size={13.5} />
              </span>
              <input
                ref={searchInputRef}
                type="text"
                inputMode="search"
                spellCheck={false}
                data-settings-search="true"
                className={styles.searchInput}
                value={search}
                aria-label={t('settings.search.aria')}
                placeholder={t('settings.search.placeholder')}
                onChange={(event) => setSearch(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Escape' && search) {
                    event.preventDefault()
                    event.stopPropagation()
                    setSearch('')
                  } else if (event.key === 'Enter' && searchHits.length > 0) {
                    event.preventDefault()
                    const first = searchHits[0]!
                    handleJumpHit(first.entry.section, first.entry.rowId)
                  }
                }}
              />
              {search ? (
                <button
                  type="button"
                  className={styles.searchClear}
                  aria-label={t('settings.search.clearAria')}
                  onClick={() => {
                    setSearch('')
                    searchInputRef.current?.focus()
                  }}
                >
                  <X size={12} aria-hidden="true" />
                </button>
              ) : (
                <kbd className={styles.searchKbd}>
                  {isMac ? '⌘F' : 'Ctrl+F'}
                </kbd>
              )}
            </div>

            <LayoutGroup id="settings-nav">
              <motion.nav
                layoutScroll
                className={styles.nav}
                aria-label={t('settings.page.sectionsAria')}
              >
                {SETTINGS_CLUSTERS.map((cluster) => (
                  <div
                    key={cluster.id}
                    data-settings-cluster={cluster.id}
                    className={styles.navCluster}
                  >
                    <span className={styles.navClusterLabel}>
                      {t(cluster.labelKey)}
                    </span>
                    {cluster.items.map((item) => {
                      const active = !hasSearch && section === item.id
                      const Icon = SECTION_ICONS[item.id]
                      const delayMs = 25 + navDelayIndex * 15
                      navDelayIndex += 1
                      return (
                        <button
                          key={item.id}
                          type="button"
                          data-settings-tab={item.id}
                          className={styles.navRow}
                          aria-current={active ? 'page' : undefined}
                          onClick={() => selectSection(item.id)}
                        >
                          {active ? (
                            <NavPill
                              layoutId="settings-nav-pill"
                              dependency={section}
                              className={styles.navPill}
                            />
                          ) : null}
                          <span className={styles.navIcon} aria-hidden="true">
                            <Icon size={15} />
                          </span>
                          <span className="relative z-[1]">
                            <TurningText
                              text={t(item.labelKey)}
                              delayMs={delayMs}
                            />
                          </span>
                          {item.id === 'integrations' &&
                          integrationsAttention > 0 ? (
                            <span
                              data-integrations-nav-badge={
                                integrationsAttention
                              }
                              aria-hidden="true"
                              className={cn(
                                'relative z-[1] ml-auto inline-flex flex-none items-center justify-center min-w-[17px] h-[17px] px-[5px] rounded-[var(--vela-radius-pill)] text-[11px] font-semibold tabular-nums',
                                active
                                  ? 'bg-on-nav-selected text-nav-selected'
                                  : 'bg-accent-soft text-accent-ink',
                              )}
                            >
                              {integrationsAttention}
                            </span>
                          ) : null}
                        </button>
                      )
                    })}
                  </div>
                ))}
              </motion.nav>
            </LayoutGroup>
          </div>

          <motion.section
            ref={panelRef}
            key={hasSearch ? '__search__' : section}
            className={styles.panel}
            initial={reduced ? false : { opacity: 0, y: direction * 6 }}
            animate={{ opacity: 1, y: 0 }}
            transition={
              reduced
                ? velaMotion.instant
                : {
                    duration: velaMotion.duration.fast,
                    ease: [...velaMotion.ease.standard],
                  }
            }
          >
            {hasSearch ? (
              <div
                data-settings-search-results="true"
                className="flex flex-col gap-[10px]"
              >
                <div className={styles.panelHead}>
                  <div className={styles.heading}>
                    <h2 className={styles.title2}>
                      {t('settings.search.resultsTitle')}
                    </h2>
                    <p className={styles.note}>
                      {t('settings.search.resultsSub', {
                        count: searchHits.length,
                      })}
                    </p>
                  </div>
                </div>
                <div className={styles.card}>
                  {searchHits.length === 0 ? (
                    <div className={styles.cardRow}>
                      <span className={styles.cardSub}>
                        {t('settings.search.empty')}
                      </span>
                    </div>
                  ) : (
                    searchHits.map((hit) => (
                      <button
                        key={hit.entry.rowId}
                        type="button"
                        data-search-result-row={hit.entry.rowId}
                        className={styles.searchHitRow}
                        onClick={() =>
                          handleJumpHit(hit.entry.section, hit.entry.rowId)
                        }
                      >
                        <div className={styles.cardMain}>
                          <span className={styles.searchBreadcrumb}>
                            {hit.sectionLabel}
                          </span>
                          <span className={styles.cardTitle}>{hit.title}</span>
                          {hit.description ? (
                            <span className={styles.cardSub}>
                              {hit.description}
                            </span>
                          ) : null}
                        </div>
                        <span className="inline-flex flex-none items-center gap-1 text-[12px] font-medium text-muted">
                          <span>{t('settings.search.jumpTo')}</span>
                          <ChevronRight size={13} aria-hidden="true" />
                        </span>
                      </button>
                    ))
                  )}
                </div>
              </div>
            ) : section === 'appearance' ? (
              <SettingsAppearance
                settings={settings}
                highlightRowId={highlightRowId}
              />
            ) : section === 'notifications' ? (
              <SettingsNotifications
                settings={settings}
                highlightRowId={highlightRowId}
              />
            ) : section === 'agents' ? (
              <SettingsAgents
                settings={settings}
                highlightRowId={highlightRowId}
              />
            ) : section === 'devices' ? (
              <SettingsDevices highlightRowId={highlightRowId} />
            ) : section === 'integrations' ? (
              <div className="flex flex-col gap-[10px]">
                <SettingsIntegrations
                  onNavigate={(target) =>
                    target === 'herdr'
                      ? handleJumpHit('integrations', 'row-host-context')
                      : selectSection(target)
                  }
                />
                <IntegrationsRuntimeSupplement
                  highlightRowId={highlightRowId}
                />
              </div>
            ) : section === 'about' ? (
              <About settings={settings} highlightRowId={highlightRowId} />
            ) : (
              <General settings={settings} highlightRowId={highlightRowId} />
            )}
          </motion.section>
        </div>
      </div>
    </div>
  )
}
