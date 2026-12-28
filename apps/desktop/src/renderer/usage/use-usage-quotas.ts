import { useCallback, useEffect, useRef, useState } from 'react'
import type { UsageQuotasResponse } from '../../shared/usage.ts'
import { errorMessage } from '../errors.ts'
import { vela } from '../vela.ts'

/** Live subscription quotas loader with honest error surfacing and retry. */
export function useUsageQuotas(onUpdated?: () => void) {
  const [quotas, setQuotas] = useState<UsageQuotasResponse | null>(null)
  const [quotasError, setQuotasError] = useState('')
  const mountedRef = useRef(true)
  const reqRef = useRef(0)
  const errorRef = useRef('')
  errorRef.current = quotasError
  const onUpdatedRef = useRef(onUpdated)
  onUpdatedRef.current = onUpdated

  const fetchQuotas = useCallback(
    async (opts?: { force?: boolean }): Promise<boolean> => {
      const bridge = vela?.usage
      if (!bridge) return true
      const reqId = ++reqRef.current
      setQuotasError('')
      try {
        const next = await bridge.getQuotas(opts)
        if (!mountedRef.current || reqId !== reqRef.current) return false
        setQuotas(next)
        onUpdatedRef.current?.()
        return true
      } catch (cause) {
        if (!mountedRef.current || reqId !== reqRef.current) return false
        setQuotasError(errorMessage(cause))
        return false
      }
    },
    [],
  )

  useEffect(() => {
    mountedRef.current = true
    void fetchQuotas()
    return () => {
      mountedRef.current = false
      reqRef.current += 1
    }
  }, [fetchQuotas])

  const retryQuotas = useCallback(() => {
    void fetchQuotas({ force: true })
  }, [fetchQuotas])

  return {
    quotas,
    quotasError,
    hasQuotasError: () => Boolean(errorRef.current),
    fetchQuotas,
    retryQuotas,
  }
}
