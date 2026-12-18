/**
 * Left-sidebar `Agents` section (mounted in `Sidebar`'s `agentsSection` slot)
 * and `SidebarHerdrFooter` status row.
 */

import {
  BellOff,
  ChevronRight,
  Folder,
  Pin,
  Plus,
  Terminal,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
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
import { Select } from '../ui/select.tsx'
import { StatusMark } from '../ui/status-mark.tsx'
import { vela } from '../vela.ts'
import {
  getHerdrSettingsSnapshot,
  toggleMutedEntry,
  updateHerdrSettings,
  useHerdrSettings,
} from './herdr-settings-store.ts'
import {
  buildHerdrSidebarModel,
  type HerdrSidebarItem,
  type HerdrSidebarModel,
  type HerdrSidebarStatusMark,
  herdrDependentChildCount,
  herdrDisplayTitle,
  herdrFooterSummary,
} from './herdr-sidebar-model.ts'
import {
  buildHerdrStatusSidebarView,
  HERDR_SIDEBAR_SORT_OPTIONS,
  type HerdrSidebarSortMode,
  loadHerdrSidebarSortMode,
  saveHerdrSidebarSortMode,
  sortHerdrSidebarModel,
} from './herdr-sidebar-sort.ts'
import {
  ConfirmCloseSpaceDialog,
  type ConfirmCloseSpaceTarget,
  handleHerdrSpaceContextMenu,
  HerdrStatusSidebarList,
  RenameSpaceDialog,
  type RenameSpaceTarget,
} from './herdr-space-menu.tsx'
import { getHerdrBridge } from './herdr-store.ts'
import type { NewAgentPrefill } from './new-agent-dialog.tsx'
import { RenameAgentDialog } from './rename-agent-dialog.tsx'
import { agentSidebarStyles as styles } from './sidebar-agents-styles.ts'
import { SidebarTerminalsPopover } from './sidebar-terminals-popover.tsx'

const PILL_ID = 'sidebar-nav-pill'
const COLLAPSED_KEY = 'vela:herdr-sidebar-collapsed'
const OTHER_KEY = '__other__'
const STATUS_TERMS_KEY = '__status_terminals__'
const SORT_SHORT_LABELS: Readonly<Record<HerdrSidebarSortMode, string>> = {
  space: 'Space',
  status: 'Status',
  name: 'Name',
}
const COLLAPSIBLE_PROPS = {
  className: styles.collapsible,
  innerClassName: styles.collapsibleInner,
} as const
const MACHINE_DOT: Record<string, string> = {
  connected: styles.machineDotOnline,
  needs_login: styles.machineDotWarn,
}

type SidebarSpace = HerdrSidebarModel['machines'][number]['spaces'][number]
type OpenPopover = {
  spaceKey: string
  anchorEl: HTMLButtonElement
  invokerEl: HTMLButtonElement
}

function loadCollapsed(): Record<string, boolean> {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(COLLAPSED_KEY) ?? '')
    if (!v || typeof v !== 'object' || Array.isArray(v)) return {}
    return Object.fromEntries(
      Object.entries(v).filter(([, x]) => typeof x === 'boolean'),
    ) as Record<string, boolean>
  } catch {
    return {}
  }
}

function rowWrapClass(item: HerdrSidebarItem, next?: HerdrSidebarItem) {
  if (item.kind !== 'agent') return undefined
  if (item.paneDepth === 0) return item.depth > 0 ? styles.childWrap : undefined
  return !next || next.paneDepth === 0 || next.tabKey !== item.tabKey
    ? styles.paneChildLast
    : styles.paneChildMid
}

const chevronIcon = (open: boolean) => (
  <ChevronRight
    size={12}
    className={styles.chevron}
    data-open={open}
    aria-hidden="true"
  />
)

const STATUS_MARK_SR_LABEL: Readonly<Record<HerdrSidebarStatusMark, string>> = {
  thinking: 'Thinking',
  working: 'Working',
  blocked: 'Needs attention',
  done: 'Unread',
}

