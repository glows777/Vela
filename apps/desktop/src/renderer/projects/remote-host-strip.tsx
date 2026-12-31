/**
 * Shared remote host status dot and compact inline disconnect/reconnect strip
 * rendered below `ProjectMainTopbar`.
 */

import { RefreshCw, Settings } from 'lucide-react'
import type {
  RemoteHostStatus,
  RemoteHostSummary,
} from '../../shared/remote-hosts.ts'
import { useI18n } from '../i18n.tsx'
import { cn } from '../ui/cn.ts'
import { StatusMark } from '../ui/status-mark.tsx'
import { useProjectDialogAsync } from './project-dialog-footer.tsx'
import { projectStyles as styles } from './project-styles.ts'
import { reconnectRemoteHost } from './remote-hosts-store.ts'

const DOT_CLASS_BY_STATE: Partial<Record<RemoteHostStatus['state'], string>> = {
  connected: 'bg-live-dot',
  connecting:
    'bg-[var(--vela-syn-num)] animate-[vela-live-pulse_var(--vela-duration-pulse)_var(--vela-ease-in-out)_infinite] motion-reduce:animate-none',
  reconnecting:
    'bg-[var(--vela-syn-num)] animate-[vela-live-pulse_var(--vela-duration-pulse)_var(--vela-ease-in-out)_infinite] motion-reduce:animate-none',
  auth_required: 'bg-accent',
  error: 'bg-accent',
}

export function RemoteHostStatusDot({
  state,
  className,
}: {
  state: RemoteHostStatus['state']
  className?: string
}) {
  return (
    <span
      className={cn(
        'flex-none size-[6px] rounded-[var(--vela-radius-round)]',
        DOT_CLASS_BY_STATE[state] ?? 'bg-subtle',
        className,
      )}
      data-remote-host-dot={state}
      aria-hidden="true"
    />
  )
}

export function RemoteHostStrip({
  host,
  refreshError,
  onRetryRefresh,
  onOpenSettings,
}: {
  host?: RemoteHostSummary
  refreshError?: string | null
  onRetryRefresh?: () => Promise<unknown>
  onOpenSettings?: () => void
}) {
  const { t } = useI18n()
  const retry = useProjectDialogAsync()
  if (!host) return null

  const { state, error, projectsError } = host.status
  const effectiveProjectsError = projectsError || refreshError || null
  if (state === 'connected' && !effectiveProjectsError) return null

  const isAuthRequired = state === 'auth_required'
  const isBusyState = state === 'connecting' || state === 'reconnecting'
  const isAlert = Boolean(
    isAuthRequired || state === 'error' || effectiveProjectsError,
  )
  const message =
    state === 'connected' && effectiveProjectsError
      ? t('projects.remote.projectsError', {
          host: host.name,
          error: effectiveProjectsError,
        })
      : isAuthRequired
        ? t('projects.remote.authRequired', { host: host.name })
        : state === 'connecting'
          ? t('projects.remote.connecting', { host: host.name })
          : state === 'reconnecting'
            ? t('projects.remote.reconnecting', { host: host.name })
            : error
              ? t('projects.remote.disconnectedWithError', {
                  host: host.name,
                  error,
                })
              : t('projects.remote.disconnected', { host: host.name })

  return (
    <div
      className={cn(
        'flex flex-none items-center justify-between gap-3 px-[18px] py-2 border-y text-[12px]',
        isAlert
          ? 'border-need-ring bg-need-soft text-accent-ink'
          : 'border-hairline bg-surface-subtle text-muted',
      )}
      role={isAlert ? 'alert' : 'status'}
      data-remote-host-strip={
        state === 'connected' && effectiveProjectsError
          ? 'projects_error'
          : state
      }
      data-remote-host-strip-id={host.id}
    >
      <div className="flex items-center gap-2 min-w-0">
        {isBusyState || retry.pending ? (
          <StatusMark state="loading" size={12} />
        ) : (
          <RemoteHostStatusDot state={state} />
        )}
        <span className="truncate">{retry.error || message}</span>
      </div>

      <div className="flex items-center gap-1.5 flex-none">
        {!isAuthRequired ? (
          <button
            type="button"
            className={styles.decisionSmallBtn}
            disabled={retry.pending}
            data-remote-host-retry={host.id}
            onClick={() =>
              void retry.run(() =>
                state === 'connected' && onRetryRefresh
                  ? onRetryRefresh()
                  : reconnectRemoteHost(host.id),
              )
            }
          >
            {retry.pending ? (
              <StatusMark state="loading" size={11} className="mr-1" />
            ) : (
              <RefreshCw size={11} className="mr-1" aria-hidden="true" />
            )}
            <span>{t('common.action.retry')}</span>
          </button>
        ) : null}
        {onOpenSettings ? (
          <button
            type="button"
            className={
              isAuthRequired
                ? styles.decisionSmallPrimary
                : styles.decisionSmallBtn
            }
            data-remote-host-open-settings={host.id}
            onClick={onOpenSettings}
          >
            <Settings size={11} className="mr-1" aria-hidden="true" />
            <span>{t('projects.remote.openSettings')}</span>
          </button>
        ) : null}
      </div>
    </div>
  )
}
