/**
 * Host-side Intelligent UI coordinator managing:
 * - Streaming compilation + Last-Known-Good Latch (zero flicker during live streaming)
 * - Lazy dedicated `node:worker_threads` QuickJS-NG sandbox worker lifecycle
 * - LRU 24-instance cap, scope teardown, crash/watchdog recovery, and clean `dispose()` (`leaks=0`)
 * - `VELA_INTELLIGENT_UI=off` test isolation switch
 */

import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'
import { compileIntelligentUi } from '../../shared/intelligent-ui/compiler.ts'
import {
  type IntelligentUiRequest,
  VELA_UI_LIMITS,
  type VelaUiCompileMode,
  type VelaUiDispatchInput,
  type VelaUiEvent,
  type VelaUiRenderInput,
  type VelaUiRenderResult,
  type VelaUiTree,
} from '../../shared/intelligent-ui/types.ts'
import { getMainTranslator } from '../i18n.ts'
import type {
  WorkerRequestMessage,
  WorkerResponseMessage,
} from './sandbox-worker.ts'
import { resolveQuickJsWasmFile } from './wasm-loader.ts'

export const INTELLIGENT_UI_WORKER_FILENAME = 'intelligent-ui-worker.mjs'

export type IntelligentUiPoolOptions = {
  readonly mainDir?: string
  readonly workerPath?: string
  readonly wasmPath?: string
  readonly disabled?: boolean
  readonly maxInstances?: number
  readonly evalTimeoutMs?: number
  readonly memoryBytes?: number
  readonly stackBytes?: number
  readonly requestTimeoutMs?: number
}

export type IntelligentUiPool = {
  render(input: VelaUiRenderInput): Promise<VelaUiRenderResult>
  dispatch(input: VelaUiDispatchInput): Promise<VelaUiRenderResult>
  disposeInstance(instanceId: string): Promise<boolean>
  disposeScope(scope: string): Promise<number>
  subscribe(listener: (event: VelaUiEvent) => void): () => void
  dispose(): Promise<void>
}

type LatchedEntry = {
  scope: string
  tree: VelaUiTree | null
  lastCompiledCode: string | null
}

type PendingRequest = {
  readonly resolve: (msg: WorkerResponseMessage) => void
  readonly reject: (err: Error) => void
  readonly timer: ReturnType<typeof setTimeout>
}

const DISABLED_VALUES = new Set(['off', '0', 'false', 'disabled'])
const MAX_ID_LENGTH = 200
const MAX_HANDLER_ID_LENGTH = 64
const MAX_DISPATCH_ARGS = 16

function assertNonEmptyString(
  value: unknown,
  field: string,
  maxLength: number,
): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(
      `Invalid Intelligent UI ${field}: expected non-empty string`,
    )
  }
  if (value.length > maxLength) {
    throw new Error(
      `Invalid Intelligent UI ${field}: exceeds maximum length of ${maxLength}`,
    )
  }
  return value
}