function renderAgentStatusMark(statusMark: HerdrSidebarStatusMark | null) {
  if (!statusMark) return null
  if (statusMark === 'thinking') {
    return (
      <StatusMark
        state="thinking"
        size={12}
        tone="live"
        className={styles.statusMark}
      />
    )
  }
  return (
    <StatusMark
      state={statusMark}
      size={13}
      tone={statusMark === 'blocked' ? 'accent' : 'live'}
      className={
        statusMark === 'blocked' ? styles.statusMarkBlocked : styles.statusMark
      }
    />
  )
}

export function SidebarAgents(props: {
  snapshot: HerdrSnapshot
  current: string
  onSelectAgent: (address: string) => void
  onNewAgent: (prefill?: NewAgentPrefill) => void
}) {
  const { snapshot, current, onSelectAgent, onNewAgent } = props
  const [collapsed, setCollapsed] = useState(loadCollapsed)
  const [sortMode, setSortMode] = useState<HerdrSidebarSortMode>(
    loadHerdrSidebarSortMode,
  )
  const [openPopover, setOpenPopover] = useState<OpenPopover | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [confirmKill, setConfirmKill] = useState<
    { terminal: HerdrTerminal; trigger: HTMLButtonElement } | undefined
  >()
  const [confirmCloseSpace, setConfirmCloseSpace] = useState<
    ConfirmCloseSpaceTarget | undefined
  >()
  const [renameTarget, setRenameTarget] = useState<HerdrTerminal | null>(null)
  const [renameSpaceTarget, setRenameSpaceTarget] =
    useState<RenameSpaceTarget | null>(null)
  const lastAutoExpandedRef = useRef('')
  const settings = useHerdrSettings()

  const rawModel = useMemo(() => buildHerdrSidebarModel(snapshot), [snapshot])
  const model = useMemo(
    () => sortHerdrSidebarModel(rawModel, sortMode),
    [rawModel, sortMode],
  )
  const statusView = useMemo(
    () =>
      sortMode === 'status' ? buildHerdrStatusSidebarView(rawModel) : null,
    [rawModel, sortMode],
  )
  const mutedTerminalSet = useMemo(
    () => new Set(settings.mutedTerminals),
    [settings.mutedTerminals],
  )
  const mutedSpaceSet = useMemo(
    () => new Set(settings.mutedSpaces),
    [settings.mutedSpaces],
  )
  const allSpaces = useMemo(
    () => model.machines.flatMap((g) => g.spaces),
    [model],
  )
  const connected = snapshot.connection === 'connected'

  const handleSortChange = useCallback((next: HerdrSidebarSortMode) => {
    setSortMode(next)
    saveHerdrSidebarSortMode(next)
    setOpenPopover(null)
  }, [])

  const setCollapsedKey = useCallback(
    (key: string, value: boolean | undefined) =>
      setCollapsed((prev) => {
        if ((value === undefined && !(key in prev)) || prev[key] === value)
          return prev
        const next = { ...prev }
        if (value === undefined) delete next[key]
        else next[key] = value
        try {
          localStorage.setItem(COLLAPSED_KEY, JSON.stringify(next))
        } catch {}
        return next
      }),
    [],
  )

  // Auto-expand the containing space (or Other bucket) only when an AI agent
  // selection changes, preserving manual collapses across snapshot ticks.
  useEffect(() => {
    const addr = current.startsWith('agent:') ? current.slice(6) : ''
    const key = addr
      ? (allSpaces.find((s) => s.items.some((i) => i.terminal.address === addr))
          ?.key ??
        (model.other.some((i) => i.terminal.address === addr) ? OTHER_KEY : ''))
      : ''
    if (!key) {
      lastAutoExpandedRef.current = ''
      return
    }
    const sig = `${current}|${key}`
    if (lastAutoExpandedRef.current === sig) return
    lastAutoExpandedRef.current = sig
    setCollapsedKey(key, undefined)
  }, [current, allSpaces, model.other, setCollapsedKey])

  const openSpace = openPopover
    ? (allSpaces.find(
        (s) => s.key === openPopover.spaceKey && s.terminals.length > 0,
      ) ?? null)
    : null

  useEffect(() => {
    if (openPopover && !openSpace) setOpenPopover(null)
  }, [openPopover, openSpace])

  const closePopover = useCallback(
    (restoreFocus = false) => {
      const invoker = openPopover?.invokerEl
      setOpenPopover(null)
      if (restoreFocus && invoker?.isConnected) invoker.focus()
    },
    [openPopover],
  )

  const togglePopover = (spaceKey: string, invoker: HTMLButtonElement) =>
    setOpenPopover((prev) => {
      if (prev?.spaceKey === spaceKey) return null
      const chip =
        invoker
          .closest('[data-space-row]')
          ?.querySelector<HTMLButtonElement>('[data-terminals-chip]') ?? invoker
      return { spaceKey, anchorEl: chip, invokerEl: invoker }
    })

  const runAction = async (fn: () => Promise<unknown>) => {
    setActionError(null)
    try {
      await fn()
    } catch (cause) {
      setActionError(errorMessage(cause))
    }
  }

  const handleContextMenu = async (
    item: HerdrSidebarItem,
    trigger: HTMLButtonElement,
    popover?: { close: () => void; fallback: HTMLButtonElement | null },
  ) => {
    const bridge = getHerdrBridge()
    if (!bridge) return
    const { terminal, pinned } = item
    const addr = terminal.address
    const isMuted = getHerdrSettingsSnapshot().mutedTerminals.includes(addr)
    const items: ContextMenuItem[] = [
      ...(snapshot.herdrAppAvailable
        ? [{ id: 'open-herdr', label: 'Open in Herdr ↗' }]
        : []),
      { id: 'rename', label: 'Rename…' },
      { id: 'pin', label: pinned ? 'Unpin' : 'Pin' },
      {
        id: 'mute',
        label: isMuted ? 'Unmute notifications' : 'Mute notifications',
      },
      { id: 'mark-unread', label: 'Mark unread', enabled: terminal.turn > 0 },
      { type: 'separator' },
      { id: 'copy-address', label: 'Copy address' },
      { id: 'interrupt', label: 'Interrupt' },
      { type: 'separator' },
      { id: 'kill', label: 'Close / Kill' },
    ]
    const action = await vela.showContextMenu(items)
    if (!action) return
    if (action === 'open-herdr' || action === 'rename' || action === 'kill')
      popover?.close()
    await runAction(async () => {
      if (action === 'open-herdr') await bridge.openInHerdr(addr)
      else if (action === 'rename') setRenameTarget(terminal)
      else if (action === 'pin') await bridge.setPinned(addr, !pinned)
      else if (action === 'mute') {
        const latest = getHerdrSettingsSnapshot()
        await updateHerdrSettings({
          mutedTerminals: toggleMutedEntry(latest.mutedTerminals, addr),
        })
      } else if (action === 'mark-unread' && terminal.turn > 0)
        await bridge.markUnread(addr)
      else if (action === 'copy-address') await vela.copyMessageCode(addr)
      else if (action === 'interrupt') await bridge.interrupt(addr)
      else if (action === 'kill')
        setConfirmKill({ terminal, trigger: popover?.fallback ?? trigger })
    })
  }

  const renderRow = (
    item: HerdrSidebarItem,
    index: number,
    list: readonly HerdrSidebarItem[],
    meta?: { label?: string; mutedSpace?: boolean },
  ) => {
    const isAgent = item.kind === 'agent'
    const addr = item.terminal.address
    const isCurrent = current === `agent:${addr}`
    const isMuted = mutedTerminalSet.has(addr) || Boolean(meta?.mutedSpace)
    const btnClass = isAgent
      ? cn(
          styles.agentRow,
          item.paneDepth > 0
            ? styles.agentRowPaneChild
            : item.depth > 0 && styles.agentRowChild,
        )
      : styles.terminalRow
    const engineLabel =
      isAgent && isKnownAgentIconEngine(item.engineTag)
        ? agentDisplayName(item.engineTag)
        : null
    return (
      <li
        key={addr}
        className={rowWrapClass(item, list[index + 1])}
        data-pane-depth={isAgent ? item.paneDepth : undefined}
        data-tab-key={isAgent ? item.tabKey : undefined}
      >
        <button
          type="button"
          className={btnClass}
          data-agent-status={isAgent ? (item.statusMark ?? 'idle') : undefined}
          data-terminal-kind={isAgent ? undefined : item.kind}
          aria-current={isCurrent ? 'page' : undefined}
          title={`${item.title} (${addr})`}
          onClick={() => onSelectAgent(addr)}
          onContextMenu={(e) => {
            e.preventDefault()
            void handleContextMenu(item, e.currentTarget)
          }}
        >
          {isCurrent && (
            <NavPill
              layoutId={PILL_ID}
              dependency={current}
              className={sidebarStyles.navPill}
            />
          )}
          {isAgent ? (
            <AgentIcon
              engine={item.engineTag}
              size={item.paneDepth > 0 ? 13 : 14}
              className={engineLabel ? styles.engineIcon : styles.termIcon}
              title={engineLabel ?? item.engineTag}
            />
          ) : (
            <Terminal
              size={12}
              className={styles.termIcon}
              aria-hidden="true"
            />
          )}
          <span className={styles.agentTitle}>{item.title}</span>
          {isAgent && (
            <span className={sidebarStyles.srOnly}>
              {item.statusMark
                ? `${engineLabel ?? item.engineTag}, ${STATUS_MARK_SR_LABEL[item.statusMark]}`
                : (engineLabel ?? item.engineTag)}
            </span>
          )}
          {meta?.label && (
            <span className={styles.statusMeta} title={meta.label}>
              {meta.label}
            </span>
          )}
          {isMuted && (
            <BellOff
              size={10}
              className={styles.muteIcon}
              aria-label="Notifications muted"
            />
          )}
          {item.pinned && (
            <Pin size={10} className={styles.pinIcon} aria-label="Pinned" />
          )}
          {isAgent ? (
            renderAgentStatusMark(item.statusMark)
          ) : (
            <span className={styles.engineTag}>{item.engineTag}</span>
          )}
        </button>
      </li>
    )
  }

  const launch = (prefill?: NewAgentPrefill) => {
    setOpenPopover(null)
    onNewAgent(prefill)
  }

  const renderSpace = (space: SidebarSpace, machine: string | null) => {
    const hasAgents = space.items.length > 0
    const hasTerms = space.terminals.length > 0
    const termOnly = !hasAgents && hasTerms
    const activeTerm = space.terminals.some(
      (i) => current === `agent:${i.terminal.address}`,
    )
    const isCollapsed = hasAgents ? (collapsed[space.key] ?? false) : true
    const isOpen = openPopover?.spaceKey === space.key
    const isSpaceMuted = mutedSpaceSet.has(space.key)
    const termLabel = `Terminals in ${space.name} (${space.terminals.length})`
    const newLabel = `New agent in ${space.name}`
    const openSpaceMenu = (trigger: HTMLButtonElement) => {
      setActionError(null)
      void handleHerdrSpaceContextMenu({
        space,
        machine,
        snapshot,
        trigger,
        onLaunch: launch,
        onSelectAgent,
        onRenameSpace: setRenameSpaceTarget,
        onConfirmCloseAll: setConfirmCloseSpace,
        onError: setActionError,
      })
    }
    return (
      <div
        key={space.key}
        className={styles.spaceGroup}
        data-space-id={space.spaceId}
      >
        <div className={styles.spaceRow} data-space-row="true">
          {hasAgents ? (
            <button
              type="button"
              className={styles.chevronBtn}
              aria-label={`${isCollapsed ? 'Expand' : 'Collapse'} ${space.name}`}
              aria-expanded={!isCollapsed}
              onClick={() => setCollapsedKey(space.key, !isCollapsed)}
            >
              {chevronIcon(!isCollapsed)}
            </button>
          ) : (
            <span className={styles.chevronSpacer} aria-hidden="true" />
          )}
          <button
            type="button"
            className={styles.spaceToggle}
            data-space-toggle="true"
            aria-haspopup={termOnly ? 'dialog' : undefined}
            aria-expanded={termOnly ? isOpen : undefined}
            title={space.folder ?? space.name}
            onClick={(e) => {
              if (termOnly) togglePopover(space.key, e.currentTarget)
              else if (hasAgents) setCollapsedKey(space.key, !isCollapsed)
            }}
            onContextMenu={(e) => {
              e.preventDefault()
              openSpaceMenu(e.currentTarget)
            }}
          >
            <Folder size={14} className={styles.spaceIcon} aria-hidden="true" />
            <span className={styles.spaceName}>{space.name}</span>
          </button>
          {isSpaceMuted && (
            <BellOff
              size={11}
              className={styles.spaceMuteIcon}
              aria-label={`${space.name} notifications muted`}
            />
          )}
          {hasTerms && (
            <button
              type="button"
              className={styles.terminalsChip}
              aria-label={termLabel}
              aria-haspopup="dialog"
              aria-expanded={isOpen}
              data-has-active={activeTerm ? 'true' : undefined}
              data-terminals-chip={space.spaceId}
              title={termLabel}
              onClick={(e) => togglePopover(space.key, e.currentTarget)}
            >
              {activeTerm && (
                <span
                  className={styles.terminalsActiveDot}
                  aria-hidden="true"
                />
              )}
              <span aria-hidden="true">&gt;_</span>
              <span>{space.terminals.length}</span>
            </button>
          )}
          <button
            type="button"
            className={styles.spaceAdd}
            aria-label={newLabel}
            title={newLabel}
            onClick={() =>
              launch({
                machine,
                cwd: space.folder ?? undefined,
                ...(space.realSpaceId && { spaceId: space.realSpaceId }),
              })
            }
          >
            <Plus size={12} aria-hidden="true" />
          </button>
        </div>
        {hasAgents && (
          <Collapsible open={!isCollapsed} {...COLLAPSIBLE_PROPS}>
            <ul className={styles.treeList}>
              {space.items.map((item, idx, list) => renderRow(item, idx, list))}
            </ul>
          </Collapsible>
        )}
      </div>
    )
  }

  const otherCollapsed =
    collapsed[OTHER_KEY] ??
    !model.other.some((i) => current === `agent:${i.terminal.address}`)
  const statusTermsCollapsed =
    collapsed[STATUS_TERMS_KEY] ??
    !(
      statusView?.terminals.some(
        (entry) => current === `agent:${entry.item.terminal.address}`,
      ) ?? false
    )
  const killChildren = confirmKill
    ? herdrDependentChildCount(snapshot, confirmKill.terminal.address)
    : 0
  const liveRename = renameTarget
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
        {connected && (
          <div className={styles.headerActions}>
            {model.totalLive > 0 && (
              <Select
                compact
                hideDot
                label="Sort agents"
                value={sortMode}
                displayLabel={SORT_SHORT_LABELS[sortMode]}
                options={HERDR_SIDEBAR_SORT_OPTIONS}
                className={styles.sortSelect}
                onChange={handleSortChange}
              />
            )}
            <button
              type="button"
              className={sidebarStyles.add}
              aria-label="New agent"
              title="New agent"
              onClick={() => launch()}
            >
              <Plus size={14} aria-hidden="true" />
            </button>
          </div>
        )}
      </div>

      {actionError && (
        <p className={styles.error} role="alert" title={actionError}>
          {actionError}
        </p>
      )}

      {snapshot.connection === 'disabled' ||
      (connected && model.totalLive === 0) ? (
        <p className={sidebarStyles.empty}>No live agents.</p>
      ) : !connected ? (
        <div className={styles.offlineBox}>
          <p className={styles.offlineTitle}>herdr-core is not running</p>
          <p className={styles.offlineHint}>
            Start with <code className={styles.code}>hc server start</code> or
            open Herdr.
          </p>
        </div>
      ) : statusView ? (
        <HerdrStatusSidebarList
          statusView={statusView}
          mutedSpaceSet={mutedSpaceSet}
          termsCollapsed={statusTermsCollapsed}
          onToggleTerms={() =>
            setCollapsedKey(STATUS_TERMS_KEY, !statusTermsCollapsed)
          }
          chevron={chevronIcon(!statusTermsCollapsed)}
          collapsibleProps={COLLAPSIBLE_PROPS}
          renderRow={renderRow}
        />
      ) : (
        <>
          {model.machines.map((group) => (
            <div
              key={group.machine ?? '__local__'}
              className={styles.machineGroup}
            >
              {!group.isLocal && group.machine && (
                <div
                  className={styles.machineHead}
                  title={`${group.machine} · ${group.state}${group.host ? ` (${group.host})` : ''}`}
                >
                  <span
                    className={cn(
                      styles.machineDot,
                      MACHINE_DOT[group.state] ?? styles.machineDotOffline,
                    )}
                    aria-hidden="true"
                  />
                  <span className={styles.machineName}>{group.machine}</span>
                </div>
              )}
              <div className={styles.spaceList}>
                {group.spaces.map((s) => renderSpace(s, group.machine))}
              </div>
            </div>
          ))}

          {model.other.length > 0 && (
            <div>
              <button
                type="button"
                className={styles.bucketBtn}
                aria-expanded={!otherCollapsed}
                onClick={() => setCollapsedKey(OTHER_KEY, !otherCollapsed)}
              >
                {chevronIcon(!otherCollapsed)}
                <span>Other</span>
                <span className={styles.bucketCount}>{model.other.length}</span>
              </button>
              <Collapsible open={!otherCollapsed} {...COLLAPSIBLE_PROPS}>
                <ul className={styles.treeList}>
                  {model.other.map((item, idx, list) =>
                    renderRow(item, idx, list),
                  )}
                </ul>
              </Collapsible>
            </div>
          )}
        </>
      )}

      <SidebarTerminalsPopover
        space={openSpace}
        current={current}
        anchorEl={openPopover?.anchorEl ?? null}
        onClose={closePopover}
        onSelectTerminal={onSelectAgent}
        onContextMenu={(item, trigger) =>
          handleContextMenu(item, trigger, {
            close: () => setOpenPopover(null),
            fallback: openPopover?.invokerEl ?? null,
          })
        }
      />

      {confirmKill && (
        <ConfirmDialog
          title="Close agent"
          description={`Close “${herdrDisplayTitle(confirmKill.terminal, snapshot)}” (${confirmKill.terminal.address})? This ends the process and ${killChildren > 0 ? `${killChildren} dependent child ${killChildren === 1 ? 'terminal' : 'terminals'}` : 'any dependent child terminals'}.`}
          trigger={confirmKill.trigger}
          onCancel={() => setConfirmKill(undefined)}
          onConfirm={() => {
            const addr = confirmKill.terminal.address
            setConfirmKill(undefined)
            void runAction(async () => getHerdrBridge()?.kill(addr))
          }}
        />
      )}

      <ConfirmCloseSpaceDialog
        target={confirmCloseSpace}
        onCancel={() => setConfirmCloseSpace(undefined)}
        onRunAction={runAction}
      />

      <RenameAgentDialog
        open={liveRename !== null}
        terminal={liveRename}
        initialTitle={liveRename ? herdrDisplayTitle(liveRename, snapshot) : ''}
        onOpenChange={(open) => !open && setRenameTarget(null)}
      />

      <RenameSpaceDialog
        target={renameSpaceTarget}
        onOpenChange={(open) => !open && setRenameSpaceTarget(null)}
      />
    </section>
  )
}

export function SidebarHerdrFooter(props: {
  snapshot: HerdrSnapshot
  onOpenSettings: () => void
}) {
  if (props.snapshot.connection === 'disabled') return null
  const connected = props.snapshot.connection === 'connected'
  const { liveCount, hostCount } = herdrFooterSummary(props.snapshot)
  return (
    <button
      type="button"
      className={sidebarStyles.larkRow}
      data-connected={connected}
      title={props.snapshot.error || 'Open Herdr settings'}
      onClick={props.onOpenSettings}
    >
      <span className={sidebarStyles.connectionDot} aria-hidden="true" />
      <span className={sidebarStyles.larkText}>Herdr</span>
      <span className={sidebarStyles.larkGroups}>
        {connected
          ? `${hostCount} host${hostCount === 1 ? '' : 's'} · ${liveCount}`
          : 'offline'}
      </span>
    </button>
  )
}
