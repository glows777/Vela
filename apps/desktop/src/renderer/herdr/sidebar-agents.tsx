/**
 * Left-sidebar `Agents` section (mounted in `Sidebar`'s `agentsSection` slot)
 * and `SidebarHerdrFooter` status row.
 */

import { ChevronRight, Folder, Pin, Plus, Terminal } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import type { ContextMenuItem } from '../../shared/bridge.ts'
import type { HerdrSnapshot, HerdrTerminal } from '../../shared/herdr.ts'
import {
  AgentIcon,
  agentDisplayName,
  isKnownAgentIconEngine,
} from '../components/agent-icon.tsx'
import { errorMessage } from '../errors.ts'
import { styles as sidebarStyles } from '../frame/sidebar-styles.ts'
import { cn } from '../ui/cn.ts'
import { Collapsible } from '../ui/collapsible.tsx'
import { ConfirmDialog } from '../ui/confirm-dialog.tsx'
import { NavPill } from '../ui/nav-pill.tsx'
import { vela } from '../vela.ts'
import {
  buildHerdrSidebarModel,
  type HerdrSidebarItem,
  herdrDependentChildCount,
  herdrDisplayTitle,
  herdrFooterSummary,
} from './herdr-sidebar-model.ts'
import { getHerdrBridge } from './herdr-store.ts'
import type { NewAgentPrefill } from './new-agent-dialog.tsx'
import { RenameAgentDialog } from './rename-agent-dialog.tsx'
import { agentSidebarStyles as styles } from './sidebar-agents-styles.ts'

const SIDEBAR_PILL_ID = 'sidebar-nav-pill'
const COLLAPSED_STORAGE_KEY = 'vela:herdr-sidebar-collapsed'
const OTHER_BUCKET_KEY = '__other__'

function loadCollapsedState(): Record<string, boolean> {
  if (typeof localStorage === 'undefined') return {}
  try {
    const raw = localStorage.getItem(COLLAPSED_STORAGE_KEY)
    if (!raw) return {}
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {}
    }
    const out: Record<string, boolean> = {}
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'boolean') out[k] = v
    }
    return out
  } catch {
    return {}
  }
}

function saveCollapsedState(state: Record<string, boolean>): void {
  if (typeof localStorage === 'undefined') return
  try {
    localStorage.setItem(COLLAPSED_STORAGE_KEY, JSON.stringify(state))
  } catch {
    // Ignore storage quota or sandbox errors.
  }
}

function machineDotClass(state: string): string {
  if (state === 'connected') return styles.machineDotOnline
  if (state === 'needs_login') return styles.machineDotWarn
  return styles.machineDotOffline
}

