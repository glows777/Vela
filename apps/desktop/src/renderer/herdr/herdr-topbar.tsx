/**
 * Borderless 52px topbar for `HerdrChatView`: sidebar toggle, editable title
 * (double-click or hover `Pencil`), remote machine pill, background-tasks popover,
 * and `Changes` / `Terminal` / `Open in Herdr` controls.
 */

import {
  ExternalLink,
  GitCompareArrows,
  Layers,
  PanelLeft,
  Pencil,
  Terminal as TerminalIcon,
} from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import type { HerdrTerminal } from '../../shared/herdr.ts'
import { AgentIcon, agentDisplayName } from '../components/agent-icon.tsx'
import { chatStyles as styles } from './herdr-chat-styles.ts'
import type { HerdrTabPaneInfo } from './herdr-tab-panes.ts'
import type { HerdrDrawerTab } from './view-helpers.ts'

export function HerdrTopbar({
  terminal,
  engine,
  title,
  subtitle,
  cwd,
  isGuiChat,
  effectiveDrawer,
  herdrAppAvailable,
  sidebarCollapsed,
  isMac,
  tabPanes,
  onSelectTerminal,
  onToggleSidebar,
  onToggleDrawer,
  onOpenInHerdr,
  onRename,
}: {
  terminal: HerdrTerminal
  engine?: string
  title: string
  subtitle: string
  cwd: string
  isGuiChat: boolean
  effectiveDrawer: HerdrDrawerTab | null
  herdrAppAvailable: boolean
  sidebarCollapsed: boolean
  isMac: boolean
  tabPanes?: readonly HerdrTabPaneInfo[]
  onSelectTerminal?: (address: string) => void
  onToggleSidebar?: () => void
  onToggleDrawer: (tab: HerdrDrawerTab) => void
  onOpenInHerdr: () => void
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
                {recordsOpen ? (
                  <div
                    className={styles.bgTasksPopover}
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
        {tabPanes && tabPanes.length > 1 && onSelectTerminal ? (
          <fieldset className={styles.paneSwitcher} aria-label="Tab panes">
            {tabPanes.map((pane) => {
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
                    if (!active) onSelectTerminal(pane.address)
                  }}
                >
                  {pane.index}
                </button>
              )
            })}
          </fieldset>
        ) : null}
        <button
          type="button"
          className={styles.toggleBtn}
          title="Changes"
          data-active={effectiveDrawer === 'changes' ? 'true' : undefined}
          aria-pressed={effectiveDrawer === 'changes'}
          onClick={() => onToggleDrawer('changes')}
        >
          <GitCompareArrows size={14} aria-hidden="true" />
          <span className={styles.toggleLabel}>Changes</span>
        </button>
        {isGuiChat && terminal.state === 'live' ? (
          <button
            type="button"
            className={styles.toggleBtn}
            title="Terminal"
            data-active={effectiveDrawer === 'terminal' ? 'true' : undefined}
            aria-pressed={effectiveDrawer === 'terminal'}
            onClick={() => onToggleDrawer('terminal')}
          >
            <TerminalIcon size={14} aria-hidden="true" />
            <span className={styles.toggleLabel}>Terminal</span>
          </button>
        ) : null}
        {herdrAppAvailable ? (
          <button
            type="button"
            className={styles.toggleBtn}
            title="Open in Herdr"
            onClick={onOpenInHerdr}
          >
            <span className={styles.toggleLabel}>Open in Herdr</span>
            <ExternalLink size={13} aria-hidden="true" />
          </button>
        ) : null}
      </div>
    </header>
  )
}
