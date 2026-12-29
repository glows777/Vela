import { type RefObject, useEffect, useRef } from 'react'
import type { UsageStatsResponse } from '../../shared/usage.ts'
import { vela } from '../vela.ts'

const CATCHUP_POLL_MS = 2500

/**
 * Triggers one non-blocking cooldown-respecting remote sync when Usage mounts
 * and gently polls while background catch-up chunks remain in flight.
 */
export function useUsageBackgroundSync({
  mountedRef,
  periodStats,
  refetchActiveViews,
}: {
  mountedRef: RefObject<boolean>
  periodStats: UsageStatsResponse | null
  refetchActiveViews: () => Promise<void>
}) {
  const knownRemoteCountRef = useRef(0)
  const wasScanningRef = useRef(false)
  knownRemoteCountRef.current = periodStats?.syncMeta.remoteHosts.length ?? 0
  wasScanningRef.current = Boolean(periodStats?.syncMeta.scanning)

  useEffect(() => {
    const bridge = vela?.usage
    if (!bridge) return
    void bridge
      .refresh({ includeRemote: true, forceRemote: false })
      .then((res) => {
        if (!mountedRef.current) return
        if (
          res.addedEvents > 0 ||
          res.remoteHosts.length > 0 ||
          knownRemoteCountRef.current > 0 ||
          wasScanningRef.current
        ) {
          void refetchActiveViews()
        }
      })
      .catch(() => {
        // Non-fatal background sync error; explicit Refresh surfaces errors directly.
      })
  }, [mountedRef, refetchActiveViews])

  const hasSyncingHosts = Boolean(
    periodStats?.syncMeta.scanning ||
      periodStats?.syncMeta.remoteHosts.some((h) => h.status === 'syncing'),
  )

  useEffect(() => {
    if (!hasSyncingHosts) return
    const timer = setInterval(() => {
      if (mountedRef.current) void refetchActiveViews()
    }, CATCHUP_POLL_MS)
    return () => clearInterval(timer)
  }, [hasSyncingHosts, mountedRef, refetchActiveViews])
}
