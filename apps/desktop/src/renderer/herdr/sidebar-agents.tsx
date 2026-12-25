/**
 * Left-sidebar `Agents` section (mounted in `Sidebar`'s `agentsSection` slot)
 * and `SidebarHerdrFooter` status row.
 */

import { Bell, ChevronRight, Plus } from 'lucide-react'
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import type { HerdrSnapshot, HerdrTerminal } from '../../shared/herdr.ts'
import {
  getComposerDraftPresenceRevision,
  hasComposerDraft,
  subscribeComposerDraftPresence,
} from '../components/composer-drafts.ts'
import { errorMessage } from '../errors.ts'
import { useLayoutSelector } from '../frame/layout-store.ts'
import {
  MAX_SIDEBAR_JUMP_TARGETS,
  registerSidebarJumpTargets,
  useSidebarJumpContext,
} from '../frame/sidebar-jump.ts'
import { styles as sidebarStyles } from '../frame/sidebar-styles.ts'
import { useI18n } from '../i18n.tsx'
import { cn } from '../ui/cn.ts'
import { Collapsible } from '../ui/collapsible.tsx'
import { ConfirmDialog } from '../ui/confirm-dialog.tsx'
import { vela } from '../vela.ts'
import { HerdrArchivedShelf } from './herdr-archived-preview.tsx'
import {
  getHerdrSettingsSnapshot,
  toggleMutedEntry,
  updateHerdrSettings,
  useHerdrSettings,
} from './herdr-settings-store.ts'
import {
  buildHerdrSidebarModel,
  countHerdrUnreadAgents,
  filterHerdrSidebarModelUnread,
  type HerdrAgentTone,
  type HerdrSidebarItem,
  type HerdrSidebarModel,
  herdrDependentChildCount,
  herdrDisplayTitle,
} from './herdr-sidebar-model.ts'
import {
  autoExpandHerdrCollapsed,
  buildHerdrStatusSidebarView,
  buildHerdrTimeSidebarView,
  findHerdrSelectedCollapseKey,
  HERDR_OTHER_COLLAPSE_KEY,
  HERDR_STATUS_TERMS_COLLAPSE_KEY,
  HERDR_TIME_TERMS_COLLAPSE_KEY,
  type HerdrSidebarSortMode,
  type HerdrWorkingPinState,
  herdrStatusCollapseKey,
  herdrTimeCollapseKey,
  reconcileWorkingPinState,
  saveHerdrSidebarSortMode,
  sortHerdrSidebarModel,
} from './herdr-sidebar-sort.ts'
import {
  buildHerdrAgentContextMenuItems,
  ConfirmCloseSpaceDialog,
  type ConfirmCloseSpaceTarget,
  HerdrGroupedSidebarList,
  HerdrSortMenu,
  RenameSpaceDialog,
  type RenameSpaceTarget,
  type SidebarRowMeta,
} from './herdr-space-menu.tsx'
import {
  getHerdrBridge,
  sameHerdrSidebarSnapshot,
  useHerdrSelector,
} from './herdr-store.ts'
import type { NewAgentPrefill } from './new-agent-dialog.tsx'
import { RenameAgentDialog } from './rename-agent-dialog.tsx'
import {
  isSettledAgentRow,
  SidebarAgentRow,
  SidebarAgentSpace,
} from './sidebar-agent-row.tsx'
import { agentSidebarStyles as styles } from './sidebar-agents-styles.ts'
import { SidebarTerminalsPopover } from './sidebar-terminals-popover.tsx'

const COLLAPSED_KEY = 'vela:herdr-sidebar-collapsed'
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

function findItemToneByAddress(
  model: HerdrSidebarModel,
  address: string | null,
): HerdrAgentTone | null {
  if (!address) return null
  for (const group of model.machines) {
    for (const space of group.spaces) {
      for (const item of space.items) {
        if (item.terminal.address === address) return item.tone
      }
      for (const term of space.terminals) {
        if (term.terminal.address === address) return term.tone
      }
    }
  }
  for (const item of model.other) {
    if (item.terminal.address === address) return item.tone
  }
  return null
}

