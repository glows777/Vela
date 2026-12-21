/**
 * Borderless 52px topbar for `HerdrChatView`: sidebar toggle, editable title
 * (double-click or hover `Pencil`), remote machine pill, background-tasks popover,
 * `[ 1 | 2 ]` pane switcher, `[ Chat | Terminal ]` mode segmented switch, direct
 * `Files` / `Changes` / `Commits` inspector triggers, and `⋯` overflow menu.
 */

import {
  AppWindow,
  FileDiff,
  FolderTree,
  GitCommitHorizontal,
  Layers,
  MessageSquare,
  PanelLeft,
  Pencil,
  Terminal as TerminalIcon,
} from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import type { HerdrTerminal } from '../../shared/herdr.ts'
import { AgentIcon, agentDisplayName } from '../components/agent-icon.tsx'
import { cn } from '../ui/cn.ts'
import { useDialogPresence } from '../ui/dialog.tsx'
import { MacSegmented } from '../ui/mac-segmented.tsx'
import { chatStyles as styles } from './herdr-chat-styles.ts'
import type { HerdrTabPaneInfo } from './herdr-tab-panes.ts'
import { HerdrTopbarMenu } from './herdr-topbar-menu.tsx'
import type { HerdrDrawerTab, HerdrViewMode } from './view-helpers.ts'

function HerdrBgTasksPopover({
  entries,
}: {
  entries: readonly (readonly [string, HerdrTerminal['records'][string]])[]
}) {
  const [open, setOpen] = useState(false)
  const wrapRef = useRef<HTMLDivElement>(null)
  const { present, contentRef } = useDialogPresence(open, 105)

  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: MouseEvent) => {
      if (
        wrapRef.current &&
        event.target instanceof Node &&
        !wrapRef.current.contains(event.target)
      ) {
        setOpen(false)
      }
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false)
    }
    window.addEventListener('mousedown', onPointerDown)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('mousedown', onPointerDown)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [open])

  return (
    <div ref={wrapRef} className={styles.bgTasksWrap}>
      <button
        type="button"
        className={styles.bgTasksBtn}
        aria-expanded={open}
        onClick={() => setOpen((prev) => !prev)}
      >
        <Layers size={11} aria-hidden="true" />
        <span>
          {entries.length} {entries.length === 1 ? 'bg task' : 'bg tasks'}
        </span>
      </button>
      {present ? (
        <div
          ref={contentRef}
          data-state={open ? 'open' : 'closed'}
          aria-hidden={!open || undefined}
          inert={!open}
          className={cn('vela-dropdown origin-top-left', styles.bgTasksPopover)}
          role="dialog"
          aria-label="Background tasks"
        >
          <div className={styles.bgTasksHeader}>
            Background tasks ({entries.length})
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
  onCopyAddress,
  onRename,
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
  herdrAppAvailable: boolean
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
  onCopyAddress: () => void
  onRename: () => void
}) {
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
            aria-label="Show sidebar"
            title={`Show sidebar (${isMac ? '⌘\\' : 'Ctrl+\\'})`}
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
              title={`${title} (double-click to rename)`}
              onDoubleClick={onRename}
            >
              {title}
            </h1>
            <button
              type="button"
              className={styles.renameBtn}
              aria-label="Rename agent"
              title="Rename agent"
              onClick={onRename}
            >
              <Pencil size={12} aria-hidden="true" />
            </button>
            {terminal.state !== 'live' ? (
              <span
                className={styles.machinePill}
                data-herdr-finished-badge="true"
                title="Terminal has finished"
              >
                Finished
              </span>
            ) : null}
            {terminal.machine !== null ? (
              <span
                className={styles.machinePill}
                title={`Remote machine: ${terminal.machine}`}
              >
                {terminal.machine}
              </span>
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
          <fieldset className={styles.paneSwitcher} aria-label="Tab panes">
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
                  title={`Pane ${pane.index}: ${pane.title}`}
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
          <MacSegmented<HerdrViewMode>
            label="View mode"
            value={viewMode}
            onChange={onChangeViewMode}
            className={styles.modeSwitch}
            options={[
              {
                value: 'chat',
                label: 'Chat',
                icon: <MessageSquare size={12.5} aria-hidden="true" />,
                title: `Chat (${shortcutHint})`,
              },
              {
                value: 'terminal',
                label: 'Terminal',
                icon: <TerminalIcon size={12.5} aria-hidden="true" />,
                title: `Terminal (${shortcutHint})`,
              },
            ]}
          />
        ) : null}

        {showModeSwitch || showTabPanes ? (
          <span className={styles.topbarDivider} aria-hidden="true" />
        ) : null}

        {artifactCount > 0 ? (
          <button
            type="button"
            className={styles.inspectorBtn}
            aria-label={`Artifacts (${artifactCount})`}
            title="Artifacts"
            data-inspector-trigger="artifacts"
            data-active={effectiveDrawer === 'artifacts' ? 'true' : undefined}
            aria-pressed={effectiveDrawer === 'artifacts'}
            onClick={() => onToggleDrawer('artifacts')}
          >
            <AppWindow size={14} aria-hidden="true" />
            <span className="hidden @[560px]:inline">Artifacts</span>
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
          aria-label="Files"
          title="Files"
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
          aria-label="Changes"
          title="Changes"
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
          aria-label="Commits"
          title="Commits"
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
          herdrAppAvailable={herdrAppAvailable}
          showModeSwitch={showModeSwitch}
          isMac={isMac}
          openFolderTerminalLabel={openFolderTerminalLabel}
          onOpenInHerdr={onOpenInHerdr}
          onOpenFolderInTerminal={onOpenFolderInTerminal}
          onToggleViewMode={onToggleViewMode}
          onCopyAddress={onCopyAddress}
        />
      </div>
    </header>
  )
}
