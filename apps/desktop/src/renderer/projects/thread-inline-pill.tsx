/**
 * Inline clickable Thread pill (Direction 2A) rendered directly from H1's
 * host-projected `CanonicalDisplaySegment` (`project_inline` / `thread_pill`)
 * with Pack A `<StatusMark />`, semantic tint/border, trailing `›`, and
 * restrained active ring.
 */

import { ChevronRight } from 'lucide-react'
import type { ProjectThreadStatus } from '../../shared/projects.ts'
import { useI18n } from '../i18n.tsx'
import { cn } from '../ui/cn.ts'
import { StatusMark, type StatusMarkState } from '../ui/status-mark.tsx'
import { projectStyles as styles } from './project-styles.ts'
import type { ProjectSidebarStatusMark } from './projects-store.ts'

function resolveInlinePillMark(
  status?: ProjectThreadStatus | string,
  statusMark?: ProjectSidebarStatusMark | 'done' | null,
): Extract<
  StatusMarkState,
  'blocked' | 'working' | 'thinking' | 'done'
> | null {
  if (statusMark !== undefined) return statusMark
  if (
    status === 'waiting_human' ||
    status === 'waiting' ||
    status === 'blocked' ||
    status === 'error'
  ) {
    return 'blocked'
  }
  if (
    status === 'done' ||
    status === 'ready_for_review' ||
    status === 'ready'
  ) {
    return 'done'
  }
  if (status === 'thinking') return 'thinking'
  return 'working'
}

export function ThreadInlinePill({
  threadId,
  label,
  status,
  statusMark,
  active = false,
  onOpen,
}: {
  threadId: string
  label: string
  status?: ProjectThreadStatus | string
  statusMark?: ProjectSidebarStatusMark | 'done' | null
  active?: boolean
  onOpen: (threadId: string) => void
}) {
  const { t } = useI18n()
  const resolvedMark = resolveInlinePillMark(status, statusMark)
  const isWaiting =
    resolvedMark === 'blocked' ||
    status === 'waiting_human' ||
    status === 'waiting'
  const isLive = resolvedMark === 'working' || resolvedMark === 'thinking'

  return (
    <button
      type="button"
      className={cn(
        styles.threadPill,
        isLive && !isWaiting && styles.threadPillLive,
        isWaiting && styles.threadPillWaiting,
        active &&
          (isWaiting
            ? styles.threadPillWaitingActive
            : styles.threadPillActive),
      )}
      data-project-thread-pill={threadId}
      data-thread-status={status ?? 'working'}
      data-thread-status-mark={resolvedMark ?? 'idle'}
      data-active={active ? 'true' : undefined}
      title={t('projects.pill.openInOverview', { title: label })}
      onClick={() => onOpen(threadId)}
    >
      {resolvedMark ? (
        <StatusMark
          state={resolvedMark}
          size={resolvedMark === 'thinking' ? 10 : 11}
          tone={resolvedMark === 'blocked' ? 'accent' : 'live'}
          className="flex-none"
        />
      ) : null}
      <span className={styles.threadPillLabel}>{label}</span>
      <ChevronRight
        size={11}
        aria-hidden="true"
        className={cn(
          styles.threadPillChevron,
          isWaiting && 'text-accent-ink opacity-85',
        )}
      />
    </button>
  )
}
