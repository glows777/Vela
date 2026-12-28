/**
 * Single agent or terminal row for `SidebarAgents`, supporting:
 * - Unsent-draft pencil indicator on inactive rows holding a Composer draft
 * - Hold-`Cmd` `1-9` jump badge overlay (replacing trailing status with zero shift)
 * - Settled-row hover quick actions (`Archive` / `Close`) while keeping `working` / `blocked`
 *   status marks untouched and avoiding nested interactive `<button>` elements.
 */

import {
  Archive,
  BellOff,
  ChevronRight,
  Folder,
  Moon,
  Pencil,
  Pin,
  Plus,
  Terminal,
  Unplug,
  X,
} from 'lucide-react'
import type { MouseEvent as ReactMouseEvent, ReactNode } from 'react'
import type {
  HerdrDisconnectedInfo,
  HerdrOngoingState,
  HerdrSnapshot,
} from '../../shared/herdr.ts'
import type { TranslateFn } from '../../shared/i18n/index.ts'
import {
  AgentIcon,
  agentDisplayName,
  isKnownAgentIconEngine,
} from '../components/agent-icon.tsx'
import { styles as sidebarStyles } from '../frame/sidebar-styles.ts'
import { useI18n } from '../i18n.tsx'
import { cn } from '../ui/cn.ts'
import { Collapsible } from '../ui/collapsible.tsx'
import { NavPill } from '../ui/nav-pill.tsx'
import { StatusMark } from '../ui/status-mark.tsx'
import { SidebarOngoingMark } from './herdr-ongoing-chip.tsx'
import type {
  HerdrSidebarItem,
  HerdrSidebarModel,
  HerdrSidebarStatusMark,
} from './herdr-sidebar-model.ts'
import {
  type ConfirmCloseSpaceTarget,
  handleHerdrSpaceContextMenu,
  type RenameSpaceTarget,
  type SidebarRowMeta,
} from './herdr-space-menu.tsx'
import type { NewAgentPrefill } from './new-agent-dialog.tsx'
import { agentSidebarStyles as styles } from './sidebar-agents-styles.ts'
import type { SidebarWorktreeRowStatus } from './use-sidebar-worktree-status.ts'

const PILL_ID = 'sidebar-nav-pill'

function statusMarkSrLabel(
  mark: HerdrSidebarStatusMark,
  t: TranslateFn,
): string {
  if (mark === 'thinking') return t('herdr.sidebar.statusSr.thinking')
  if (mark === 'working') return t('herdr.sidebar.statusSr.working')
  if (mark === 'blocked') return t('herdr.sidebar.statusSr.blocked')
  return t('herdr.sidebar.statusSr.done')
}

function rowWrapClass(item: HerdrSidebarItem, next?: HerdrSidebarItem) {
  if (item.kind !== 'agent') return undefined
  if (item.paneDepth === 0) return item.depth > 0 ? styles.childWrap : undefined
  return !next || next.paneDepth === 0 || next.tabKey !== item.tabKey
    ? styles.paneChildLast
    : styles.paneChildMid
}

/** Returns true when a row is a settled agent eligible for hover `Archive` / `Close` quick actions. */
export function isSettledAgentRow(item: HerdrSidebarItem): boolean {
  return (
    item.kind === 'agent' && item.tone !== 'running' && item.tone !== 'waiting'
  )
}

function prCiLabel(
  ci: NonNullable<SidebarWorktreeRowStatus['pr']>['ci'],
  t: TranslateFn,
): string {
  switch (ci) {
    case 'passing':
      return t('herdr.sidebar.prCi.passing')
    case 'failing':
      return t('herdr.sidebar.prCi.failing')
    case 'pending':
      return t('herdr.sidebar.prCi.pending')
    case 'none':
      return t('herdr.sidebar.prCi.none')
  }
}

function prStateLabel(
  state: NonNullable<SidebarWorktreeRowStatus['pr']>['state'],
  t: TranslateFn,
): string {
  switch (state) {
    case 'OPEN':
      return t('herdr.sidebar.prState.OPEN')
    case 'MERGED':
      return t('herdr.sidebar.prState.MERGED')
    case 'CLOSED':
      return t('herdr.sidebar.prState.CLOSED')
  }
}

