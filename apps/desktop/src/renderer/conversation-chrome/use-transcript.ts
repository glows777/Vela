/**
 * Shared structured transcript subscription hook and pending/bindable terminal
 * guards consumed by both Herdr Chat and Projects v3 views.
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import type { Message } from '../../shared/bridge.ts'
import {
  HERDR_GUI_LAUNCH_LABEL,
  type HerdrDisconnectedInfo,
  type HerdrLivePreview,
  type HerdrSleepState,
  type HerdrTerminal,
  type HerdrTranscriptCandidate,
  type HerdrTranscriptState,
  normalizeHerdrEngine,
} from '../../shared/herdr.ts'
import {
  isUnsavedSessionArgv,
  unwrapHerdrShellArgv,
} from '../../shared/herdr-helpers.ts'
import {
  CHAT_MISS_GRACE_MS,
  evaluateChatMissGrace,
} from '../../shared/herdr-ops.ts'
import {
  classifyTerminalKind,
  isPureShellTerminal,
} from '../../shared/herdr-projectors/terminal-classify.ts'
import { errorMessage } from '../errors.ts'
import { vela } from '../vela.ts'
import {
  herdrTerminalCacheIdentity,
  readCachedHerdrTranscript,
  reconcileTranscriptState,
  writeCachedHerdrTranscript,
} from './renderer-cache.ts'
import { TranscriptRefetchGuard } from './transcript-refetch-guard.ts'

const AUTO_BINDABLE_ENGINES = new Set(['claude', 'agy', 'pi', 'codex', 'vela'])
/** Ref-counts mounted transcript watchers per terminal so closing a modal never unwatches an active sibling pane. */
const activeTranscriptWatchCounts = new Map<string, number>()

export function buildPendingTranscriptState(
  terminal: HerdrTerminal,
): HerdrTranscriptState<Message> | null {
  if (
    isPureShellTerminal(terminal) ||
    terminal.labels[HERDR_GUI_LAUNCH_LABEL] !== '1' ||
    terminal.state === 'finished'
  ) {
    return null
  }
  const unwrappedFg = terminal.foreground?.argv.length
    ? unwrapHerdrShellArgv(terminal.foreground.argv)
    : []
  const unwrappedTerm = unwrapHerdrShellArgv(terminal.argv)
  const engine =
    normalizeHerdrEngine(terminal.status?.app) ??
    normalizeHerdrEngine(terminal.engine) ??
    normalizeHerdrEngine(unwrappedFg[0]) ??
    normalizeHerdrEngine(terminal.foreground?.name) ??
    normalizeHerdrEngine(unwrappedTerm[0]) ??
    'agent'
  if (
    (engine === 'pi' && terminal.labels['vela.session_saved'] === '0') ||
    (terminal.foreground?.argv.length &&
      (isUnsavedSessionArgv(engine, terminal.foreground.argv) ||
        isUnsavedSessionArgv(null, terminal.foreground.argv))) ||
    isUnsavedSessionArgv(engine, terminal.argv) ||
    isUnsavedSessionArgv(null, terminal.argv)
  ) {
    return null
  }
  return {
    terminal: terminal.address,
    binding: {
      kind: 'pending',
      engine,
      reason: 'awaiting_transcript',
    },
    messages: [],
    hasEarlier: false,
    totalLines: 0,
  }
}

export function isBindableHerdrTerminal(
  terminal: HerdrTerminal,
  sleepState?: HerdrSleepState,
  disconnectedInfo?: HerdrDisconnectedInfo,
): boolean {
  if (sleepState || disconnectedInfo) return true
  if (isPureShellTerminal(terminal)) return false
  if (
    terminal.labels[HERDR_GUI_LAUNCH_LABEL] === '1' ||
    terminal.labels['vela.session'] ||
    terminal.labels['alma.session'] ||
    terminal.labels['pi.session_file']
  ) {
    return true
  }
  const detected =
    normalizeHerdrEngine(terminal.status?.app) ??
    normalizeHerdrEngine(terminal.engine) ??
    normalizeHerdrEngine(terminal.foreground?.name) ??
    normalizeHerdrEngine(terminal.argv[0])
  return Boolean(detected && AUTO_BINDABLE_ENGINES.has(detected))
}