/** Validates and dispatches an IPC request against an `IntelligentUiPool`. */
export function dispatchIntelligentUiRequest(
  pool: IntelligentUiPool,
  rawRequest: unknown,
): Promise<unknown> {
  if (
    !rawRequest ||
    typeof rawRequest !== 'object' ||
    !('method' in rawRequest)
  ) {
    throw new Error('Invalid Intelligent UI IPC request payload')
  }
  const request = rawRequest as Partial<IntelligentUiRequest>
  switch (request.method) {
    case 'render': {
      const input = request.input as Record<string, unknown> | undefined
      if (!input || typeof input !== 'object') {
        throw new Error('Invalid Intelligent UI render input')
      }
      const instanceId = assertNonEmptyString(
        input.instanceId,
        'instanceId',
        MAX_ID_LENGTH,
      )
      const scope = assertNonEmptyString(input.scope, 'scope', MAX_ID_LENGTH)
      if (typeof input.source !== 'string') {
        throw new Error('Invalid Intelligent UI source: expected string')
      }
      if (input.source.length > VELA_UI_LIMITS.maxSourceBytes) {
        throw new Error('Invalid Intelligent UI source: exceeds byte limit')
      }
      if (typeof input.streaming !== 'boolean') {
        throw new Error(
          'Invalid Intelligent UI streaming flag: expected boolean',
        )
      }
      let mode: VelaUiCompileMode | undefined
      if (input.mode !== undefined) {
        if (input.mode !== 'fenced' && input.mode !== 'mdx') {
          throw new Error(
            'Invalid Intelligent UI compile mode: expected "fenced" or "mdx"',
          )
        }
        mode = input.mode
      }
      let ptySoftWrap: boolean | undefined
      if (input.ptySoftWrap !== undefined) {
        if (typeof input.ptySoftWrap !== 'boolean') {
          throw new Error(
            'Invalid Intelligent UI ptySoftWrap flag: expected boolean',
          )
        }
        ptySoftWrap = input.ptySoftWrap
      }
      return pool.render({
        instanceId,
        scope,
        source: input.source,
        streaming: input.streaming,
        ...(mode !== undefined ? { mode } : {}),
        ...(ptySoftWrap !== undefined ? { ptySoftWrap } : {}),
      })
    }
    case 'dispatch': {
      const input = request.input as Record<string, unknown> | undefined
      if (!input || typeof input !== 'object') {
        throw new Error('Invalid Intelligent UI dispatch input')
      }
      const instanceId = assertNonEmptyString(
        input.instanceId,
        'instanceId',
        MAX_ID_LENGTH,
      )
      const handlerId = assertNonEmptyString(
        input.handlerId,
        'handlerId',
        MAX_HANDLER_ID_LENGTH,
      )
      let args: readonly unknown[] | undefined
      if (input.args !== undefined) {
        if (
          !Array.isArray(input.args) ||
          input.args.length > MAX_DISPATCH_ARGS
        ) {
          throw new Error(
            `Invalid Intelligent UI dispatch args: expected array of at most ${MAX_DISPATCH_ARGS} items`,
          )
        }
        args = input.args
      }
      return pool.dispatch({ instanceId, handlerId, args })
    }
    case 'dispose': {
      const instanceId = assertNonEmptyString(
        request.instanceId,
        'instanceId',
        MAX_ID_LENGTH,
      )
      return pool.disposeInstance(instanceId)
    }
    case 'disposeScope': {
      const scope = assertNonEmptyString(request.scope, 'scope', MAX_ID_LENGTH)
      return pool.disposeScope(scope)
    }
    default:
      throw new Error(
        `Unknown Intelligent UI IPC method: ${String((request as { method?: unknown }).method)}`,
      )
  }
}

/** True when `VELA_INTELLIGENT_UI` explicitly disables the Intelligent UI sandbox. */
export function isIntelligentUiDisabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const raw = env.VELA_INTELLIGENT_UI?.trim().toLowerCase()
  return Boolean(raw && DISABLED_VALUES.has(raw))
}

function unpackAsarPath(dirPath: string): string {
  return dirPath.replace(/app\.asar(?=[\\/]|$)/, 'app.asar.unpacked')
}

/**
 * Resolves the sandbox worker script path, preferring unpacked ASAR build output
 * (`intelligent-ui-worker.mjs`) and falling back to TS source in tests.
 */
export function resolveSandboxWorkerEntry(
  options: { readonly mainDir?: string; readonly workerPath?: string } = {},
): string | URL {
  if (options.workerPath) {
    const unpacked = unpackAsarPath(options.workerPath)
    if (existsSync(unpacked)) return unpacked
    return options.workerPath
  }

  const dirs: string[] = []
  if (options.mainDir) {
    const unpacked = unpackAsarPath(options.mainDir)
    if (unpacked !== options.mainDir) dirs.push(unpacked)
    dirs.push(options.mainDir)
  }

  try {
    const selfDir = dirname(fileURLToPath(import.meta.url))
    const unpacked = unpackAsarPath(selfDir)
    if (unpacked !== selfDir) dirs.push(unpacked)
    dirs.push(selfDir)
  } catch {
    // Ignore non-file URLs.
  }

  for (const dir of dirs) {
    const built = join(dir, INTELLIGENT_UI_WORKER_FILENAME)
    if (existsSync(built)) return built
  }

  return new URL('./sandbox-worker.ts', import.meta.url)
}