function SidebarRowWorktreeBadges({
  status,
  t,
}: {
  status?: SidebarWorktreeRowStatus
  t: TranslateFn
}) {
  if (!status) return null
  const pr = status.pr
  const showWorktreeIndicator = status.isWorktree
  if (!pr && !showWorktreeIndicator) return null

  const branchName = status.branchName || t('herdr.worktree.drawer.detached')
  const baseName = status.defaultBranch || 'main'
  const prDotClass =
    pr?.ci === 'failing'
      ? styles.prCiFailing
      : pr?.ci === 'passing' || pr?.state === 'MERGED'
        ? styles.prCiPassing
        : pr?.ci === 'pending'
          ? styles.prCiPending
          : null

  return (
    <>
      {pr ? (
        <span
          className={cn(
            styles.prBadge,
            pr.ci === 'failing' && styles.prBadgeFailing,
          )}
          data-sidebar-pr-badge={pr.number}
          data-sidebar-pr-ci={pr.ci}
          data-sidebar-pr-state={pr.state}
          title={t('herdr.sidebar.prBadgeTitle', {
            number: pr.number,
            state: prStateLabel(pr.state, t),
            ci: prCiLabel(pr.ci, t),
          })}
        >
          {prDotClass ? (
            <span
              className={cn(styles.prCiDot, prDotClass)}
              aria-hidden="true"
            />
          ) : null}
          <span>#{pr.number}</span>
        </span>
      ) : null}
      {showWorktreeIndicator ? (
        status.landed ? (
          <span
            className={styles.worktreeLanded}
            data-sidebar-worktree-state="landed"
            title={t('herdr.sidebar.worktreeLandedTitle', {
              branch: branchName,
              base: baseName,
            })}
          >
            {t('herdr.sidebar.worktreeLanded')}
          </span>
        ) : (
          <span
            className={styles.worktreeDirtyDot}
            data-sidebar-worktree-state={status.dirty ? 'dirty' : 'unmerged'}
            title={
              status.dirty
                ? t('herdr.sidebar.worktreeDirtyTitle', {
                    branch: branchName,
                    count: status.dirtyCount,
                  })
                : t('herdr.sidebar.worktreeUnmergedTitle', {
                    branch: branchName,
                  })
            }
          />
        )
      ) : null}
    </>
  )
}

