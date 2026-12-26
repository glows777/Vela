/**
 * Compact keyboard-first floating `Cmd+N` launcher (`hdncPicker`):
 * - `1–9`: instant launch
 * - `ArrowUp`/`ArrowDown` (`Ctrl+P`/`Ctrl+N`, `Home`/`End`) + `Enter`: launch selected engine
 * - `ArrowLeft`/`ArrowRight`: switch workspace/Space
 * - `Tab`: toggle Git Worktree on/off (for local and remote SSH workspaces)
 * - Remembers last-picked engine & per-workspace Worktree/base-branch preference
 */

import {
  ChevronLeft,
  ChevronRight,
  Folder,
  GitBranch,
  SlidersHorizontal,
} from 'lucide-react'
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { HerdrSnapshot } from '../../shared/herdr.ts'
import { AgentIcon } from '../components/agent-icon.tsx'
import { useI18n } from '../i18n.tsx'
import { cn } from '../ui/cn.ts'
import { useOverlayLayer } from '../ui/overlay-stack.ts'
import {
  buildFastLauncherRequest,
  buildFastLauncherRows,
  canUseFastLauncherWorktree,
  loadLastFastLauncherEngine,
  saveLastFastLauncherEngine,
  stepSpaceIndex,
} from './fast-agent-launcher-model.ts'
import { useHerdrSettings } from './herdr-settings-store.ts'
import type { NewAgentPrefill } from './new-agent-dialog.tsx'
import {
  collectNewAgentSpaces,
  resolveInitialSpaceSelection,
} from './new-agent-spaces.ts'
import type { HerdrLaunchRequest } from './use-herdr-launch.ts'
import { useWorktreeBranches } from './use-worktree-branches.ts'
import { WorktreeBaseBranchSelect } from './worktree-launch-controls.tsx'
import {
  loadWorktreeWorkspacePref,
  resolveDefaultWorktreeBaseRef,
  saveWorktreeWorkspacePref,
} from './worktree-prefs.ts'

