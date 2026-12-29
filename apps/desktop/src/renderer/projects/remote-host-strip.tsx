/**
 * Shared remote host status dot and compact inline disconnect/reconnect strip
 * rendered below `ProjectMainTopbar` whenever a remote host project is
 * connecting, reconnecting, offline, requires re-authentication, or reports a
 * remote Projects lock/availability error.
 */

import { RefreshCw, Settings } from 'lucide-react'
import { useState } from 'react'
import type {
  RemoteHostStatus,
  RemoteHostSummary,
} from '../../shared/remote-hosts.ts'
import { errorMessage } from '../errors.ts'
import { useI18n } from '../i18n.tsx'
import { cn } from '../ui/cn.ts'
import { StatusMark } from '../ui/status-mark.tsx'
import { projectStyles as styles } from './project-styles.ts'
import { reconnectRemoteHost } from './remote-hosts-store.ts'

function remoteHostStatusDotClass(state: RemoteHostStatus['state']): string {
  switch (state) {
    case 'connected':
      return 'bg-live-dot'
    case 'connecting':
    case 'reconnecting':
      return 'bg-[var(--vela-syn-num)] animate-[vela-live-pulse_var(--vela-duration-pulse)_var(--vela-ease-in-out)_infinite] motion-reduce:animate-none'
    case 'auth_required':
    case 'error':
      return 'bg-accent'
    default:
      return 'bg-subtle'
  }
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
        remoteHostStatusDotClass(state),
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
  const [retrying, setRetrying] = useState(false)
  const [retryError, setRetryError] = useState<string | null>(null)

  if (!host) return null
  const { state, error, projectsError } = host.status
  const effectiveProjectsError = projectsError || refreshError || null
  if (state === 'connected' && !effectiveProjectsError) return null

  const isAuthRequired = state === 'auth_required'
  const isBusyState = state === 'connecting' || state === 'reconnecting'
  const message =
    state === 'connected' && effectiveProjectsError
      ? t('projects.v2.remote.projectsError', {
          host: host.name,
          error: effectiveProjectsError,
        })
      : isAuthRequired
        ? t('projects.v2.remote.authRequired', { host: host.name })
        : state === 'connecting'
          ? t('projects.v2.remote.connecting', { host: host.name })
          : state === 'reconnecting'
            ? t('projects.v2.remote.reconnecting', { host: host.name })
            : error
              ? t('projects.v2.remote.disconnectedWithError', {
                  host: host.name,
                  error,
                })
              : t('projects.v2.remote.disconnected', { host: host.name })

  const handleRetry = async () => {
    if (retrying) return
    setRetrying(true)
    setRetryError(null)
    try {
      if (state === 'connected' && onRetryRefresh) {
        await onRetryRefresh()
      } else {
        await reconnectRemoteHost(host.id)
      }
    } catch (cause) {
      setRetryError(errorMessage(cause))
    } finally {
      setRetrying(false)
    }
  }

  return (
    <div
      className={cn(
        'flex flex-none items-center justify-between gap-3 px-[18px] py-2 border-y text-[12px]',
        isAuthRequired || state === 'error' || effectiveProjectsError
          ? 'border-need-ring bg-need-soft text-accent-ink'
          : 'border-hairline bg-surface-subtle text-muted',
      )}
      role={
        isAuthRequired || state === 'error' || effectiveProjectsError
          ? 'alert'
          : 'status'
      }
      data-remote-host-strip={
        state === 'connected' && effectiveProjectsError
          ? 'projects_error'
          : state
      }
      data-remote-host-strip-id={host.id}
    >
      <div className="flex items-center gap-2 min-w-0">
        {isBusyState || retrying ? (
          <StatusMark state="loading" size={12} />
        ) : (
          <RemoteHostStatusDot state={state} />
        )}
        <span className="truncate">{retryError || message}</span>
      </div>

      <div className="flex items-center gap-1.5 flex-none">
        {!isAuthRequired ? (
          <button
            type="button"
            className={styles.decisionSmallBtn}
            disabled={retrying}
            data-remote-host-retry={host.id}
            onClick={() => void handleRetry()}
          >
            {retrying ? (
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
            <span>{t('projects.v2.remote.openSettings')}</span>
          </button>
        ) : null}
      </div>
    </div>
  )
}
