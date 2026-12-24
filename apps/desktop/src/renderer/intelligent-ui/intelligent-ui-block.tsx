/**
 * Full lifecycle controller for a single fenced ```` ```vela-ui ```` block.
 *
 * Bridges streaming Markdown code blocks to `window.vela.intelligentUi`:
 * - Stable `instanceId` scoped to `sessionId + messageId + blockKey + offset`
 * - Coalesced, deduplicated `render()` calls with monotonic epoch/sequence ordering
 * - Live `onEvent` subscription for timer-driven updates & LRU eviction recovery
 * - User-gesture `dispatch()` action execution (`sendToAgent`, `copyText`)
 * - Clean fallback to standard syntax-highlighted code when disabled
 */

import {
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react'
import type {
  VelaUiAction,
  VelaUiCompileMode,
  VelaUiError,
  VelaUiRenderInput,
  VelaUiRenderResult,
  VelaUiRenderStatus,
  VelaUiTree,
} from '../../shared/intelligent-ui/types.ts'
import type { CodeBlockScope } from '../components/code-block-state.ts'
import { useI18n } from '../i18n.tsx'
import { useIntelligentUiContext } from './intelligent-ui-context.tsx'
import {
  acquireIntelligentUiInstance,
  buildFixInChatPrompt,
  deleteCachedIntelligentUiResult,
  getClipboardCopyFn,
  getIntelligentUiBridge,
  readCachedIntelligentUiResult,
  registerHerdrPreviewHandoff,
  releaseIntelligentUiInstance,
  resolveIntelligentUiInstanceId,
  resolveIntelligentUiScope,
  writeCachedIntelligentUiResult,
} from './intelligent-ui-lifecycle.ts'
import { VelaUiSurface } from './renderer.tsx'

const STREAM_COALESCE_MS = 40
const FEEDBACK_TTL_MS = 1800

const FATAL_CLEAR_CODES = new Set<VelaUiError['code']>([
  'timeout',
  'memory_limit',
  'security_error',
  'node_limit',
  'depth_limit',
  'worker_crashed',
  'disabled',
])

type BlockViewState = {
  status: VelaUiRenderStatus
  tree: VelaUiTree | null
  error?: VelaUiError
}

type ScopedViewState = {
  readonly instanceId: string
  readonly state: BlockViewState
}

function initialViewForInstance(instanceId: string): BlockViewState {
  const cached = readCachedIntelligentUiResult(instanceId)
  if (cached) {
    return {
      status: cached.status,
      tree: cached.tree,
      error: cached.error,
    }
  }
  return { status: 'pending', tree: null }
}

function stateFromResult(
  prev: BlockViewState,
  result: VelaUiRenderResult,
  streaming: boolean,
): BlockViewState {
  if (result.status === 'disabled') {
    return { status: 'disabled', tree: null, error: result.error }
  }
  if (result.status === 'ready') {
    return { status: 'ready', tree: result.tree, error: undefined }
  }
  if (result.status === 'pending') {
    return prev.tree?.root && streaming
      ? { status: 'ready', tree: prev.tree, error: undefined }
      : { status: 'pending', tree: null, error: undefined }
  }
  const fatal = result.error ? FATAL_CLEAR_CODES.has(result.error.code) : false
  if (streaming && !fatal && prev.tree?.root) {
    return { status: 'ready', tree: prev.tree, error: undefined }
  }
  return { status: 'error', tree: null, error: result.error }
}

export type IntelligentUiBlockProps = {
  source: string
  streaming: boolean
  mode?: VelaUiCompileMode
  ptySoftWrap?: boolean
  blockScope?: CodeBlockScope
  offset?: number
  dataSource?: unknown
  /** Rendered when `VELA_INTELLIGENT_UI=off` or the preload bridge is unavailable. */
  fallback: ReactNode
}

export function IntelligentUiBlock({
  source,
  streaming,
  mode = 'fenced',
  ptySoftWrap = false,
  blockScope,
  offset,
  dataSource,
  fallback,
}: IntelligentUiBlockProps) {
  const { t } = useI18n()
  const reactId = useId()
  const ctx = useIntelligentUiContext()
  const bridge = getIntelligentUiBridge()
  const sessionScope = useMemo(
    () => resolveIntelligentUiScope(ctx?.scope, blockScope),
    [ctx?.scope, blockScope],
  )
  const instanceId = useMemo(
    () =>
      resolveIntelligentUiInstanceId(
        blockScope,
        offset,
        sessionScope,
        reactId,
        source,
      ),
    [blockScope, offset, sessionScope, reactId, source],
  )

  const [viewEntry, setViewEntry] = useState<ScopedViewState>(() => ({
    instanceId,
    state: initialViewForInstance(instanceId),
  }))
  const view =
    viewEntry.instanceId === instanceId
      ? viewEntry.state
      : initialViewForInstance(instanceId)
  const [feedback, setFeedback] = useState<string | null>(null)

  const mountedRef = useRef(true)
  const instanceEpochRef = useRef(0)
  const sessionScopeRef = useRef(sessionScope)
  const streamingRef = useRef(streaming)
  const latestInputRef = useRef<VelaUiRenderInput>({
    instanceId,
    scope: sessionScope,
    source,
    streaming,
    mode,
    ptySoftWrap,
  })
  const opSeqRef = useRef(0)
  const appliedSeqRef = useRef(0)
  const inFlightRenderRef = useRef(false)
  const hasSentRenderRef = useRef(false)
  const lastRenderStartMsRef = useRef(0)
  const lastSubmittedRef = useRef<VelaUiRenderInput | null>(null)
  const pendingRenderRef = useRef<VelaUiRenderInput | null>(null)
  const coalesceTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  )
  const feedbackTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  )
  const sendInFlightRef = useRef(false)

  useEffect(() => {
    sessionScopeRef.current = sessionScope
    streamingRef.current = streaming
    latestInputRef.current = {
      instanceId,
      scope: sessionScope,
      source,
      streaming,
      mode,
      ptySoftWrap,
    }
    registerHerdrPreviewHandoff(
      sessionScope,
      blockScope,
      offset,
      instanceId,
      source,
    )
  }, [
    instanceId,
    sessionScope,
    blockScope,
    offset,
    source,
    streaming,
    mode,
    ptySoftWrap,
  ])

  const flashFeedback = useCallback((label: string) => {
    if (!mountedRef.current) return
    if (feedbackTimerRef.current) clearTimeout(feedbackTimerRef.current)
    setFeedback(label)
    feedbackTimerRef.current = setTimeout(() => {
      feedbackTimerRef.current = undefined
      if (mountedRef.current) setFeedback(null)
    }, FEEDBACK_TTL_MS)
  }, [])

  const applyResult = useCallback(
    (result: VelaUiRenderResult, epoch: number, seq?: number) => {
      if (
        !mountedRef.current ||
        epoch !== instanceEpochRef.current ||
        result.instanceId !== instanceId
      ) {
        return
      }
      if (seq !== undefined) {
        if (seq < appliedSeqRef.current) return
        appliedSeqRef.current = seq
      }
      if (result.status === 'ready' && result.tree) {
        writeCachedIntelligentUiResult(
          instanceId,
          sessionScopeRef.current,
          result,
        )
      } else if (
        result.status === 'disabled' ||
        (result.status === 'error' &&
          result.error &&
          FATAL_CLEAR_CODES.has(result.error.code))
      ) {
        deleteCachedIntelligentUiResult(instanceId)
      }
      setViewEntry((prev) => {
        const base =
          prev.instanceId === instanceId
            ? prev.state
            : initialViewForInstance(instanceId)
        return {
          instanceId,
          state: stateFromResult(base, result, streamingRef.current),
        }
      })
    },
    [instanceId],
  )

  const canSend = Boolean(ctx?.sendToAgent && !ctx.disabled)

  const sendMessage = useCallback(
    async (text: string) => {
      if (!canSend || !ctx?.sendToAgent) {
        flashFeedback(t('artifacts.iui.feedback.readOnly'))
        return
      }
      if (sendInFlightRef.current) return
      sendInFlightRef.current = true
      try {
        await ctx.sendToAgent(text)
        flashFeedback(t('artifacts.iui.feedback.sent'))
      } catch {
        flashFeedback(t('artifacts.iui.feedback.couldNotSend'))
      } finally {
        sendInFlightRef.current = false
      }
    },
    [canSend, ctx, flashFeedback, t],
  )

  const runActions = useCallback(
    async (actions: readonly VelaUiAction[] | undefined) => {
      if (!actions?.length) return
      for (const action of actions) {
        if (!mountedRef.current) return
        if (action.type === 'sendToAgent') {
          await sendMessage(action.text)
        } else if (action.type === 'copyText') {
          const copy = ctx?.copyText ?? getClipboardCopyFn()
          if (!copy) {
            flashFeedback(t('artifacts.iui.feedback.couldNotCopy'))
            continue
          }
          try {
            await copy(action.text)
            flashFeedback(t('common.action.copied'))
          } catch {
            flashFeedback(t('artifacts.iui.feedback.couldNotCopy'))
          }
        }
      }
    },
    [ctx, flashFeedback, sendMessage, t],
  )

  const flushRender = useCallback(() => {
    if (!mountedRef.current || !bridge || inFlightRenderRef.current) return
    const next = pendingRenderRef.current
    if (!next) return

    const last = lastSubmittedRef.current
    if (
      last &&
      last.instanceId === next.instanceId &&
      last.scope === next.scope &&
      last.source === next.source &&
      last.streaming === next.streaming &&
      last.mode === next.mode &&
      last.ptySoftWrap === next.ptySoftWrap
    ) {
      pendingRenderRef.current = null
      return
    }

    if (next.streaming && hasSentRenderRef.current) {
      const elapsed = performance.now() - lastRenderStartMsRef.current
      if (elapsed < STREAM_COALESCE_MS) {
        if (!coalesceTimerRef.current) {
          coalesceTimerRef.current = setTimeout(() => {
            coalesceTimerRef.current = undefined
            flushRender()
          }, STREAM_COALESCE_MS - elapsed)
        }
        return
      }
    }

    if (coalesceTimerRef.current) {
      clearTimeout(coalesceTimerRef.current)
      coalesceTimerRef.current = undefined
    }

    pendingRenderRef.current = null
    lastSubmittedRef.current = next
    hasSentRenderRef.current = true
    lastRenderStartMsRef.current = performance.now()
    inFlightRenderRef.current = true
    const epoch = instanceEpochRef.current
    const seq = ++opSeqRef.current

    void bridge
      .render(next)
      .then(
        (result) => {
          applyResult(result, epoch, seq)
        },
        (cause) => {
          applyResult(
            {
              instanceId: next.instanceId,
              status: 'error',
              tree: null,
              error: {
                code: 'worker_crashed',
                message: cause instanceof Error ? cause.message : String(cause),
              },
            },
            epoch,
            seq,
          )
        },
      )
      .finally(() => {
        if (instanceEpochRef.current !== epoch) return
        inFlightRenderRef.current = false
        if (mountedRef.current && pendingRenderRef.current) {
          flushRender()
        }
      })
  }, [bridge, applyResult])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (coalesceTimerRef.current) {
        clearTimeout(coalesceTimerRef.current)
        coalesceTimerRef.current = undefined
      }
      if (feedbackTimerRef.current) {
        clearTimeout(feedbackTimerRef.current)
        feedbackTimerRef.current = undefined
      }
    }
  }, [])

  useEffect(() => {
    const epoch = ++instanceEpochRef.current
    appliedSeqRef.current = ++opSeqRef.current
    lastSubmittedRef.current = null
    pendingRenderRef.current = null
    hasSentRenderRef.current = false
    inFlightRenderRef.current = false
    if (coalesceTimerRef.current) {
      clearTimeout(coalesceTimerRef.current)
      coalesceTimerRef.current = undefined
    }
    setViewEntry((prev) =>
      prev.instanceId === instanceId
        ? prev
        : { instanceId, state: initialViewForInstance(instanceId) },
    )

    if (!bridge) return
    acquireIntelligentUiInstance(instanceId)
    const unsubscribe = bridge.onEvent((event) => {
      if (!mountedRef.current || instanceEpochRef.current !== epoch) return
      if (event.type === 'update' && event.result.instanceId === instanceId) {
        applyResult(event.result, epoch)
      } else if (event.type === 'disposed' && event.instanceId === instanceId) {
        lastSubmittedRef.current = null
        deleteCachedIntelligentUiResult(instanceId)
      }
    })
    return () => {
      unsubscribe()
      ++instanceEpochRef.current
      appliedSeqRef.current = ++opSeqRef.current
      if (coalesceTimerRef.current) {
        clearTimeout(coalesceTimerRef.current)
        coalesceTimerRef.current = undefined
      }
      releaseIntelligentUiInstance(instanceId, () => {
        void bridge.dispose(instanceId).catch(() => {})
      })
    }
  }, [bridge, instanceId, applyResult])

  useEffect(() => {
    if (!bridge) return
    pendingRenderRef.current = {
      instanceId,
      scope: sessionScope,
      source,
      streaming,
      mode,
      ptySoftWrap,
    }
    if (!streaming && coalesceTimerRef.current) {
      clearTimeout(coalesceTimerRef.current)
      coalesceTimerRef.current = undefined
    }
    flushRender()
  }, [
    bridge,
    instanceId,
    sessionScope,
    source,
    streaming,
    mode,
    ptySoftWrap,
    flushRender,
  ])

  const handleDispatch = useCallback(
    (handlerId: string, args: readonly unknown[]) => {
      if (!bridge || !mountedRef.current) return
      const epoch = instanceEpochRef.current
      const seq = ++opSeqRef.current
      void bridge.dispatch({ instanceId, handlerId, args }).then(
        (result) => {
          if (!mountedRef.current || instanceEpochRef.current !== epoch) {
            return
          }
          if (
            result.status === 'error' &&
            result.error?.code === 'instance_not_found'
          ) {
            // Evicted scrollback instance: rehydrate transparently on interaction.
            lastSubmittedRef.current = null
            pendingRenderRef.current = latestInputRef.current
            flushRender()
            return
          }
          applyResult(result, epoch, seq)
          void runActions(result.actions)
        },
        () => {
          if (mountedRef.current && instanceEpochRef.current === epoch) {
            flashFeedback(t('artifacts.iui.feedback.couldNotUpdate'))
          }
        },
      )
    },
    [
      bridge,
      instanceId,
      applyResult,
      flushRender,
      runActions,
      flashFeedback,
      t,
    ],
  )

  const handleFixInChat = useCallback(() => {
    void sendMessage(buildFixInChatPrompt(view.error))
  }, [sendMessage, view.error])

  if (!bridge || view.status === 'disabled') {
    return <>{fallback}</>
  }

  return (
    <VelaUiSurface
      tree={view.tree}
      status={view.status}
      error={view.error}
      source={source}
      mode={mode}
      instanceId={instanceId}
      live={streaming}
      feedback={feedback}
      dataSource={typeof dataSource === 'string' ? dataSource : undefined}
      onDispatch={handleDispatch}
      onFixInChat={canSend ? handleFixInChat : undefined}
    />
  )
}