export function SidebarAgentRow({
  item,
  nextItem,
  current,
  isMuted,
  isSleeping = false,
  hasDraft,
  jumpIndex,
  showJumpBadges,
  worktreeStatus,
  ongoing,
  isSnoozed = false,
  disconnected,
  meta,
  onSelect,
  onContextMenu,
  onArchive,
  onClose,
}: {
  item: HerdrSidebarItem
  nextItem?: HerdrSidebarItem
  current: string
  isMuted: boolean
  isSleeping?: boolean
  hasDraft: boolean
  jumpIndex?: number
  showJumpBadges: boolean
  worktreeStatus?: SidebarWorktreeRowStatus
  ongoing?: HerdrOngoingState
  isSnoozed?: boolean
  disconnected?: HerdrDisconnectedInfo
  meta?: SidebarRowMeta
  onSelect: (address: string) => void
  onContextMenu: (item: HerdrSidebarItem, trigger: HTMLButtonElement) => void
  onArchive?: (item: HerdrSidebarItem) => void
  onClose?: (item: HerdrSidebarItem, trigger: HTMLButtonElement) => void
}) {
  const { t } = useI18n()
  const isAgent = item.kind === 'agent'
  const addr = item.terminal.address
  const isCurrent = current === `agent:${addr}`
  const settled = isSettledAgentRow(item)
  const showDraftPencil = isAgent && !isCurrent && hasDraft
  const showJump = showJumpBadges && jumpIndex !== undefined
  const showHoverActions = settled && !showJump && Boolean(onArchive || onClose)

  const btnClass = isAgent
    ? cn(
        styles.agentRow,
        item.paneDepth > 0
          ? styles.agentRowPaneChild
          : item.depth > 0 && styles.agentRowChild,
        showHoverActions && styles.agentRowHasActions,
      )
    : styles.terminalRow
  const engineLabel =
    isAgent && isKnownAgentIconEngine(item.engineTag)
      ? agentDisplayName(item.engineTag)
      : null
  const baseTitle = meta?.titleContext
    ? `${item.title} · ${meta.titleContext} (${addr})`
    : `${item.title} (${addr})`
  const rowTitle =
    isAgent && disconnected
      ? `${baseTitle} — ${t('herdr.sidebar.disconnected')}: ${disconnected.reason}`
      : baseTitle

  const stop = (event: ReactMouseEvent<HTMLButtonElement>) => {
    event.stopPropagation()
  }

  return (
    <li
      className={cn(styles.rowItem, rowWrapClass(item, nextItem))}
      data-pane-depth={isAgent ? item.paneDepth : undefined}
      data-tab-key={isAgent ? item.tabKey : undefined}
      data-herdr-row={addr}
      data-sleeping={isAgent && isSleeping ? 'true' : undefined}
      data-disconnected={isAgent && disconnected ? 'true' : undefined}
      data-settled-row={settled ? 'true' : undefined}
    >
      <button
        type="button"
        className={btnClass}
        data-agent-status={
          isAgent
            ? disconnected
              ? 'disconnected'
              : (item.statusMark ?? 'idle')
            : undefined
        }
        data-terminal-kind={isAgent ? undefined : item.kind}
        data-sidebar-jump-index={jumpIndex}
        aria-current={isCurrent ? 'page' : undefined}
        title={rowTitle}
        onClick={() => onSelect(addr)}
        onContextMenu={(e) => {
          e.preventDefault()
          onContextMenu(item, e.currentTarget)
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
            inactiveMuted
            className={engineLabel ? styles.engineIcon : styles.termIcon}
            title={engineLabel ?? item.engineTag}
          />
        ) : (
          <Terminal size={12} className={styles.termIcon} aria-hidden="true" />
        )}
        <span className={styles.agentTitle}>{item.title}</span>
        {isAgent && (
          <span className={sidebarStyles.srOnly}>
            {disconnected
              ? `${engineLabel ?? item.engineTag}, ${t('herdr.sidebar.statusSr.disconnected')}`
              : item.statusMark
                ? `${engineLabel ?? item.engineTag}, ${statusMarkSrLabel(item.statusMark, t)}`
                : (engineLabel ?? item.engineTag)}
          </span>
        )}
        {showDraftPencil && (
          <span
            className={styles.draftIcon}
            data-draft-indicator="true"
            title={t('herdr.sidebar.unsentDraft')}
          >
            <Pencil size={10} aria-label={t('herdr.sidebar.unsentDraft')} />
          </span>
        )}
        {isAgent && isSleeping && !isSnoozed && (
          <span
            className={styles.muteIcon}
            data-sleeping-indicator="true"
            title={t('herdr.sidebar.sleeping')}
          >
            <Moon size={10} aria-label={t('herdr.sidebar.sleeping')} />
          </span>
        )}
        {isMuted && (
          <BellOff
            size={10}
            className={styles.muteIcon}
            aria-label={t('herdr.sidebar.notificationsMuted')}
          />
        )}
        {item.pinned && !meta?.hidePin && (
          <Pin
            size={10}
            className={styles.pinIcon}
            aria-label={t('herdr.sidebar.pinned')}
          />
        )}
        {showJump ? (
          <span
            className={styles.jumpBadge}
            data-sidebar-jump-badge={jumpIndex}
            aria-hidden="true"
          >
            {jumpIndex}
          </span>
        ) : (
          <span
            className={cn(
              styles.trailingSlot,
              showHoverActions && styles.trailingHideOnHover,
            )}
          >
            {isAgent ? (
              <>
                <SidebarOngoingMark ongoing={ongoing} />
                <SidebarRowWorktreeBadges status={worktreeStatus} t={t} />
              </>
            ) : null}
            {meta?.label && (
              <span className={styles.statusMeta}>{meta.label}</span>
            )}
            {isAgent ? (
              isSnoozed ? (
                <Moon
                  size={11}
                  className="relative z-[1] flex-none text-subtle group-aria-[current=page]/nav-row:text-on-nav-selected-hint"
                  aria-label={t('herdr.snooze.shelfTitle')}
                />
              ) : disconnected ? (
                <Unplug
                  size={12}
                  className="relative z-[1] flex-none text-accent-ink opacity-85 group-aria-[current=page]/nav-row:text-on-nav-selected-hint"
                  data-disconnected-indicator="true"
                  aria-label={t('herdr.sidebar.disconnected')}
                />
              ) : item.statusMark ? (
                <StatusMark
                  state={item.statusMark}
                  size={item.statusMark === 'thinking' ? 12 : 13}
                  tone={item.statusMark === 'blocked' ? 'accent' : 'live'}
                  className={
                    item.statusMark === 'blocked'
                      ? styles.statusMarkBlocked
                      : styles.statusMark
                  }
                />
              ) : null
            ) : (
              <span className={styles.engineTag}>{item.engineTag}</span>
            )}
          </span>
        )}
      </button>
      {showHoverActions ? (
        <span className={styles.rowHoverActions} data-row-hover-actions={addr}>
          {onArchive ? (
            <button
              type="button"
              className={styles.rowHoverActionBtn}
              aria-label={t('herdr.sidebar.menu.archive')}
              title={t('herdr.sidebar.menu.archive')}
              data-row-action="archive"
              onClick={(event) => {
                stop(event)
                onArchive(item)
              }}
            >
              <Archive size={12} aria-hidden="true" />
            </button>
          ) : null}
          {onClose ? (
            <button
              type="button"
              className={cn(
                styles.rowHoverActionBtn,
                styles.rowHoverActionDanger,
              )}
              aria-label={t('herdr.sidebar.menu.kill')}
              title={t('herdr.sidebar.menu.kill')}
              data-row-action="close"
              onClick={(event) => {
                stop(event)
                onClose(item, event.currentTarget)
              }}
            >
              <X size={12} aria-hidden="true" />
            </button>
          ) : null}
        </span>
      ) : null}
    </li>
  )
}

