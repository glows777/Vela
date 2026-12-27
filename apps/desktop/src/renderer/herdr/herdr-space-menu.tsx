/**
 * Space context menu helper, `RenameSpaceDialog` (`herdr-app do space.rename`),
 * `HerdrSortMenu` (`S1` quiet icon trigger), and unified collapsible L2 lists
 * (`Recent` & `Status`) for `SidebarAgents`. Strictly read-only on `herdr-app` layout docs.
 */

import {
  Activity,
  ArrowDownAZ,
  ArrowUpDown,
  Check,
  Clock,
  Folder,
} from 'lucide-react'
import { LayoutGroup, motion, useReducedMotion } from 'motion/react'
import {
  type KeyboardEvent,
  type ReactNode,
  useId,
  useRef,
  useState,
} from 'react'
import type { ContextMenuItem } from '../../shared/bridge.ts'
import type { HerdrSnapshot } from '../../shared/herdr.ts'
import { qualifyHerdrSpaceId } from '../../shared/herdr-space.ts'
import type { HerdrWorktreePrInfo } from '../../shared/herdr-worktree.ts'
import { createTranslator, type TranslateFn } from '../../shared/i18n/index.ts'
import { errorMessage } from '../errors.ts'
import { getLocaleState, useI18n } from '../i18n.tsx'
import { openDesktopFolder } from '../owner-api.ts'
import { snapshot as storeSnapshot } from '../store-snapshot.ts'
import {
  ensureTerminalProfile,
  resolveExternalTerminalName,
} from '../terminal-profile-store.ts'
import { cn } from '../ui/cn.ts'
import { Collapsible } from '../ui/collapsible.tsx'
import { ConfirmDialog } from '../ui/confirm-dialog.tsx'
import { velaMotion } from '../ui/motion.ts'
import { NavPill } from '../ui/nav-pill.tsx'
import { vela } from '../vela.ts'
import { buildNewSpaceShellInput } from './herdr-drawer-terminal-tabs.tsx'
import {
  getHerdrSettingsSnapshot,
  toggleMutedEntry,
  updateHerdrSettings,
} from './herdr-settings-store.ts'
import type {
  HerdrSidebarItem,
  HerdrSidebarModel,
} from './herdr-sidebar-model.ts'
import {
  formatHerdrRelativeTime,
  HERDR_SIDEBAR_SORT_OPTIONS,
  type HerdrSidebarSortMode,
  type HerdrStatusSidebarView,
  type HerdrTimeSidebarView,
  herdrStatusCollapseKey,
  herdrTimeCollapseKey,
} from './herdr-sidebar-sort.ts'
import { getHerdrBridge } from './herdr-store.ts'
import type { NewAgentPrefill } from './new-agent-dialog.tsx'
import { RenameFieldDialog } from './rename-field-dialog.tsx'
import { agentSidebarStyles as styles } from './sidebar-agents-styles.ts'
import { isSafeHttpUrl } from './use-sidebar-worktree-status.ts'

export type SidebarSpaceRef =
  HerdrSidebarModel['machines'][number]['spaces'][number]

export type RenameSpaceTarget = {
  qualifiedSpaceId: string
  currentName: string
}

export type ConfirmCloseSpaceTarget = {
  spaceName: string
  addresses: string[]
  trigger: HTMLButtonElement
}

