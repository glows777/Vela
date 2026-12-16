import { Check } from 'lucide-react'
import { type RefObject, useEffect, useMemo, useRef, useState } from 'react'
import type { Session } from '../../shared/bridge.ts'
import { errorMessage } from '../errors.ts'
import type { SessionActionErrorHandler } from '../frame/app-navigation.ts'
import { Button } from '../ui/button.tsx'
import { cn } from '../ui/cn.ts'
import { ConfirmDialog } from '../ui/confirm-dialog.tsx'
import {
  type BulkActionKind,
  type BulkCleanupResult,
  bulkCleanupSkipReason,
  countLabel,
  formatBulkSummary,
  type HistoryRow,
  partitionBulkSelection,
} from './model.ts'

function pruneMissing(prev: Set<string>, valid: ReadonlyMap<string, Session>) {
  let changed = false
  const next = new Set<string>()
  for (const id of prev) {
    if (valid.has(id)) next.add(id)
    else changed = true
  }
  return changed ? next : prev
}

/** Manages bulk selection, scope resets, skip guards, and sequential mutations for WorkspaceHistory. */
export function useWorkspaceHistoryBulk({
  workspaceKey,
  sessions,
  rows,
  ready,
  onArchive,
  onBulkDelete,
  onClearMenuError,
}: {
  workspaceKey: string
  sessions: readonly Session[]
  rows: readonly HistoryRow[]
  ready: boolean
  onArchive: (
    session: Session,
    onError?: SessionActionErrorHandler,
  ) => Promise<boolean>
  onBulkDelete: (
    sessionId: string,
    onError?: SessionActionErrorHandler,
  ) => Promise<boolean>
  onClearMenuError: () => void
}) {
  const deleteButtonRef = useRef<HTMLButtonElement>(null)
  const mountedRef = useRef(true)
  const busyRef = useRef(false)
  const scopeRef = useRef(workspaceKey)
  scopeRef.current = workspaceKey
  const [selectMode, setSelectMode] = useState(false)
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set())
  const [skippedVisibleIds, setSkippedVisibleIds] = useState<Set<string>>(
    () => new Set(),
  )
  const [busy, setBusy] = useState<BulkActionKind>()
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [bulkResult, setBulkResult] = useState<BulkCleanupResult>()

  const sessionsById = useMemo(
    () => new Map(sessions.map((session) => [session.sessionId, session])),
    [sessions],
  )
  const sessionsByIdRef = useRef(sessionsById)
  sessionsByIdRef.current = sessionsById

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const prevScopeRef = useRef(workspaceKey)
  const clearMenuErrorRef = useRef(onClearMenuError)
  clearMenuErrorRef.current = onClearMenuError
  useEffect(() => {
    if (prevScopeRef.current === workspaceKey) return
    prevScopeRef.current = workspaceKey
    setSelectMode(false)
    setSelectedIds(new Set())
    setSkippedVisibleIds(new Set())
    setConfirmDelete(false)
    setBulkResult(undefined)
    setBusy(undefined)
    busyRef.current = false
    clearMenuErrorRef.current()
  }, [workspaceKey])

  useEffect(() => {
    if (!selectMode || busy) return
    setSelectedIds((prev) => pruneMissing(prev, sessionsById))
    setSkippedVisibleIds((prev) => pruneMissing(prev, sessionsById))
  }, [selectMode, busy, sessionsById])

  const eligibleVisibleIds: string[] = []
  const ineligibleVisibleIds: string[] = []
  if (selectMode && ready) {
    for (const row of rows) {
      if (bulkCleanupSkipReason(row.session)) {
        ineligibleVisibleIds.push(row.session.sessionId)
      } else {
        eligibleVisibleIds.push(row.session.sessionId)
      }
    }
  }
  const allVisibleSelected =
    eligibleVisibleIds.length > 0 &&
    eligibleVisibleIds.every((id) => selectedIds.has(id))
  const deletePlan = confirmDelete
    ? partitionBulkSelection(selectedIds, sessionsById, skippedVisibleIds)
    : undefined

  useEffect(() => {
    if (confirmDelete && deletePlan && deletePlan.eligible.length === 0) {
      setConfirmDelete(false)
    }
  }, [confirmDelete, deletePlan])

  const enterSelectMode = () => {
    onClearMenuError()
    setBulkResult(undefined)
    setSelectMode(true)
  }

  const exitSelectMode = () => {
    if (busyRef.current) return
    setSelectMode(false)
    setSelectedIds(new Set())
    setSkippedVisibleIds(new Set())
    setConfirmDelete(false)
  }

  const toggleSelected = (sessionId: string) => {
    setBulkResult(undefined)
    setSkippedVisibleIds(new Set())
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (next.has(sessionId)) next.delete(sessionId)
      else next.add(sessionId)
      return next
    })
  }

  const toggleSelectVisible = () => {
    setBulkResult(undefined)
    if (allVisibleSelected) {
      setSkippedVisibleIds(new Set())
      setSelectedIds((prev) => {
        const next = new Set(prev)
        for (const id of eligibleVisibleIds) next.delete(id)
        return next
      })
      return
    }
    setSkippedVisibleIds(new Set(ineligibleVisibleIds))
    setSelectedIds((prev) => {
      const next = new Set(prev)
      for (const id of eligibleVisibleIds) next.add(id)
      return next
    })
  }

  const runBulk = async (kind: BulkActionKind) => {
    if (busyRef.current) return
    const startedScope = workspaceKey
    const targetIds = [...selectedIds]
    const skippedIds = new Set<string>()
    for (const id of skippedVisibleIds) {
      if (selectedIds.has(id)) continue
      const session = sessionsByIdRef.current.get(id)
      if (session && bulkCleanupSkipReason(session)) skippedIds.add(id)
    }
    busyRef.current = true
    setBusy(kind)
    onClearMenuError()
    setBulkResult(undefined)
    let succeeded = 0
    let failed = 0
    let firstError: string | undefined
    const remainingSelected = new Set<string>()
    // Sequential mutations keep store.ts rollback snapshots isolated across items.
    for (const id of targetIds) {
      if (scopeRef.current !== startedScope) break
      const latest = sessionsByIdRef.current.get(id)
      if (!latest) continue
      if (bulkCleanupSkipReason(latest)) {
        skippedIds.add(id)
        continue
      }
      let failure = ''
      const handleError: SessionActionErrorHandler = (cause) => {
        failure = errorMessage(cause)
        return mountedRef.current && scopeRef.current === startedScope
      }
      const ok =
        kind === 'archive'
          ? await onArchive(latest, handleError)
          : await onBulkDelete(latest.sessionId, handleError)
      if (ok) {
        succeeded += 1
      } else {
        failed += 1
        if (!firstError && failure) firstError = failure
        remainingSelected.add(id)
      }
    }
    if (!mountedRef.current || scopeRef.current !== startedScope) return
    busyRef.current = false
    setBusy(undefined)
    setSkippedVisibleIds(new Set())
    setSelectedIds(remainingSelected)
    if (failed === 0 && remainingSelected.size === 0) setSelectMode(false)
    setBulkResult({
      kind,
      succeeded,
      skipped: skippedIds.size,
      failed,
      firstError,
    })
  }

  const requestBulkDelete = () => {
    if (busyRef.current || selectedIds.size === 0) return
    const plan = partitionBulkSelection(
      selectedIds,
      sessionsById,
      skippedVisibleIds,
    )
    if (plan.eligible.length === 0) {
      void runBulk('delete')
      return
    }
    setConfirmDelete(true)
  }

  return {
    deleteButtonRef,
    busyRef,
    mountedRef,
    scopeRef,
    selectMode,
    selectedIds,
    busy,
    bulkResult,
    eligibleVisibleCount: eligibleVisibleIds.length,
    allVisibleSelected,
    deletePlan,
    setConfirmDelete,
    clearBulkResult: () => setBulkResult(undefined),
    enterSelectMode,
    exitSelectMode,
    toggleSelected,
    toggleSelectVisible,
    runBulk,
    requestBulkDelete,
  }
}

