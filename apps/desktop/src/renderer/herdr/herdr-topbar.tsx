/**
 * Borderless 52px topbar for `HerdrChatView`: sidebar toggle, editable title
 * (double-click or hover `Pencil`), remote machine pill, background-tasks popover,
 * `[ 1 | 2 ]` pane switcher, `[ Chat | Terminal ]` mode segmented switch, direct
 * `Files` / `Changes` / `Commits` inspector triggers, and `⋯` overflow menu.
 */

import {
  AppWindow,
  ChevronDown,
  FileDiff,
  FolderTree,
  GitCommitHorizontal,
  Layers,
  MessageSquare,
  PanelLeft,
  Pencil,
  Terminal as TerminalIcon,
} from 'lucide-react'
import { type ReactNode, useMemo } from 'react'
import type { HerdrOngoingState, HerdrTerminal } from '../../shared/herdr.ts'
import { isBridgeTerminalAddress } from '../../shared/remote-hosts.ts'
import { AgentIcon, agentDisplayName } from '../components/agent-icon.tsx'
import { useI18n } from '../i18n.tsx'
import { cn } from '../ui/cn.ts'
import { useAnchoredPopover } from '../ui/dialog.tsx'
import { MacSegmented } from '../ui/mac-segmented.tsx'
import { chatStyles as styles } from './herdr-chat-styles.ts'
import { HerdrOngoingChip } from './herdr-ongoing-chip.tsx'
import { useHerdrSelector } from './herdr-store.ts'
import type { HerdrTabPaneInfo } from './herdr-tab-panes.ts'
import { HerdrTopbarMenu } from './herdr-topbar-menu.tsx'
import type { HerdrDrawerTab, HerdrViewMode } from './view-helpers.ts'

function HerdrBgTasksPopover({
  entries,
}: {
  entries: readonly (readonly [string, HerdrTerminal['records'][string]])[]
}) {
  const { t } = useI18n()
  const { open, setOpen, wrapRef, present, contentRef } = useAnchoredPopover()

  return (
    <div ref={wrapRef} className={styles.bgTasksWrap}>
      <button
        type="button"
        className={styles.bgTasksBtn}
        aria-expanded={open}
        onClick={() => setOpen((prev) => !prev)}
      >
        <Layers size={11} aria-hidden="true" />
        <span>{t('herdr.topbar.bgTasksCount', { count: entries.length })}</span>
        <ChevronDown size={11} className="opacity-70" aria-hidden="true" />
      </button>
      {present ? (
        <div
          ref={contentRef}
          data-overlay-layer="popover"
          data-state={open ? 'open' : 'closed'}
          aria-hidden={!open || undefined}
          inert={!open}
          className={cn('vela-dropdown origin-top-left', styles.bgTasksPopover)}
          role="dialog"
          aria-label={t('herdr.topbar.bgTasksAria')}
        >
          <div className={styles.bgTasksHeader}>
            {t('herdr.topbar.bgTasksHeader', { count: entries.length })}
          </div>
          {entries.map(([id, record]) => (
            <div key={id} className={styles.bgTaskRow}>
              <div className={styles.bgTaskTitle}>
                <span className="truncate">
                  {record.title || record.app || id}
                </span>
                <span className={styles.bgTaskState}>
                  {record.progress != null
                    ? `${record.state} ${record.progress}%`
                    : record.state}
                </span>
              </div>
              {record.msg ? (
                <span className={styles.bgTaskMsg}>{record.msg}</span>
              ) : null}
            </div>
          ))}
        </div>
      ) : null}
    </div>
  )
}

export type HerdrTopbarSlotCtx = {
  viewMode: HerdrViewMode
  setViewMode: (m: HerdrViewMode) => void
  toggleViewMode: () => void
  isLive: boolean
  isGuiChat: boolean
}

export function HerdrViewModeSwitch({
  viewMode,
  onChangeViewMode,
  shortcutHint,
  className,
}: {
  viewMode: HerdrViewMode
  onChangeViewMode: (mode: HerdrViewMode) => void
  shortcutHint: string
  className?: string
}) {
  const { t } = useI18n()
  return (
    <MacSegmented<HerdrViewMode>
      label={t('herdr.topbar.viewModeAria')}
      value={viewMode}
      onChange={onChangeViewMode}
      className={className}
      options={[
        {
          value: 'chat',
          label: t('herdr.topbar.modeChat'),
          icon: <MessageSquare size={12.5} aria-hidden="true" />,
          title: t('herdr.topbar.modeChatTitle', {
            shortcut: shortcutHint,
          }),
        },
        {
          value: 'terminal',
          label: t('herdr.topbar.modeTerminal'),
          icon: <TerminalIcon size={12.5} aria-hidden="true" />,
          title: t('herdr.topbar.modeTerminalTitle', {
            shortcut: shortcutHint,
          }),
        },
      ]}
    />
  )
}