export type HerdrTranscriptController = {
  state: HerdrTranscriptState<Message> | null
  livePreview: HerdrLivePreview | null
  loading: boolean
  loadingEarlier: boolean
  revalidating: boolean
  silentSyncSeq: number
  loadEarlierError: string | null
  refresh: () => Promise<void>
  loadEarlier: () => Promise<void>
  listCandidates: () => Promise<HerdrTranscriptCandidate[]>
  bind: (sessionId: string, path: string) => Promise<void>
}

/** Subscribe to a Herdr terminal's structured transcript and re-bind on foreground/label changes. */
export function useHerdrTranscript(
  terminal: HerdrTerminal,
  enabled = true,
  sleepState?: HerdrSleepState,
  disconnectedInfo?: HerdrDisconnectedInfo,
): HerdrTranscriptController {
  const isAgent =
    classifyTerminalKind(terminal, sleepState, disconnectedInfo) === 'agent'
  const shouldLoad = enabled && isAgent
  const cacheIdentity = herdrTerminalCacheIdentity(terminal)
  const initialCached = shouldLoad
    ? readCachedHerdrTranscript(terminal.address, cacheIdentity)
    : null
  const [state, setState] = useState<HerdrTranscriptState<Message> | null>(
    () => initialCached,
  )
  const stateRef = useRef<HerdrTranscriptState<Message> | null>(initialCached)
  const [livePreview, setLivePreview] = useState<HerdrLivePreview | null>(null)
  const [loading, setLoading] = useState(
    () => shouldLoad && initialCached === null,
  )
  const [loadingEarlier, setLoadingEarlier] = useState(false)
  const [revalidating, setRevalidating] = useState(
    () => shouldLoad && initialCached !== null,
  )
  const [silentSyncSeq, setSilentSyncSeq] = useState(0)
  const [loadEarlierError, setLoadEarlierError] = useState<string | null>(null)
  const nextTrackedKey = `${terminal.address}\0${cacheIdentity}\0${shouldLoad}`
  const [trackedKey, setTrackedKey] = useState(nextTrackedKey)
  const activeKeyRef = useRef(nextTrackedKey)
  activeKeyRef.current = nextTrackedKey
  const lastSessionKeyRef = useRef<string | null>(
    initialCached &&
      (initialCached.binding.kind === 'file' ||
        initialCached.binding.kind === 'vela-rpc')
      ? `${initialCached.binding.kind}:${initialCached.binding.engine}:${initialCached.binding.sessionId}`
      : null,
  )
  const updateSeqRef = useRef(0)
  const loadEarlierGenRef = useRef(0)
  const loadingEarlierRef = useRef(false)
  const missSinceRef = useRef<number | null>(null)
  const missTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const clearMissGrace = useCallback(() => {
    missSinceRef.current = null
    if (missTimerRef.current !== null) {
      clearTimeout(missTimerRef.current)
      missTimerRef.current = null
    }
  }, [])

  useEffect(() => {
    return () => {
      activeKeyRef.current = ''
      loadEarlierGenRef.current += 1
      loadingEarlierRef.current = false
      clearMissGrace()
    }
  }, [clearMissGrace])

  if (trackedKey !== nextTrackedKey) {
    setTrackedKey(nextTrackedKey)
    const cached = shouldLoad
      ? readCachedHerdrTranscript(terminal.address, cacheIdentity)
      : null
    setState(cached)
    setLivePreview(null)
    setLoading(shouldLoad && cached === null)
    setLoadingEarlier(false)
    setRevalidating(shouldLoad && cached !== null)
    setSilentSyncSeq((n) => n + 1)
    setLoadEarlierError(null)
    loadEarlierGenRef.current += 1
    loadingEarlierRef.current = false
  }

  const commitTranscript = useCallback(
    (targetAddress: string, next: HerdrTranscriptState<Message>) => {
      const nextSession =
        next.binding.kind === 'file' || next.binding.kind === 'vela-rpc'
          ? `${next.binding.kind}:${next.binding.engine}:${next.binding.sessionId}`
          : null
      if (
        lastSessionKeyRef.current &&
        nextSession &&
        lastSessionKeyRef.current !== nextSession
      ) {
        setLivePreview(null)
      }
      if (nextSession) lastSessionKeyRef.current = nextSession
      const missReason =
        next.binding.kind === 'unbound'
          ? next.binding.reason || 'unbound'
          : next.error
            ? 'read_failed'
            : next.messages.length === 0
              ? 'empty_page'
              : null
      const prev = stateRef.current
      if (missReason && prev && prev.messages.length > 0) {
        const decision = evaluateChatMissGrace({
          hasValidContent: true,
          explicitlyClosed: false,
          reason: missReason,
          missSinceMs: missSinceRef.current,
          nowMs: Date.now(),
          graceMs: CHAT_MISS_GRACE_MS,
        })
        if (decision.keep) {
          missSinceRef.current = decision.missSinceMs
          if (missTimerRef.current === null) {
            missTimerRef.current = setTimeout(() => {
              missTimerRef.current = null
              if (activeKeyRef.current !== nextTrackedKey) return
              void vela.herdr
                .getTranscript(targetAddress, true)
                .then((refreshed) => {
                  if (activeKeyRef.current === nextTrackedKey) {
                    commitTranscript(targetAddress, refreshed)
                  }
                })
                .catch(() => {})
            }, decision.remainingMs)
          }
          return
        }
      }
      clearMissGrace()
      const reconciled = reconcileTranscriptState(prev, next)
      stateRef.current = reconciled
      writeCachedHerdrTranscript(targetAddress, cacheIdentity, reconciled)
      if (reconciled !== prev) setState(reconciled)
    },
    [cacheIdentity, clearMissGrace, nextTrackedKey],
  )

  useEffect(() => {
    clearMissGrace()
    if (!shouldLoad) {
      stateRef.current = null
      setState(null)
      setLivePreview(null)
      setLoading(false)
      setRevalidating(false)
      return
    }
    const watchAddress = terminal.address
    activeTranscriptWatchCounts.set(
      watchAddress,
      (activeTranscriptWatchCounts.get(watchAddress) ?? 0) + 1,
    )
    let cancelled = false
    const cached = readCachedHerdrTranscript(terminal.address, cacheIdentity)
    stateRef.current = cached
    lastSessionKeyRef.current =
      cached &&
      (cached.binding.kind === 'file' || cached.binding.kind === 'vela-rpc')
        ? `${cached.binding.kind}:${cached.binding.engine}:${cached.binding.sessionId}`
        : null
    setLoading(cached === null)
    setRevalidating(cached !== null)
    const fetchWatched = (silent = false): Promise<boolean> =>
      vela.herdr
        .getTranscript(terminal.address, true)
        .then((next) => {
          if (!cancelled) {
            if (silent) setSilentSyncSeq((n) => n + 1)
            commitTranscript(terminal.address, next)
          }
          return !next.error
        })
        .catch(() => {
          if (!cancelled && cached === null) {
            stateRef.current = null
            setState(null)
          }
          return false
        })

    const refetchGuard = new TranscriptRefetchGuard({
      runFetch: () => fetchWatched(true),
      onStateChange: (active) => {
        if (!cancelled) setRevalidating(active)
      },
    })
    if (
      typeof document !== 'undefined' &&
      document.visibilityState === 'hidden'
    ) {
      refetchGuard.markHidden()
    }

    const unsubscribe = vela.herdr.onTranscriptUpdate((next) => {
      if (!cancelled && next.terminal === terminal.address) {
        updateSeqRef.current += 1
        if (next.backgroundRefresh) setSilentSyncSeq((n) => n + 1)
        if (!next.error) refetchGuard.markFresh()
        commitTranscript(terminal.address, next)
      }
    })
    const unsubscribePreview = vela.herdr.onLivePreview((next) => {
      if (!cancelled && next.terminal === terminal.address) {
        setLivePreview(next.text || next.thinking ? next : null)
      }
    })

    void fetchWatched(true).finally(() => {
      if (!cancelled) {
        setLoading(false)
        setRevalidating(false)
      }
    })

    const onVisibilityChange = () => {
      if (typeof document === 'undefined') return
      if (document.visibilityState === 'hidden') {
        refetchGuard.markHidden()
      } else if (document.visibilityState === 'visible') {
        refetchGuard.markVisible()
      }
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange)
    }

    return () => {
      cancelled = true
      refetchGuard.dispose()
      clearMissGrace()
      unsubscribe()
      unsubscribePreview()
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange)
      }
      const remaining = (activeTranscriptWatchCounts.get(watchAddress) ?? 1) - 1
      if (remaining <= 0) {
        activeTranscriptWatchCounts.delete(watchAddress)
        void vela.herdr.unwatchTranscript(watchAddress).catch(() => {})
      } else {
        activeTranscriptWatchCounts.set(watchAddress, remaining)
      }
    }
  }, [
    shouldLoad,
    terminal.address,
    cacheIdentity,
    clearMissGrace,
    commitTranscript,
  ])

  const refresh = useCallback(async () => {
    if (!shouldLoad) return
    const targetAddress = terminal.address
    const targetKey = nextTrackedKey
    const seqBefore = updateSeqRef.current
    try {
      const next = await vela.herdr.getTranscript(targetAddress, true)
      if (
        activeKeyRef.current !== targetKey ||
        updateSeqRef.current !== seqBefore
      ) {
        return
      }
      commitTranscript(targetAddress, next)
    } catch {
      // Errors are surfaced on transcript state or ignored on background rebind.
    }
  }, [shouldLoad, terminal.address, nextTrackedKey, commitTranscript])

  const loadEarlier = useCallback(async () => {
    if (loadingEarlierRef.current) return
    const targetAddress = terminal.address
    const requestGen = ++loadEarlierGenRef.current
    loadingEarlierRef.current = true
    setLoadingEarlier(true)
    setLoadEarlierError(null)
    try {
      const next = await vela.herdr.loadEarlierTranscript(targetAddress)
      if (loadEarlierGenRef.current !== requestGen) return
      if (next.error) {
        setLoadEarlierError(next.error)
      } else {
        setSilentSyncSeq((n) => n + 1)
        commitTranscript(targetAddress, next)
      }
    } catch (cause) {
      if (loadEarlierGenRef.current === requestGen) {
        setLoadEarlierError(errorMessage(cause))
      }
    } finally {
      if (loadEarlierGenRef.current === requestGen) {
        loadingEarlierRef.current = false
        setLoadingEarlier(false)
      }
    }
  }, [terminal.address, commitTranscript])

  const listCandidates = useCallback(
    () => vela.herdr.listTranscriptCandidates(terminal.address),
    [terminal.address],
  )

  const bind = useCallback(
    async (sessionId: string, path: string) => {
      const targetAddress = terminal.address
      const targetIdentity = cacheIdentity
      const targetKey = nextTrackedKey
      const next = await vela.herdr.bindTranscript(
        targetAddress,
        sessionId,
        path,
      )
      writeCachedHerdrTranscript(targetAddress, targetIdentity, next)
      if (activeKeyRef.current !== targetKey) return
      setSilentSyncSeq((n) => n + 1)
      commitTranscript(targetAddress, next)
    },
    [terminal.address, cacheIdentity, nextTrackedKey, commitTranscript],
  )

  return {
    state,
    livePreview,
    loading,
    loadingEarlier,
    revalidating,
    silentSyncSeq,
    loadEarlierError,
    refresh,
    loadEarlier,
    listCandidates,
    bind,
  }
}
