import { useCallback, useEffect, useRef, useState } from 'react'
import type { UsageTrackedEngine } from '../../shared/usage.ts'
import { errorMessage } from '../errors.ts'
import { vela } from '../vela.ts'

export type UsagePreferencesStatus = 'loading' | 'ready' | 'error'

/**
 * Confirmed-preference loader and serialized plan-pricing toggle controller.
 * Refuses writes until host preferences are confirmed so a transient read
 * failure can never overwrite unrelated subscription engines with a partial map.
 */
export function useUsagePlanPricing({
  onSyncedChange,
  onError,
}: {
  onSyncedChange: () => Promise<void>
  onError: (message: string) => void
}) {
  const [includedEngines, setIncludedEngines] = useState<
    Record<string, boolean>
  >({})
  const [preferencesStatus, setPreferencesStatus] =
    useState<UsagePreferencesStatus>(() => (vela?.usage ? 'loading' : 'ready'))
  const [preferencesError, setPreferencesError] = useState('')
  const [savingPlan, setSavingPlan] = useState(false)

  const mountedRef = useRef(true)
  const confirmedLoadedRef = useRef(!vela?.usage)
  const confirmedRef = useRef<Record<string, boolean>>({})
  const optimisticRef = useRef<Record<string, boolean>>({})
  const dirtyStatsRef = useRef(false)
  const prefsReqRef = useRef(0)
  const queueRef = useRef<Promise<void>>(Promise.resolve())
  const inFlightCountRef = useRef(0)

  const loadPreferences = useCallback(async (): Promise<boolean> => {
    const bridge = vela?.usage
    if (!bridge) {
      confirmedLoadedRef.current = true
      setPreferencesStatus('ready')
      setPreferencesError('')
      return true
    }
    const reqId = ++prefsReqRef.current
    if (!confirmedLoadedRef.current) setPreferencesStatus('loading')
    setPreferencesError('')
    try {
      const prefs = await bridge.getPreferences()
      if (!mountedRef.current || reqId !== prefsReqRef.current) return false
      confirmedLoadedRef.current = true
      setPreferencesStatus('ready')
      setPreferencesError('')
      if (inFlightCountRef.current === 0) {
        confirmedRef.current = { ...prefs.includedEngines }
        optimisticRef.current = { ...prefs.includedEngines }
        setIncludedEngines(prefs.includedEngines)
      }
      return true
    } catch (cause) {
      if (!mountedRef.current || reqId !== prefsReqRef.current) return false
      if (inFlightCountRef.current === 0) {
        confirmedLoadedRef.current = false
      }
      setPreferencesStatus('error')
      setPreferencesError(errorMessage(cause))
      return false
    }
  }, [])

  useEffect(() => {
    mountedRef.current = true
    void loadPreferences()
    return () => {
      mountedRef.current = false
      prefsReqRef.current += 1
    }
  }, [loadPreferences])

  const retryPreferences = useCallback(() => {
    void loadPreferences()
  }, [loadPreferences])

  const toggleEngine = useCallback(
    (engine: UsageTrackedEngine, included: boolean) => {
      const bridge = vela?.usage
      if (!bridge || !confirmedLoadedRef.current) return
      const nextDesired = { ...optimisticRef.current, [engine]: included }
      optimisticRef.current = nextDesired
      setIncludedEngines(nextDesired)
      inFlightCountRef.current += 1
      setSavingPlan(true)
      onError('')

      const run = async () => {
        if (!confirmedLoadedRef.current) return
        const payload = { ...confirmedRef.current, [engine]: included }
        try {
          const saved = await bridge.setIncludedEngines(payload)
          if (!mountedRef.current) return
          confirmedLoadedRef.current = true
          confirmedRef.current = { ...saved.includedEngines }
          setPreferencesStatus('ready')
          setPreferencesError('')
          dirtyStatsRef.current = true
          if (inFlightCountRef.current <= 1) {
            optimisticRef.current = { ...saved.includedEngines }
            setIncludedEngines(saved.includedEngines)
            await onSyncedChange()
            dirtyStatsRef.current = false
          }
        } catch (cause) {
          if (!mountedRef.current) return
          const message = errorMessage(cause)
          if (inFlightCountRef.current <= 1) {
            optimisticRef.current = { ...confirmedRef.current }
            setIncludedEngines({ ...confirmedRef.current })
            if (dirtyStatsRef.current) {
              try {
                await onSyncedChange()
                dirtyStatsRef.current = false
              } catch {
                // Retain dirtyStatsRef so the next sync retries stats refresh.
              }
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
    [onSyncedChange, onError],
  )

  return {
    includedEngines,
    preferencesStatus,
    preferencesError,
    savingPlan,
    loadPreferences,
    retryPreferences,
    toggleEngine,
  }
}
