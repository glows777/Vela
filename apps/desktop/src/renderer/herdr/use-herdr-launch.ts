/**
 * Non-blocking Herdr agent launch controller for `App`.
 * Closes `NewAgentDialog` on Frame 0, navigates immediately into the startup view,
 * tracks staged startup state across the `opening` -> `running` transition, supports
 * `Retry`/`Dismiss` on failure, and never hijacks navigation if the user switches away mid-launch.
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import type {
  HerdrRunInput,
  HerdrTerminal,
  HerdrTranscriptSearchAnchor,
} from '../../shared/herdr.ts'
import type { HerdrLaunchAgentIntent } from '../../shared/herdr-canonical.ts'
import { errorMessage } from '../errors.ts'
import { sameView, type View } from '../frame/view-history.ts'
import { useI18n } from '../i18n.tsx'
import {
  evictInspectorScope,
  herdrScopeKey,
} from '../inspector/inspector-state-store.ts'
import { getHerdrBridge } from './herdr-store.ts'
import type { HerdrDrawerTab, HerdrViewMode } from './view-helpers.ts'

export const PENDING_LAUNCH_PREFIX = '__launching__:'

export function isPendingLaunchAddress(address: string): boolean {
  return address.startsWith(PENDING_LAUNCH_PREFIX)
}

export type HerdrLaunchRequest = {
  intent?: HerdrLaunchAgentIntent
  input?: HerdrRunInput
  engineLabel: string
  title: string
  /** Optional human-readable `vela.title` persisted via `rename` after launch. */
  persistTitle?: string
  cwd: string
  machine: string | null
  firstMessage?: string
  isShell: boolean
}

export type ActiveHerdrStartup = {
  launchId: string
  viewAddress: string
  request: HerdrLaunchRequest
  phase: 'opening' | 'running' | 'failed'
  startedAtMs: number
  address?: string
  error?: string
}

export type AgentLaunchHint = {
  address: string
  initialViewMode?: HerdrViewMode
  initialDrawer?: HerdrDrawerTab | null
  initialNotice?: string | null
  initialPendingMessage?: string | null
  initialFindQuery?: string | null
  initialFindAnchor?: HerdrTranscriptSearchAnchor | null
  initialFindSeq?: number
  autoFocusComposer?: boolean
}

type NavigateFn = (
  next: View,
  onProceed?: () => void,
  options?: {
    recordHistory?: boolean
    replaceHistory?: boolean
    panelSessionId?: string
  },
) => void

