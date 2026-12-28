import { type RefObject, useCallback, useRef, useState } from 'react'
import type { UsageTrackedEngine } from '../../shared/usage.ts'
import { errorMessage } from '../errors.ts'
import { vela } from '../vela.ts'

/**
 * Serialized plan-pricing toggle controller backed by a server-confirmed
 * snapshot ref so rapid toggles never drop keys or corrupt rollback state.
 */
export function useUsagePlanPricing({
  mountedRef,
  onSyncedChange,
  onError,
}: {
  mountedRef: RefObject<boolean>
  onSyncedChange: () => Promise<void>
  onError: (message: string) => void
}) {
  const [includedEngines, setIncludedEngines] = useState<
    Record<string, boolean>
  >({})
  const [savingPlan, setSavingPlan] = useState(false)

  const confirmedRef = useRef<Record<string, boolean>>({})
  const optimisticRef = useRef<Record<string, boolean>>({})
  const dirtyStatsRef = useRef(false)
  const queueRef = useRef<Promise<void>>(Promise.resolve())
  const inFlightCountRef = useRef(0)

  const applyServerPreferences = useCallback(
    (next: Record<string, boolean>) => {
      if (!mountedRef.current || inFlightCountRef.current > 0) return
      confirmedRef.current = { ...next }
      optimisticRef.current = { ...next }
      setIncludedEngines(next)
    },
    [mountedRef],
  )

  const toggleEngine = useCallback(
    (engine: UsageTrackedEngine, included: boolean) => {
      const bridge = vela?.usage
      if (!bridge) return
      const nextDesired = { ...optimisticRef.current, [engine]: included }
      optimisticRef.current = nextDesired
      setIncludedEngines(nextDesired)
      inFlightCountRef.current += 1
      setSavingPlan(true)
      onError('')

      const run = async () => {
        const payload = { ...confirmedRef.current, [engine]: included }
        try {
          const saved = await bridge.setIncludedEngines(payload)
          if (!mountedRef.current) return
          confirmedRef.current = { ...saved.includedEngines }
          dirtyStatsRef.current = true
          if (inFlightCountRef.current <= 1) {
            dirtyStatsRef.current = false
            optimisticRef.current = { ...saved.includedEngines }
            setIncludedEngines(saved.includedEngines)
            await onSyncedChange()
          }
        } catch (cause) {
          if (!mountedRef.current) return
          const message = errorMessage(cause)
          if (inFlightCountRef.current <= 1) {
            optimisticRef.current = { ...confirmedRef.current }
            setIncludedEngines({ ...confirmedRef.current })
            if (dirtyStatsRef.current) {
              dirtyStatsRef.current = false
              await onSyncedChange()
              if (!mountedRef.current) return
            }
          }
          onError(message)
        } finally {
          inFlightCountRef.current = Math.max(0, inFlightCountRef.current - 1)
          if (mountedRef.current && inFlightCountRef.current === 0) {
            setSavingPlan(false)
          }
        }
      }
      queueRef.current = queueRef.current.then(run, run)
    },
    [mountedRef, onSyncedChange, onError],
  )

  return {
    includedEngines,
    savingPlan,
    applyServerPreferences,
    toggleEngine,
  }
}