export function SidebarAgents({
  snapshot,
  current,
  onSelectAgent,
  onNewAgent,
}: {
  snapshot: HerdrSnapshot
  current: string
  onSelectAgent: (address: string) => void
  onNewAgent: (prefill?: NewAgentPrefill) => void
}) {
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>(() =>
    loadCollapsedState(),
  )
  const [actionError, setActionError] = useState<string | null>(null)
  const [confirmKill, setConfirmKill] = useState<{
    terminal: HerdrTerminal
    trigger: HTMLButtonElement
  }>()
  const [renameTarget, setRenameTarget] = useState<HerdrTerminal | null>(null)

  const model = useMemo(() => buildHerdrSidebarModel(snapshot), [snapshot])
  const connected = snapshot.connection === 'connected'
  const lastAutoExpandedRef = useRef('')

  const activeContainer = useMemo(() => {
    if (!current.startsWith('agent:')) return null
    const targetAddr = current.slice('agent:'.length)
    for (const machineGroup of model.machines) {
      for (const space of machineGroup.spaces) {
        const inAgents = space.items.some(
          (item) => item.terminal.address === targetAddr,
        )
        const inTerminals = space.terminals.some(
          (item) => item.terminal.address === targetAddr,
        )
        if (inAgents || inTerminals) {
          return {
            sig: `${current}|${space.key}|${inTerminals ? 't' : 'a'}`,
            keys: inTerminals
              ? [space.key, `${space.key}::terminals`]
              : [space.key],
          }
        }
      }
    }
    if (model.other.some((item) => item.terminal.address === targetAddr)) {
      return {
        sig: `${current}|${OTHER_BUCKET_KEY}`,
        keys: [OTHER_BUCKET_KEY],
      }
    }
    return null
  }, [current, model])

  // Auto-expand the containing space / `Terminals` sub-section ONLY when selection
  // or its containing group actually changes, preserving manual collapses across snapshot ticks.
  useEffect(() => {
    if (!activeContainer) {
      lastAutoExpandedRef.current = ''
      return
    }
    if (lastAutoExpandedRef.current === activeContainer.sig) return
    lastAutoExpandedRef.current = activeContainer.sig
    setCollapsed((prev) => {
      let changed = false
      const next = { ...prev }
      for (const key of activeContainer.keys) {
        if (next[key] === true) {
          delete next[key]
          changed = true
        }
      }
      if (!changed) return prev
      saveCollapsedState(next)
      return next
    })
  }, [activeContainer])

  const toggleKey = (key: string, defaultCollapsed: boolean) => {
    setCollapsed((prev) => {
      const currentlyCollapsed = prev[key] ?? defaultCollapsed
      const next = { ...prev, [key]: !currentlyCollapsed }
      saveCollapsedState(next)
      return next
    })
  }

  const handleAgentContextMenu = async (
    item: HerdrSidebarItem,
    trigger: HTMLButtonElement,
  ) => {
    const bridge = getHerdrBridge()
    if (!bridge) return
    const { terminal, pinned } = item
    const items: ContextMenuItem[] = [
      ...(snapshot.herdrAppAvailable
        ? [{ id: 'open-herdr', label: 'Open in Herdr ↗' }]
        : []),
      { id: 'rename', label: 'Rename…' },
      { id: 'pin', label: pinned ? 'Unpin' : 'Pin' },
      {
        id: 'mark-unread',
        label: 'Mark unread',
        enabled: terminal.turn > 0,
      },
      { type: 'separator' },
      { id: 'copy-address', label: 'Copy address' },
      { id: 'interrupt', label: 'Interrupt' },
      { type: 'separator' },
      { id: 'kill', label: 'Close / Kill' },
    ]
    const action = await vela.showContextMenu(items)
    if (!action) return
    setActionError(null)
    try {
      if (action === 'open-herdr') {
        await bridge.openInHerdr(terminal.address)
      } else if (action === 'rename') {
        setRenameTarget(terminal)
      } else if (action === 'pin') {
        await bridge.setPinned(terminal.address, !pinned)
      } else if (action === 'mark-unread') {
        if (terminal.turn > 0) await bridge.markUnread(terminal.address)
      } else if (action === 'copy-address') {
        await vela.copyMessageCode(terminal.address)
      } else if (action === 'interrupt') {
        await bridge.interrupt(terminal.address)
      } else if (action === 'kill') {
        setConfirmKill({ terminal, trigger })
      }
    } catch (cause) {
      setActionError(errorMessage(cause))
    }
  }

  const handleConfirmKill = async () => {
    const target = confirmKill
    setConfirmKill(undefined)
    if (!target) return
    const bridge = getHerdrBridge()
    if (!bridge) return
    setActionError(null)
    try {
      await bridge.kill(target.terminal.address)
    } catch (cause) {
      setActionError(errorMessage(cause))
    }
  }

  const renderAgentRow = (
    item: HerdrSidebarItem,
    index: number,
    list: readonly HerdrSidebarItem[],
  ) => {
    const rowId = `agent:${item.terminal.address}`
    const isCurrent = current === rowId
    const isPaneChild = item.paneDepth > 0
    const isChild = item.depth > 0
    const next = list[index + 1]
    const isLastPaneSibling =
      !next || next.paneDepth === 0 || next.tabKey !== item.tabKey
    const wrapClass = isPaneChild
      ? isLastPaneSibling
        ? styles.paneChildLast
        : styles.paneChildMid
      : isChild
        ? styles.childWrap
        : undefined
    return (
      <li
        key={item.terminal.address}
        className={wrapClass}
        data-pane-depth={item.paneDepth}
        data-tab-key={item.tabKey}
      >
        <button
          type="button"
          className={cn(styles.agentRow, isChild && styles.agentRowChild)}
          aria-current={isCurrent ? 'page' : undefined}
          title={`${item.title} (${item.terminal.address})`}
          onClick={() => onSelectAgent(item.terminal.address)}
          onContextMenu={(event) => {
            event.preventDefault()
            void handleAgentContextMenu(item, event.currentTarget)
          }}
        >
          {isCurrent ? (
            <NavPill
              layoutId={SIDEBAR_PILL_ID}
              dependency={current}
              className={sidebarStyles.navPill}
            />
          ) : null}
          <span
            className={cn(styles.dot, styles[`dot_${item.tone}`])}
            aria-hidden="true"
          />
          <span className={styles.agentTitle}>{item.title}</span>
          {item.pinned ? (
            <Pin size={10} className={styles.pinIcon} aria-label="Pinned" />
          ) : null}
          {isKnownAgentIconEngine(item.engineTag) ? (
            <>
              <AgentIcon
                engine={item.engineTag}
                size={13}
                className={styles.engineIcon}
                title={agentDisplayName(item.engineTag)}
              />
              <span className={sidebarStyles.srOnly}>
                {agentDisplayName(item.engineTag)}
              </span>
            </>
          ) : (
            <span className={styles.engineTag}>{item.engineTag}</span>
          )}
        </button>
      </li>
    )
  }

  const renderTerminalRow = (item: HerdrSidebarItem) => {
    const rowId = `agent:${item.terminal.address}`
    const isCurrent = current === rowId
    return (
      <li key={item.terminal.address}>
        <button
          type="button"
          className={styles.terminalRow}
          data-terminal-kind={item.kind}
          aria-current={isCurrent ? 'page' : undefined}
          title={`${item.title} (${item.terminal.address})`}
          onClick={() => onSelectAgent(item.terminal.address)}
          onContextMenu={(event) => {
            event.preventDefault()
            void handleAgentContextMenu(item, event.currentTarget)
          }}
        >
          {isCurrent ? (
            <NavPill
              layoutId={SIDEBAR_PILL_ID}
              dependency={current}
              className={sidebarStyles.navPill}
            />
          ) : null}
          <Terminal size={12} className={styles.termIcon} aria-hidden="true" />
          <span className={styles.agentTitle}>{item.title}</span>
          {item.pinned ? (
            <Pin size={10} className={styles.pinIcon} aria-label="Pinned" />
          ) : null}
          <span className={styles.engineTag}>{item.engineTag}</span>
        </button>
      </li>
    )
  }

  const hasCurrentInOther = model.other.some(
    (item) => current === `agent:${item.terminal.address}`,
  )
  const otherCollapsed = collapsed[OTHER_BUCKET_KEY] ?? !hasCurrentInOther
  const killChildCount = confirmKill
    ? herdrDependentChildCount(snapshot, confirmKill.terminal.address)
    : 0
  const liveRenameTarget = renameTarget
    ? (snapshot.terminals.find((t) => t.address === renameTarget.address) ??
      renameTarget)
    : null

  return (
    <section className={styles.section} aria-label="Agents">
      <div
        className={sidebarStyles.sectionHead}
        data-empty={model.totalLive === 0 ? 'true' : undefined}
      >
        <h2 className={sidebarStyles.label}>Agents</h2>
        {connected ? (
          <button
            type="button"
            className={sidebarStyles.add}
            aria-label="New agent"
            title="New agent"
            onClick={() => onNewAgent()}
          >
            <Plus size={14} aria-hidden="true" />
          </button>
        ) : null}
      </div>

      {actionError ? (
        <p className={styles.error} role="alert" title={actionError}>
          {actionError}
        </p>
      ) : null}

      {snapshot.connection === 'disabled' ? (
        <p className={sidebarStyles.empty}>No live agents.</p>
      ) : !connected ? (
        <div className={styles.offlineBox}>
          <p className={styles.offlineTitle}>herdr-core is not running</p>
          <p className={styles.offlineHint}>
            Start with <code className={styles.code}>hc server start</code> or
            open Herdr.
          </p>
        </div>
      ) : model.totalLive === 0 ? (
        <p className={sidebarStyles.empty}>No live agents.</p>
      ) : (
        <>
          {model.machines.map((machineGroup) => (
            <div
              key={machineGroup.machine ?? '__local__'}
              className={styles.machineGroup}
            >
              {!machineGroup.isLocal && machineGroup.machine ? (
                <div
                  className={styles.machineHead}
                  title={`${machineGroup.machine} · ${machineGroup.state}${machineGroup.host ? ` (${machineGroup.host})` : ''}`}
                >
                  <span
                    className={cn(
                      styles.machineDot,
                      machineDotClass(machineGroup.state),
                    )}
                    aria-hidden="true"
                  />
                  <span className={styles.machineName}>
                    {machineGroup.machine}
                  </span>
                </div>
              ) : null}

              {machineGroup.spaces.map((space) => {
                const isTerminalOnly =
                  space.items.length === 0 && space.terminals.length > 0
                const hasCurrentAgent = space.items.some(
                  (item) => current === `agent:${item.terminal.address}`,
                )
                const hasCurrentTerminal = space.terminals.some(
                  (item) => current === `agent:${item.terminal.address}`,
                )
                const defaultSpaceCollapsed =
                  isTerminalOnly && !hasCurrentAgent && !hasCurrentTerminal
                const isCollapsed =
                  collapsed[space.key] ?? defaultSpaceCollapsed
                const terminalsKey = `${space.key}::terminals`
                const isTerminalsCollapsed =
                  collapsed[terminalsKey] ?? !hasCurrentTerminal
                return (
                  <div
                    key={space.key}
                    className={styles.spaceGroup}
                    data-space-id={space.spaceId}
                  >
                    <div className={styles.spaceRow}>
                      <button
                        type="button"
                        className={styles.chevronBtn}
                        aria-label={
                          isCollapsed
                            ? `Expand ${space.name}`
                            : `Collapse ${space.name}`
                        }
                        aria-expanded={!isCollapsed}
                        onClick={() =>
                          toggleKey(space.key, defaultSpaceCollapsed)
                        }
                      >
                        <ChevronRight
                          size={12}
                          className={styles.chevron}
                          data-open={!isCollapsed}
                          aria-hidden="true"
                        />
                      </button>
                      <button
                        type="button"
                        className={styles.spaceToggle}
                        title={space.folder ?? space.name}
                        onClick={() =>
                          toggleKey(space.key, defaultSpaceCollapsed)
                        }
                      >
                        <Folder
                          size={13}
                          className={styles.spaceIcon}
                          aria-hidden="true"
                        />
                        <span className={styles.spaceName}>{space.name}</span>
                      </button>
                      <button
                        type="button"
                        className={styles.spaceAdd}
                        aria-label={`New agent in ${space.name}`}
                        title={`New agent in ${space.name}`}
                        onClick={() =>
                          onNewAgent({
                            machine: machineGroup.machine,
                            cwd: space.folder ?? undefined,
                            ...(space.realSpaceId
                              ? { spaceId: space.realSpaceId }
                              : {}),
                          })
                        }
                      >
                        <Plus size={12} aria-hidden="true" />
                      </button>
                    </div>
                    <Collapsible
                      open={!isCollapsed}
                      className={styles.collapsible}
                      innerClassName={styles.collapsibleInner}
                    >
                      {space.items.length > 0 ? (
                        <ul className={styles.agentList}>
                          {space.items.map(renderAgentRow)}
                        </ul>
                      ) : null}
                      {space.terminals.length > 0 ? (
                        <div className={styles.terminalsGroup}>
                          <button
                            type="button"
                            className={styles.terminalsBtn}
                            aria-expanded={!isTerminalsCollapsed}
                            onClick={() =>
                              toggleKey(terminalsKey, !hasCurrentTerminal)
                            }
                          >
                            <ChevronRight
                              size={11}
                              className={styles.chevron}
                              data-open={!isTerminalsCollapsed}
                              aria-hidden="true"
                            />
                            <span>Terminals</span>
                            <span className={styles.bucketCount}>
                              {space.terminals.length}
                            </span>
                          </button>
                          <Collapsible
                            open={!isTerminalsCollapsed}
                            className={styles.collapsible}
                            innerClassName={styles.collapsibleInner}
                          >
                            <ul className={styles.agentList}>
                              {space.terminals.map(renderTerminalRow)}
                            </ul>
                          </Collapsible>
                        </div>
                      ) : null}
                    </Collapsible>
                  </div>
                )
              })}
            </div>
          ))}

          {model.other.length > 0 ? (
            <div>
              <button
                type="button"
                className={styles.bucketBtn}
                aria-expanded={!otherCollapsed}
                onClick={() => toggleKey(OTHER_BUCKET_KEY, !hasCurrentInOther)}
              >
                <ChevronRight
                  size={12}
                  className={styles.chevron}
                  data-open={!otherCollapsed}
                  aria-hidden="true"
                />
                <span>Other</span>
                <span className={styles.bucketCount}>{model.other.length}</span>
              </button>
              <Collapsible
                open={!otherCollapsed}
                className={styles.collapsible}
                innerClassName={styles.collapsibleInner}
              >
                <ul className={styles.agentList}>
                  {model.other.map((item, idx, list) =>
                    item.kind === 'agent'
                      ? renderAgentRow(item, idx, list)
                      : renderTerminalRow(item),
                  )}
                </ul>
              </Collapsible>
            </div>
          ) : null}
        </>
      )}

      {confirmKill ? (
        <ConfirmDialog
          title="Close agent"
          description={
            killChildCount > 0
              ? `Close “${herdrDisplayTitle(confirmKill.terminal, snapshot)}” (${confirmKill.terminal.address})? This ends the process and ${killChildCount} dependent child ${killChildCount === 1 ? 'terminal' : 'terminals'}.`
              : `Close “${herdrDisplayTitle(confirmKill.terminal, snapshot)}” (${confirmKill.terminal.address})? This ends the process and any dependent child terminals.`
          }
          trigger={confirmKill.trigger}
          onCancel={() => setConfirmKill(undefined)}
          onConfirm={() => void handleConfirmKill()}
        />
      ) : null}

      <RenameAgentDialog
        open={liveRenameTarget !== null}
        terminal={liveRenameTarget}
        initialTitle={
          liveRenameTarget ? herdrDisplayTitle(liveRenameTarget, snapshot) : ''
        }
        onOpenChange={(open) => {
          if (!open) setRenameTarget(null)
        }}
      />
    </section>
  )
}

export function SidebarHerdrFooter({
  snapshot,
  onOpenSettings,
}: {
  snapshot: HerdrSnapshot
  onOpenSettings: () => void
}) {
  if (snapshot.connection === 'disabled') return null
  const connected = snapshot.connection === 'connected'
  const { liveCount, hostCount } = herdrFooterSummary(snapshot)
  const rightLabel = connected
    ? `${hostCount} ${hostCount === 1 ? 'host' : 'hosts'} · ${liveCount}`
    : 'offline'
  return (
    <button
      type="button"
      className={sidebarStyles.larkRow}
      data-connected={connected}
      title={snapshot.error || 'Open Herdr settings'}
      onClick={onOpenSettings}
    >
      <span className={sidebarStyles.connectionDot} aria-hidden="true" />
      <span className={sidebarStyles.larkText}>Herdr</span>
      <span className={sidebarStyles.larkGroups}>{rightLabel}</span>
    </button>
  )
}
