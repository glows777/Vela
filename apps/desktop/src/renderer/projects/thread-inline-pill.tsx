/**
 * Inline clickable `• Thread` pill rendered directly from H1's host-projected
 * `CanonicalDisplaySegment` (`project_inline` / `thread_pill`).
 */

import type { ProjectThreadStatus } from '../../shared/projects.ts'
import { useI18n } from '../i18n.tsx'
import { cn } from '../ui/cn.ts'
import { projectStyles as styles } from './project-styles.ts'

export function ThreadInlinePill({
  threadId,
  label,
  status,
  active = false,
  onOpen,
}: {
  threadId: string
  label: string
  status?: ProjectThreadStatus | string
  active?: boolean
  onOpen: (threadId: string) => void
}) {
  const { t } = useI18n()
  const isWaiting = status === 'waiting_human' || status === 'waiting'
  const isDone =
    status === 'done' || status === 'ready_for_review' || status === 'ready'

  return (
    <button
      type="button"
      className={cn(
        styles.threadPill,
        isWaiting && styles.threadPillWaiting,
        active && styles.threadPillActive,
      )}
      data-project-thread-pill={threadId}
      data-thread-status={status ?? 'working'}
      data-active={active ? 'true' : undefined}
      title={t('projects.v2.pill.openInOverview', { title: label })}
      onClick={() => onOpen(threadId)}
    >
      <span
        className={cn(
          styles.threadPillDot,
          isWaiting
            ? styles.threadPillDotWaiting
            : isDone
              ? styles.threadPillDotDone
              : undefined,
        )}
        aria-hidden="true"
      />
      <span>{label}</span>
    </button>
  )
}