export function buildHerdrAgentContextMenuItems({
  herdrAppAvailable,
  pinned,
  isMuted,
  canMarkUnread,
  canArchive = false,
  canMoveToProject = false,
  pr = null,
  canFixCi = false,
  t = createTranslator(getLocaleState().locale),
}: {
  herdrAppAvailable: boolean
  pinned: boolean
  isMuted: boolean
  canMarkUnread: boolean
  canArchive?: boolean
  canMoveToProject?: boolean
  pr?: HerdrWorktreePrInfo | null
  canFixCi?: boolean
  t?: TranslateFn
}): ContextMenuItem[] {
  const hasOpenablePr = Boolean(pr && isSafeHttpUrl(pr.url))
  const prItems: ContextMenuItem[] = pr
    ? [
        ...(hasOpenablePr
          ? [
              {
                id: 'open-pr',
                label: t('herdr.sidebar.menu.openPr', { number: pr.number }),
              },
            ]
          : []),
        ...(canFixCi
          ? [{ id: 'fix-ci', label: t('herdr.sidebar.menu.fixCi') }]
          : []),
      ]
    : []

  return [
    ...(herdrAppAvailable
      ? [{ id: 'open-herdr', label: t('herdr.sidebar.menu.openHerdr') }]
      : []),
    ...(canMoveToProject
      ? [
          {
            id: 'move-to-project',
            label: t('herdr.sidebar.menu.moveToProject'),
          },
        ]
      : []),
    ...(prItems.length > 0 ? [...prItems, { type: 'separator' as const }] : []),
    { id: 'rename', label: t('herdr.sidebar.menu.rename') },
    {
      id: 'pin',
      label: pinned
        ? t('herdr.sidebar.menu.unpin')
        : t('herdr.sidebar.menu.pin'),
    },
    {
      id: 'mute',
      label: isMuted
        ? t('herdr.sidebar.menu.unmute')
        : t('herdr.sidebar.menu.mute'),
    },
    {
      id: 'mark-unread',
      label: t('herdr.sidebar.menu.markUnread'),
      enabled: canMarkUnread,
    },
    { type: 'separator' },
    { id: 'copy-address', label: t('herdr.sidebar.menu.copyAddress') },
    { id: 'interrupt', label: t('herdr.sidebar.menu.interrupt') },
    { type: 'separator' },
    ...(canArchive
      ? [{ id: 'archive', label: t('herdr.sidebar.menu.archive') }]
      : []),
    { id: 'kill', label: t('herdr.sidebar.menu.kill') },
  ]
}

export async function handleHerdrSpaceContextMenu({
  space,
  machine,
  snapshot,
  trigger,
  onLaunch,
  onSelectAgent,
  onRenameSpace,
  onConfirmCloseAll,
  onError,
  t = createTranslator(getLocaleState().locale),
}: {
  space: SidebarSpaceRef
  machine: string | null
  snapshot: HerdrSnapshot
  trigger: HTMLButtonElement
  onLaunch: (prefill?: NewAgentPrefill) => void
  onSelectAgent: (address: string) => void
  onRenameSpace: (target: RenameSpaceTarget) => void
  onConfirmCloseAll: (target: ConfirmCloseSpaceTarget) => void
  onError: (message: string) => void
  t?: TranslateFn
}): Promise<void> {
  const bridge = getHerdrBridge()
  if (!bridge) return
  const settings = getHerdrSettingsSnapshot()
  const isMuted = settings.mutedSpaces.includes(space.key)
  const canRename = Boolean(snapshot.herdrAppAvailable && space.realSpaceId)
  const liveAddresses = [
    ...space.items.map((item) => item.terminal.address),
    ...space.terminals.map((item) => item.terminal.address),
  ]

  const canOpenLocalFolder = machine === null && Boolean(space.folder)
  const terminalProfile = canOpenLocalFolder
    ? await ensureTerminalProfile({
        defaultTerminal: storeSnapshot.settings?.defaultTerminal,
        terminalAppearance: storeSnapshot.settings?.terminalAppearance,
      })
    : null
  const terminalName = resolveExternalTerminalName(terminalProfile)

  const items: ContextMenuItem[] = [
    { id: 'new-agent', label: t('herdr.spaceMenu.newAgent') },
    ...(space.folder
      ? [
          {
            id: 'new-agent-worktree',
            label: t('herdr.spaceMenu.newAgentWorktree'),
          },
        ]
      : []),
    { id: 'new-terminal', label: t('herdr.spaceMenu.newTerminal') },
    ...(canRename
      ? [{ id: 'rename-space', label: t('herdr.spaceMenu.renameSpace') }]
      : []),
    {
      id: 'mute-space',
      label: isMuted
        ? t('herdr.sidebar.menu.unmute')
        : t('herdr.sidebar.menu.mute'),
    },
    ...(space.folder
      ? [
          { type: 'separator' as const },
          ...(canOpenLocalFolder
            ? [
                {
                  id: 'open-folder-terminal',
                  label: t('herdr.spaceMenu.openFolderIn', {
                    terminal: terminalName,
                  }),
                },
              ]
            : []),
          { id: 'copy-folder', label: t('herdr.spaceMenu.copyFolderPath') },
        ]
      : []),
    ...(liveAddresses.length > 0
      ? [
          { type: 'separator' as const },
          {
            id: 'close-all',
            label: t('herdr.spaceMenu.closeAll', {
              count: liveAddresses.length,
            }),
          },
        ]
      : []),
  ]

  const action = await vela.showContextMenu(items)
  if (!action) return

  try {
    if (action === 'new-agent') {
      onLaunch({
        machine,
        cwd: space.folder ?? undefined,
        ...(space.realSpaceId ? { spaceId: space.realSpaceId } : {}),
      })
    } else if (action === 'new-agent-worktree' && space.folder) {
      onLaunch({
        machine,
        cwd: space.folder,
        ...(space.realSpaceId ? { spaceId: space.realSpaceId } : {}),
        worktree: true,
      })
    } else if (action === 'new-terminal') {
      const created = await bridge.run(
        buildNewSpaceShellInput({
          machine,
          cwd: space.folder ?? undefined,
          realSpaceId: space.realSpaceId,
        }),
      )
      onSelectAgent(created.address)
    } else if (action === 'rename-space' && space.realSpaceId) {
      onRenameSpace({
        qualifiedSpaceId: qualifyHerdrSpaceId(space.realSpaceId, machine),
        currentName: space.name,
      })
    } else if (action === 'mute-space') {
      const latest = getHerdrSettingsSnapshot()
      await updateHerdrSettings({
        mutedSpaces: toggleMutedEntry(latest.mutedSpaces, space.key),
      })
    } else if (
      action === 'open-folder-terminal' &&
      canOpenLocalFolder &&
      space.folder
    ) {
      await openDesktopFolder(space.folder, 'terminal')
    } else if (action === 'copy-folder' && space.folder) {
      await vela.copyMessageCode(space.folder)
    } else if (action === 'close-all' && liveAddresses.length > 0) {
      onConfirmCloseAll({
        spaceName: space.name,
        addresses: liveAddresses,
        trigger,
      })
    }
  } catch (cause) {
    onError(errorMessage(cause))
  }
}