export function FastAgentLauncher({
  open,
  isMac = false,
  snapshot,
  activeAgentAddress,
  onOpenChange,
  onLaunch,
  onOpenFullDialog,
}: {
  open: boolean
  isMac?: boolean
  snapshot: HerdrSnapshot
  activeAgentAddress?: string
  onOpenChange: (open: boolean) => void
  onLaunch: (request: HerdrLaunchRequest) => void
  onOpenFullDialog: (prefill?: NewAgentPrefill) => void
}) {
  const { t } = useI18n()
  const listId = useId()
  const herdrSettings = useHerdrSettings()
  const panelRef = useRef<HTMLDivElement>(null)
  const pointerPosRef = useRef<{ x: number; y: number } | null>(null)
  const wasOpenRef = useRef(false)

  const spaces = useMemo(
    () => (open ? collectNewAgentSpaces(snapshot, t) : []),
    [open, snapshot, t],
  )
  const rows = useMemo(
    () => (open ? buildFastLauncherRows(snapshot, t) : []),
    [open, snapshot, t],
  )

  const [selectedRow, setSelectedRow] = useState(0)
  const [spaceIndex, setSpaceIndex] = useState(0)
  const [worktree, setWorktree] = useState(false)
  const [worktreeBaseRef, setWorktreeBaseRef] = useState('')

  // Reset initial workspace + remembered engine & per-workspace worktree pref on open.
  if (open && !wasOpenRef.current) {
    wasOpenRef.current = true
    pointerPosRef.current = null
    const initial = resolveInitialSpaceSelection({
      snapshot,
      spaces,
      activeAgentAddress,
    })
    const initialIdx = spaces.findIndex((s) => s.key === initial.spaceKey)
    const resolvedIdx = initialIdx >= 0 ? initialIdx : 0
    setSpaceIndex(resolvedIdx)
    const lastEngine = loadLastFastLauncherEngine()
    const rowIdx = rows.findIndex((r) => r.value === lastEngine)
    setSelectedRow(rowIdx >= 0 ? rowIdx : 0)
    const initialSpace = spaces[resolvedIdx]
    const savedPref = loadWorktreeWorkspacePref(
      initialSpace?.machine ?? null,
      initialSpace?.folder,
    )
    setWorktree(savedPref?.enabled ?? false)
    setWorktreeBaseRef(savedPref?.baseRef ?? '')
  } else if (!open && wasOpenRef.current) {
    wasOpenRef.current = false
  }

  const safeRowIndex =
    rows.length === 0 ? 0 : Math.max(0, Math.min(selectedRow, rows.length - 1))
  const safeSpaceIndex =
    spaces.length === 0
      ? 0
      : Math.max(0, Math.min(spaceIndex, spaces.length - 1))
  const activeSpace = spaces[safeSpaceIndex]
  const canWorktree = canUseFastLauncherWorktree(activeSpace)
  const effectiveWorktree = canWorktree && worktree
  const branchesState = useWorktreeBranches({
    enabled: open && effectiveWorktree,
    machine: activeSpace?.machine ?? null,
    repoPath: activeSpace?.folder,
  })
  const worktreeBlocked =
    effectiveWorktree && (branchesState.isNotGitRepo || branchesState.loading)
  const resolvedBaseRef = useMemo(
    () => resolveDefaultWorktreeBaseRef(branchesState.result, worktreeBaseRef),
    [branchesState.result, worktreeBaseRef],
  )

  const selectSpaceIndex = useCallback(
    (nextIndex: number) => {
      setSpaceIndex(nextIndex)
      const nextSpace = spaces[nextIndex]
      const saved = loadWorktreeWorkspacePref(
        nextSpace?.machine ?? null,
        nextSpace?.folder,
      )
      setWorktree(saved?.enabled ?? false)
      setWorktreeBaseRef(saved?.baseRef ?? '')
    },
    [spaces],
  )

  const toggleWorktree = useCallback(() => {
    if (!canWorktree || !activeSpace) return
    setWorktree((cur) => {
      const next = !cur
      saveWorktreeWorkspacePref(activeSpace.machine, activeSpace.folder, {
        enabled: next,
        ...(resolvedBaseRef !== 'HEAD' ? { baseRef: resolvedBaseRef } : {}),
      })
      return next
    })
  }, [canWorktree, activeSpace, resolvedBaseRef])

  const handleBaseRefChange = useCallback(
    (nextRef: string) => {
      setWorktreeBaseRef(nextRef)
      if (activeSpace) {
        saveWorktreeWorkspacePref(activeSpace.machine, activeSpace.folder, {
          enabled: effectiveWorktree,
          ...(nextRef !== 'HEAD' ? { baseRef: nextRef } : {}),
        })
      }
    },
    [activeSpace, effectiveWorktree],
  )

  const close = useCallback(() => onOpenChange(false), [onOpenChange])

  useOverlayLayer({
    id: 'fast-agent-launcher',
    kind: 'dialog',
    active: open,
    blocksAppShortcuts: true,
    onDismiss: close,
  })

  const launchAgent = useCallback(
    (agentValue: string) => {
      if (snapshot.connection !== 'connected' || worktreeBlocked) return
      saveLastFastLauncherEngine(agentValue)
      const useWorktree = effectiveWorktree
      const chosenBaseRef =
        useWorktree && resolvedBaseRef !== 'HEAD' ? resolvedBaseRef : undefined
      if (activeSpace?.folder) {
        saveWorktreeWorkspacePref(activeSpace.machine, activeSpace.folder, {
          enabled: useWorktree,
          ...(chosenBaseRef ? { baseRef: chosenBaseRef } : {}),
        })
      }
      const request = buildFastLauncherRequest({
        agent: agentValue,
        space: activeSpace,
        worktree: useWorktree,
        worktreeBaseRef: chosenBaseRef,
        bypassPermissions: herdrSettings.bypassPermissionsByDefault,
      })
      onOpenChange(false)
      onLaunch(request)
    },
    [
      snapshot.connection,
      worktreeBlocked,
      activeSpace,
      effectiveWorktree,
      resolvedBaseRef,
      herdrSettings.bypassPermissionsByDefault,
      onOpenChange,
      onLaunch,
    ],
  )

  const openMoreOptions = useCallback(() => {
    const picked = rows[safeRowIndex]
    onOpenChange(false)
    onOpenFullDialog({
      ...(activeSpace
        ? {
            machine: activeSpace.machine,
            ...(activeSpace.folder ? { cwd: activeSpace.folder } : {}),
            ...(activeSpace.realSpaceId
              ? { spaceId: activeSpace.realSpaceId }
              : {}),
          }
        : {}),
      ...(picked ? { agent: picked.value } : {}),
      ...(effectiveWorktree ? { worktree: true } : {}),
      ...(effectiveWorktree && resolvedBaseRef !== 'HEAD'
        ? { worktreeBaseRef: resolvedBaseRef }
        : {}),
    })
  }, [
    rows,
    safeRowIndex,
    activeSpace,
    effectiveWorktree,
    resolvedBaseRef,
    onOpenChange,
    onOpenFullDialog,
  ])

  useEffect(() => {
    if (!open) return
    panelRef.current?.focus({ preventScroll: true })
  }, [open])

  useEffect(() => {
    if (!open) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.isComposing ||
        event.key === 'Process' ||
        event.keyCode === 229
      ) {
        return
      }
      const primaryMod = isMac
        ? event.metaKey && !event.ctrlKey
        : event.ctrlKey && !event.metaKey

      if (primaryMod && !event.altKey && event.key.toLowerCase() === 'n') {
        event.preventDefault()
        event.stopPropagation()
        if (event.shiftKey) openMoreOptions()
        else close()
        return
      }

      if (panelRef.current?.querySelector(':popover-open')) {
        return
      }

      if (
        event.key === 'Tab' &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey
      ) {
        event.preventDefault()
        event.stopPropagation()
        toggleWorktree()
        return
      }

      if (rows.length === 0) return

      if (
        event.key === 'ArrowDown' ||
        (event.ctrlKey && !event.metaKey && event.key.toLowerCase() === 'n')
      ) {
        event.preventDefault()
        setSelectedRow((idx) => (idx + 1) % rows.length)
        return
      }
      if (
        event.key === 'ArrowUp' ||
        (event.ctrlKey && !event.metaKey && event.key.toLowerCase() === 'p')
      ) {
        event.preventDefault()
        setSelectedRow((idx) => (idx - 1 + rows.length) % rows.length)
        return
      }
      if (event.key === 'Home') {
        event.preventDefault()
        setSelectedRow(0)
        return
      }
      if (event.key === 'End') {
        event.preventDefault()
        setSelectedRow(rows.length - 1)
        return
      }
      if (
        event.key === 'ArrowRight' &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        spaces.length > 1
      ) {
        event.preventDefault()
        selectSpaceIndex(stepSpaceIndex(safeSpaceIndex, spaces.length, 1))
        return
      }
      if (
        event.key === 'ArrowLeft' &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        spaces.length > 1
      ) {
        event.preventDefault()
        selectSpaceIndex(stepSpaceIndex(safeSpaceIndex, spaces.length, -1))
        return
      }
      if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault()
        const target = rows[safeRowIndex]
        if (target) launchAgent(target.value)
        return
      }
      if (
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        event.key >= '1' &&
        event.key <= '9'
      ) {
        const idx = Number(event.key) - 1
        const target = rows[idx]
        if (target) {
          event.preventDefault()
          launchAgent(target.value)
        }
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [
    open,
    isMac,
    rows,
    spaces.length,
    safeRowIndex,
    safeSpaceIndex,
    selectSpaceIndex,
    toggleWorktree,
    close,
    launchAgent,
    openMoreOptions,
  ])

  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null
      if (target && panelRef.current && !panelRef.current.contains(target)) {
        close()
      }
    }
    window.addEventListener('pointerdown', onPointerDown, true)
    return () => window.removeEventListener('pointerdown', onPointerDown, true)
  }, [open, close])

  if (!open || typeof document === 'undefined') return null

  return createPortal(
    <div
      className="fixed inset-0 z-[95] flex items-start justify-center bg-scrim/55 pt-[16vh]"
      data-fast-agent-launcher-backdrop="true"
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label={t('herdr.fastLauncher.title')}
        data-overlay-layer="dialog"
        data-fast-agent-launcher="true"
        tabIndex={-1}
        className="w-[420px] max-w-[calc(100vw-32px)] overflow-hidden rounded-[18px] border border-hairline bg-popover text-ink shadow-dialog backdrop-blur-[32px] backdrop-saturate-[1.6] focus:outline-none select-none"
        onPointerMove={(event) => {
          pointerPosRef.current = { x: event.clientX, y: event.clientY }
        }}
      >
        {/* Header: Title + Worktree Tab Switch + Workspace Switcher */}
        <div className="flex items-center gap-2 border-b border-b-hairline px-3.5 py-2.5">
          <span className="flex-none text-[13.5px] font-semibold tracking-[-0.01em] text-ink">
            {t('herdr.fastLauncher.title')}
          </span>
          <span className="flex-1" />
          {canWorktree ? (
            <button
              type="button"
              role="switch"
              aria-checked={effectiveWorktree}
              data-fast-launcher-worktree={effectiveWorktree ? 'on' : 'off'}
              title={t('herdr.fastLauncher.worktreeHint')}
              onClick={toggleWorktree}
              className={cn(
                'inline-flex h-6 flex-none items-center gap-1.5 rounded-[var(--vela-radius-pill)] border px-2 text-[11px] font-medium cursor-default transition-colors duration-micro ease-standard',
                effectiveWorktree
                  ? 'border-teal/40 bg-nav-selected text-on-nav-selected'
                  : 'border-hairline bg-fill-quiet text-muted hover:text-ink',
              )}
            >
              <GitBranch size={11} aria-hidden="true" />
              <span>{t('herdr.fastLauncher.worktree')}</span>
              <kbd className="font-mono text-[9.5px] opacity-75">Tab</kbd>
            </button>
          ) : null}
          {activeSpace ? (
            <div
              className="flex min-w-0 max-w-[190px] items-center gap-0.5"
              data-fast-launcher-space={activeSpace.key}
            >
              {spaces.length > 1 ? (
                <button
                  type="button"
                  aria-label={t('herdr.fastLauncher.prevWorkspace')}
                  onClick={() =>
                    selectSpaceIndex(
                      stepSpaceIndex(safeSpaceIndex, spaces.length, -1),
                    )
                  }
                  className="grid size-5 flex-none place-items-center rounded-[var(--vela-radius-sm)] border-0 bg-transparent p-0 text-muted cursor-default hover:bg-fill-quiet hover:text-ink"
                >
                  <ChevronLeft size={13} aria-hidden="true" />
                </button>
              ) : null}
              <span
                className="inline-flex min-w-0 items-center gap-1 text-[11.5px] text-muted"
                title={
                  activeSpace.machine
                    ? `${activeSpace.machine}:${activeSpace.folder ?? activeSpace.name}`
                    : (activeSpace.folder ?? activeSpace.name)
                }
              >
                {activeSpace.machine !== null ? (
                  <span
                    className="size-[5px] flex-none rounded-[var(--vela-radius-round)] bg-live-dot"
                    aria-hidden="true"
                  />
                ) : (
                  <Folder
                    size={11.5}
                    className="flex-none"
                    aria-hidden="true"
                  />
                )}
                <span className="truncate">{activeSpace.name}</span>
              </span>
              {spaces.length > 1 ? (
                <button
                  type="button"
                  aria-label={t('herdr.fastLauncher.nextWorkspace')}
                  onClick={() =>
                    selectSpaceIndex(
                      stepSpaceIndex(safeSpaceIndex, spaces.length, 1),
                    )
                  }
                  className="grid size-5 flex-none place-items-center rounded-[var(--vela-radius-sm)] border-0 bg-transparent p-0 text-muted cursor-default hover:bg-fill-quiet hover:text-ink"
                >
                  <ChevronRight size={13} aria-hidden="true" />
                </button>
              ) : null}
            </div>
          ) : null}
        </div>

        {/* Worktree base branch sub-bar (visible only when Worktree is active) */}
        {effectiveWorktree ? (
          <div
            className="flex items-center justify-between gap-2 border-b border-b-hairline bg-canvas/70 px-3.5 py-1.5 text-[11.5px]"
            data-fast-launcher-branch-bar="true"
          >
            <span className="flex-none text-muted">
              {t('herdr.worktree.fastLauncherBase')}
            </span>
            {branchesState.isNotGitRepo ? (
              <span
                className="truncate text-[11px] text-accent-ink"
                data-fast-launcher-not-git="true"
              >
                {t('herdr.worktree.notGitRepo')}
              </span>
            ) : (
              <div className="min-w-0 max-w-[260px]">
                <WorktreeBaseBranchSelect
                  compact
                  value={resolvedBaseRef}
                  branchesState={branchesState}
                  onChange={handleBaseRefChange}
                />
              </div>
            )}
          </div>
        ) : null}

        {/* Engine rows */}
        <div
          id={listId}
          role="listbox"
          aria-label={t('herdr.fastLauncher.enginesAria')}
          className="flex flex-col gap-0.5 p-1.5"
        >
          {rows.map((row, idx) => {
            const active = idx === safeRowIndex
            const digit = idx < 9 ? idx + 1 : null
            return (
              <div key={row.value}>
                {row.dividerBefore ? (
                  <div
                    className="my-1 mx-2 h-px bg-hairline"
                    aria-hidden="true"
                  />
                ) : null}
                <button
                  type="button"
                  role="option"
                  aria-selected={active}
                  disabled={worktreeBlocked}
                  data-fast-launcher-row={row.value}
                  data-fast-launcher-digit={digit ?? undefined}
                  className={cn(
                    'flex w-full items-center gap-2.5 rounded-[var(--vela-radius-md)] border-0 px-2.5 py-2 text-left text-[13px] cursor-default transition-colors duration-micro ease-standard disabled:opacity-45',
                    active
                      ? 'bg-nav-selected text-on-nav-selected'
                      : 'bg-transparent text-ink hover:bg-fill-quiet',
                  )}
                  onPointerMove={(event) => {
                    const prev = pointerPosRef.current
                    if (
                      prev &&
                      (prev.x !== event.clientX || prev.y !== event.clientY)
                    ) {
                      setSelectedRow(idx)
                    }
                  }}
                  onClick={() => launchAgent(row.value)}
                >
                  <AgentIcon engine={row.engine} size={15} />
                  <span className="min-w-0 flex-1 truncate font-medium">
                    {row.label}
                  </span>
                  {row.detail ? (
                    <span className="max-w-[140px] truncate text-[11px] opacity-70">
                      {row.detail}
                    </span>
                  ) : null}
                  {digit !== null ? (
                    <kbd
                      className={cn(
                        'flex-none font-mono text-[11px] tabular-nums',
                        active ? 'opacity-90' : 'text-subtle',
                      )}
                    >
                      {digit}
                    </kbd>
                  ) : null}
                </button>
              </div>
            )
          })}
        </div>

        {/* Footer hints + More options button */}
        <div className="flex items-center justify-between gap-2 border-t border-t-hairline px-3 py-2 text-[11px] text-subtle">
          <span className="truncate">
            {spaces.length > 1
              ? t('herdr.fastLauncher.hintsWithWorkspace')
              : t('herdr.fastLauncher.hints')}
          </span>
          <button
            type="button"
            data-fast-launcher-more="true"
            onClick={openMoreOptions}
            className="inline-flex flex-none items-center gap-1 rounded-[var(--vela-radius-sm)] border-0 bg-transparent px-1.5 py-0.5 text-[11px] font-medium text-muted cursor-default transition-colors duration-micro ease-standard hover:bg-fill-quiet hover:text-ink"
          >
            <SlidersHorizontal size={11} aria-hidden="true" />
            <span>{t('herdr.fastLauncher.moreOptions')}</span>
          </button>
        </div>
      </div>
    </div>,
    document.body,
  )
}
