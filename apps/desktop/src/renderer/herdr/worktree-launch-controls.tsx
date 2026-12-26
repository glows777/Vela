/**
 * Shared Mono worktree launch controls reused across `NewAgentDialog`,
 * `FastAgentLauncher`, and `Home` quick-launch so base branch discovery,
 * local + remote SSH parity, and workspace preference persistence stay cohesive.
 */

import { Folder, GitBranch, Loader2 } from 'lucide-react'
import { useEffect, useId, useMemo, useRef, useState } from 'react'
import type { HerdrSnapshot } from '../../shared/herdr.ts'
import type { HerdrListWorktreeBranchesResult } from '../../shared/herdr-worktree.ts'
import type { TranslateFn } from '../../shared/i18n/index.ts'
import { shortHomePath } from '../format.ts'
import { useI18n } from '../i18n.tsx'
import { cn } from '../ui/cn.ts'
import { useAnchoredPopover } from '../ui/dialog.tsx'
import { Select, type SelectOption } from '../ui/select.tsx'
import { Switch } from '../ui/switch.tsx'
import { collectNewAgentSpaces } from './new-agent-spaces.ts'
import {
  useWorktreeBranches,
  type WorktreeBranchesState,
} from './use-worktree-branches.ts'
import {
  loadWorktreeWorkspacePref,
  resolveDefaultWorktreeBaseRef,
  saveWorktreeWorkspacePref,
} from './worktree-prefs.ts'

const cardClass =
  'flex flex-col gap-2 rounded-[var(--vela-radius-md)] bg-canvas px-2.5 py-2 shadow-[0_0_0_0.5px_var(--vela-hairline)]'
const switchClass =
  'flex-row-reverse justify-between w-full [&_label]:text-[length:var(--vela-text-sm)] [&_label]:font-medium'
const noteClass =
  'm-0 text-muted text-[length:var(--vela-text-xs)] leading-[1.45]'
const remoteDotClass =
  'size-[6px] flex-none rounded-[var(--vela-radius-round)] bg-live-dot'
const HOME_FOLDER_VALUE = '__home_folder__'

export type HomeHerdrWorktreeSelection = {
  machine: string | null
  cwd: string
  spaceId?: string
  worktree: boolean
  worktreeBaseRef?: string
  blockedNotGitRepo?: boolean
  loadingBranches?: boolean
}

/** Builds grouped Local / Remote `<Select>` options from `listWorktreeBranches`. */
function buildWorktreeBranchOptions(
  result: HerdrListWorktreeBranchesResult | null,
  currentValue: string,
  t: TranslateFn,
): SelectOption<string>[] {
  const out: SelectOption<string>[] = []
  const seen = new Set<string>()
  const branches = result?.branches ?? []
  const localLabel = t('herdr.worktree.baseBranchGroupLocal')
  const remoteLabel = t('herdr.worktree.baseBranchGroupRemote')

  for (const branch of branches) {
    if (seen.has(branch.name)) continue
    seen.add(branch.name)
    const badge = branch.isDefault
      ? t('herdr.worktree.baseBranchDefault')
      : branch.isCurrent
        ? t('herdr.worktree.baseBranchCurrent')
        : undefined
    out.push({
      value: branch.name,
      label: branch.name,
      badge,
      group: branch.kind === 'remote' ? remoteLabel : localLabel,
      icon: (
        <GitBranch
          size={12}
          className="text-subtle [[data-active]_&]:text-inherit"
          aria-hidden="true"
        />
      ),
    })
  }

  const trimmed = currentValue.trim()
  if (trimmed && trimmed !== 'HEAD' && !seen.has(trimmed)) {
    out.unshift({
      value: trimmed,
      label: trimmed,
      icon: (
        <GitBranch
          size={12}
          className="text-subtle [[data-active]_&]:text-inherit"
          aria-hidden="true"
        />
      ),
    })
  }

  if (out.length === 0) {
    out.push({
      value: 'HEAD',
      label: t('herdr.worktree.baseBranchHeadFallback'),
      icon: (
        <GitBranch
          size={12}
          className="text-subtle [[data-active]_&]:text-inherit"
          aria-hidden="true"
        />
      ),
    })
  }
  return out
}

