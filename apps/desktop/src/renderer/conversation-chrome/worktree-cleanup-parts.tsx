/**
 * Shared worktree inspection summary card and destructive removal confirmation
 * controls used by both `WorktreeCleanupDialog` (Herdr) and
 * `ProjectThreadWorktreeCleanupDialog` (Projects v3).
 */

import { AlertTriangle, Check, GitBranch } from 'lucide-react'
import type { HerdrWorktreeInspection } from '../../shared/herdr-worktree.ts'
import { shortHomePath } from '../format.ts'
import { useI18n } from '../i18n.tsx'
import { MacCheckboxTile } from '../ui/mac-checkbox-tile.tsx'

const MAX_DIRTY_PREVIEW_FILES = 5

export function WorktreeInspectionSummaryCard({
  inspection,
  homeDir,
}: {
  inspection: HerdrWorktreeInspection
  homeDir?: string
}) {
  const { t } = useI18n()
  const displayPath =
    inspection.machine === null
      ? shortHomePath(inspection.worktreePath, homeDir)
      : `${inspection.machine}:${inspection.worktreePath}`
  const baseLabel =
    inspection.landedState.baseRef || inspection.defaultBranch || 'main'
  const visibleDirtyFiles = inspection.dirtyFiles.slice(
    0,
    MAX_DIRTY_PREVIEW_FILES,
  )
  const hiddenDirtyCount = Math.max(
    0,
    inspection.dirtyFiles.length - visibleDirtyFiles.length,
  )

  return (
    <div
      className="flex flex-col gap-2 rounded-[var(--vela-radius-md)] border border-hairline bg-canvas px-3 py-2.5"
      data-worktree-cleanup-preview="true"
      data-worktree-safe={inspection.safeToRemove ? 'true' : 'false'}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="inline-flex min-w-0 items-center gap-1.5 font-mono text-[12px] font-medium text-ink">
          <GitBranch
            size={12.5}
            className="flex-none text-muted"
            aria-hidden="true"
          />
          <span className="min-w-0 truncate">
            {inspection.branchName || t('herdr.worktree.drawer.detached')}
          </span>
        </span>
        {inspection.landed ? (
          <span
            className="inline-flex flex-none items-center gap-1 rounded-[var(--vela-radius-pill)] bg-live-soft px-2 py-0.5 text-[11px] font-medium text-done"
            data-cleanup-landed="true"
          >
            <Check size={11} strokeWidth={2.5} aria-hidden="true" />
            <span>{t('herdr.worktree.cleanup.statusLanded')}</span>
          </span>
        ) : (
          <span
            className="inline-flex flex-none items-center rounded-[var(--vela-radius-pill)] bg-accent-soft px-2 py-0.5 text-[11px] font-medium text-accent-ink"
            data-cleanup-landed="false"
          >
            {inspection.dirty
              ? t('herdr.worktree.cleanup.statusDirty')
              : t('herdr.worktree.cleanup.statusUnmerged')}
          </span>
        )}
      </div>

      <div
        className="truncate font-mono text-[11px] text-subtle"
        title={inspection.worktreePath}
      >
        {displayPath}
      </div>

      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-t-hairline pt-2 text-[11.5px] tabular-nums text-muted">
        <span
          className={
            inspection.dirtyCount > 0
              ? 'font-medium text-accent-ink'
              : undefined
          }
        >
          {inspection.dirtyCount > 0
            ? t('herdr.worktree.cleanup.dirtyCount', {
                count: inspection.dirtyCount,
              })
            : t('herdr.worktree.cleanup.cleanFiles')}
        </span>
        <span>
          {inspection.unpushedCount > 0
            ? t('herdr.worktree.cleanup.unpushedCount', {
                count: inspection.unpushedCount,
              })
            : t('herdr.worktree.cleanup.allPushed')}
        </span>
        <span>
          {inspection.landed
            ? t('herdr.worktree.cleanup.landedOnBase', {
                base: baseLabel,
              })
            : t('herdr.worktree.cleanup.notLandedOnBase', {
                base: baseLabel,
              })}
        </span>
      </div>

      {visibleDirtyFiles.length > 0 ? (
        <ul className="m-0 flex flex-col gap-0.5 border-t border-t-hairline pt-2 pl-0 list-none font-mono text-[11px] text-muted">
          {visibleDirtyFiles.map((file) => (
            <li key={file} className="truncate" title={file}>
              {file}
            </li>
          ))}
          {hiddenDirtyCount > 0 ? (
            <li className="text-subtle">
              {t('herdr.worktree.cleanup.moreFiles', {
                count: hiddenDirtyCount,
              })}
            </li>
          ) : null}
        </ul>
      ) : null}
    </div>
  )
}

export function WorktreeCleanupRemovalOptions({
  branchName,
  showDeleteBranch,
  deleteBranch,
  onDeleteBranchChange,
  needsForce,
  confirmForce,
  onConfirmForceChange,
  disabled,
}: {
  branchName: string | null | undefined
  showDeleteBranch: boolean
  deleteBranch: boolean
  onDeleteBranchChange: (checked: boolean) => void
  needsForce: boolean
  confirmForce: boolean
  onConfirmForceChange: (checked: boolean) => void
  disabled: boolean
}) {
  const { t } = useI18n()
  return (
    <>
      {showDeleteBranch && branchName ? (
        <MacCheckboxTile
          title={t('herdr.worktree.cleanup.deleteBranchTitle')}
          description={t('herdr.worktree.cleanup.deleteBranchDesc', {
            branch: branchName,
          })}
          meta={branchName}
          checked={deleteBranch}
          disabled={disabled}
          onChange={onDeleteBranchChange}
        />
      ) : null}

      {needsForce ? (
        <div
          className="flex flex-col gap-2 rounded-[var(--vela-radius-md)] border border-need-ring bg-need-soft p-2.5"
          data-worktree-force-warning="true"
        >
          <div className="flex items-start gap-2 text-[length:var(--vela-text-xs)] leading-[1.4] text-accent-ink">
            <AlertTriangle
              size={14}
              className="mt-0.5 flex-none"
              aria-hidden="true"
            />
            <span>{t('herdr.worktree.cleanup.unsafeWarning')}</span>
          </div>
          <MacCheckboxTile
            title={t('herdr.worktree.cleanup.confirmForceTitle')}
            description={t('herdr.worktree.cleanup.confirmForceDesc')}
            checked={confirmForce}
            disabled={disabled}
            onChange={onConfirmForceChange}
          />
        </div>
      ) : null}
    </>
  )
}
