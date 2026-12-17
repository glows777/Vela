/**
 * Left-sidebar `Agents` section (mounted in `Sidebar`'s `agentsSection` slot)
 * and `SidebarHerdrFooter` status row.
 */

import { ChevronRight, Folder, Pin, Plus } from 'lucide-react'
import { useMemo, useState } from 'react'
import type { ContextMenuItem } from '../../shared/bridge.ts'
import type { HerdrSnapshot, HerdrTerminal } from '../../shared/herdr.ts'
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
import { agentSidebarStyles as styles } from './sidebar-agents-styles.ts'

const SIDEBAR_PILL_ID = 'sidebar-nav-pill'
const COLLAPSED_STORAGE_KEY = 'vela:herdr-sidebar-collapsed'
const BACKGROUND_BUCKET_KEY = '__background__'
const SHELLS_BUCKET_KEY = '__shells__'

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

  const model = useMemo(() => buildHerdrSidebarModel(snapshot), [snapshot])
  const connected = snapshot.connection === 'connected'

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

  const renderAgentRow = (item: HerdrSidebarItem) => {
    const rowId = `agent:${item.terminal.address}`
    const isCurrent = current === rowId
    const isChild = item.depth > 0
    return (
      <li
        key={item.terminal.address}
        className={isChild ? styles.childWrap : undefined}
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
          <span className={styles.engineTag}>{item.engineTag}</span>
        </button>
      </li>
    )
  }

  const bgCollapsed = collapsed[BACKGROUND_BUCKET_KEY] ?? true
  const shellsCollapsed = collapsed[SHELLS_BUCKET_KEY] ?? true
  const killChildCount = confirmKill
    ? herdrDependentChildCount(snapshot, confirmKill.terminal.address)
    : 0

  return (
    <section className={styles.section} aria-label="Agents">
      <div
        className={sidebarStyles.sectionHead}
        data-empty={model.totalLive === 0 ? 'true' : undefined}
      >
        <h2 className={sidebarStyles.label}>Agents</h2>
        <button
          type="button"
          className={sidebarStyles.add}
          aria-label="New agent"
          title={connected ? 'New agent' : 'Connect to herdr-core to launch'}
          disabled={!connected}
          onClick={() => onNewAgent()}
        >
          <Plus size={14} aria-hidden="true" />
        </button>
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
                const isCollapsed = collapsed[space.key] ?? false
                return (
                  <div key={space.key} className={styles.spaceGroup}>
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
                        onClick={() => toggleKey(space.key, false)}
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
                        onClick={() => toggleKey(space.key, false)}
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
                      <ul className={styles.agentList}>
                        {space.items.map(renderAgentRow)}
                      </ul>
                    </Collapsible>
                  </div>
                )
              })}
            </div>
          ))}

          {model.background.length > 0 ? (
            <div>
              <button
                type="button"
                className={styles.bucketBtn}
                aria-expanded={!bgCollapsed}
                onClick={() => toggleKey(BACKGROUND_BUCKET_KEY, true)}
              >
                <ChevronRight
                  size={12}
                  className={styles.chevron}
                  data-open={!bgCollapsed}
                  aria-hidden="true"
                />
                <span>Background</span>
                <span className={styles.bucketCount}>
                  {model.background.length}
                </span>
              </button>
              <Collapsible
                open={!bgCollapsed}
                className={styles.collapsible}
                innerClassName={styles.collapsibleInner}
              >
                <ul className={styles.agentList}>
                  {model.background.map(renderAgentRow)}
                </ul>
              </Collapsible>
            </div>
          ) : null}

          {model.shells.length > 0 ? (
            <div>
              <button
                type="button"
                className={styles.bucketBtn}
                aria-expanded={!shellsCollapsed}
                onClick={() => toggleKey(SHELLS_BUCKET_KEY, true)}
              >
                <ChevronRight
                  size={12}
                  className={styles.chevron}
                  data-open={!shellsCollapsed}
                  aria-hidden="true"
                />
                <span>Shells</span>
                <span className={styles.bucketCount}>
                  {model.shells.length}
                </span>
              </button>
              <Collapsible
                open={!shellsCollapsed}
                className={styles.collapsible}
                innerClassName={styles.collapsibleInner}
              >
                <ul className={styles.agentList}>
                  {model.shells.map(renderAgentRow)}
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
              ? `Close “${herdrDisplayTitle(confirmKill.terminal)}” (${confirmKill.terminal.address})? This ends the process and ${killChildCount} dependent child ${killChildCount === 1 ? 'terminal' : 'terminals'}.`
              : `Close “${herdrDisplayTitle(confirmKill.terminal)}” (${confirmKill.terminal.address})? This ends the process and any dependent child terminals.`
          }
          trigger={confirmKill.trigger}
          onCancel={() => setConfirmKill(undefined)}
          onConfirm={() => void handleConfirmKill()}
        />
      ) : null}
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