export function WorktreeBaseBranchSelect({
  id,
  value,
  branchesState,
  compact = false,
  dropUp = false,
  disabled = false,
  className,
  onChange,
}: {
  id?: string
  value: string
  branchesState: WorktreeBranchesState
  compact?: boolean
  dropUp?: boolean
  disabled?: boolean
  className?: string
  onChange: (nextRef: string) => void
}) {
  const { t } = useI18n()
  const options = useMemo(
    () => buildWorktreeBranchOptions(branchesState.result, value, t),
    [branchesState.result, value, t],
  )
  const effectiveValue =
    options.find((item) => item.value === value)?.value ??
    options[0]?.value ??
    'HEAD'

  if (branchesState.loading && !branchesState.result) {
    return (
      <span
        className="inline-flex h-[25px] items-center gap-1.5 text-[11.5px] text-muted select-none"
        role="status"
      >
        <Loader2 size={12} className="animate-spin" aria-hidden="true" />
        <span>{t('herdr.worktree.baseBranchLoading')}</span>
      </span>
    )
  }

  return (
    <Select
      id={id}
      label={t('herdr.worktree.baseBranchLabel')}
      value={effectiveValue}
      options={options}
      compact={compact}
      dropUp={dropUp}
      disabled={disabled || branchesState.isNotGitRepo}
      className={className}
      menuClassName={compact ? undefined : 'w-[anchor-size(width)]'}
      onChange={onChange}
    />
  )
}

/** Form card for `NewAgentDialog` supporting local and remote SSH Git worktrees. */
export function WorktreeLaunchCard({
  enabled,
  baseRef,
  machine,
  folder,
  branchesState,
  onEnabledChange,
  onBaseRefChange,
}: {
  enabled: boolean
  baseRef: string
  machine: string | null
  folder: string
  branchesState: WorktreeBranchesState
  onEnabledChange: (next: boolean) => void
  onBaseRefChange: (nextRef: string) => void
}) {
  const { t } = useI18n()
  const switchId = useId()
  const branchId = useId()
  const hasFolder = folder.trim().length > 0

  return (
    <div className={cardClass} data-worktree-launch-card="true">
      <Switch
        id={switchId}
        className={switchClass}
        label={t('herdr.worktree.toggleLabel')}
        checked={enabled && hasFolder}
        disabled={!hasFolder}
        onCheckedChange={onEnabledChange}
      />
      <p className={noteClass}>
        {!hasFolder
          ? t('herdr.worktree.noteNeedFolder')
          : machine
            ? t('herdr.worktree.noteRemote', { machine })
            : t('herdr.worktree.noteLocal')}
      </p>
      {enabled && hasFolder ? (
        <div className="flex flex-col gap-1.5 pt-1 border-t border-t-hairline">
          <div className="flex items-center justify-between gap-2">
            <label
              htmlFor={branchId}
              className="text-[length:var(--vela-text-xs)] font-medium text-muted select-none"
            >
              {t('herdr.worktree.baseBranchLabel')}
            </label>
            {branchesState.loading && branchesState.result ? (
              <Loader2
                size={11}
                className="animate-spin text-subtle"
                aria-hidden="true"
              />
            ) : null}
          </div>
          {branchesState.isNotGitRepo ? (
            <p
              className="m-0 text-[length:var(--vela-text-xs)] text-accent-ink"
              role="status"
              data-worktree-not-git="true"
            >
              {t('herdr.worktree.notGitRepo')}
            </p>
          ) : (
            <>
              <WorktreeBaseBranchSelect
                id={branchId}
                value={baseRef}
                branchesState={branchesState}
                onChange={onBaseRefChange}
              />
              {branchesState.error ? (
                <p
                  className="m-0 text-[11px] text-accent-ink"
                  role="status"
                  title={branchesState.error}
                >
                  {t('herdr.worktree.branchesUnavailable')}
                </p>
              ) : null}
            </>
          )}
        </div>
      ) : null}
    </div>
  )
}

/**
 * Compact `25px` composer chip + anchored Mono popover for `Home` Herdr quick-launch,
 * providing local + remote workspace selection, Worktree toggle, and base branch picker.
 */