export function useHerdrLaunch({
  view,
  navigate,
  herdrTerminals,
}: {
  view: View
  navigate: NavigateFn
  herdrTerminals: readonly HerdrTerminal[]
}) {
  const { t } = useI18n()
  const [launchedAgent, setLaunchedAgent] = useState<HerdrTerminal>()
  const [launchHint, setLaunchHint] = useState<AgentLaunchHint>()
  const [startup, setStartup] = useState<ActiveHerdrStartup | null>(null)

  const seqRef = useRef(0)
  const findSeqRef = useRef(0)
  const attemptRef = useRef(0)
  const activeAttemptRef = useRef(0)
  const viewRef = useRef(view)
  viewRef.current = view
  const originViewRef = useRef<View | null>(null)
  const seenLaunchViewRef = useRef(false)
  const startupRef = useRef<ActiveHerdrStartup | null>(null)
  startupRef.current = startup

  useEffect(() => {
    if (
      launchedAgent &&
      herdrTerminals.some((t) => t.address === launchedAgent.address)
    ) {
      setLaunchedAgent(undefined)
    }
  }, [herdrTerminals, launchedAgent])

  useEffect(() => {
    if (
      launchHint &&
      (view.name !== 'agent' || view.address !== launchHint.address)
    ) {
      setLaunchHint(undefined)
    }
  }, [view, launchHint])

  // Detect when the user navigates away mid-launch (or away from a running startup view)
  // so stale in-flight promises clean up cleanly and NEVER hijack navigation back.
  useEffect(() => {
    if (!startup) {
      originViewRef.current = null
      seenLaunchViewRef.current = false
      return
    }
    const onLaunchView =
      view.name === 'agent' &&
      (view.address === startup.viewAddress ||
        (startup.address !== undefined && view.address === startup.address))
    if (onLaunchView) {
      seenLaunchViewRef.current = true
      return
    }
    const stillAtOrigin =
      !seenLaunchViewRef.current &&
      originViewRef.current !== null &&
      sameView(view, originViewRef.current)
    if (stillAtOrigin) return
    activeAttemptRef.current = 0
    originViewRef.current = null
    seenLaunchViewRef.current = false
    setStartup(null)
  }, [view, startup])

  const executeLaunch = useCallback(
    (
      launchId: string,
      viewAddress: string,
      request: HerdrLaunchRequest,
      startedAtMs: number,
    ) => {
      const bridge = getHerdrBridge()
      const attempt = ++attemptRef.current
      activeAttemptRef.current = attempt

      if (!bridge) {
        setStartup({
          launchId,
          viewAddress,
          request,
          phase: 'failed',
          startedAtMs,
          error: t('herdr.launch.bridgeUnavailable'),
        })
        return
      }

      const launchPromise =
        request.intent && typeof bridge.launchAgent === 'function'
          ? bridge.launchAgent(request.intent)
          : request.input
            ? bridge.run(request.input)
            : Promise.reject(new Error(t('herdr.launch.missingPayload')))

      void launchPromise.then(
        (created) => {
          if (activeAttemptRef.current !== attempt) return
          evictInspectorScope(herdrScopeKey(created.address))
          const persistTitle = request.persistTitle?.trim()
          const launched = persistTitle
            ? {
                ...created,
                labels: {
                  ...created.labels,
                  'vela.title': persistTitle,
                },
              }
            : created
          if (persistTitle && typeof bridge.rename === 'function') {
            void bridge.rename(created.address, persistTitle).catch(() => {})
          }
          const trimmedFirst = request.firstMessage?.trim() || ''
          setLaunchedAgent(launched)
          if (created.first_message?.sent === false) {
            const initialNotice = created.first_message.reason
              ? t('herdr.launch.firstMessageUndeliveredReason', {
                  reason: created.first_message.reason,
                })
              : t('herdr.launch.firstMessageUndelivered')
            setLaunchHint({
              address: created.address,
              initialViewMode: 'terminal',
              initialNotice,
            })
            setStartup(null)
          } else if (trimmedFirst) {
            setLaunchHint({
              address: created.address,
              initialPendingMessage: trimmedFirst,
            })
            setStartup(
              request.isShell
                ? null
                : {
                    launchId,
                    viewAddress,
                    request,
                    phase: 'running',
                    startedAtMs,
                    address: created.address,
                  },
            )
          } else {
            setLaunchHint({
              address: created.address,
              autoFocusComposer: true,
            })
            setStartup(
              request.isShell
                ? null
                : {
                    launchId,
                    viewAddress,
                    request,
                    phase: 'running',
                    startedAtMs,
                    address: created.address,
                  },
            )
          }
          navigate({ name: 'agent', address: created.address }, undefined, {
            replaceHistory: true,
          })
        },
        (cause) => {
          if (activeAttemptRef.current !== attempt) return
          setStartup({
            launchId,
            viewAddress,
            request,
            phase: 'failed',
            startedAtMs,
            error: errorMessage(cause),
          })
        },
      )
    },
    [navigate, t],
  )

  const startLaunch = useCallback(
    (request: HerdrLaunchRequest) => {
      const launchId = `${PENDING_LAUNCH_PREFIX}${++seqRef.current}`
      const startedAtMs = Date.now()
      originViewRef.current = viewRef.current
      seenLaunchViewRef.current = false
      setLaunchHint(undefined)
      setStartup({
        launchId,
        viewAddress: launchId,
        request,
        phase: 'opening',
        startedAtMs,
      })
      navigate({ name: 'agent', address: launchId })
      executeLaunch(launchId, launchId, request, startedAtMs)
    },
    [navigate, executeLaunch],
  )

  const retryLaunch = useCallback(() => {
    const current = startupRef.current
    if (current?.phase !== 'failed') return
    const startedAtMs = Date.now()
    const nextStartup: ActiveHerdrStartup = {
      launchId: current.launchId,
      viewAddress: current.viewAddress,
      request: current.request,
      phase: 'opening',
      startedAtMs,
    }
    startupRef.current = nextStartup
    setStartup(nextStartup)
    executeLaunch(
      current.launchId,
      current.viewAddress,
      current.request,
      startedAtMs,
    )
  }, [executeLaunch])

  const dismissLaunch = useCallback(() => {
    activeAttemptRef.current = 0
    originViewRef.current = null
    seenLaunchViewRef.current = false
    setStartup(null)
    navigate({ name: 'home' }, undefined, { replaceHistory: true })
  }, [navigate])

  const clearStartup = useCallback(() => {
    setStartup(null)
  }, [])

  const clearLaunchHintFor = useCallback((address: string) => {
    setLaunchHint((prev) => (prev?.address === address ? prev : undefined))
  }, [])

  const setLaunchNotice = useCallback((address: string, notice: string) => {
    setLaunchHint({ address, initialNotice: notice })
  }, [])

  const setLaunchFindQuery = useCallback(
    (address: string, query: string, anchor?: HerdrTranscriptSearchAnchor) => {
      const trimmed = query.trim()
      if (!trimmed) {
        setLaunchHint((prev) => (prev?.address === address ? prev : undefined))
        return
      }
      setLaunchHint({
        address,
        initialViewMode: 'chat',
        initialFindQuery: trimmed,
        initialFindAnchor: anchor ?? null,
        initialFindSeq: ++findSeqRef.current,
      })
    },
    [],
  )

  const openResumedAgent = useCallback(
    (
      terminal: HerdrTerminal,
      reused: boolean,
      options?: { notice?: string; autoFocusComposer?: boolean },
    ) => {
      if (!reused) evictInspectorScope(herdrScopeKey(terminal.address))
      setLaunchHint(
        options?.notice || options?.autoFocusComposer
          ? {
              address: terminal.address,
              ...(options.notice ? { initialNotice: options.notice } : {}),
              ...(options.autoFocusComposer ? { autoFocusComposer: true } : {}),
            }
          : undefined,
      )
      setStartup(null)
      setLaunchedAgent(terminal)
      navigate({ name: 'agent', address: terminal.address })
    },
    [navigate],
  )

  return {
    launchedAgent,
    launchHint,
    startup,
    startLaunch,
    retryLaunch,
    dismissLaunch,
    clearStartup,
    clearLaunchHintFor,
    setLaunchNotice,
    setLaunchFindQuery,
    openResumedAgent,
  }
}