export function RenameSpaceDialog({
  target,
  onOpenChange,
}: {
  target: RenameSpaceTarget | null
  onOpenChange: (open: boolean) => void
}) {
  const { t } = useI18n()
  return (
    <RenameFieldDialog
      open={target !== null}
      targetKey={target?.qualifiedSpaceId ?? null}
      initialValue={target?.currentName ?? ''}
      autoSelect
      title={t('herdr.spaceMenu.renameTitle')}
      description={
        target
          ? t('herdr.spaceMenu.renameDesc', { name: target.currentName })
          : undefined
      }
      fieldLabel={t('herdr.spaceMenu.renameFieldLabel')}
      fieldNote={t('herdr.spaceMenu.renameFieldNote')}
      placeholder={t('herdr.spaceMenu.renamePlaceholder')}
      onOpenChange={onOpenChange}
      onSave={async (value) => {
        if (!target) return false
        const bridge = getHerdrBridge()
        if (!bridge) throw new Error(t('herdr.rename.integrationUnavailable'))
        await bridge.renameSpace({
          spaceId: target.qualifiedSpaceId,
          name: value,
        })
        return undefined
      }}
    />
  )
}

export function ConfirmCloseSpaceDialog({
  target,
  onCancel,
  onRunAction,
}: {
  target: ConfirmCloseSpaceTarget | undefined
  onCancel: () => void
  onRunAction: (fn: () => Promise<unknown>) => Promise<void>
}) {
  const { t } = useI18n()
  if (!target) return null
  const count = target.addresses.length
  return (
    <ConfirmDialog
      title={t('herdr.spaceMenu.closeAllTitle', { space: target.spaceName })}
      description={t('herdr.spaceMenu.closeAllDesc', {
        count,
        space: target.spaceName,
      })}
      trigger={target.trigger}
      onCancel={onCancel}
      onConfirm={() => {
        const addresses = target.addresses
        onCancel()
        void onRunAction(async () => {
          const bridge = getHerdrBridge()
          if (!bridge) return
          const results = await Promise.allSettled(
            addresses.map((address) => bridge.kill(address)),
          )
          const failed = results.find(
            (r): r is PromiseRejectedResult => r.status === 'rejected',
          )
          if (failed) throw failed.reason
        })
      }}
    />
  )
}

