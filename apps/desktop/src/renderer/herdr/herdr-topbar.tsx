/**
 * Borderless 52px topbar for `HerdrChatView`: sidebar toggle, editable title
 * (double-click or hover `Pencil`), remote machine pill, background-tasks popover,
 * `[ 1 | 2 ]` pane switcher, `[ Chat | Terminal ]` mode segmented switch, direct
 * `Files` / `Changes` / `Commits` inspector triggers, and `⋯` overflow menu.
 */

import {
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

export function HerdrTopbar({
  terminal,
  engine,
  title,
  subtitle,
  cwd,
  isGuiChat,
  viewMode,
  effectiveDrawer,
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
  onCopyAddress: () => void
  onRename: () => void
}) {
  const [recordsOpen, setRecordsOpen] = useState(false)
  const [trackedAddress, setTrackedAddress] = useState(terminal.address)
  const recordsRef = useRef<HTMLDivElement>(null)

  if (trackedAddress !== terminal.address) {
    setTrackedAddress(terminal.address)
    setRecordsOpen(false)
  }

  useEffect(() => {
    if (!recordsOpen) return
    const onPointerDown = (event: MouseEvent) => {
      if (
        recordsRef.current &&
        event.target instanceof Node &&
        !recordsRef.current.contains(event.target)
      ) {
        setRecordsOpen(false)
      }
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setRecordsOpen(false)
    }
    window.addEventListener('mousedown', onPointerDown)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('mousedown', onPointerDown)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [recordsOpen])

  const recordEntries = useMemo(
    () => Object.entries(terminal.records),
    [terminal.records],
  )
  const recordsVisible = recordsOpen && recordEntries.length > 0
  if (recordsOpen && recordEntries.length === 0) {
    setRecordsOpen(false)
  }
  const { present: recordsPresent, contentRef: recordsPopoverRef } =
    useDialogPresence(recordsVisible, 105)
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
              <div ref={recordsRef} className={styles.bgTasksWrap}>
                <button
                  type="button"
                  className={styles.bgTasksBtn}
                  aria-expanded={recordsOpen}
                  onClick={() => setRecordsOpen((open) => !open)}
                >
                  <Layers size={11} aria-hidden="true" />
                  <span>
                    {recordEntries.length}{' '}
                    {recordEntries.length === 1 ? 'bg task' : 'bg tasks'}
                  </span>
                </button>
                {recordsPresent ? (
                  <div
                    ref={recordsPopoverRef}
                    data-state={recordsVisible ? 'open' : 'closed'}
                    aria-hidden={!recordsVisible || undefined}
                    inert={!recordsVisible}
                    className={cn(
                      'vela-dropdown origin-top-left',
                      styles.bgTasksPopover,
                    )}
                    role="dialog"
                    aria-label="Background tasks"
                  >
                    <div className={styles.bgTasksHeader}>
                      Background tasks ({recordEntries.length})
                    </div>
                    {recordEntries.map(([id, record]) => (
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
          terminalAddress={terminal.address}
          herdrAppAvailable={herdrAppAvailable}
          showModeSwitch={showModeSwitch}
          isMac={isMac}
          onOpenInHerdr={onOpenInHerdr}
          onToggleViewMode={onToggleViewMode}
          onCopyAddress={onCopyAddress}
        />
      </div>
    </header>
  )
}
