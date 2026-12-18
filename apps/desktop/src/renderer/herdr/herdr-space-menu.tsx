/**
 * Space context menu helper and `RenameSpaceDialog` (`herdr-app do space.rename`)
 * for `SidebarAgents`. Strictly read-only on `herdr-app` layout docs (never `doc.set`).
 */

import {
  type FormEvent,
  type ReactNode,
  useEffect,
  useId,
  useRef,
  useState,
} from 'react'
import type { ContextMenuItem } from '../../shared/bridge.ts'
import type { HerdrSnapshot } from '../../shared/herdr.ts'
import { Field, Input } from '../components/field.tsx'
import { errorMessage } from '../errors.ts'
import { styles as formStyles } from '../frame/new-project-styles.ts'
import { Button } from '../ui/button.tsx'
import { Collapsible } from '../ui/collapsible.tsx'
import { ConfirmDialog } from '../ui/confirm-dialog.tsx'
import { Dialog, DialogClose, DialogContent } from '../ui/dialog.tsx'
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
import type { HerdrStatusSidebarView } from './herdr-sidebar-sort.ts'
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

function qualifySpaceId(realSpaceId: string, machine: string | null): string {
  if (!machine) return realSpaceId
  const prefix = `${machine}/`
  return realSpaceId.startsWith(prefix)
    ? realSpaceId
    : `${prefix}${realSpaceId}`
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
        qualifiedSpaceId: qualifySpaceId(space.realSpaceId, machine),
        currentName: space.name,
      })
    } else if (action === 'mute-space') {
      const latest = getHerdrSettingsSnapshot()
      await updateHerdrSettings({
        mutedSpaces: toggleMutedEntry(latest.mutedSpaces, space.key),
      })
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

export function HerdrStatusSidebarList({
  statusView,
  mutedSpaceSet,
  termsCollapsed,
  onToggleTerms,
  chevron,
  collapsibleProps,
  renderRow,
}: {
  statusView: HerdrStatusSidebarView
  mutedSpaceSet: ReadonlySet<string>
  termsCollapsed: boolean
  onToggleTerms: () => void
  chevron: ReactNode
  collapsibleProps: { className: string; innerClassName: string }
  renderRow: (
    item: HerdrSidebarItem,
    index: number,
    list: readonly HerdrSidebarItem[],
    meta?: { label?: string; mutedSpace?: boolean },
  ) => ReactNode
}) {
  const termItems = statusView.terminals.map((entry) => entry.item)
  return (
    <>
      {statusView.sections.map((section) => {
        const sectionItems = section.items.map((entry) => entry.item)
        return (
          <div
            key={section.tone}
            className={styles.statusGroup}
            data-status-section={section.tone}
          >
            <div className={styles.statusHead}>
              <span>{section.label}</span>
              <span className={styles.statusCount}>{section.items.length}</span>
            </div>
            <ul className={styles.statusList}>
              {section.items.map((entry, idx) =>
                renderRow(entry.item, idx, sectionItems, {
                  label: entry.machine
                    ? `${entry.machine} · ${entry.spaceName}`
                    : entry.spaceName,
                  mutedSpace: mutedSpaceSet.has(entry.spaceKey),
                }),
              )}
            </ul>
          </div>
        )
      })}

      {statusView.terminals.length > 0 && (
        <div>
          <button
            type="button"
            className={styles.bucketBtn}
            aria-expanded={!termsCollapsed}
            onClick={onToggleTerms}
          >
            {chevron}
            <span>Terminals</span>
            <span className={styles.bucketCount}>
              {statusView.terminals.length}
            </span>
          </button>
          <Collapsible open={!termsCollapsed} {...collapsibleProps}>
            <ul className={styles.treeList}>
              {statusView.terminals.map((entry, idx) =>
                renderRow(entry.item, idx, termItems, {
                  label: entry.spaceName,
                  mutedSpace: mutedSpaceSet.has(entry.spaceKey),
                }),
              )}
            </ul>
          </Collapsible>
        </div>
      )}
    </>
  )
}