export type SidebarRowMeta = {
  label?: string
  titleContext?: string
  mutedSpace?: boolean
  hidePin?: boolean
}

function sortShortLabel(mode: HerdrSidebarSortMode, t: TranslateFn): string {
  switch (mode) {
    case 'space':
      return t('herdr.sort.short.space')
    case 'time':
      return t('herdr.sort.short.time')
    case 'status':
      return t('herdr.sort.short.status')
    case 'name':
      return t('herdr.sort.short.name')
  }
}

function sortOptionLabel(mode: HerdrSidebarSortMode, t: TranslateFn): string {
  switch (mode) {
    case 'space':
      return t('herdr.sort.option.space')
    case 'time':
      return t('herdr.sort.option.time')
    case 'status':
      return t('herdr.sort.option.status')
    case 'name':
      return t('herdr.sort.option.name')
  }
}

function renderSortOptionIcon(mode: HerdrSidebarSortMode): ReactNode {
  if (mode === 'space') return <Folder size={12} aria-hidden="true" />
  if (mode === 'time') return <Clock size={12} aria-hidden="true" />
  if (mode === 'status') return <Activity size={12} aria-hidden="true" />
  return <ArrowDownAZ size={12} aria-hidden="true" />
}

/**
 * Flush-right quiet `22x22` sort icon trigger (`S1`) backed by the native top-layer
 * popover API, with full keyboard navigation and ARIA combobox/listbox semantics.
 */
