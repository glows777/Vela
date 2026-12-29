import {
  BarChart3,
  Bookmark,
  Clock,
  House,
  PanelLeftClose,
  Search,
  SlidersHorizontal,
  SquarePen,
} from 'lucide-react'
import { LayoutGroup, motion } from 'motion/react'
import {
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react'
import velaFaceUrl from '../../assets/vela-icon-180.png'
import type { ThemeAppearance } from '../../shared/bridge.ts'
import type { LocalePreference } from '../../shared/i18n/index.ts'
import { useI18n } from '../i18n.tsx'
import {
  getIntegrationsAttentionCount,
  useIntegrationsBadge,
  useIntegrationsBadgePolling,
} from '../settings/integrations-badge-store.ts'
import { UpdateNotice } from '../settings/updates.tsx'
import { cn } from '../ui/cn.ts'
import { NavPill } from '../ui/nav-pill.tsx'
import { TurningText } from '../ui/turning-text.tsx'
import { formatCompactTokens } from '../usage/usage-format.ts'
import { useUsageTodayTokens } from '../usage/usage-today-store.ts'
import { MAX_SIDEBAR_JUMP_TARGETS, SidebarJumpContext } from './sidebar-jump.ts'
import { styles } from './sidebar-styles.ts'
import { ThemePopover } from './theme-popover.tsx'
import {
  clampSidebarWidth,
  defaultSidebarWidth,
  loadSidebarWidth,
  maxSidebarWidth,
  SIDEBAR_MIN_WIDTH,
  saveSidebarWidth,
} from './ui-persistence.ts'
import { Wordmark } from './wordmark.tsx'

const SIDEBAR_PILL_ID = 'sidebar-nav-pill'

/** Manages persisted left sidebar width, viewport clamping, and active drag state for `App`. */
export function useSidebarWidth() {
  const [savedWidth, setSavedWidth] = useState<number | null>(() =>
    loadSidebarWidth(),
  )
  const [resizing, setResizing] = useState(false)
  const [viewportWidth, setViewportWidth] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth : 1280,
  )

  useEffect(() => {
    const onResize = () => setViewportWidth(window.innerWidth)
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])

  const onResizeWidth = useCallback((next: number | null, commit: boolean) => {
    setSavedWidth(next)
    if (commit) saveSidebarWidth(next)
  }, [])

  const effectiveWidth =
    savedWidth === null ? null : clampSidebarWidth(savedWidth, viewportWidth)

  const appStyle: CSSProperties | undefined =
    effectiveWidth !== null
      ? ({ '--vela-sidebar-width': `${effectiveWidth}px` } as CSSProperties)
      : undefined

  return {
    effectiveWidth,
    viewportWidth,
    resizing,
    appStyle,
    onResizeWidth,
    onResizingChange: setResizing,
  }
}

function Row({
  icon,
  label,
  labelDelayMs,
  current = false,
  pill = false,
  pillDependency,
  disabled = false,
  badge,
  attentionDot = false,
  title,
  hint,
  onClick,
}: {
  icon: ReactNode
  label: string
  labelDelayMs?: number
  current?: boolean
  pill?: boolean
  pillDependency?: string
  disabled?: boolean
  badge?: number
  attentionDot?: boolean
  title?: string
  hint?: string
  onClick?: () => void
}) {
  return (
    <button
      type="button"
      className={cn(styles.row, pill && styles.rowPill)}
      aria-current={current ? 'page' : undefined}
      disabled={disabled}
      title={title}
      onClick={onClick}
    >
      {pill && current ? (
        <NavPill
          layoutId={SIDEBAR_PILL_ID}
          dependency={pillDependency}
          className={styles.navPill}
        />
      ) : null}
      <span className={styles.icon} aria-hidden="true">
        {icon}
      </span>
      <span className={styles.rowLabel}>
        {labelDelayMs !== undefined ? (
          <TurningText text={label} delayMs={labelDelayMs} />
        ) : (
          label
        )}
      </span>
      {badge ? (
        <span className={styles.badge} aria-hidden="true">
          {badge}
        </span>
      ) : null}
      {attentionDot ? (
        <span
          className={cn(styles.dot, styles.dot_waiting)}
          data-settings-integrations-dot="true"
          aria-hidden="true"
        />
      ) : null}
      {hint ? (
        <span className={styles.rowHint} aria-hidden="true">
          {hint}
        </span>
      ) : null}
    </button>
  )
}

