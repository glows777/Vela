/**
 * State hook and pure helpers for live Herdr model, reasoning effort, and mode
 * switching. Enforces single in-flight locking, 15s client safety timeout,
 * 1s delayed spinner, stale-response discarding, and optimistic/confirmed label
 * retention until server/transcript state settles.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  type HerdrBridge,
  type HerdrTerminal,
  normalizeHerdrEngine,
} from '../../shared/herdr.ts'
import type {
  HerdrModelChangeErrorCode,
  HerdrModelChangeInput,
  HerdrModelChangeResult,
  HerdrModelChoice,
  HerdrModelState,
  HerdrModelVia,
} from '../../shared/herdr-model.ts'
import { createTranslator } from '../../shared/i18n/index.ts'
import { errorMessage } from '../errors.ts'
import { getLocaleState } from '../i18n.tsx'
import { vela } from '../vela.ts'
import {
  herdrTerminalCacheIdentity,
  readCachedHerdrModel,
  writeCachedHerdrModel,
} from './herdr-transcript-cache.ts'

export type HerdrModelApi = Pick<
  HerdrBridge,
  'getModelControl' | 'applyModelChange'
>

const SPINNER_DELAY_MS = 1000
const CHANGE_TIMEOUT_MS = 15_000
const BOOT_PAINT_RETRY_MS = 800

const SUPPORTED_VIAS = new Set<HerdrModelVia>([
  'claude',
  'agy',
  'pi',
  'codex',
  'vela',
])

const RETRYABLE_ERROR_CODES = new Set<HerdrModelChangeErrorCode>([
  'busy',
  'blocked',
  'draft_present',
  'stale',
  'timeout',
  'failed',
])

type HerdrModelChange = HerdrModelChangeInput['change']
type HerdrModelChangeKind = HerdrModelChange['kind']

type HerdrModelError = {
  code: HerdrModelChangeErrorCode | 'load'
  message: string
  retryable: boolean
}

type ConfirmedOverride = {
  turn: number
  values: Partial<HerdrModelState['current']>
}

/** Detects a supported Herdr model-control engine, or `null` for shells / unknown. */
export function detectHerdrModelVia(
  terminal: HerdrTerminal,
): HerdrModelVia | null {
  const raw =
    normalizeHerdrEngine(terminal.status?.app) ??
    normalizeHerdrEngine(terminal.engine) ??
    normalizeHerdrEngine(terminal.foreground?.name) ??
    normalizeHerdrEngine(terminal.argv[0])
  return raw && SUPPORTED_VIAS.has(raw as HerdrModelVia)
    ? (raw as HerdrModelVia)
    : null
}

/** Token-based case-insensitive filter across model labels and IDs. */
export function filterHerdrModels(
  models: readonly HerdrModelChoice[],
  query: string,
): HerdrModelChoice[] {
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  if (tokens.length === 0) return [...models]
  return models.filter((model) => {
    const haystack = `${model.label} ${model.id}`.toLowerCase()
    return tokens.every((token) => haystack.includes(token))
  })
}

function resolveDefaultModelApi(): Partial<HerdrModelApi> | undefined {
  return typeof window !== 'undefined' && window.vela?.herdr
    ? window.vela.herdr
    : vela?.herdr
}

function changeValueOf(change: HerdrModelChange): string {
  if (change.kind === 'model') return change.model
  if (change.kind === 'effort') return change.effort
  return change.mode
}

function reconcileConfirmed(
  prev: ConfirmedOverride | null,
  next: HerdrModelState | null,
  currentTurn: number,
  force: boolean,
): ConfirmedOverride | null {
  if (!prev || !next || force) return null
  const kept: Partial<HerdrModelState['current']> = {}
  let count = 0
  for (const key of ['model', 'effort', 'mode'] as const) {
    const held = prev.values[key]
    if (!held) continue
    const serverVal = next.current[key]
    if (serverVal === held) continue
    if (currentTurn !== prev.turn && serverVal !== null) continue
    kept[key] = held
    count++
  }
  return count > 0 ? { turn: prev.turn, values: kept } : null
}