export function HerdrSortMenu({
  value,
  onChange,
}: {
  value: HerdrSidebarSortMode
  onChange: (mode: HerdrSidebarSortMode) => void
}) {
  const { t } = useI18n()
  const reduced = useReducedMotion() ?? false
  const listId = useId()
  const menu = useRef<HTMLDivElement>(null)
  const [expanded, setExpanded] = useState(false)
  const [active, setActive] = useState(0)
  const selected = HERDR_SIDEBAR_SORT_OPTIONS.findIndex(
    (item) => item.value === value,
  )
  const itemId = (index: number) => `${listId}-${index}`
  const label = t('herdr.sort.buttonLabel', { mode: sortShortLabel(value, t) })

  const showMenu = (source: HTMLElement) => {
    const el = menu.current as
      | (HTMLDivElement & {
          showPopover: (options?: { source?: HTMLElement }) => void
        })
      | null
    if (el && !el.matches(':popover-open')) {
      el.showPopover({ source })
      setExpanded(true)
    }
  }

  const hideMenu = () => {
    if (menu.current?.matches(':popover-open')) {
      menu.current.hidePopover()
      setExpanded(false)
    }
  }

  const highlight = (index: number) => {
    setActive(index)
    document.getElementById(itemId(index))?.scrollIntoView({ block: 'nearest' })
  }

  const choose = (index: number) => {
    const option = HERDR_SIDEBAR_SORT_OPTIONS[index]
    if (!option) return
    hideMenu()
    onChange(option.value)
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    const { key } = event
    if (key === 'Tab') {
      hideMenu()
      return
    }
    const open = menu.current?.matches(':popover-open') ?? false
    if (key === 'Escape' && open) {
      event.preventDefault()
      event.stopPropagation()
      hideMenu()
      return
    }
    if (open && (key === 'Enter' || key === ' ')) {
      event.preventDefault()
      choose(active)
      return
    }
    if (
      key === 'ArrowDown' ||
      key === 'ArrowUp' ||
      key === 'Home' ||
      key === 'End'
    ) {
      event.preventDefault()
      if (!open) showMenu(event.currentTarget)
      if (key === 'Home') highlight(0)
      else if (key === 'End') highlight(HERDR_SIDEBAR_SORT_OPTIONS.length - 1)
      else if (open) {
        highlight(
          Math.max(
            0,
            Math.min(
              HERDR_SIDEBAR_SORT_OPTIONS.length - 1,
              active + (key === 'ArrowDown' ? 1 : -1),
            ),
          ),
        )
      } else {
        highlight(Math.max(0, selected))
      }
      return
    }
    if (
      key.length !== 1 ||
      key === ' ' ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey
    ) {
      return
    }
    const from = open ? active : selected
    const prefix = key.toLocaleLowerCase()
    const offset = Array.from(
      { length: HERDR_SIDEBAR_SORT_OPTIONS.length },
      (_, i) => (i + from + 1) % HERDR_SIDEBAR_SORT_OPTIONS.length,
    ).find((i) => {
      const opt = HERDR_SIDEBAR_SORT_OPTIONS[i]
      return opt
        ? sortShortLabel(opt.value, t).toLocaleLowerCase().startsWith(prefix)
        : false
    })
    if (offset === undefined) return
    event.preventDefault()
    if (!open) showMenu(event.currentTarget)
    highlight(offset)
  }

  return (
    <>
      <button
        type="button"
        role="combobox"
        aria-label={label}
        aria-haspopup="listbox"
        aria-expanded={expanded}
        aria-controls={listId}
        aria-activedescendant={
          expanded && HERDR_SIDEBAR_SORT_OPTIONS[active]
            ? itemId(active)
            : undefined
        }
        popoverTarget={listId}
        data-sort-mode={value}
        title={label}
        className={cn(
          styles.sortTrigger,
          value !== 'space' && styles.sortTriggerActive,
        )}
        onClick={(event) => {
          event.currentTarget.focus()
          if (!menu.current?.matches(':popover-open')) {
            setActive(Math.max(0, selected))
          }
        }}
        onKeyDown={handleKeyDown}
        onBlur={hideMenu}
      >
        <ArrowUpDown size={13} aria-hidden="true" />
      </button>
      <div
        id={listId}
        role="listbox"
        aria-label={t('herdr.sort.ariaLabel')}
        className={styles.sortMenu}
        ref={menu}
        popover="auto"
        onToggle={(event) => {
          const shown = event.newState === 'open'
          setExpanded(shown)
          if (shown) {
            document
              .getElementById(itemId(active))
              ?.scrollIntoView({ block: 'nearest' })
          }
        }}
      >
        <LayoutGroup id={`${listId}-group`}>
          {HERDR_SIDEBAR_SORT_OPTIONS.map((item, index) => (
            <button
              key={item.value}
              type="button"
              tabIndex={-1}
              id={itemId(index)}
              role="option"
              aria-selected={index === selected}
              data-active={index === active || undefined}
              className={styles.sortOption}
              onPointerDown={(event) => event.preventDefault()}
              onPointerMove={() => setActive(index)}
              onClick={() => choose(index)}
            >
              {expanded && index === active ? (
                <NavPill
                  layoutId="herdr-sort-active-pill"
                  dependency={active}
                  className="bg-nav-selected dark:shadow-[inset_0_0_0_0.5px_var(--vela-nav-selected-edge)]"
                />
              ) : null}
              <span className={styles.sortOptionLead}>
                <span className={styles.sortOptionIcon} aria-hidden="true">
                  {renderSortOptionIcon(item.value)}
                </span>
                <span className="min-w-0 truncate">
                  {sortOptionLabel(item.value, t)}
                </span>
              </span>
              {index === selected ? (
                <motion.span
                  aria-hidden="true"
                  className={styles.sortOptionCheck}
                  initial={reduced ? false : { opacity: 0, scale: 0.6 }}
                  animate={{ opacity: 1, scale: 1 }}
                  transition={
                    reduced ? velaMotion.instant : velaMotion.spring.snappy
                  }
                >
                  <Check size={13} aria-hidden="true" />
                </motion.span>
              ) : null}
            </button>
          ))}
        </LayoutGroup>
      </div>
    </>
  )
}