/** Custom 15x15 warm macOS checkbox matching MacCheckboxTile for bulk history rows. */
export function HistorySelectCheckbox({
  label,
  checked,
  disabled,
  skipReason,
  onChange,
}: {
  label: string
  checked: boolean
  disabled: boolean
  skipReason?: string
  onChange: () => void
}) {
  return (
    <label
      title={skipReason}
      className={cn(
        'relative flex flex-none cursor-default items-center self-stretch py-2 pr-0 pl-3 select-none',
        disabled && 'opacity-45',
      )}
    >
      <input
        type="checkbox"
        aria-label={label}
        title={skipReason}
        checked={checked}
        disabled={disabled}
        onChange={onChange}
        className="peer absolute inset-0 m-0 size-full cursor-default opacity-0"
      />
      <span
        aria-hidden="true"
        className={cn(
          'inline-flex size-[15px] flex-none items-center justify-center rounded-[4px] border text-on-button transition-[background-color,border-color] duration-micro ease-vela-out peer-focus-visible:outline-[2.5px] peer-focus-visible:outline-solid peer-focus-visible:outline-focus-ring peer-focus-visible:outline-offset-0 motion-reduce:transition-none',
          checked
            ? 'border-button bg-button'
            : 'border-border-strong bg-canvas',
        )}
      >
        {checked ? <Check size={11} strokeWidth={2.5} /> : null}
      </span>
    </label>
  )
}