const chevronIcon = (open: boolean) => (
  <ChevronRight
    size={12}
    className={styles.chevron}
    data-open={open}
    aria-hidden="true"
  />
)

export function SidebarAgents(props: {
  snapshot?: HerdrSnapshot
  current: string
  onSelectAgent: (address: string) => void
  onNewAgent: (prefill?: NewAgentPrefill) => void
  onSelectArchivedChat?: (archiveId: string) => void
  onReopenArchivedTerminal?: (terminal: HerdrTerminal, reused: boolean) => void
}) {
  const { t } = useI18n()
  const storeSnapshot = useHerdrSelector(
    (s) => (props.snapshot ? null : s),
    sameHerdrSidebarSnapshot,
  )
  const snapshot = props.snapshot ?? storeSnapshot!
  const {
    current,
    onSelectAgent,
    onNewAgent,
    onSelectArchivedChat,
    onReopenArchivedTerminal,
  } = props
  const [collapsed, setCollapsed] = useState(loadCollapsed)
  const [unreadOnly, setUnreadOnly] = useState(false)
  const sortMode = useLayoutSelector((s) => s.herdrSidebarSort)
  const [nowMs, setNowMs] = useState(Date.now)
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
  const workingPinRef = useRef<HerdrWorkingPinState>({
    address: '',
    pinnedWorking: false,
  })
  const settings = useHerdrSettings()
  const jumpCtx = useSidebarJumpContext()
  const draftPresenceRevision = useSyncExternalStore(
    subscribeComposerDraftPresence,
    getComposerDraftPresenceRevision,
    getComposerDraftPresenceRevision,
  )

  useEffect(() => {
    if (sortMode !== 'time') return
    setNowMs(Date.now())
    const timer = window.setInterval(() => setNowMs(Date.now()), 60_000)
    return () => window.clearInterval(timer)
  }, [sortMode])

  const activeAgentAddress = current.startsWith('agent:')
    ? current.slice(6)
    : null

  const rawModel = useMemo(() => buildHerdrSidebarModel(snapshot), [snapshot])
  const activeAgentTone = useMemo(
    () => findItemToneByAddress(rawModel, activeAgentAddress),
    [rawModel, activeAgentAddress],
  )
  workingPinRef.current = reconcileWorkingPinState(
    workingPinRef.current,
    activeAgentAddress,
    activeAgentTone,
  )
  const pinnedRunningAddress = workingPinRef.current.pinnedWorking
    ? workingPinRef.current.address
    : null

  const unreadCount = useMemo(
    () => countHerdrUnreadAgents(rawModel),
    [rawModel],
  )
  const displayRawModel = useMemo(
    () =>
      unreadOnly
        ? filterHerdrSidebarModelUnread(rawModel, activeAgentAddress)
        : rawModel,
    [unreadOnly, rawModel, activeAgentAddress],
  )
  const model = useMemo(
    () => sortHerdrSidebarModel(displayRawModel, sortMode),
    [displayRawModel, sortMode],
  )
  const statusView = useMemo(
    () =>
      sortMode === 'status'
        ? buildHerdrStatusSidebarView(displayRawModel, t, {
            pinnedRunningAddress,
          })
        : null,
    [displayRawModel, sortMode, t, pinnedRunningAddress],
  )
  const timeView = useMemo(() => {
    if (sortMode !== 'time') return null
    const now = Math.max(nowMs, Date.now())
    return { now, data: buildHerdrTimeSidebarView(displayRawModel, now, t) }
  }, [displayRawModel, sortMode, nowMs, t])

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

  const otherCollapsed =
    collapsed[HERDR_OTHER_COLLAPSE_KEY] ??
    !model.other.some((i) => current === `agent:${i.terminal.address}`)
  const groupedView = timeView
    ? ({ kind: 'time', data: timeView.data, now: timeView.now } as const)
    : statusView
      ? ({ kind: 'status', data: statusView } as const)
      : null
  const groupedTermsKey = timeView
    ? HERDR_TIME_TERMS_COLLAPSE_KEY
    : HERDR_STATUS_TERMS_COLLAPSE_KEY
  const groupedTermsCollapsed =
    collapsed[groupedTermsKey] ??
    !(
      groupedView?.data.terminals.some(
        (entry) => current === `agent:${entry.item.terminal.address}`,
      ) ?? false
    )

  const visibleJumpAddresses = useMemo(() => {
    if (!connected) return []
    const out: string[] = []
    if (groupedView) {
      if (groupedView.kind === 'time') {
        for (const section of groupedView.data.sections) {
          if (collapsed[herdrTimeCollapseKey(section.bucket)] ?? false) continue
          for (const entry of section.items) {
            out.push(entry.item.terminal.address)
          }
        }
      } else {
        for (const section of groupedView.data.sections) {
          if (collapsed[herdrStatusCollapseKey(section.tone)] ?? false) continue
          for (const entry of section.items) {
            out.push(entry.item.terminal.address)
          }
        }
      }
      if (!groupedTermsCollapsed) {
        for (const entry of groupedView.data.terminals) {
          out.push(entry.item.terminal.address)
        }
      }
      return out
    }
    for (const group of model.machines) {
      for (const space of group.spaces) {
        if (space.items.length === 0) continue
        if (collapsed[space.key] ?? false) continue
        for (const item of space.items) out.push(item.terminal.address)
      }
    }
    if (!otherCollapsed) {
      for (const item of model.other) out.push(item.terminal.address)
    }
    return out
  }, [
    connected,
    groupedView,
    groupedTermsCollapsed,
    model,
    collapsed,
    otherCollapsed,
  ])

  useEffect(() => {
    registerSidebarJumpTargets(
      'agents',
      visibleJumpAddresses.map((addr) => ({
        key: `agent:${addr}`,
        activate: () => onSelectAgent(addr),
      })),
    )
    return () => registerSidebarJumpTargets('agents', [])
  }, [visibleJumpAddresses, onSelectAgent])

  const jumpIndexByAddress = useMemo(() => {
    const map = new Map<string, number>()
    let slot = jumpCtx.projectJumpCount + 1
    for (const addr of visibleJumpAddresses) {
      if (slot > MAX_SIDEBAR_JUMP_TARGETS) break
      if (!map.has(addr)) {
        map.set(addr, slot)
        slot += 1
      }
    }
    return map
  }, [visibleJumpAddresses, jumpCtx.projectJumpCount])

  const handleSortChange = useCallback((next: HerdrSidebarSortMode) => {
    saveHerdrSidebarSortMode(next)
    setOpenPopover(null)
  }, [])

  const setCollapsedKey = useCallback((key: string, value: boolean) => {
    setCollapsed((prev) => {
      if (prev[key] === value) return prev
      const next = { ...prev, [key]: value }
      try {
        localStorage.setItem(COLLAPSED_KEY, JSON.stringify(next))
      } catch {}
      return next
    })
  }, [])

  const autoExpandKey = useCallback((key: string) => {
    setCollapsed((prev) => {
      const next = autoExpandHerdrCollapsed(prev, key)
      if (next === prev) return prev
      try {
        localStorage.setItem(COLLAPSED_KEY, JSON.stringify(next))
      } catch {}
      return next
    })
  }, [])

  useEffect(() => {
    const key = findHerdrSelectedCollapseKey({
      current,
      model,
      statusView,
      timeView: timeView?.data ?? null,
    })
    if (!key) {
      lastAutoExpandedRef.current = ''
      return
    }
    const sig = `${sortMode}|${current}|${key}`
    if (lastAutoExpandedRef.current === sig) return
    lastAutoExpandedRef.current = sig
    autoExpandKey(key)
  }, [current, sortMode, model, statusView, timeView, autoExpandKey])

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

  const handleArchiveItem = (item: HerdrSidebarItem) => {
    const bridge = getHerdrBridge()
    if (!bridge?.archiveTerminal) return
    void runAction(() => bridge.archiveTerminal!(item.terminal.address))
  }

  const handleCloseItem = (
    item: HerdrSidebarItem,
    trigger: HTMLButtonElement,
  ) => {
    setConfirmKill({ terminal: item.terminal, trigger })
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
    const items = buildHerdrAgentContextMenuItems({
      herdrAppAvailable: snapshot.herdrAppAvailable,
      pinned,
      isMuted,
      canMarkUnread: terminal.turn > 0,
      canArchive: isSettledAgentRow(item) && Boolean(bridge.archiveTerminal),
      t,
    })
    const action = await vela.showContextMenu(items)
    if (!action) return
    if (
      action === 'open-herdr' ||
      action === 'rename' ||
      action === 'archive' ||
      action === 'kill'
    )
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
      else if (action === 'archive' && bridge.archiveTerminal)
        await bridge.archiveTerminal(addr)
      else if (action === 'kill')
        setConfirmKill({ terminal, trigger: popover?.fallback ?? trigger })
    })
  }

  // Reference `draftPresenceRevision` so React re-evaluates draft presence on flip.
  void draftPresenceRevision

  const renderRow = (
    item: HerdrSidebarItem,
    index: number,
    list: readonly HerdrSidebarItem[],
    meta?: SidebarRowMeta,
  ) => {
    const addr = item.terminal.address
    const isMuted = mutedTerminalSet.has(addr) || Boolean(meta?.mutedSpace)
    const hasDraft = item.kind === 'agent' && hasComposerDraft(`herdr:${addr}`)
    return (
      <SidebarAgentRow
        key={addr}
        item={item}
        nextItem={list[index + 1]}
        current={current}
        isMuted={isMuted}
        hasDraft={hasDraft}
        jumpIndex={jumpIndexByAddress.get(addr)}
        showJumpBadges={jumpCtx.showBadges}
        meta={meta}
        onSelect={onSelectAgent}
        onContextMenu={(target, trigger) => {
          void handleContextMenu(target, trigger)
        }}
        onArchive={
          getHerdrBridge()?.archiveTerminal ? handleArchiveItem : undefined
        }
        onClose={handleCloseItem}
      />
    )
  }

  const launch = (prefill?: NewAgentPrefill) => {
    setOpenPopover(null)
    onNewAgent(prefill)
  }

  const renderSpace = (space: SidebarSpace, machine: string | null) => {
    const isCollapsed =
      space.items.length > 0 ? (collapsed[space.key] ?? false) : true
    return (
      <SidebarAgentSpace
        key={space.key}
        space={space}
        machine={machine}
        current={current}
        snapshot={snapshot}
        isCollapsed={isCollapsed}
        isOpen={openPopover?.spaceKey === space.key}
        isSpaceMuted={mutedSpaceSet.has(space.key)}
        collapsibleProps={COLLAPSIBLE_PROPS}
        onToggleCollapse={() => setCollapsedKey(space.key, !isCollapsed)}
        onTogglePopover={togglePopover}
        onLaunch={launch}
        onSelectAgent={onSelectAgent}
        onRenameSpace={setRenameSpaceTarget}
        onConfirmCloseAll={setConfirmCloseSpace}
        onError={setActionError}
        renderRow={(item, idx, list) => renderRow(item, idx, list)}
      />
    )
  }

  const killChildren = confirmKill
    ? herdrDependentChildCount(snapshot, confirmKill.terminal.address)
    : 0
  const liveRename = renameTarget
    ? (snapshot.terminals.find((t) => t.address === renameTarget.address) ??
      renameTarget)
    : null
  const archivedChats = snapshot.archivedChats ?? []

  return (
    <section className={styles.section} aria-label={t('herdr.sidebar.agents')}>
      <div
        className={sidebarStyles.sectionHead}
        data-empty={rawModel.totalLive === 0 ? 'true' : undefined}
      >
        <h2 className={sidebarStyles.label}>{t('herdr.sidebar.agents')}</h2>
        {connected && (
          <div className={styles.headerActions}>
            {(unreadCount > 0 || unreadOnly) && (
              <button
                type="button"
                className={cn(
                  styles.unreadPill,
                  unreadOnly && styles.unreadPillActive,
                )}
                aria-pressed={unreadOnly}
                aria-label={t('herdr.sidebar.unreadFilterAria', {
                  count: unreadCount,
                })}
                title={t('herdr.sidebar.unreadFilterAria', {
                  count: unreadCount,
                })}
                data-herdr-unread-filter="true"
                onClick={() => setUnreadOnly((prev) => !prev)}
              >
                <Bell size={10} aria-hidden="true" />
                <span>{unreadCount}</span>
              </button>
            )}
            <button
              type="button"
              className={sidebarStyles.add}
              aria-label={t('herdr.sidebar.newAgent')}
              title={t('herdr.sidebar.newAgent')}
              onClick={() => launch()}
            >
              <Plus size={14} aria-hidden="true" />
            </button>
            {rawModel.totalLive > 0 && (
              <HerdrSortMenu value={sortMode} onChange={handleSortChange} />
            )}
          </div>
        )}
      </div>

      {actionError && (
        <p className={styles.error} role="alert" title={actionError}>
          {actionError}
        </p>
      )}

      {snapshot.connection === 'disabled' ||
      (connected && rawModel.totalLive === 0) ? (
        <p className={sidebarStyles.empty}>{t('herdr.sidebar.noLiveAgents')}</p>
      ) : !connected ? (
        <div className={styles.offlineBox}>
          <p className={styles.offlineTitle}>
            {t('herdr.sidebar.offlineTitle')}
          </p>
          <p className={styles.offlineHint}>
            {t('herdr.sidebar.offlineHintPrefix')}{' '}
            <code className={styles.code}>hc server start</code>{' '}
            {t('herdr.sidebar.offlineHintSuffix')}
          </p>
        </div>
      ) : unreadOnly && model.totalLive === 0 ? (
        <div className={styles.unreadEmptyBox} data-herdr-unread-empty="true">
          <span>{t('herdr.sidebar.unreadEmpty')}</span>
          <button
            type="button"
            className={styles.unreadShowAll}
            onClick={() => setUnreadOnly(false)}
          >
            {t('herdr.sidebar.unreadShowAll')}
          </button>
        </div>
      ) : groupedView ? (
        <HerdrGroupedSidebarList
          view={groupedView}
          collapsed={collapsed}
          mutedSpaceSet={mutedSpaceSet}
          termsCollapsed={groupedTermsCollapsed}
          onToggleGroup={(key) =>
            setCollapsedKey(key, !(collapsed[key] ?? false))
          }
          onToggleTerms={() =>
            setCollapsedKey(groupedTermsKey, !groupedTermsCollapsed)
          }
          renderChevron={chevronIcon}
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
            <div className={styles.groupSection}>
              <button
                type="button"
                className={styles.bucketBtn}
                aria-expanded={!otherCollapsed}
                onClick={() =>
                  setCollapsedKey(HERDR_OTHER_COLLAPSE_KEY, !otherCollapsed)
                }
              >
                {chevronIcon(!otherCollapsed)}
                <span>{t('herdr.sidebar.other')}</span>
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

      {archivedChats.length > 0 && onSelectArchivedChat && (
        <HerdrArchivedShelf
          archivedChats={archivedChats}
          current={current}
          onPreview={onSelectArchivedChat}
          onReopened={(terminal, reused) => {
            if (onReopenArchivedTerminal) {
              onReopenArchivedTerminal(terminal, reused)
            } else {
              onSelectAgent(terminal.address)
            }
          }}
          onError={setActionError}
        />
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
          title={t('herdr.sidebar.closeAgentTitle')}
          description={
            killChildren > 0
              ? t('herdr.sidebar.closeAgentDescCount', {
                  title: herdrDisplayTitle(confirmKill.terminal, snapshot),
                  address: confirmKill.terminal.address,
                  count: killChildren,
                })
              : t('herdr.sidebar.closeAgentDescAny', {
                  title: herdrDisplayTitle(confirmKill.terminal, snapshot),
                  address: confirmKill.terminal.address,
                })
          }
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

export { SidebarHerdrFooter } from './sidebar-herdr-footer.tsx'