export function HerdrTopbar({
  terminal,
  engine,
  title,
  subtitle,
  cwd,
  isGuiChat,
  viewMode,
  effectiveDrawer,
  artifactCount = 0,
  changedCount = 0,
  ongoing,
  herdrAppAvailable,
  sidebarCollapsed,
  isMac,
  tabPanes,
  onSelectTerminal,
  onToggleSidebar,
  onChangeViewMode,
  onToggleViewMode,
  onToggleDrawer,
  onOpenInHerdr,
  openFolderTerminalLabel,
  onOpenFolderInTerminal,
  restartingAgent = false,
  onRestartAgent,
  onCopyAddress,
  onRename,
  extraRight,
}: {
  terminal: HerdrTerminal
  engine?: string
  title: string
  subtitle: string
  cwd: string
  isGuiChat: boolean
  viewMode: HerdrViewMode
  effectiveDrawer: HerdrDrawerTab | null
  artifactCount?: number
  changedCount?: number
  ongoing?: HerdrOngoingState
  herdrAppAvailable?: boolean
  sidebarCollapsed: boolean
  isMac: boolean
  tabPanes?: readonly HerdrTabPaneInfo[]
  onSelectTerminal?: (address: string) => void
  onToggleSidebar?: () => void
  onChangeViewMode: (mode: HerdrViewMode) => void
  onToggleViewMode: () => void
  onToggleDrawer: (tab: HerdrDrawerTab) => void
  onOpenInHerdr: () => void
  openFolderTerminalLabel?: string
  onOpenFolderInTerminal?: () => void
  restartingAgent?: boolean
  onRestartAgent?: () => void
  onCopyAddress: () => void
  onRename: () => void
  extraRight?: ReactNode
}) {
  const { t } = useI18n()
  const storeHerdrAppAvailable = useHerdrSelector((s) => s.herdrAppAvailable)
  const resolvedHerdrAppAvailable = isBridgeTerminalAddress(terminal.address)
    ? false
    : (herdrAppAvailable ?? storeHerdrAppAvailable)
  const recordEntries = useMemo(
    () => Object.entries(terminal.records),
    [terminal.records],
  )
  const showTabPanes = Boolean(
    tabPanes && tabPanes.length > 1 && onSelectTerminal,
  )
  const showModeSwitch = isGuiChat && terminal.state === 'live'
  const shortcutHint = isMac ? '⌘J' : 'Ctrl+J'

  return (
    <header
      className={styles.topbar}
      data-sidebar-collapsed={sidebarCollapsed ? 'true' : undefined}
      data-mac={isMac ? 'true' : undefined}
    >
      <div className={styles.topbarLeft}>
        {sidebarCollapsed && onToggleSidebar ? (
          <button
            type="button"
            className={styles.sidebarToggle}
            aria-label={t('herdr.startup.showSidebar')}
            title={t('herdr.startup.showSidebarTitle', {
              shortcut: isMac ? '⌘\\' : 'Ctrl+\\',
            })}
            onClick={onToggleSidebar}
          >
            <PanelLeft size={15} aria-hidden="true" />
          </button>
        ) : null}
        <div className={styles.titleGroup}>
          <div className={styles.titleRow}>
            {engine ? (
              <AgentIcon
                engine={engine}
                size={16}
                title={agentDisplayName(engine)}
              />
            ) : null}
            <h1
              className={styles.title}
              title={t('herdr.topbar.titleRenameHint', { title })}
              onDoubleClick={onRename}
            >
              {title}
            </h1>
            <button
              type="button"
              className={styles.renameBtn}
              aria-label={t('herdr.topbar.renameAgent')}
              title={t('herdr.topbar.renameAgent')}
              onClick={onRename}
            >
              <Pencil size={12} aria-hidden="true" />
            </button>
            {terminal.state !== 'live' ? (
              <span
                className={styles.finishedBadge}
                data-herdr-finished-badge="true"
                title={t('herdr.topbar.finishedTitle')}
              >
                {t('common.status.finished')}
              </span>
            ) : null}
            {terminal.machine !== null ? (
              <span
                className={styles.machinePill}
                title={t('herdr.startup.remoteMachineTitle', {
                  machine: terminal.machine,
                })}
              >
                {terminal.machine}
              </span>
            ) : null}
            {ongoing ? (
              <HerdrOngoingChip key={terminal.address} ongoing={ongoing} />
            ) : null}
            {recordEntries.length > 0 ? (
              <HerdrBgTasksPopover
                key={terminal.address}
                entries={recordEntries}
              />
            ) : null}
          </div>
          {subtitle ? (
            <p className={styles.subtitle} title={cwd}>
              {subtitle}
            </p>
          ) : null}
        </div>
      </div>

      <div className={styles.topbarRight}>
        {showTabPanes ? (
          <fieldset
            className={styles.paneSwitcher}
            aria-label={t('herdr.topbar.tabPanesAria')}
          >
            {tabPanes!.map((pane) => {
              const active = pane.address === terminal.address
              return (
                <button
                  key={pane.address}
                  type="button"
                  className={styles.paneBtn}
                  aria-pressed={active}
                  data-active={active ? 'true' : undefined}
                  data-pane-address={pane.address}
                  title={t('herdr.topbar.paneTitle', {
                    index: pane.index,
                    title: pane.title,
                  })}
                  onClick={() => {
                    if (!active) onSelectTerminal!(pane.address)
                  }}
                >
                  {pane.index}
                </button>
              )
            })}
          </fieldset>
        ) : null}

        {showModeSwitch ? (
          <HerdrViewModeSwitch
            viewMode={viewMode}
            onChangeViewMode={onChangeViewMode}
            shortcutHint={shortcutHint}
            className={styles.modeSwitch}
          />
        ) : null}

        {showModeSwitch || showTabPanes ? (
          <span className={styles.topbarDivider} aria-hidden="true" />
        ) : null}

        {artifactCount > 0 ? (
          <button
            type="button"
            className={styles.inspectorBtn}
            aria-label={t('herdr.topbar.artifactsCountAria', {
              count: artifactCount,
            })}
            title={t('herdr.drawer.title.artifacts')}
            data-inspector-trigger="artifacts"
            data-active={effectiveDrawer === 'artifacts' ? 'true' : undefined}
            aria-pressed={effectiveDrawer === 'artifacts'}
            onClick={() => onToggleDrawer('artifacts')}
          >
            <AppWindow size={14} aria-hidden="true" />
            <span className="hidden @[560px]:inline">
              {t('herdr.drawer.title.artifacts')}
            </span>
            <span
              className={styles.dirtyBadge}
              data-artifact-count={artifactCount}
              aria-hidden="true"
            >
              {artifactCount}
            </span>
          </button>
        ) : null}

        <button
          type="button"
          className={styles.inspectorBtn}
          aria-label={t('herdr.drawer.title.files')}
          title={t('herdr.drawer.title.files')}
          data-inspector-trigger="files"
          data-active={effectiveDrawer === 'files' ? 'true' : undefined}
          aria-pressed={effectiveDrawer === 'files'}
          onClick={() => onToggleDrawer('files')}
        >
          <FolderTree size={14} aria-hidden="true" />
        </button>

        <button
          type="button"
          className={styles.inspectorBtn}
          aria-label={t('herdr.drawer.title.change')}
          title={t('herdr.drawer.title.change')}
          data-inspector-trigger="change"
          data-active={effectiveDrawer === 'change' ? 'true' : undefined}
          aria-pressed={effectiveDrawer === 'change'}
          onClick={() => onToggleDrawer('change')}
        >
          <FileDiff size={14} aria-hidden="true" />
          {changedCount > 0 ? (
            <span
              className={styles.dirtyBadge}
              data-changed-count={changedCount}
              aria-hidden="true"
            >
              {changedCount}
            </span>
          ) : null}
        </button>

        <button
          type="button"
          className={styles.inspectorBtn}
          aria-label={t('herdr.drawer.title.commit')}
          title={t('herdr.drawer.title.commit')}
          data-inspector-trigger="commit"
          data-active={effectiveDrawer === 'commit' ? 'true' : undefined}
          aria-pressed={effectiveDrawer === 'commit'}
          onClick={() => onToggleDrawer('commit')}
        >
          <GitCommitHorizontal size={14} aria-hidden="true" />
        </button>

        <HerdrTopbarMenu
          key={terminal.address}
          terminalAddress={terminal.address}
          herdrAppAvailable={resolvedHerdrAppAvailable}
          showModeSwitch={showModeSwitch}
          isMac={isMac}
          openFolderTerminalLabel={openFolderTerminalLabel}
          restartingAgent={restartingAgent}
          onOpenInHerdr={onOpenInHerdr}
          onOpenFolderInTerminal={onOpenFolderInTerminal}
          onToggleViewMode={onToggleViewMode}
          onRestartAgent={onRestartAgent}
          onCopyAddress={onCopyAddress}
        />
        {extraRight}
      </div>
    </header>
  )
}