export function useHerdrModel(
  terminal: HerdrTerminal,
  transcriptMeta?: {
    model?: string
    effort?: string
    mode?: string
  },
  apiOverride?: Partial<HerdrModelApi>,
) {
  const transcriptModel = transcriptMeta?.model
  const transcriptEffort = transcriptMeta?.effort
  const transcriptMode = transcriptMeta?.mode
  const api = apiOverride ?? resolveDefaultModelApi()
  const useCache = apiOverride === undefined
  const via = detectHerdrModelVia(terminal)
  const hasGetApi = typeof api?.getModelControl === 'function'
  const enabled = terminal.state === 'live' && via !== null && hasGetApi
  const cacheIdentity = herdrTerminalCacheIdentity(terminal)
  const scopeKey = `${terminal.address}\0${via ?? ''}\0${cacheIdentity}`
  const initialCached =
    enabled && useCache ? readCachedHerdrModel(scopeKey, cacheIdentity) : null

  const [trackedScope, setTrackedScope] = useState(scopeKey)
  const [state, setState] = useState<HerdrModelState | null>(
    () => initialCached,
  )
  const [hasLoaded, setHasLoaded] = useState(() => initialCached !== null)
  const [loading, setLoading] = useState(
    () => enabled && initialCached === null,
  )
  const [changing, setChanging] = useState<HerdrModelChangeKind | null>(null)
  const [showSpinner, setShowSpinner] = useState(false)
  const [pending, setPending] = useState<Partial<HerdrModelState['current']>>(
    {},
  )
  const [confirmed, setConfirmed] = useState<ConfirmedOverride | null>(null)
  const [error, setError] = useState<HerdrModelError | null>(null)
  const [lastFailedChange, setLastFailedChange] =
    useState<HerdrModelChange | null>(null)

  const activeAddressRef = useRef(terminal.address)
  activeAddressRef.current = terminal.address
  const activeScopeRef = useRef(scopeKey)
  activeScopeRef.current = scopeKey
  const cacheIdentityRef = useRef(cacheIdentity)
  cacheIdentityRef.current = cacheIdentity
  const useCacheRef = useRef(useCache)
  useCacheRef.current = useCache
  const turnRef = useRef(terminal.turn)
  turnRef.current = terminal.turn
  const apiRef = useRef(api)
  apiRef.current = api
  const stateRef = useRef(state)
  stateRef.current = state

  const fetchSeqRef = useRef(0)
  const changeSeqRef = useRef(0)
  const inFlightRef = useRef(false)
  const bootRetriedKeyRef = useRef<string | null>(null)
  const spinnerTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  )
  const timeoutTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  )
  const bootRetryTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  )

  const clearBootRetryTimer = useCallback(() => {
    if (bootRetryTimerRef.current !== undefined) {
      clearTimeout(bootRetryTimerRef.current)
      bootRetryTimerRef.current = undefined
    }
  }, [])

  const clearChangeTimers = useCallback(() => {
    if (spinnerTimerRef.current !== undefined) {
      clearTimeout(spinnerTimerRef.current)
      spinnerTimerRef.current = undefined
    }
    if (timeoutTimerRef.current !== undefined) {
      clearTimeout(timeoutTimerRef.current)
      timeoutTimerRef.current = undefined
    }
  }, [])

  // Reset synchronously on terminal or engine transition, hydrating from LRU cache on warm switches.
  if (trackedScope !== scopeKey) {
    setTrackedScope(scopeKey)
    const cached =
      enabled && useCache ? readCachedHerdrModel(scopeKey, cacheIdentity) : null
    setState(cached)
    setHasLoaded(cached !== null)
    setLoading(enabled && cached === null)
    setChanging(null)
    setShowSpinner(false)
    setPending({})
    setConfirmed(null)
    setError(null)
    setLastFailedChange(null)
  }

  // Cancel timers and invalidate in-flight requests on terminal/engine switch or unmount.
  useEffect(() => {
    void scopeKey
    return () => {
      fetchSeqRef.current++
      changeSeqRef.current++
      inFlightRef.current = false
      bootRetriedKeyRef.current = null
      clearChangeTimers()
      clearBootRetryTimer()
    }
  }, [scopeKey, clearChangeTimers, clearBootRetryTimer])

  const fetchControl = useCallback(
    async (
      address: string,
      force = false,
      expectedScope = activeScopeRef.current,
    ): Promise<HerdrModelState | null> => {
      const getModelControl = apiRef.current?.getModelControl
      if (!getModelControl) return null
      const seq = ++fetchSeqRef.current
      const silentRevalidate =
        !force &&
        activeScopeRef.current === expectedScope &&
        stateRef.current !== null
      if (!silentRevalidate) setLoading(true)
      try {
        const next = await getModelControl(address, force)
        if (
          seq !== fetchSeqRef.current ||
          activeScopeRef.current !== expectedScope
        )
          return null
        if (useCacheRef.current) {
          writeCachedHerdrModel(expectedScope, cacheIdentityRef.current, next)
        }
        setState(next)
        setHasLoaded(true)
        setLoading(false)
        setConfirmed((prev) =>
          reconcileConfirmed(prev, next, turnRef.current, force),
        )
        if (next === null) {
          setError(null)
          setLastFailedChange(null)
        } else if (next.error) {
          const message = next.error
          setError((prev) =>
            prev && prev.code !== 'load'
              ? prev
              : { code: 'load', message, retryable: true },
          )
        } else {
          setError((prev) => (prev?.code === 'load' ? null : prev))
        }
        return next
      } catch (cause) {
        if (
          seq !== fetchSeqRef.current ||
          activeScopeRef.current !== expectedScope
        )
          return null
        setHasLoaded(true)
        setLoading(false)
        setError({
          code: 'load',
          message: errorMessage(cause),
          retryable: true,
        })
        return null
      }
    },
    [],
  )

  const statusState = terminal.status?.state ?? null
  const foregroundPid = terminal.foreground?.pid ?? null

  // Fetch on terminal address, engine, boot/idle state, foreground PID, turn, or transcript updates.
  useEffect(() => {
    if (!enabled) {
      fetchSeqRef.current++
      changeSeqRef.current++
      inFlightRef.current = false
      bootRetriedKeyRef.current = null
      clearChangeTimers()
      clearBootRetryTimer()
      setState(null)
      setHasLoaded(false)
      setLoading(false)
      setChanging(null)
      setShowSpinner(false)
      setPending({})
      setConfirmed(null)
      setError(null)
      setLastFailedChange(null)
      return
    }
    if (inFlightRef.current) return
    void transcriptModel
    void transcriptEffort
    void transcriptMode
    void terminal.turn
    void statusState
    void foregroundPid
    void fetchControl(terminal.address, false, scopeKey)
  }, [
    enabled,
    terminal.address,
    scopeKey,
    terminal.turn,
    statusState,
    foregroundPid,
    transcriptModel,
    transcriptEffort,
    transcriptMode,
    fetchControl,
    clearChangeTimers,
    clearBootRetryTimer,
  ])

  // Single bounded retry per (scope, statusState) when a blank launch (turn 0) hasn't painted its model banner yet.
  useEffect(() => {
    clearBootRetryTimer()
    const retryKey = `${scopeKey}\0${statusState ?? 'none'}`
    if (
      !enabled ||
      loading ||
      changing !== null ||
      terminal.turn !== 0 ||
      !state ||
      state.models.length === 0 ||
      state.current.model !== null ||
      bootRetriedKeyRef.current === retryKey
    ) {
      return
    }
    const address = terminal.address
    const expectedScope = scopeKey
    bootRetryTimerRef.current = setTimeout(() => {
      bootRetryTimerRef.current = undefined
      if (inFlightRef.current || activeScopeRef.current !== expectedScope)
        return
      bootRetriedKeyRef.current = retryKey
      void fetchControl(address, false, expectedScope)
    }, BOOT_PAINT_RETRY_MS)
    return clearBootRetryTimer
  }, [
    enabled,
    loading,
    changing,
    terminal.address,
    terminal.turn,
    statusState,
    scopeKey,
    state,
    fetchControl,
    clearBootRetryTimer,
  ])

  const applyChange = useCallback(
    async (
      change: HerdrModelChange,
      overrideBinding?: string,
    ): Promise<boolean> => {
      if (inFlightRef.current) return false
      const applyModelChange = apiRef.current?.applyModelChange
      if (!applyModelChange) {
        const t = createTranslator(getLocaleState().locale)
        setError({
          code: 'unsupported',
          message: t('herdr.model.error.unavailable'),
          retryable: false,
        })
        setLastFailedChange(null)
        return false
      }
      const binding = overrideBinding ?? stateRef.current?.binding
      if (binding === undefined) return false

      const address = activeAddressRef.current
      const expectedScope = activeScopeRef.current
      const seq = ++changeSeqRef.current
      const targetValue = changeValueOf(change)
      inFlightRef.current = true
      setChanging(change.kind)
      setShowSpinner(false)
      setError(null)
      setLastFailedChange(null)
      setPending({ [change.kind]: targetValue })

      clearChangeTimers()
      const spinnerTimer = setTimeout(() => {
        if (spinnerTimerRef.current === spinnerTimer)
          spinnerTimerRef.current = undefined
        if (
          changeSeqRef.current === seq &&
          activeScopeRef.current === expectedScope
        )
          setShowSpinner(true)
      }, SPINNER_DELAY_MS)
      spinnerTimerRef.current = spinnerTimer

      const result = await new Promise<HerdrModelChangeResult>((resolve) => {
        let settled = false
        let timeoutTimer: ReturnType<typeof setTimeout> | undefined
        const finish = (res: HerdrModelChangeResult) => {
          if (settled) return
          settled = true
          clearTimeout(spinnerTimer)
          if (spinnerTimerRef.current === spinnerTimer)
            spinnerTimerRef.current = undefined
          if (timeoutTimer !== undefined) {
            clearTimeout(timeoutTimer)
            if (timeoutTimerRef.current === timeoutTimer)
              timeoutTimerRef.current = undefined
          }
          resolve(res)
        }
        timeoutTimer = setTimeout(() => {
          const t = createTranslator(getLocaleState().locale)
          finish({
            ok: false,
            code: 'timeout',
            message: t('herdr.model.error.timeout'),
          })
        }, CHANGE_TIMEOUT_MS)
        timeoutTimerRef.current = timeoutTimer
        applyModelChange({ terminal: address, binding, change }).then(
          finish,
          (cause) =>
            finish({
              ok: false,
              code: 'failed',
              message: errorMessage(cause),
            }),
        )
      })

      if (
        changeSeqRef.current !== seq ||
        activeScopeRef.current !== expectedScope
      )
        return false

      inFlightRef.current = false
      setChanging(null)
      setShowSpinner(false)
      setPending({})

      if (result.ok) {
        fetchSeqRef.current++
        setLoading(false)
        if (useCacheRef.current) {
          writeCachedHerdrModel(
            expectedScope,
            cacheIdentityRef.current,
            result.state,
          )
        }
        setState(result.state)
        setHasLoaded(true)
        setConfirmed((prev) => {
          const nextValues: Partial<HerdrModelState['current']> = {
            ...(prev?.values ?? {}),
          }
          if (result.state.current[change.kind] !== targetValue) {
            nextValues[change.kind] = targetValue
          } else {
            delete nextValues[change.kind]
          }
          return Object.keys(nextValues).length > 0
            ? { turn: turnRef.current, values: nextValues }
            : null
        })
        setError(
          result.state.error
            ? { code: 'load', message: result.state.error, retryable: true }
            : null,
        )
        setLastFailedChange(null)
        return true
      }

      if (result.state) {
        fetchSeqRef.current++
        setLoading(false)
        if (useCacheRef.current) {
          writeCachedHerdrModel(
            expectedScope,
            cacheIdentityRef.current,
            result.state,
          )
        }
        setState(result.state)
        setConfirmed((prev) => {
          if (!prev) return null
          const nextValues = { ...prev.values }
          delete nextValues[change.kind]
          return Object.keys(nextValues).length > 0
            ? { turn: prev.turn, values: nextValues }
            : null
        })
      }
      const retryable = RETRYABLE_ERROR_CODES.has(result.code)
      const t = createTranslator(getLocaleState().locale)
      setError({
        code: result.code,
        message: result.message || t('herdr.model.error.applyFailed'),
        retryable,
      })
      setLastFailedChange(retryable ? change : null)
      return false
    },
    [clearChangeTimers],
  )

  const retry = useCallback(async (): Promise<boolean> => {
    if (inFlightRef.current) return false
    if (!lastFailedChange || error?.code === 'load') {
      const refreshed = await fetchControl(activeAddressRef.current, true)
      return Boolean(refreshed && !refreshed.error)
    }
    if (error?.code === 'stale') {
      const refreshed = await fetchControl(activeAddressRef.current, true)
      if (!refreshed) return false
      return applyChange(lastFailedChange, refreshed.binding)
    }
    return applyChange(lastFailedChange)
  }, [applyChange, error?.code, fetchControl, lastFailedChange])

  const dismissError = useCallback(() => {
    setError(null)
    setLastFailedChange(null)
  }, [])

  const refresh = useCallback(() => {
    if (!enabled || inFlightRef.current) return
    void fetchControl(activeAddressRef.current, false, activeScopeRef.current)
  }, [enabled, fetchControl])

  const current = useMemo<HerdrModelState['current']>(
    () => ({
      model:
        pending.model ??
        confirmed?.values.model ??
        state?.current.model ??
        transcriptModel ??
        null,
      effort:
        pending.effort ??
        confirmed?.values.effort ??
        state?.current.effort ??
        null,
      mode:
        pending.mode ?? confirmed?.values.mode ?? state?.current.mode ?? null,
    }),
    [pending, confirmed, state, transcriptModel],
  )

  const activeModelChoice = useMemo(
    () => state?.models.find((m) => m.id === current.model) ?? null,
    [state, current.model],
  )

  const activeEfforts = useMemo<readonly string[]>(() => {
    if (activeModelChoice?.efforts !== undefined)
      return activeModelChoice.efforts
    return state?.efforts ?? []
  }, [activeModelChoice, state])

  const activeDefaultEffort =
    activeModelChoice?.defaultEffort ?? state?.defaultEffort

  const supported = enabled && !(hasLoaded && state === null && error === null)

  return {
    via,
    supported,
    state,
    loading,
    changing,
    showSpinner,
    current,
    activeEfforts,
    activeDefaultEffort,
    error,
    lastFailedKind: lastFailedChange?.kind ?? null,
    applyChange,
    retry,
    refresh,
    dismissError,
  }
}
