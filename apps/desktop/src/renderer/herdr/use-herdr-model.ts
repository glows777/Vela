/**
 * State hook and pure helpers for live Herdr model, reasoning effort, and mode
 * switching. Enforces single in-flight locking, 15s client safety timeout,
 * 1s delayed spinner, stale-response discarding, and optimistic/confirmed label
 * retention until server/transcript state settles.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { type HerdrTerminal, normalizeHerdrEngine } from '../../shared/herdr.ts'
import { errorMessage } from '../errors.ts'
import { vela } from '../vela.ts'
import type {
  HerdrModelApi,
  HerdrModelChangeErrorCode,
  HerdrModelChangeInput,
  HerdrModelChangeResult,
  HerdrModelChoice,
  HerdrModelState,
  HerdrModelVia,
} from './herdr-model-types.ts'

const SPINNER_DELAY_MS = 1000
const CHANGE_TIMEOUT_MS = 15_000

const SUPPORTED_VIAS = new Set<HerdrModelVia>(['claude', 'agy', 'pi', 'codex'])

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

/** Detects a supported Herdr model-control engine, or `null` for shells / Vela / unknown. */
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
  const bridge =
    typeof window !== 'undefined' && window.vela?.herdr
      ? window.vela.herdr
      : vela?.herdr
  return bridge as unknown as Partial<HerdrModelApi> | undefined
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
  transcriptModel?: string,
  apiOverride?: Partial<HerdrModelApi>,
) {
  const api = apiOverride ?? resolveDefaultModelApi()
  const via = detectHerdrModelVia(terminal)
  const hasGetApi = typeof api?.getModelControl === 'function'
  const enabled = via !== null && hasGetApi

  const [trackedAddress, setTrackedAddress] = useState(terminal.address)
  const [state, setState] = useState<HerdrModelState | null>(null)
  const [hasLoaded, setHasLoaded] = useState(false)
  const [loading, setLoading] = useState(enabled)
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
  const turnRef = useRef(terminal.turn)
  turnRef.current = terminal.turn
  const apiRef = useRef(api)
  apiRef.current = api
  const stateRef = useRef(state)
  stateRef.current = state

  const fetchSeqRef = useRef(0)
  const changeSeqRef = useRef(0)
  const inFlightRef = useRef(false)
  const spinnerTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  )
  const timeoutTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  )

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

  // Reset synchronously on terminal switch so previous terminal state never flashes.
  if (trackedAddress !== terminal.address) {
    setTrackedAddress(terminal.address)
    setState(null)
    setHasLoaded(false)
    setLoading(enabled)
    setChanging(null)
    setShowSpinner(false)
    setPending({})
    setConfirmed(null)
    setError(null)
    setLastFailedChange(null)
  }

  // Cancel timers and invalidate in-flight requests on terminal switch or unmount.
  useEffect(() => {
    const address = terminal.address
    return () => {
      void address
      fetchSeqRef.current++
      changeSeqRef.current++
      inFlightRef.current = false
      clearChangeTimers()
    }
  }, [terminal.address, clearChangeTimers])

  const fetchControl = useCallback(
    async (address: string, force = false): Promise<HerdrModelState | null> => {
      const getModelControl = apiRef.current?.getModelControl
      if (!getModelControl) return null
      const seq = ++fetchSeqRef.current
      setLoading(true)
      try {
        const next = await getModelControl(address, force)
        if (seq !== fetchSeqRef.current || activeAddressRef.current !== address)
          return null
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
        if (seq !== fetchSeqRef.current || activeAddressRef.current !== address)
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

  // Fetch on terminal address, turn, or transcript model updates for supported engines.
  useEffect(() => {
    if (!enabled) {
      setState(null)
      setHasLoaded(false)
      setLoading(false)
      return
    }
    void transcriptModel
    void terminal.turn
    void fetchControl(terminal.address, false)
  }, [enabled, terminal.address, terminal.turn, transcriptModel, fetchControl])

  const applyChange = useCallback(
    async (
      change: HerdrModelChange,
      overrideBinding?: string,
    ): Promise<boolean> => {
      if (inFlightRef.current) return false
      const applyModelChange = apiRef.current?.applyModelChange
      if (!applyModelChange) {
        setError({
          code: 'unsupported',
          message: 'Live model switching is unavailable for this session.',
          retryable: false,
        })
        setLastFailedChange(null)
        return false
      }
      const binding = overrideBinding ?? stateRef.current?.binding
      if (binding === undefined) return false

      const address = activeAddressRef.current
      const turnAtStart = turnRef.current
      const seq = ++changeSeqRef.current
      const targetValue = changeValueOf(change)
      inFlightRef.current = true
      setChanging(change.kind)
      setShowSpinner(false)
      setError(null)
      setLastFailedChange(null)
      setPending({ [change.kind]: targetValue })

      clearChangeTimers()
      spinnerTimerRef.current = setTimeout(() => {
        if (
          changeSeqRef.current === seq &&
          activeAddressRef.current === address
        )
          setShowSpinner(true)
      }, SPINNER_DELAY_MS)

      const result = await new Promise<HerdrModelChangeResult>((resolve) => {
        let settled = false
        const finish = (res: HerdrModelChangeResult) => {
          if (settled) return
          settled = true
          clearChangeTimers()
          resolve(res)
        }
        timeoutTimerRef.current = setTimeout(() => {
          finish({
            ok: false,
            code: 'timeout',
            message:
              'Model switch timed out. Try again or switch in the terminal.',
          })
        }, CHANGE_TIMEOUT_MS)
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

      if (changeSeqRef.current !== seq || activeAddressRef.current !== address)
        return false

      inFlightRef.current = false
      setChanging(null)
      setShowSpinner(false)
      setPending({})

      if (result.ok) {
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
            ? { turn: turnAtStart, values: nextValues }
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
      setError({
        code: result.code,
        message: result.message || 'Unable to apply change.',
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
    if (activeModelChoice?.efforts && activeModelChoice.efforts.length > 0)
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
    dismissError,
  }
}
