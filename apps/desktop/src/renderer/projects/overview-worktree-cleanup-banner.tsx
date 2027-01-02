/**
 * Conditional Landed Worktrees Batch Cleanup Banner inside `Overview → Threads`.
 *
 * Strictly renders ONLY when `cleanable.count >= 3` and not dismissed for the
 * current session (or while showing a post-cleanup inline result summary).
 * Zero layout-shifting chrome when `< 3` cleanable worktrees exist.
 */

import { FolderGit2, X } from 'lucide-react'
import { useI18n } from '../i18n.tsx'
import { cn } from '../ui/cn.ts'
import {
  formatReclaimedBytes,
  LANDED_WORKTREE_BANNER_THRESHOLD,
  type ProjectWorktreeCleanupBannerState,
} from './use-project-maintenance.ts'

export function OverviewWorktreeCleanupBanner({
  state,
}: {
  state?: ProjectWorktreeCleanupBannerState
}) {
  const { t } = useI18n()
  if (!state) return null

  const {
    cleanable,
    dismissed,
    busy,
    disabled,
    feedback,
    onCleanup,
    onDismissBanner,
    onDismissFeedback,
  } = state

  const showPromptBanner =
    !dismissed &&
    cleanable !== null &&
    cleanable.count >= LANDED_WORKTREE_BANNER_THRESHOLD

  if (!showPromptBanner && !feedback) return null

  const formattedSize = cleanable
    ? formatReclaimedBytes(cleanable.estimatedBytes)
    : ''

  return (
    <div className="flex flex-col gap-1.5">
      {showPromptBanner && cleanable ? (
        <div
          className="rounded-[10px] border border-hairline bg-surface-subtle px-3 py-2 flex items-center justify-between gap-2"
          data-overview-worktree-cleanup-banner="true"
          data-cleanable-count={cleanable.count}
        >
          <div className="flex items-center gap-2 min-w-0">
            <FolderGit2
              size={13.5}
              className="flex-none text-muted"
              aria-hidden="true"
            />
            <span className="text-[12px] text-ink leading-[1.35] line-clamp-2 break-words tabular-nums">
              {formattedSize
                ? t('projects.cleanupBanner.titleWithSize', {
                    count: cleanable.count,
                    size: formattedSize,
                  })
                : t('projects.cleanupBanner.title', {
                    count: cleanable.count,
                  })}
            </span>
          </div>
          <div className="flex items-center gap-1 flex-none">
            <button
              type="button"
              className="vela-tactile inline-flex items-center justify-center h-[24px] px-2.5 border border-paper-edge rounded-[7px] bg-paper text-ink text-[11.5px] font-medium whitespace-nowrap cursor-default hover:bg-fill-quiet disabled:opacity-45"
              disabled={busy || disabled}
              data-overview-cleanup-landed-btn="true"
              onClick={onCleanup}
            >
              {busy
                ? t('projects.cleanupBanner.cleaning')
                : t('projects.cleanupBanner.cleanUp')}
            </button>
            <button
              type="button"
              className="vela-tactile grid place-items-center size-[22px] p-0 border-0 rounded-[6px] bg-transparent text-subtle hover:bg-fill-quiet hover:text-ink cursor-default"
              aria-label={t('common.action.dismiss')}
              title={t('common.action.dismiss')}
              data-overview-cleanup-dismiss-btn="true"
              onClick={onDismissBanner}
            >
              <X size={12} aria-hidden="true" />
            </button>
          </div>
        </div>
      ) : null}

      {feedback ? (
        <div
          role={feedback.kind === 'ok' ? 'status' : 'alert'}
          className={cn(
            'rounded-[10px] border px-3 py-2 flex items-start justify-between gap-2 text-[11.5px] leading-[1.4]',
            feedback.kind === 'error'
              ? 'border-need-ring bg-need-soft text-accent-ink'
              : feedback.kind === 'warn'
                ? 'border-paper-edge bg-surface-subtle text-ink'
                : 'border-hairline bg-surface-subtle text-muted',
          )}
          data-overview-cleanup-feedback={feedback.kind}
        >
          <div className="min-w-0 flex flex-col gap-0.5">
            <span className="font-medium break-words tabular-nums">
              {feedback.summary}
            </span>
            {feedback.detail ? (
              <span className="text-[11px] opacity-85 break-words selectable">
                {feedback.detail}
              </span>
            ) : null}
          </div>
          <button
            type="button"
            className="vela-tactile grid flex-none place-items-center size-[20px] p-0 border-0 rounded-[5px] bg-transparent text-current opacity-75 hover:opacity-100 hover:bg-fill-quiet cursor-default"
            aria-label={t('common.action.dismiss')}
            title={t('common.action.dismiss')}
            data-overview-cleanup-feedback-dismiss="true"
            onClick={onDismissFeedback}
          >
            <X size={11.5} aria-hidden="true" />
          </button>
        </div>
      ) : null}
    </div>
  )
}
