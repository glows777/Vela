import { useEffect, useId, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { UsageRemoteHostMeta } from '../../shared/usage.ts'
import { useI18n } from '../i18n.tsx'
import { Button } from '../ui/button.tsx'
import {
  formatMachineLabel,
  formatRelativeSync,
  formatRemoteStatusLabel,
  summarizeRemoteHosts,
} from './usage-format.ts'
import { useUsageAnchoredPopover } from './usage-popover-pos.ts'
import { styles } from './usage-styles.ts'

const POPOVER_WIDTH = 296
const EST_HEIGHT = 210

function dotClassForStatus(status: UsageRemoteHostMeta['status']): string {
  if (status === 'ok') return styles.syncDotOk
  if (status === 'syncing') return styles.syncDotSyncing
  if (status === 'timeout') return styles.syncDotTimeout
  return styles.syncDotWarn
}

function badgeClassForStatus(status: UsageRemoteHostMeta['status']): string {
  if (status === 'ok') return styles.hostBadgeOk
  if (status === 'syncing') return styles.hostBadgeSync
  return styles.hostBadgeWarn
}

/**
 * Honest header sync summary & anchored per-host status inspector.
 * Separates live syncing, scan timeouts, true offline hosts, and script errors.
 */
export function UsageHostsStatus({
  lastSyncMs,
  nowMs,
  scanning,
  remoteHosts,
  totalHosts,
  onRetrySync,
}: {
  lastSyncMs: number | null
  nowMs: number
  scanning: boolean
  remoteHosts: readonly UsageRemoteHostMeta[]
  totalHosts: number
  onRetrySync: () => void
}) {
  const { t } = useI18n()
  const popoverId = useId()
  const triggerRef = useRef<HTMLButtonElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)

  const counts = summarizeRemoteHosts(remoteHosts)
  const hasProblems =
    counts.offlineCount > 0 || counts.timeoutCount > 0 || counts.issueCount > 0
  const isSyncing = scanning || counts.syncingCount > 0

  const dotClass =
    counts.offlineCount > 0 || counts.issueCount > 0
      ? styles.syncDotWarn
      : counts.timeoutCount > 0
        ? styles.syncDotTimeout
        : isSyncing
          ? styles.syncDotSyncing
          : styles.syncDotOk

  const parts: string[] = [
    formatRelativeSync(lastSyncMs, nowMs, t),
    t('nav.usage.hostCount', { count: totalHosts }),
  ]
  if (counts.syncingCount > 0) {
    parts.push(t('nav.usage.hostSyncing', { count: counts.syncingCount }))
  }
  if (counts.timeoutCount > 0) {
    parts.push(t('nav.usage.hostTimeout', { count: counts.timeoutCount }))
  }
  if (counts.offlineCount > 0) {
    parts.push(t('nav.usage.hostOffline', { count: counts.offlineCount }))
  }
  if (counts.issueCount > 0) {
    parts.push(t('nav.usage.hostIssue', { count: counts.issueCount }))
  }
  const summaryText = parts.join(' · ')

  const hasRemoteHosts = remoteHosts.length > 0
  const effectiveOpen = open && hasRemoteHosts

  useEffect(() => {
    if (!hasRemoteHosts && open) setOpen(false)
  }, [hasRemoteHosts, open])

  const { present, pos, setMergedPanelRef } = useUsageAnchoredPopover({
    id: 'usage-hosts-popover',
    open: effectiveOpen,
    onOpenChange: setOpen,
    triggerRef,
    panelRef,
    width: POPOVER_WIDTH,
    estHeight: EST_HEIGHT,
    align: 'left',
  })

  if (!hasRemoteHosts) {
    return (
      <span className={styles.syncMeta} data-usage-hosts-status="local-only">
        <span className={dotClass} aria-hidden="true" />
        <span>{summaryText}</span>
      </span>
    )
  }

  const panel = present ? (
    <div
      id={popoverId}
      ref={setMergedPanelRef}
      tabIndex={-1}
      role="dialog"
      aria-label={t('nav.usage.hostsStatusTitle')}
      data-overlay-layer="popover"
      data-state={effectiveOpen ? 'open' : 'closed'}
      data-usage-hosts-popover="true"
      className={styles.popoverPanel}
      style={{
        left: `${Math.round(pos.left)}px`,
        top: `${Math.round(pos.top)}px`,
        transformOrigin: pos.origin,
      }}
    >
      <div className="flex items-center justify-between gap-[8px]">
        <div className={styles.popoverTitle}>
          {t('nav.usage.hostsStatusTitle')}
        </div>
        {hasProblems ? (
          <Button
            type="button"
            size="sm"
            data-usage-hosts-retry="true"
            onClick={() => {
              setOpen(false)
              onRetrySync()
            }}
          >
            {t('common.action.retry')}
          </Button>
        ) : null}
      </div>

      {counts.syncingCount > 0 ? (
        <div className={styles.popoverDesc}>
          {t('nav.usage.hostCatchUpHint')}
        </div>
      ) : null}

      <div className="flex flex-col gap-[6px]">
        <div className={styles.hostRow}>
          <div className={styles.hostRowTop}>
            <span className={styles.hostName}>
              <span className={styles.syncDotOk} aria-hidden="true" />
              <span className="truncate">{formatMachineLabel('local', t)}</span>
            </span>
            <span className={styles.hostBadgeOk}>
              {t('nav.usage.remoteOnline')}
            </span>
          </div>
        </div>

        {remoteHosts.map((host) => (
          <div
            key={host.host}
            className={styles.hostRow}
            data-usage-host-row={host.host}
            data-host-status={host.status}
          >
            <div className={styles.hostRowTop}>
              <span className={styles.hostName}>
                <span
                  className={dotClassForStatus(host.status)}
                  aria-hidden="true"
                />
                <span className="truncate font-mono text-[11.5px]">
                  {host.host}
                </span>
              </span>
              <span className={badgeClassForStatus(host.status)}>
                {formatRemoteStatusLabel(host.status, t)}
              </span>
            </div>
            {host.error ? (
              <div className={styles.hostErr}>{host.error}</div>
            ) : host.syncedAtMs ? (
              <div className={styles.hostErr}>
                {formatRelativeSync(host.syncedAtMs, nowMs, t)}
              </div>
            ) : null}
          </div>
        ))}
      </div>
    </div>
  ) : null

  return (
    <div className={styles.popoverAnchor}>
      <button
        ref={triggerRef}
        type="button"
        className={styles.syncMetaBtn}
        aria-label={t('nav.usage.hostsStatusAria')}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={present ? popoverId : undefined}
        data-usage-hosts-trigger="true"
        data-usage-hosts-status={
          hasProblems ? 'issue' : isSyncing ? 'syncing' : 'ok'
        }
        onClick={() => setOpen((cur) => !cur)}
      >
        <span className={dotClass} aria-hidden="true" />
        <span>{summaryText}</span>
      </button>

      {panel && typeof document !== 'undefined'
        ? createPortal(panel, document.body)
        : panel}
    </div>
  )
}