export function HerdrGroupedSidebarList({
  view,
  collapsed,
  mutedSpaceSet,
  termsCollapsed,
  onToggleGroup,
  onToggleTerms,
  renderChevron,
  collapsibleProps,
  renderRow,
}: {
  view:
    | { kind: 'status'; data: HerdrStatusSidebarView }
    | { kind: 'time'; data: HerdrTimeSidebarView; now: number }
  collapsed: Readonly<Record<string, boolean>>
  mutedSpaceSet: ReadonlySet<string>
  termsCollapsed: boolean
  onToggleGroup: (key: string) => void
  onToggleTerms: () => void
  renderChevron: (open: boolean) => ReactNode
  collapsibleProps: { className: string; innerClassName: string }
  renderRow: (
    item: HerdrSidebarItem,
    index: number,
    list: readonly HerdrSidebarItem[],
    meta?: SidebarRowMeta,
  ) => ReactNode
}) {
  const { t } = useI18n()
  const terminals = view.data.terminals
  const termItems = terminals.map((entry) => entry.item)

  const groups =
    view.kind === 'time'
      ? view.data.sections.map((section) => ({
          key: herdrTimeCollapseKey(section.bucket),
          label: section.label,
          dataAttr: { 'data-time-section': section.bucket } as const,
          items: section.items,
          buildMeta: (
            entry: (typeof section.items)[number],
          ): SidebarRowMeta => {
            const rel = formatHerdrRelativeTime(entry.activityMs, view.now, t)
            const location = entry.machine
              ? `${entry.machine} · ${entry.spaceName}`
              : entry.spaceName
            return {
              label: rel,
              titleContext: `${location} · ${rel}`,
              mutedSpace: mutedSpaceSet.has(entry.spaceKey),
              hidePin: section.bucket === 'pinned',
            }
          },
        }))
      : view.data.sections.map((section) => ({
          key: herdrStatusCollapseKey(section.tone),
          label: section.label,
          dataAttr: { 'data-status-section': section.tone } as const,
          items: section.items,
          buildMeta: (
            entry: (typeof section.items)[number],
          ): SidebarRowMeta => {
            const location = entry.machine
              ? `${entry.machine} · ${entry.spaceName}`
              : entry.spaceName
            return {
              label: location,
              titleContext: location,
              mutedSpace: mutedSpaceSet.has(entry.spaceKey),
            }
          },
        }))

  return (
    <div className={styles.spaceList}>
      {groups.map((group) => {
        const isCollapsed = collapsed[group.key] ?? false
        const sectionItems = group.items.map((entry) => entry.item)
        return (
          <div
            key={group.key}
            className={styles.groupSection}
            {...group.dataAttr}
          >
            <button
              type="button"
              className={styles.bucketBtn}
              aria-expanded={!isCollapsed}
              onClick={() => onToggleGroup(group.key)}
            >
              {renderChevron(!isCollapsed)}
              <span>{group.label}</span>
              <span className={styles.bucketCount}>{group.items.length}</span>
            </button>
            <Collapsible open={!isCollapsed} {...collapsibleProps}>
              <ul className={styles.treeList}>
                {group.items.map((entry, idx) =>
                  renderRow(
                    entry.item,
                    idx,
                    sectionItems,
                    group.buildMeta(entry),
                  ),
                )}
              </ul>
            </Collapsible>
          </div>
        )
      })}

      {terminals.length > 0 && (
        <div className={styles.groupSection} data-terminals-section="true">
          <button
            type="button"
            className={styles.bucketBtn}
            aria-expanded={!termsCollapsed}
            onClick={onToggleTerms}
          >
            {renderChevron(!termsCollapsed)}
            <span>{t('herdr.sidebar.terminals')}</span>
            <span className={styles.bucketCount}>{terminals.length}</span>
          </button>
          <Collapsible open={!termsCollapsed} {...collapsibleProps}>
            <ul className={styles.treeList}>
              {terminals.map((entry, idx) => {
                const location = entry.machine
                  ? `${entry.machine} · ${entry.spaceName}`
                  : entry.spaceName
                return renderRow(entry.item, idx, termItems, {
                  label: entry.spaceName,
                  titleContext: location,
                  mutedSpace: mutedSpaceSet.has(entry.spaceKey),
                })
              })}
            </ul>
          </Collapsible>
        </div>
      )}
    </div>
  )
}