/** Inline bulk-selection toolbar rendered below the WorkspaceHistory search row. */
export function HistoryBulkToolbar({
  selectedCount,
  eligibleVisibleCount,
  allVisibleSelected,
  busy,
  deleteButtonRef,
  onToggleVisible,
  onArchive,
  onDelete,
  onCancel,
}: {
  selectedCount: number
  eligibleVisibleCount: number
  allVisibleSelected: boolean
  busy?: BulkActionKind
  deleteButtonRef: RefObject<HTMLButtonElement | null>
  onToggleVisible: () => void
  onArchive: () => void
  onDelete: () => void
  onCancel: () => void
}) {
  const locked = Boolean(busy)
  return (
    <div className="px-[20px] pt-0 pb-[10px]">
      <section
        aria-label="Bulk session actions"
        className="flex flex-wrap items-center gap-2 rounded-[10px] border border-hairline bg-group px-3 py-1.5 text-[length:var(--vela-text-xs)]"
      >
        <span
          className="mr-auto font-medium text-ink tabular-nums"
          aria-live="polite"
        >
          {selectedCount} selected
        </span>
        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            variant="ghost"
            size="sm"
            disabled={locked || eligibleVisibleCount === 0}
            onClick={onToggleVisible}
          >
            {allVisibleSelected ? 'Clear visible' : 'Select visible'}
          </Button>
          <Button
            variant="secondary"
            size="sm"
            disabled={locked || selectedCount === 0}
            loading={busy === 'archive'}
            onClick={onArchive}
          >
            Archive selected
          </Button>
          <Button
            ref={deleteButtonRef}
            variant="danger"
            size="sm"
            disabled={locked || selectedCount === 0}
            loading={busy === 'delete'}
            onClick={onDelete}
          >
            Delete selected
          </Button>
          <Button
            variant="ghost"
            size="sm"
            disabled={locked}
            onClick={onCancel}
          >
            Cancel
          </Button>
        </div>
      </section>
    </div>
  )
}

/** Confirmation dialog gating destructive bulk session deletion. */
export function HistoryBulkConfirmDelete({
  eligibleCount,
  skippedCount,
  trigger,
  onCancel,
  onConfirm,
}: {
  eligibleCount: number
  skippedCount: number
  trigger: HTMLButtonElement | null
  onCancel: () => void
  onConfirm: () => void
}) {
  const target = `${eligibleCount} selected ${eligibleCount === 1 ? 'session' : 'sessions'}`
  const pronoun = eligibleCount === 1 ? 'Its' : 'Their'
  const skippedNote =
    skippedCount > 0
      ? ` ${skippedCount} active or worktree ${skippedCount === 1 ? 'session' : 'sessions'} will be skipped.`
      : ''
  return (
    <ConfirmDialog
      title={`Delete ${countLabel(eligibleCount)}`}
      description={`Delete ${target}? ${pronoun} messages will be removed.${skippedNote}`}
      trigger={trigger}
      onCancel={onCancel}
      onConfirm={onConfirm}
    />
  )
}

/** Inline summary status or error line after a bulk archive/delete run. */
export function HistoryBulkNotice({ result }: { result: BulkCleanupResult }) {
  const text = formatBulkSummary(result)
  if (result.failed > 0) {
    return (
      <p
        role="alert"
        className="m-0 px-[20px] pb-[10px] text-[length:var(--vela-text-xs)] text-accent-ink tabular-nums"
      >
        {text}
      </p>
    )
  }
  return (
    <p
      role="status"
      aria-live="polite"
      className="m-0 px-[20px] pb-[10px] text-[length:var(--vela-text-xs)] text-muted tabular-nums"
    >
      {text}
    </p>
  )
}