/** Creates the Desktop main-process Intelligent UI sandbox pool. */
export function createIntelligentUiPool(
  options: IntelligentUiPoolOptions = {},
): IntelligentUiPool {
  const disabled = options.disabled ?? isIntelligentUiDisabled()
  const maxInstances = options.maxInstances ?? VELA_UI_LIMITS.maxInstances
  const evalTimeoutMs = options.evalTimeoutMs ?? VELA_UI_LIMITS.evalTimeoutMs
  const memoryBytes = options.memoryBytes ?? VELA_UI_LIMITS.memoryBytes
  const stackBytes = options.stackBytes ?? VELA_UI_LIMITS.stackBytes
  const requestTimeoutMs = options.requestTimeoutMs ?? 1500

  let worker: Worker | null = null
  let disposed = false
  let requestSeq = 1
  const pending = new Map<number, PendingRequest>()
  const latched = new Map<string, LatchedEntry>()
  const listeners = new Set<(event: VelaUiEvent) => void>()

  function emit(event: VelaUiEvent): void {
    for (const listener of listeners) {
      try {
        listener(event)
      } catch {
        // Isolate subscriber errors from pool state.
      }
    }
  }

  function rejectAllPending(reason: string): void {
    for (const [id, req] of pending) {
      clearTimeout(req.timer)
      pending.delete(id)
      req.reject(new Error(reason))
    }
  }

  function resetWorkerState(reason: string): void {
    const prev = worker
    worker = null
    latched.clear()
    rejectAllPending(reason)
    if (prev) {
      prev.removeAllListeners()
      void prev.terminate().catch(() => {})
    }
  }

  function ensureWorker(): Worker {
    if (disposed) {
      throw new Error('Intelligent UI pool has been disposed.')
    }
    if (worker) return worker

    const workerEntry = resolveSandboxWorkerEntry({
      mainDir: options.mainDir,
      workerPath: options.workerPath,
    })
    const wasmPath = resolveQuickJsWasmFile({
      mainDir: options.mainDir,
      wasmPath: options.wasmPath,
    })

    const created = new Worker(workerEntry, {
      execArgv: [],
      workerData: {
        wasmPath,
        mainDir: options.mainDir,
        maxInstances,
        evalTimeoutMs,
        memoryBytes,
        stackBytes,
      },
    })
    created.unref()

    created.on('message', (msg: WorkerResponseMessage) => {
      if (msg.type === 'event') {
        if (msg.event.type === 'update') {
          if (msg.event.result.status === 'ready' && msg.event.result.tree) {
            const entry = latched.get(msg.event.result.instanceId)
            if (entry) entry.tree = msg.event.result.tree
          } else if (
            msg.event.result.error?.code === 'timeout' ||
            msg.event.result.error?.code === 'memory_limit'
          ) {
            latched.delete(msg.event.result.instanceId)
          }
        } else if (msg.event.type === 'disposed') {
          latched.delete(msg.event.instanceId)
        }
        emit(msg.event)
        return
      }
      const req = pending.get(msg.id)
      if (!req) return
      clearTimeout(req.timer)
      pending.delete(msg.id)
      req.resolve(msg)
    })

    created.on('error', (err) => {
      if (worker === created) {
        const message = err instanceof Error ? err.message : String(err)
        resetWorkerState(`Intelligent UI worker error: ${message}`)
      }
    })

    created.on('exit', (code) => {
      if (worker === created) {
        worker = null
        latched.clear()
        rejectAllPending(`Intelligent UI worker exited (code ${code})`)
      }
    })

    worker = created
    return created
  }

  type WorkerPayload =
    | Omit<Extract<WorkerRequestMessage, { type: 'render' }>, 'id'>
    | Omit<Extract<WorkerRequestMessage, { type: 'dispatch' }>, 'id'>
    | Omit<Extract<WorkerRequestMessage, { type: 'dispose' }>, 'id'>
    | Omit<Extract<WorkerRequestMessage, { type: 'disposeScope' }>, 'id'>
    | Omit<Extract<WorkerRequestMessage, { type: 'shutdown' }>, 'id'>

  function postWorkerMessage(
    activeWorker: Worker,
    payload: WorkerPayload,
    timeoutMs: number,
  ): Promise<WorkerResponseMessage> {
    const id = requestSeq++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id)
        resetWorkerState(
          `Intelligent UI worker timed out after ${timeoutMs} ms`,
        )
        reject(
          new Error(`Intelligent UI worker timed out after ${timeoutMs} ms`),
        )
      }, timeoutMs)
      timer.unref()
      pending.set(id, { resolve, reject, timer })
      activeWorker.postMessage({ ...payload, id } as WorkerRequestMessage)
    })
  }

  function sendToWorker(
    payload: WorkerPayload,
    timeoutMs = requestTimeoutMs,
  ): Promise<WorkerResponseMessage> {
    return postWorkerMessage(ensureWorker(), payload, timeoutMs)
  }

  function touchLatch(instanceId: string, entry: LatchedEntry): void {
    latched.delete(instanceId)
    latched.set(instanceId, entry)
    while (latched.size > maxInstances) {
      const oldestKey = latched.keys().next().value
      if (oldestKey === undefined) break
      latched.delete(oldestKey)
    }
  }

  function latchedOrPending(
    instanceId: string,
    existing: LatchedEntry | undefined,
    autoClosedCount: number,
    compileMs: number,
  ): VelaUiRenderResult {
    if (existing?.tree) {
      return {
        instanceId,
        status: 'ready',
        tree: existing.tree,
        stale: true,
        autoClosedCount,
        compileMs,
      }
    }
    return {
      instanceId,
      status: 'pending',
      tree: null,
      autoClosedCount,
      compileMs,
    }
  }

  const disabledResult = (instanceId: string): VelaUiRenderResult => ({
    instanceId,
    status: 'disabled',
    tree: null,
    error: {
      code: 'disabled',
      message: getMainTranslator()('main.iui.disabled'),
    },
  })

  return {
    async render(input: VelaUiRenderInput): Promise<VelaUiRenderResult> {
      if (disabled) return disabledResult(input.instanceId)
      if (disposed) {
        return {
          instanceId: input.instanceId,
          status: 'error',
          tree: null,
          error: {
            code: 'worker_crashed',
            message: getMainTranslator()('main.iui.disposed'),
          },
        }
      }

      const existing = latched.get(input.instanceId)
      const compiled = compileIntelligentUi(input.source, {
        streaming: input.streaming,
        mode: input.mode,
        ptySoftWrap: input.ptySoftWrap,
      })

      if (compiled.status === 'pending') {
        return latchedOrPending(
          input.instanceId,
          existing,
          compiled.autoClosedCount,
          compiled.compileMs,
        )
      }

      if (compiled.status === 'error') {
        if (compiled.error.code === 'security_error') {
          return {
            instanceId: input.instanceId,
            status: 'error',
            tree: null,
            error: compiled.error,
            autoClosedCount: compiled.autoClosedCount,
            compileMs: compiled.compileMs,
          }
        }
        if (input.streaming) {
          return latchedOrPending(
            input.instanceId,
            existing,
            compiled.autoClosedCount,
            compiled.compileMs,
          )
        }
        return {
          instanceId: input.instanceId,
          status: 'error',
          tree: null,
          error: compiled.error,
          autoClosedCount: compiled.autoClosedCount,
          compileMs: compiled.compileMs,
        }
      }

      // Skip redundant worker roundtrip when compiled JS is identical to the active frame.
      // Do not reorder `latched` here so pool LRU order stays aligned with worker LRU order.
      if (existing?.tree && existing.lastCompiledCode === compiled.code) {
        return {
          instanceId: input.instanceId,
          status: 'ready',
          tree: existing.tree,
          stale: false,
          autoClosedCount: compiled.autoClosedCount,
          compileMs: compiled.compileMs,
          evalMs: 0,
        }
      }

      let response: WorkerResponseMessage
      try {
        response = await sendToWorker({
          type: 'render',
          instanceId: input.instanceId,
          scope: input.scope,
          code: compiled.code,
        })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        return {
          instanceId: input.instanceId,
          status: 'error',
          tree: null,
          error: { code: 'worker_crashed', message },
          autoClosedCount: compiled.autoClosedCount,
          compileMs: compiled.compileMs,
        }
      }

      if (response.type !== 'result') {
        return {
          instanceId: input.instanceId,
          status: 'error',
          tree: null,
          error: {
            code: 'worker_crashed',
            message: getMainTranslator()('main.iui.unexpectedResponse'),
          },
          autoClosedCount: compiled.autoClosedCount,
          compileMs: compiled.compileMs,
        }
      }

      const workerResult = response.result
      if (workerResult.status === 'ready' && workerResult.tree) {
        touchLatch(input.instanceId, {
          scope: input.scope,
          tree: workerResult.tree,
          lastCompiledCode: compiled.code,
        })
        return {
          ...workerResult,
          stale: false,
          autoClosedCount: compiled.autoClosedCount,
          compileMs: compiled.compileMs,
        }
      }

      // During live streaming, latch the last valid tree across transient runtime errors
      // (e.g. a variable declared further down the block), but never mask security/quota faults.
      if (
        input.streaming &&
        workerResult.error?.code === 'runtime_error' &&
        existing?.tree
      ) {
        return {
          instanceId: input.instanceId,
          status: 'ready',
          tree: existing.tree,
          stale: true,
          autoClosedCount: compiled.autoClosedCount,
          compileMs: compiled.compileMs,
          evalMs: workerResult.evalMs,
        }
      }

      if (
        workerResult.error?.code === 'timeout' ||
        workerResult.error?.code === 'memory_limit'
      ) {
        latched.delete(input.instanceId)
      }

      return {
        ...workerResult,
        autoClosedCount: compiled.autoClosedCount,
        compileMs: compiled.compileMs,
      }
    },

    async dispatch(input: VelaUiDispatchInput): Promise<VelaUiRenderResult> {
      if (disabled) return disabledResult(input.instanceId)
      if (!worker || !latched.has(input.instanceId)) {
        return {
          instanceId: input.instanceId,
          status: 'error',
          tree: null,
          error: {
            code: 'instance_not_found',
            message: `Intelligent UI instance "${input.instanceId}" is not active.`,
          },
        }
      }

      let response: WorkerResponseMessage
      try {
        response = await sendToWorker({
          type: 'dispatch',
          instanceId: input.instanceId,
          handlerId: input.handlerId,
          args: input.args ?? [],
        })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        return {
          instanceId: input.instanceId,
          status: 'error',
          tree: null,
          error: { code: 'worker_crashed', message },
        }
      }

      if (response.type !== 'result') {
        return {
          instanceId: input.instanceId,
          status: 'error',
          tree: null,
          error: {
            code: 'worker_crashed',
            message: getMainTranslator()('main.iui.unexpectedResponse'),
          },
        }
      }

      const workerResult = response.result
      if (workerResult.status === 'ready' && workerResult.tree) {
        const existing = latched.get(input.instanceId)
        if (existing) {
          existing.tree = workerResult.tree
          touchLatch(input.instanceId, existing)
        }
      } else if (
        workerResult.error?.code === 'timeout' ||
        workerResult.error?.code === 'memory_limit'
      ) {
        latched.delete(input.instanceId)
      }
      return workerResult
    },

    async disposeInstance(instanceId: string): Promise<boolean> {
      const hadLatch = latched.delete(instanceId)
      if (!worker || disposed) return hadLatch
      try {
        const res = await sendToWorker({ type: 'dispose', instanceId })
        return res.type === 'bool' ? res.value || hadLatch : hadLatch
      } catch {
        return hadLatch
      }
    },

    async disposeScope(scope: string): Promise<number> {
      let removedLocal = 0
      for (const [id, entry] of Array.from(latched.entries())) {
        if (entry.scope === scope) {
          latched.delete(id)
          removedLocal++
        }
      }
      if (!worker || disposed) return removedLocal
      try {
        const res = await sendToWorker({ type: 'disposeScope', scope })
        return res.type === 'count'
          ? Math.max(res.value, removedLocal)
          : removedLocal
      } catch {
        return removedLocal
      }
    },

    subscribe(listener: (event: VelaUiEvent) => void): () => void {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },

    async dispose(): Promise<void> {
      if (disposed) return
      disposed = true
      listeners.clear()
      latched.clear()

      const activeWorker = worker
      if (!activeWorker) {
        rejectAllPending('Intelligent UI pool disposed')
        return
      }

      // Send graceful shutdown directly to the active worker after marking `disposed`
      // so external callers cannot spawn new work while host.disposeAll() completes.
      try {
        await postWorkerMessage(activeWorker, { type: 'shutdown' }, 300)
      } catch {
        // Fallback to hard terminate below.
      }
      worker = null
      rejectAllPending('Intelligent UI pool disposed')
      activeWorker.removeAllListeners()
      await activeWorker.terminate()
    },
  }
}