export function SidebarAgentSpace({
  space,
  machine,
  current,
  snapshot,
  isCollapsed,
  isOpen,
  isSpaceMuted,
  collapsibleProps,
  onToggleCollapse,
  onTogglePopover,
  onLaunch,
  onSelectAgent,
  onRenameSpace,
  onConfirmCloseAll,
  onError,
  renderRow,
}: {
  space: HerdrSidebarModel['machines'][number]['spaces'][number]
  machine: string | null
  current: string
  snapshot: HerdrSnapshot
  isCollapsed: boolean
  isOpen: boolean
  isSpaceMuted: boolean
  collapsibleProps: { className: string; innerClassName: string }
  onToggleCollapse: () => void
  onTogglePopover: (spaceKey: string, invoker: HTMLButtonElement) => void
  onLaunch: (prefill?: NewAgentPrefill) => void
  onSelectAgent: (address: string) => void
  onRenameSpace: (target: RenameSpaceTarget) => void
  onConfirmCloseAll: (target: ConfirmCloseSpaceTarget) => void
  onError: (message: string | null) => void
  renderRow: (
    item: HerdrSidebarItem,
    index: number,
    list: readonly HerdrSidebarItem[],
  ) => ReactNode
}) {
  const { t } = useI18n()
  const hasAgents = space.items.length > 0
  const hasTerms = space.terminals.length > 0
  const termOnly = !hasAgents && hasTerms
  const activeTerm = space.terminals.some(
    (i) => current === `agent:${i.terminal.address}`,
  )
  const termLabel = t('herdr.sidebar.terminalsInSpaceCount', {
    space: space.name,
    count: space.terminals.length,
  })
  const newLabel = t('herdr.sidebar.newAgentInSpace', { space: space.name })
  const openSpaceMenu = (trigger: HTMLButtonElement) => {
    onError(null)
    void handleHerdrSpaceContextMenu({
      space,
      machine,
      snapshot,
      trigger,
      onLaunch,
      onSelectAgent,
      onRenameSpace,
      onConfirmCloseAll,
      onError: (msg) => onError(msg),
      t,
    })
  }
  return (
    <div className={styles.spaceGroup} data-space-id={space.spaceId}>
      <div className={styles.spaceRow} data-space-row="true">
        {hasAgents ? (
          <button
            type="button"
            className={styles.chevronBtn}
            aria-label={
              isCollapsed
                ? t('herdr.sidebar.expandSpaceAria', { space: space.name })
                : t('herdr.sidebar.collapseSpaceAria', { space: space.name })
            }
            aria-expanded={!isCollapsed}
            onClick={onToggleCollapse}
          >
            <ChevronRight
              size={12}
              className={styles.chevron}
              data-open={!isCollapsed}
              aria-hidden="true"
            />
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
            if (termOnly) onTogglePopover(space.key, e.currentTarget)
            else if (hasAgents) onToggleCollapse()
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
            aria-label={t('herdr.sidebar.spaceMutedAria', {
              space: space.name,
            })}
          />
        )}
        <button
          type="button"
          className={styles.spaceAdd}
          aria-label={newLabel}
          title={newLabel}
          onClick={() =>
            onLaunch({
              machine,
              cwd: space.folder ?? undefined,
              ...(space.realSpaceId && { spaceId: space.realSpaceId }),
            })
          }
        >
          <Plus size={12} aria-hidden="true" />
        </button>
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
            onClick={(e) => onTogglePopover(space.key, e.currentTarget)}
          >
            {activeTerm && (
              <span className={styles.terminalsActiveDot} aria-hidden="true" />
            )}
            <span aria-hidden="true">{'>_'}</span>
            <span>{space.terminals.length}</span>
          </button>
        )}
      </div>
      {hasAgents && (
        <Collapsible open={!isCollapsed} {...collapsibleProps}>
          <ul className={styles.treeList}>
            {space.items.map((item, idx, list) => renderRow(item, idx, list))}
          </ul>
        </Collapsible>
      )}
    </div>
  )
}
