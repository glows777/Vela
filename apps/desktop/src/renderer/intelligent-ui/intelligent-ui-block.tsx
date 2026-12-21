/**
 * Full lifecycle controller for a single fenced ```` ```vela-ui ```` block.
 *
 * Bridges streaming Markdown code blocks to `window.vela.intelligentUi`:
 * - Stable `instanceId` scoped to `sessionId + messageId + blockKey + offset`
 * - Coalesced, deduplicated `render()` calls with monotonic response ordering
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
  VelaUiError,
  VelaUiRenderInput,
  VelaUiRenderResult,
  VelaUiRenderStatus,
  VelaUiTree,
} from '../../shared/intelligent-ui/types.ts'
import type { CodeBlockScope } from '../components/code-block-state.ts'
import { useIntelligentUiContext } from './intelligent-ui-context.tsx'
import {
  acquireIntelligentUiInstance,
  buildFixInChatPrompt,
  deleteCachedIntelligentUiResult,
  getClipboardCopyFn,
  getIntelligentUiBridge,
  readCachedIntelligentUiResult,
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
  blockScope?: CodeBlockScope
  offset?: number
  dataSource?: unknown
  /** Rendered when `VELA_INTELLIGENT_UI=off` or the preload bridge is unavailable. */
  fallback: ReactNode
}

export function IntelligentUiBlock({
  source,
  streaming,
  blockScope,
  offset,
  dataSource,
  fallback,
}: IntelligentUiBlockProps) {
  const reactId = useId()
  const ctx = useIntelligentUiContext()
  const bridge = getIntelligentUiBridge()
  const sessionScope = useMemo(
    () => resolveIntelligentUiScope(ctx?.scope, blockScope),
    [ctx?.scope, blockScope],
  )
  const instanceId = useMemo(
    () =>
      resolveIntelligentUiInstanceId(blockScope, offset, sessionScope, reactId),
    [blockScope, offset, sessionScope, reactId],
  )

  const [view, setView] = useState<BlockViewState>(() => {
    const cached = readCachedIntelligentUiResult(instanceId)
    if (cached) {
      return {
        status: cached.status,
        tree: cached.tree,
        error: cached.error,
      }
    }
    return { status: 'pending', tree: null }
  })
  const [feedback, setFeedback] = useState<string | null>(null)

  const mountedRef = useRef(true)
  const activeInstanceRef = useRef(instanceId)
  activeInstanceRef.current = instanceId
  const sessionScopeRef = useRef(sessionScope)
  sessionScopeRef.current = sessionScope
  const streamingRef = useRef(streaming)
  streamingRef.current = streaming
  const latestInputRef = useRef<VelaUiRenderInput>({
    instanceId,
    scope: sessionScope,
    source,
    streaming,
  })
  latestInputRef.current = {
    instanceId,
    scope: sessionScope,
    source,
    streaming,
  }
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
  const prevInstanceIdRef = useRef(instanceId)

  if (prevInstanceIdRef.current !== instanceId) {
    prevInstanceIdRef.current = instanceId
    lastSubmittedRef.current = null
    pendingRenderRef.current = null
    hasSentRenderRef.current = false
    inFlightRenderRef.current = false
    const cached = readCachedIntelligentUiResult(instanceId)
    setView(
      cached
        ? { status: cached.status, tree: cached.tree, error: cached.error }
        : { status: 'pending', tree: null },
    )
  }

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
    (result: VelaUiRenderResult, seq?: number) => {
      if (
        !mountedRef.current ||
        result.instanceId !== activeInstanceRef.current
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
      setView((prev) => stateFromResult(prev, result, streamingRef.current))
    },
    [instanceId],
  )

  const canSend = Boolean(ctx?.sendToAgent && !ctx.disabled)

  const sendMessage = useCallback(
    async (text: string) => {
      if (!canSend || !ctx?.sendToAgent) {
        flashFeedback('Read-only')
        return
      }
      if (sendInFlightRef.current) return
      sendInFlightRef.current = true
      try {
        await ctx.sendToAgent(text)
        flashFeedback('Sent')
      } catch {
        flashFeedback('Could not send')
      } finally {
        sendInFlightRef.current = false
      }
    },
    [canSend, ctx, flashFeedback],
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
            flashFeedback('Could not copy')
            continue
          }
          try {
            await copy(action.text)
            flashFeedback('Copied')
          } catch {
            flashFeedback('Could not copy')
          }
        }
      }
    },
    [ctx, flashFeedback, sendMessage],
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
      last.streaming === next.streaming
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
    const seq = ++opSeqRef.current

    void bridge
      .render(next)
      .then(
        (result) => {
          applyResult(result, seq)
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
            seq,
          )
        },
      )
      .finally(() => {
        if (activeInstanceRef.current !== next.instanceId) return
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
    if (!bridge) return
    acquireIntelligentUiInstance(instanceId)
    const unsubscribe = bridge.onEvent((event) => {
      if (!mountedRef.current) return
      if (event.type === 'update' && event.result.instanceId === instanceId) {
        applyResult(event.result)
      } else if (event.type === 'disposed' && event.instanceId === instanceId) {
        lastSubmittedRef.current = null
        deleteCachedIntelligentUiResult(instanceId)
      }
    })
    return () => {
      unsubscribe()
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
    }
    if (!streaming && coalesceTimerRef.current) {
      clearTimeout(coalesceTimerRef.current)
      coalesceTimerRef.current = undefined
    }
    flushRender()
  }, [bridge, instanceId, sessionScope, source, streaming, flushRender])

  const handleDispatch = useCallback(
    (handlerId: string, args: readonly unknown[]) => {
      if (!bridge || !mountedRef.current) return
      const seq = ++opSeqRef.current
      void bridge.dispatch({ instanceId, handlerId, args }).then(
        (result) => {
          if (!mountedRef.current) return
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
          applyResult(result, seq)
          void runActions(result.actions)
        },
        () => {
          flashFeedback('Could not update')
        },
      )
    },
    [bridge, instanceId, applyResult, flushRender, runActions, flashFeedback],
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
      instanceId={instanceId}
      live={streaming}
      feedback={feedback}
      dataSource={typeof dataSource === 'string' ? dataSource : undefined}
      onDispatch={handleDispatch}
      onFixInChat={canSend ? handleFixInChat : undefined}
    />
  )
}
