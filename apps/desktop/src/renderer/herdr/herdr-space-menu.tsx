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
  type FormEvent,
  type KeyboardEvent,
  type ReactNode,
  useEffect,
  useId,
  useRef,
  useState,
} from 'react'
import type { ContextMenuItem } from '../../shared/bridge.ts'
import type { HerdrSnapshot } from '../../shared/herdr.ts'
import { qualifyHerdrSpaceId } from '../../shared/herdr-space.ts'
import { Field, Input } from '../components/field.tsx'
import { errorMessage } from '../errors.ts'
import { styles as formStyles } from '../frame/new-project-styles.ts'
import { openDesktopFolder } from '../owner-api.ts'
import { snapshot as storeSnapshot } from '../store-snapshot.ts'
import {
  ensureTerminalProfile,
  resolveExternalTerminalName,
} from '../terminal-profile-store.ts'
import { Button } from '../ui/button.tsx'
import { cn } from '../ui/cn.ts'
import { Collapsible } from '../ui/collapsible.tsx'
import { ConfirmDialog } from '../ui/confirm-dialog.tsx'
import { Dialog, DialogClose, DialogContent } from '../ui/dialog.tsx'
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
import { agentSidebarStyles as styles } from './sidebar-agents-styles.ts'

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
    { id: 'new-agent', label: 'New agent…' },
    { id: 'new-terminal', label: 'New terminal' },
    ...(canRename ? [{ id: 'rename-space', label: 'Rename space…' }] : []),
    {
      id: 'mute-space',
      label: isMuted ? 'Unmute notifications' : 'Mute notifications',
    },
    ...(space.folder
      ? [
          { type: 'separator' as const },
          ...(canOpenLocalFolder
            ? [
                {
                  id: 'open-folder-terminal',
                  label: `Open folder in ${terminalName}`,
                },
              ]
            : []),
          { id: 'copy-folder', label: 'Copy folder path' },
        ]
      : []),
    ...(liveAddresses.length > 0
      ? [
          { type: 'separator' as const },
          {
            id: 'close-all',
            label: `Close all in space (${liveAddresses.length})…`,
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
  const inputId = useId()
  const inputRef = useRef<HTMLInputElement>(null)
  const initialRef = useRef(target?.currentName ?? '')
  initialRef.current = target?.currentName ?? ''
  const initializedIdRef = useRef<string | null>(null)
  const [value, setValue] = useState(target?.currentName ?? '')
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const spaceId = target?.qualifiedSpaceId ?? null

  useEffect(() => {
    if (!spaceId) {
      initializedIdRef.current = null
      return
    }
    if (initializedIdRef.current === spaceId) return
    initializedIdRef.current = spaceId
    setValue(initialRef.current)
    setPending(false)
    setError('')
    const frame = requestAnimationFrame(() => {
      inputRef.current?.focus()
      inputRef.current?.select()
    })
    return () => cancelAnimationFrame(frame)
  }, [spaceId])

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault()
    if (!target || pending) return
    const bridge = getHerdrBridge()
    if (!bridge) {
      setError('Herdr integration is unavailable.')
      return
    }
    setPending(true)
    setError('')
    try {
      await bridge.renameSpace({
        spaceId: target.qualifiedSpaceId,
        name: value,
      })
      onOpenChange(false)
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setPending(false)
    }
  }

  return (
    <Dialog open={target !== null} onOpenChange={onOpenChange}>
      <DialogContent
        title="Rename space"
        description={
          target
            ? `Rename Herdr space “${target.currentName}”. Leave blank to restore its folder name.`
            : undefined
        }
        className="w-[min(420px,calc(100vw-32px))]"
      >
        <form
          className={formStyles.form}
          onSubmit={(event) => void handleSubmit(event)}
        >
          <Field
            label="Space name"
            htmlFor={inputId}
            note="Leave blank to restore automatic folder naming in Herdr.app."
            error={error || undefined}
          >
            <Input
              ref={inputRef}
              id={inputId}
              type="text"
              maxLength={120}
              value={value}
              disabled={pending}
              placeholder="Folder name"
              onChange={(event) => {
                setValue(event.target.value)
                if (error) setError('')
              }}
            />
          </Field>
          <div className={formStyles.actions}>
            <DialogClose asChild>
              <Button type="button" variant="secondary" disabled={pending}>
                Cancel
              </Button>
            </DialogClose>
            <Button type="submit" variant="primary" disabled={pending}>
              {pending ? 'Saving…' : 'Save'}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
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
  if (!target) return null
  const count = target.addresses.length
  return (
    <ConfirmDialog
      title={`Close all in ${target.spaceName}`}
      description={`Close ${count} live ${count === 1 ? 'terminal' : 'terminals'} in “${target.spaceName}”? Running processes inside them will stop.`}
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

const SORT_SHORT_LABELS: Readonly<Record<HerdrSidebarSortMode, string>> = {
  space: 'Space',
  time: 'Recent',
  status: 'Status',
  name: 'Name',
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
  const reduced = useReducedMotion() ?? false
  const listId = useId()
  const menu = useRef<HTMLDivElement>(null)
  const [expanded, setExpanded] = useState(false)
  const [active, setActive] = useState(0)
  const selected = HERDR_SIDEBAR_SORT_OPTIONS.findIndex(
    (item) => item.value === value,
  )
  const itemId = (index: number) => `${listId}-${index}`
  const label = `Sort agents: ${SORT_SHORT_LABELS[value]}`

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
        ? SORT_SHORT_LABELS[opt.value].toLocaleLowerCase().startsWith(prefix)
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
        aria-label="Sort agents"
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
                <span className="min-w-0 truncate">{item.label}</span>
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
            const rel = formatHerdrRelativeTime(entry.activityMs, view.now)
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
            <span>Terminals</span>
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
