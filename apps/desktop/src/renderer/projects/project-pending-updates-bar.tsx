/**
 * Quiet single-line Mono bar directly above the Project Main composer when
 * silent worker completions, non-silent thread routines, or thread resolutions
 * are queued in `pendingMainUpdates` for piggyback delivery.
 */

import { Loader2, X } from 'lucide-react'
import { motion, useReducedMotion } from 'motion/react'
import { useState } from 'react'
import type { ProjectPendingMainUpdate } from '../../shared/projects.ts'
import { errorMessage } from '../errors.ts'
import { useI18n } from '../i18n.tsx'
import { velaMotion } from '../ui/motion.ts'
import { projectStyles as styles } from './project-styles.ts'
import {
  dismissPendingMainUpdatesV2,
  syncPendingMainUpdatesV2,
} from './projects-actions.ts'

export function ProjectPendingUpdatesBar({
  projectSlug,
  updates,
}: {
  projectSlug: string
  updates: readonly ProjectPendingMainUpdate[]
}) {
  const { t } = useI18n()
  const reduced = useReducedMotion() ?? false
  const [busy, setBusy] = useState<'sync' | 'dismiss' | null>(null)
  const [error, setError] = useState<string | null>(null)

  if (updates.length === 0) return null

  const titlesLine = updates.map((entry) => entry.threadTitle).join(' · ')
  const tooltipText = updates
    .map((entry) =>
      entry.summary
        ? `${entry.threadTitle}: ${entry.summary}`
        : entry.threadTitle,
    )
    .join('\n')

  const handleSync = async () => {
    if (busy) return
    setBusy('sync')
    setError(null)
    try {
      const res = await syncPendingMainUpdatesV2(projectSlug)
      if (!res.delivered && res.reason !== 'no_pending_updates') {
        setError(
          t('projects.v2.pendingUpdates.syncFailed', {
            reason: res.reason || 'unavailable',
          }),
        )
      }
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setBusy(null)
    }
  }

  const handleDismiss = async () => {
    if (busy) return
    setBusy('dismiss')
    setError(null)
    try {
      await dismissPendingMainUpdatesV2(projectSlug)
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setBusy(null)
    }
  }

  const enterTransition = reduced
    ? velaMotion.instant
    : { duration: velaMotion.duration.fast, ease: velaMotion.ease.out }

  return (
    <motion.div
      data-pending-main-updates-bar={projectSlug}
      data-pending-updates-count={updates.length}
      aria-label={t('projects.v2.pendingUpdates.barAria')}
      initial={reduced ? false : { opacity: 0, y: 4 }}
      animate={{ opacity: 1, y: 0 }}
      transition={enterTransition}
    >
      <div className={styles.pendingBar}>
        <div className={styles.pendingBarMain} title={tooltipText}>
          <span className={styles.pendingBarDot} aria-hidden="true" />
          <span
            className={styles.pendingBarCount}
            data-pending-updates-label="true"
          >
            {t('projects.v2.pendingUpdates.count', { count: updates.length })}
          </span>
          {titlesLine ? (
            <span className={styles.pendingBarTitles}>{titlesLine}</span>
          ) : null}
        </div>
        <div className={styles.pendingBarActions}>
          <button
            type="button"
            className={styles.pendingBarBtn}
            disabled={busy !== null}
            data-pending-updates-sync={projectSlug}
            onClick={() => void handleSync()}
          >
            {busy === 'sync' ? (
              <Loader2 size={11} className="animate-spin" aria-hidden="true" />
            ) : null}
            <span>
              {busy === 'sync'
                ? t('projects.v2.pendingUpdates.syncing')
                : t('projects.v2.pendingUpdates.summarize')}
            </span>
          </button>
          <button
            type="button"
            className={styles.pendingBarDismiss}
            disabled={busy !== null}
            aria-label={t('projects.v2.pendingUpdates.dismissAria')}
            title={t('projects.v2.pendingUpdates.dismiss')}
            data-pending-updates-dismiss={projectSlug}
            onClick={() => void handleDismiss()}
          >
            <X size={12} aria-hidden="true" />
          </button>
        </div>
      </div>
      {error ? (
        <p
          className="m-0 mb-2 px-2 text-[11.5px] text-accent-ink"
          role="alert"
          data-pending-updates-error={projectSlug}
        >
          {error}
        </p>
      ) : null}
    </motion.div>
  )
}