/** Left sidebar: 48px traffic-light header, Search ⌘K + quick-new, nav, Projects v2 slot, Agents slot, and compact footer. */
export function Sidebar({
  needsCount = 0,
  current,
  collapsed: sidebarCollapsed = false,
  showJumpBadges = false,
  sidebarWidth = null,
  viewportWidth,
  resizing = false,
  onResizeWidth,
  onResizingChange,
  sidebarShortcut,
  onToggleCollapse,
  onHome,
  onUsage,
  onRoutines,
  onMemory,
  onSettings,
  onOpenAppearanceSettings,
  newSessionShortcut,
  paletteShortcut,
  settingsShortcut,
  onNewSession,
  onOpenPalette,
  projectsSection,
  projectsJumpCount = 0,
  agentsSection,
  footerExtra,
  appearance,
  localePreference,
  onUpdateAppearance,
  onUpdateLocale,
  onCheckUpdates,
}: {
  needsCount?: number
  current: string
  collapsed?: boolean
  showJumpBadges?: boolean
  sidebarWidth?: number | null
  viewportWidth?: number
  resizing?: boolean
  onResizeWidth?: (width: number | null, commit: boolean) => void
  onResizingChange?: (resizing: boolean) => void
  sidebarShortcut?: string
  onToggleCollapse?: () => void
  onHome: () => void
  onUsage?: () => void
  onRoutines: () => void
  onMemory: () => void
  onSettings: () => void
  onOpenAppearanceSettings?: () => void
  newSessionShortcut: string
  paletteShortcut: string
  settingsShortcut: string
  onNewSession: () => void
  onOpenPalette: () => void
  projectsSection?: ReactNode
  projectsJumpCount?: number
  agentsSection?: ReactNode
  footerExtra?: ReactNode
  appearance?: ThemeAppearance
  localePreference?: LocalePreference
  onUpdateAppearance?: (patch: Partial<ThemeAppearance>) => unknown
  onUpdateLocale?: (locale: LocalePreference) => unknown
  onCheckUpdates?: () => unknown
}) {
  const { t } = useI18n()
  const usageTodayTokens = useUsageTodayTokens()
  useIntegrationsBadgePolling()
  const integrationsAttention = getIntegrationsAttentionCount(
    useIntegrationsBadge(),
  )
  const asideRef = useRef<HTMLElement>(null)
  const dragCleanupRef = useRef<(() => void) | undefined>(undefined)

  useEffect(() => {
    if (sidebarCollapsed) {
      dragCleanupRef.current?.()
      onResizingChange?.(false)
    }
  }, [sidebarCollapsed, onResizingChange])

  useEffect(() => {
    return () => {
      dragCleanupRef.current?.()
    }
  }, [])

  const projectJumpCount = Math.min(MAX_SIDEBAR_JUMP_TARGETS, projectsJumpCount)
  const effectiveShowJumpBadges = Boolean(showJumpBadges && !sidebarCollapsed)

  const resolvedWidth =
    sidebarWidth !== null
      ? clampSidebarWidth(sidebarWidth, viewportWidth)
      : defaultSidebarWidth(viewportWidth)
  const upperWidth = maxSidebarWidth(viewportWidth)

  const resetWidth = () => {
    onResizeWidth?.(null, true)
  }

  const beginDrag = (event: ReactPointerEvent<HTMLHRElement>) => {
    if (sidebarCollapsed || !onResizeWidth || event.button !== 0) return
    event.preventDefault()
    dragCleanupRef.current?.()
    const startX = event.clientX
    const measured = asideRef.current?.getBoundingClientRect().width
    const startWidth =
      measured && measured > 0 ? Math.round(measured) : resolvedWidth
    let latestWidth = startWidth
    let moved = false
    onResizingChange?.(true)

    const onMove = (moveEvent: PointerEvent) => {
      if (moveEvent.clientX === startX && !moved) return
      moved = true
      const vw =
        typeof window !== 'undefined' ? window.innerWidth : viewportWidth
      latestWidth = clampSidebarWidth(
        startWidth + (moveEvent.clientX - startX),
        vw,
      )
      onResizeWidth(latestWidth, false)
    }

    const cleanup = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
      dragCleanupRef.current = undefined
    }

    const onUp = () => {
      cleanup()
      onResizingChange?.(false)
      if (moved) onResizeWidth(latestWidth, true)
    }

    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
    dragCleanupRef.current = cleanup
  }

  const handleResizerKeyDown = (event: ReactKeyboardEvent<HTMLHRElement>) => {
    if (sidebarCollapsed || !onResizeWidth) return
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault()
      const delta = event.key === 'ArrowRight' ? 16 : -16
      const next = clampSidebarWidth(resolvedWidth + delta, viewportWidth)
      onResizeWidth(next, true)
    } else if (event.key === 'Home') {
      event.preventDefault()
      resetWidth()
    }
  }

  return (
    <aside
      ref={asideRef}
      className={styles.sidebar}
      data-vela-sidebar="true"
      aria-label={t('nav.sidebar.aria')}
      data-collapsed={sidebarCollapsed ? 'true' : undefined}
      inert={sidebarCollapsed}
    >
      <div className={styles.panel}>
        <div className={styles.windowDrag}>
          {onToggleCollapse ? (
            <button
              type="button"
              className={styles.collapseBtn}
              aria-label={t('nav.sidebar.hide')}
              title={
                sidebarShortcut
                  ? t('nav.sidebar.hideTitle', { shortcut: sidebarShortcut })
                  : t('nav.sidebar.hide')
              }
              onClick={onToggleCollapse}
            >
              <PanelLeftClose size={15} aria-hidden="true" />
            </button>
          ) : null}
        </div>
        <div className={styles.brand}>
          <img className={styles.brandFace} src={velaFaceUrl} alt="" />
          <Wordmark />
        </div>
        <div className={styles.controls}>
          <button
            type="button"
            className={styles.searchTrigger}
            aria-label={t('nav.sidebar.searchAria')}
            onClick={(event) => {
              event.currentTarget.focus()
              onOpenPalette()
            }}
          >
            <Search size={13} aria-hidden="true" />
            <span className={styles.searchLabel}>
              <TurningText text={t('nav.sidebar.searchLabel')} delayMs={25} />
            </span>
            <span className={styles.searchShortcut} aria-hidden="true">
              {paletteShortcut}
            </span>
          </button>
          <button
            type="button"
            className={styles.newIconBtn}
            aria-label={t('nav.sidebar.newSession')}
            title={t('nav.sidebar.newSessionTitle', {
              shortcut: newSessionShortcut,
            })}
            onClick={onNewSession}
          >
            <SquarePen size={14} aria-hidden="true" />
          </button>
        </div>
        <LayoutGroup id="sidebar-nav">
          <SidebarJumpContext.Provider
            value={{
              showBadges: effectiveShowJumpBadges,
              projectJumpCount,
            }}
          >
            <motion.div layoutScroll className={styles.inner}>
              <nav
                className={styles.nav}
                aria-label={t('nav.sidebar.pagesAria')}
              >
                <Row
                  icon={<House size={15} />}
                  label={t('nav.page.home')}
                  labelDelayMs={40}
                  current={current === 'home'}
                  pill
                  pillDependency={current}
                  badge={needsCount}
                  onClick={onHome}
                />
                {onUsage ? (
                  <Row
                    icon={<BarChart3 size={15} />}
                    label={t('nav.page.usage')}
                    labelDelayMs={55}
                    current={current === 'usage'}
                    pill
                    pillDependency={current}
                    hint={
                      usageTodayTokens && usageTodayTokens > 0
                        ? formatCompactTokens(usageTodayTokens)
                        : undefined
                    }
                    onClick={onUsage}
                  />
                ) : null}
                <Row
                  icon={<Clock size={15} />}
                  label={t('nav.page.routines')}
                  labelDelayMs={75}
                  current={current === 'routines'}
                  pill
                  pillDependency={current}
                  onClick={onRoutines}
                />
                <Row
                  icon={<Bookmark size={15} />}
                  label={t('nav.page.memory')}
                  labelDelayMs={100}
                  current={current === 'memory'}
                  pill
                  pillDependency={current}
                  onClick={onMemory}
                />
              </nav>
              {projectsSection}
              {agentsSection}
            </motion.div>
          </SidebarJumpContext.Provider>
        </LayoutGroup>
        <div className={styles.footer}>
          <UpdateNotice className={styles.larkRow} />
          {footerExtra}
          <div className={styles.footerBottom}>
            <Row
              icon={<SlidersHorizontal size={15} />}
              label={t('nav.page.settings')}
              labelDelayMs={135}
              attentionDot={integrationsAttention > 0}
              title={
                integrationsAttention > 0
                  ? t('nav.sidebar.settingsUpdatesAvailable', {
                      count: integrationsAttention,
                    })
                  : undefined
              }
              hint={settingsShortcut}
              current={current === 'settings'}
              onClick={onSettings}
            />
            {appearance && onUpdateAppearance ? (
              <ThemePopover
                appearance={appearance}
                localePreference={localePreference}
                collapsed={sidebarCollapsed}
                settingsShortcut={settingsShortcut}
                paletteShortcut={paletteShortcut}
                onUpdate={onUpdateAppearance}
                onUpdateLocale={onUpdateLocale}
                onOpenSettings={onOpenAppearanceSettings ?? onSettings}
                onOpenPalette={onOpenPalette}
                onCheckUpdates={onCheckUpdates}
              />
            ) : null}
          </div>
        </div>
      </div>
      {!sidebarCollapsed && onResizeWidth ? (
        <hr
          className={cn(styles.resizer, resizing && styles.resizerDragging)}
          aria-label={t('nav.sidebar.resizeAria')}
          aria-orientation="vertical"
          aria-valuemin={SIDEBAR_MIN_WIDTH}
          aria-valuemax={upperWidth}
          aria-valuenow={resolvedWidth}
          title={t('common.drawer.resizeTitle')}
          tabIndex={0}
          onPointerDown={beginDrag}
          onDoubleClick={resetWidth}
          onKeyDown={handleResizerKeyDown}
        />
      ) : null}
    </aside>
  )
}