export function HomeHerdrWorktreeControl({
  herdrSnapshot,
  homeDir,
  onChange,
}: {
  herdrSnapshot?: HerdrSnapshot
  homeDir?: string
  onChange: (selection: HomeHerdrWorktreeSelection) => void
}) {
  const { t } = useI18n()
  const { open, setOpen, wrapRef, present, contentRef } = useAnchoredPopover()
  const switchId = useId()
  const spaceIdField = useId()
  const branchField = useId()

  const spaces = useMemo(
    () =>
      herdrSnapshot?.connection === 'connected'
        ? collectNewAgentSpaces(herdrSnapshot, t).filter((s) =>
            Boolean(s.folder?.trim()),
          )
        : [],
    [herdrSnapshot, t],
  )

  const [selectedKey, setSelectedKey] = useState<string | null>(null)
  const selectedSpace =
    selectedKey === HOME_FOLDER_VALUE
      ? undefined
      : selectedKey
        ? (spaces.find((s) => s.key === selectedKey) ?? spaces[0])
        : spaces[0]
  const effectiveKey = selectedSpace ? selectedSpace.key : HOME_FOLDER_VALUE
  const effectiveMachine = selectedSpace ? selectedSpace.machine : null
  const effectiveFolder = selectedSpace?.folder?.trim() || homeDir?.trim() || ''

  const [worktree, setWorktree] = useState<boolean>(() => {
    const saved = loadWorktreeWorkspacePref(effectiveMachine, effectiveFolder)
    return saved?.enabled ?? false
  })
  const [baseRef, setBaseRef] = useState<string>(() => {
    const saved = loadWorktreeWorkspacePref(effectiveMachine, effectiveFolder)
    return saved?.baseRef ?? ''
  })
  const workspaceKey = `${effectiveMachine ?? ''}::${effectiveFolder}`
  const lastWorkspaceKeyRef = useRef(workspaceKey)

  if (lastWorkspaceKeyRef.current !== workspaceKey) {
    lastWorkspaceKeyRef.current = workspaceKey
    const saved = loadWorktreeWorkspacePref(effectiveMachine, effectiveFolder)
    setWorktree(saved?.enabled ?? false)
    setBaseRef(saved?.baseRef ?? '')
  }

  const branchesState = useWorktreeBranches({
    enabled: Boolean((open || worktree) && effectiveFolder),
    machine: effectiveMachine,
    repoPath: effectiveFolder,
  })

  const resolvedBaseRef = useMemo(
    () => resolveDefaultWorktreeBaseRef(branchesState.result, baseRef),
    [branchesState.result, baseRef],
  )

  const effectiveWorktree = worktree && Boolean(effectiveFolder)
  const blockedNotGitRepo = effectiveWorktree && branchesState.isNotGitRepo
  const loadingBranches = effectiveWorktree && branchesState.loading

  useEffect(() => {
    onChange({
      machine: effectiveMachine,
      cwd: effectiveFolder,
      ...(selectedSpace?.realSpaceId
        ? { spaceId: selectedSpace.realSpaceId }
        : {}),
      worktree: effectiveWorktree,
      ...(effectiveWorktree && resolvedBaseRef && resolvedBaseRef !== 'HEAD'
        ? { worktreeBaseRef: resolvedBaseRef }
        : {}),
      ...(blockedNotGitRepo ? { blockedNotGitRepo: true } : {}),
      ...(loadingBranches ? { loadingBranches: true } : {}),
    })
  }, [
    onChange,
    effectiveMachine,
    effectiveFolder,
    selectedSpace?.realSpaceId,
    effectiveWorktree,
    resolvedBaseRef,
    blockedNotGitRepo,
    loadingBranches,
  ])

  const workspaceOptions = useMemo<SelectOption<string>[]>(() => {
    const opts: SelectOption<string>[] = spaces.map((space) => ({
      value: space.key,
      label: space.name,
      detail:
        space.folder && space.machine === null
          ? shortHomePath(space.folder, homeDir)
          : (space.folder ?? undefined),
      group: space.machineLabel,
      groupIcon:
        space.machine !== null ? (
          <span className={remoteDotClass} />
        ) : undefined,
      icon: (
        <Folder
          size={12}
          className="text-subtle [[data-active]_&]:text-inherit"
          aria-hidden="true"
        />
      ),
    }))
    if (homeDir) {
      opts.push({
        value: HOME_FOLDER_VALUE,
        label: t('nav.home.herdrWorktree.homeFolder'),
        detail: shortHomePath(homeDir, homeDir),
        dividerBefore: opts.length > 0,
        icon: (
          <Folder
            size={12}
            className="text-subtle [[data-active]_&]:text-inherit"
            aria-hidden="true"
          />
        ),
      })
    }
    return opts
  }, [spaces, homeDir, t])

  const handleToggleWorktree = (next: boolean) => {
    setWorktree(next)
    saveWorktreeWorkspacePref(effectiveMachine, effectiveFolder, {
      enabled: next,
      ...(resolvedBaseRef && resolvedBaseRef !== 'HEAD'
        ? { baseRef: resolvedBaseRef }
        : {}),
    })
  }

  const handlePickBaseRef = (nextRef: string) => {
    setBaseRef(nextRef)
    saveWorktreeWorkspacePref(effectiveMachine, effectiveFolder, {
      enabled: worktree,
      ...(nextRef && nextRef !== 'HEAD' ? { baseRef: nextRef } : {}),
    })
  }

  const chipLabel = effectiveWorktree
    ? resolvedBaseRef && resolvedBaseRef !== 'HEAD'
      ? resolvedBaseRef
      : t('nav.home.herdrWorktree.chipOff')
    : selectedSpace
      ? selectedSpace.name
      : t('nav.home.herdrWorktree.chipOff')

  return (
    <div ref={wrapRef} className="relative inline-flex flex-none">
      <button
        type="button"
        aria-expanded={open}
        aria-haspopup="dialog"
        data-home-worktree-chip={effectiveWorktree ? 'on' : 'off'}
        data-home-worktree-loading={loadingBranches ? 'true' : 'false'}
        title={t('nav.home.herdrWorktree.chipTitle')}
        onClick={() => setOpen((cur) => !cur)}
        className={cn(
          'inline-flex h-[25px] min-h-[25px] max-w-[168px] flex-none items-center gap-[5px] rounded-[var(--vela-radius-control)] border px-[7px] text-[length:var(--vela-text-xs)] leading-none cursor-default select-none transition-[background-color,color,border-color] duration-micro ease-standard',
          blockedNotGitRepo
            ? 'border-need-ring bg-need-soft text-accent-ink font-medium'
            : effectiveWorktree
              ? 'border-teal/35 bg-nav-selected text-on-nav-selected font-medium'
              : 'border-transparent bg-transparent text-muted hover:bg-fill-quiet hover:text-ink',
        )}
      >
        <GitBranch size={12} className="flex-none" aria-hidden="true" />
        <span className="min-w-0 truncate">{chipLabel}</span>
      </button>

      {present ? (
        <div
          ref={contentRef}
          data-overlay-layer="popover"
          data-state={open ? 'open' : 'closed'}
          data-home-worktree-popover="true"
          aria-hidden={!open || undefined}
          inert={!open}
          role="dialog"
          aria-label={t('nav.home.herdrWorktree.heading')}
          className="vela-dropdown absolute bottom-[calc(100%+6px)] left-0 z-30 flex w-[288px] max-w-[calc(100vw-32px)] flex-col gap-2.5 rounded-[12px] border border-paper-edge bg-popover p-3 text-ink shadow-popover backdrop-blur-[28px] backdrop-saturate-[1.8] origin-bottom-left"
        >
          <div className="text-[11px] font-semibold text-muted select-none">
            {t('nav.home.herdrWorktree.heading')}
          </div>

          {workspaceOptions.length > 0 ? (
            <div className="flex flex-col gap-1">
              <label
                htmlFor={spaceIdField}
                className="text-[11px] font-medium text-muted select-none"
              >
                {t('nav.home.herdrWorktree.workspaceLabel')}
              </label>
              <Select
                id={spaceIdField}
                label={t('nav.home.herdrWorktree.workspaceLabel')}
                value={effectiveKey}
                options={workspaceOptions}
                dropUp
                menuClassName="w-[anchor-size(width)]"
                onChange={setSelectedKey}
              />
            </div>
          ) : null}

          <div className="flex flex-col gap-1.5 border-t border-t-hairline pt-2">
            <Switch
              id={switchId}
              className={switchClass}
              label={t('herdr.worktree.toggleLabel')}
              checked={effectiveWorktree}
              disabled={!effectiveFolder}
              onCheckedChange={handleToggleWorktree}
            />
            {worktree && branchesState.isNotGitRepo ? (
              <p
                className="m-0 text-[11px] text-accent-ink"
                role="status"
                data-home-worktree-not-git="true"
              >
                {t('herdr.worktree.notGitRepo')}
              </p>
            ) : effectiveWorktree ? (
              <div className="flex flex-col gap-1 pt-0.5">
                <label
                  htmlFor={branchField}
                  className="text-[11px] font-medium text-muted select-none"
                >
                  {t('herdr.worktree.baseBranchLabel')}
                </label>
                <WorktreeBaseBranchSelect
                  id={branchField}
                  value={resolvedBaseRef}
                  branchesState={branchesState}
                  dropUp
                  onChange={handlePickBaseRef}
                />
              </div>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  )
}
