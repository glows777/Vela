/**
 * Dedicated Worker-thread QuickJS-NG VM host for Vela Intelligent UI.
 *
 * Each `instanceId` owns an isolated `QuickJSRuntime` + `QuickJSContext` enforcing:
 * - 16 MiB memory cap (both native `setMemoryLimit` and live `memory_used_size` checks)
 * - 512 KiB stack cap (`setMaxStackSize`)
 * - 30 ms CPU deadline interrupt handler (`setInterruptHandler`)
 * - Max 4 active controlled timers with minimum 100 ms delay
 * - LRU cap of 24 live instances and full handle/timer teardown on dispose
 *
 * The runtime bridge handle is held exclusively by the host outside `globalThis`,
 * so untrusted guest code cannot forge `inUserEvent` or bypass timer quotas.
 */

import { isMainThread, parentPort, workerData } from 'node:worker_threads'
import type {
  QuickJSContext,
  QuickJSHandle,
  QuickJSRuntime,
  QuickJSWASMModule,
} from 'quickjs-emscripten-core'
import { VELA_UI_RUNTIME_SOURCE } from '../../shared/intelligent-ui/runtime-source.ts'
import {
  VELA_UI_LIMITS,
  type VelaUiAction,
  type VelaUiError,
  type VelaUiEvent,
  type VelaUiRenderResult,
  type VelaUiTree,
} from '../../shared/intelligent-ui/types.ts'
import { createQuickJsModule } from './wasm-loader.ts'

export type WorkerRequestMessage =
  | {
      readonly id: number
      readonly type: 'render'
      readonly instanceId: string
      readonly scope: string
      readonly code: string
    }
  | {
      readonly id: number
      readonly type: 'dispatch'
      readonly instanceId: string
      readonly handlerId: string
      readonly args: readonly unknown[]
    }
  | {
      readonly id: number
      readonly type: 'dispose'
      readonly instanceId: string
    }
  | {
      readonly id: number
      readonly type: 'disposeScope'
      readonly scope: string
    }
  | { readonly id: number; readonly type: 'shutdown' }

export type WorkerResponseMessage =
  | {
      readonly id: number
      readonly type: 'result'
      readonly result: VelaUiRenderResult
    }
  | { readonly id: number; readonly type: 'bool'; readonly value: boolean }
  | { readonly id: number; readonly type: 'count'; readonly value: number }
  | { readonly id: number; readonly type: 'ack' }
  | { readonly type: 'event'; readonly event: VelaUiEvent }

export type SandboxHostOptions = {
  readonly wasmPath?: string
  readonly mainDir?: string
  readonly maxInstances?: number
  readonly evalTimeoutMs?: number
  readonly memoryBytes?: number
  readonly stackBytes?: number
  readonly onEvent?: (event: VelaUiEvent) => void
}

type SandboxInstance = {
  readonly instanceId: string
  readonly scope: string
  readonly runtime: QuickJSRuntime
  readonly context: QuickJSContext
  readonly bridge: QuickJSHandle
  readonly timers: Map<
    number,
    { handle: ReturnType<typeof setTimeout>; repeat: boolean }
  >
  disposed: boolean
}

export type SandboxHost = {
  render(
    instanceId: string,
    scope: string,
    compiledCode: string,
  ): Promise<VelaUiRenderResult>
  dispatch(
    instanceId: string,
    handlerId: string,
    args?: readonly unknown[],
  ): Promise<VelaUiRenderResult>
  disposeInstance(instanceId: string): boolean
  disposeScope(scope: string): number
  size(): number
  disposeAll(): void
}

type VmEvalOutcome =
  | { readonly ok: true; readonly json: string; readonly evalMs: number }
  | {
      readonly ok: false
      readonly error: VelaUiError
      readonly evalMs: number
      readonly discard: boolean
    }

function extractErrorMessage(dumped: unknown): string {
  if (typeof dumped === 'string') return dumped
  if (dumped && typeof dumped === 'object') {
    const obj = dumped as { name?: unknown; message?: unknown }
    const name = typeof obj.name === 'string' ? obj.name : ''
    const message = typeof obj.message === 'string' ? obj.message : ''
    if (name && message && !message.startsWith(`${name}:`)) {
      return `${name}: ${message}`
    }
    if (message) return message
    if (name) return name
  }
  return String(dumped ?? 'Unknown sandbox error')
}

function classifyVmError(
  dumped: unknown,
  interrupted: boolean,
  memoryExceeded: boolean,
  evalTimeoutMs: number,
  memoryBytes: number,
): VelaUiError {
  if (memoryExceeded) {
    const mib = Math.round(memoryBytes / (1024 * 1024))
    return {
      code: 'memory_limit',
      message: `Interactive view exceeded the ${mib} MiB memory limit.`,
    }
  }
  const raw = extractErrorMessage(dumped)
  if (interrupted || /\binterrupted\b/i.test(raw)) {
    return {
      code: 'timeout',
      message: `Interactive view exceeded the ${evalTimeoutMs} ms execution budget.`,
    }
  }
  if (/out of memory/i.test(raw)) {
    const mib = Math.round(memoryBytes / (1024 * 1024))
    return {
      code: 'memory_limit',
      message: `Interactive view exceeded the ${mib} MiB memory limit.`,
    }
  }
  const nodeLimitIdx = raw.indexOf('__VELA_NODE_LIMIT__:')
  if (nodeLimitIdx >= 0) {
    return {
      code: 'node_limit',
      message: raw.slice(nodeLimitIdx + '__VELA_NODE_LIMIT__:'.length).trim(),
    }
  }
  const depthLimitIdx = raw.indexOf('__VELA_DEPTH_LIMIT__:')
  if (depthLimitIdx >= 0) {
    return {
      code: 'depth_limit',
      message: raw.slice(depthLimitIdx + '__VELA_DEPTH_LIMIT__:'.length).trim(),
    }
  }
  const secIdx = raw.indexOf('SecurityError:')
  if (secIdx >= 0) {
    return { code: 'security_error', message: raw.slice(secIdx).trim() }
  }
  return { code: 'runtime_error', message: raw }
}

function shouldDiscardInstance(code: VelaUiError['code']): boolean {
  return code === 'timeout' || code === 'memory_limit'
}

/** Creates an isolated QuickJS-NG sandbox host managing up to `maxInstances` VMs. */
export function createSandboxHost(
  options: SandboxHostOptions = {},
): SandboxHost {
  const maxInstances = options.maxInstances ?? VELA_UI_LIMITS.maxInstances
  const evalTimeoutMs = options.evalTimeoutMs ?? VELA_UI_LIMITS.evalTimeoutMs
  const memoryBytes = options.memoryBytes ?? VELA_UI_LIMITS.memoryBytes
  const stackBytes = options.stackBytes ?? VELA_UI_LIMITS.stackBytes

  let modulePromise: Promise<QuickJSWASMModule> | null = null
  const instances = new Map<string, SandboxInstance>()

  function getModule(): Promise<QuickJSWASMModule> {
    if (!modulePromise) {
      modulePromise = createQuickJsModule({
        wasmPath: options.wasmPath,
        mainDir: options.mainDir,
      })
    }
    return modulePromise
  }

  function clearHostTimers(inst: SandboxInstance): void {
    for (const timer of inst.timers.values()) {
      if (timer.repeat) clearInterval(timer.handle)
      else clearTimeout(timer.handle)
    }
    inst.timers.clear()
  }

  function getMemoryUsedBytes(
    runtime: QuickJSRuntime,
    context: QuickJSContext,
  ): number {
    const usage = runtime.computeMemoryUsage()
    const usedProp = context.getProp(usage, 'memory_used_size')
    try {
      return context.getNumber(usedProp)
    } finally {
      usedProp.dispose()
      usage.dispose()
    }
  }

  function runWithBudget<T>(
    runtime: QuickJSRuntime,
    context: QuickJSContext,
    timeoutMs: number,
    fn: () => T,
  ): {
    value: T
    interrupted: boolean
    memoryExceeded: boolean
    evalMs: number
  } {
    const started = performance.now()
    const deadline = started + timeoutMs
    let interrupted = false
    let memoryExceeded = false
    runtime.setInterruptHandler(() => {
      if (performance.now() >= deadline) {
        interrupted = true
        return true
      }
      if (getMemoryUsedBytes(runtime, context) > memoryBytes) {
        memoryExceeded = true
        return true
      }
      return false
    })
    try {
      const value = fn()
      if (
        !memoryExceeded &&
        getMemoryUsedBytes(runtime, context) > memoryBytes
      ) {
        memoryExceeded = true
      }
      return {
        value,
        interrupted,
        memoryExceeded,
        evalMs: Math.round((performance.now() - started) * 100) / 100,
      }
    } finally {
      runtime.removeInterruptHandler()
    }
  }

  function callBridgeJson(
    inst: SandboxInstance,
    method: 'setRenderFn' | 'dispatch' | 'runTimer',
    args: QuickJSHandle[],
  ): VmEvalOutcome {
    const fn = inst.context.getProp(inst.bridge, method)
    try {
      const phase = runWithBudget(
        inst.runtime,
        inst.context,
        evalTimeoutMs,
        () => inst.context.callFunction(fn, inst.bridge, ...args),
      )
      if (phase.value.error || phase.memoryExceeded) {
        const dumped = phase.value.error
          ? inst.context.dump(phase.value.error)
          : null
        if (phase.value.error) phase.value.error.dispose()
        else phase.value.value.dispose()
        const error = classifyVmError(
          dumped,
          phase.interrupted,
          phase.memoryExceeded,
          evalTimeoutMs,
          memoryBytes,
        )
        return {
          ok: false,
          error,
          evalMs: phase.evalMs,
          discard: shouldDiscardInstance(error.code),
        }
      }
      const json = inst.context.getString(phase.value.value)
      phase.value.value.dispose()
      return { ok: true, json, evalMs: phase.evalMs }
    } finally {
      fn.dispose()
    }
  }

  function destroyInstance(
    inst: SandboxInstance,
    runGuestCleanup: boolean,
  ): void {
    if (inst.disposed) return
    inst.disposed = true
    instances.delete(inst.instanceId)
    clearHostTimers(inst)

    if (runGuestCleanup) {
      try {
        const disposeFn = inst.context.getProp(inst.bridge, 'dispose')
        try {
          runWithBudget(
            inst.runtime,
            inst.context,
            Math.min(15, evalTimeoutMs),
            () => {
              const res = inst.context.callFunction(disposeFn, inst.bridge)
              if (res.error) res.error.dispose()
              else res.value.dispose()
            },
          )
        } finally {
          disposeFn.dispose()
        }
      } catch {
        // Ignore cleanup faults during forced teardown.
      }
    }

    try {
      inst.bridge.dispose()
    } catch {
      // Handle may already be invalid after severe VM fault.
    }
    try {
      inst.context.dispose()
    } finally {
      inst.runtime.dispose()
    }
  }

  function evictLruIfNeeded(): void {
    while (instances.size >= maxInstances) {
      const oldestKey = instances.keys().next().value
      if (oldestKey === undefined) break
      const oldest = instances.get(oldestKey)
      if (oldest) {
        destroyInstance(oldest, true)
        options.onEvent?.({ type: 'disposed', instanceId: oldestKey })
      } else {
        instances.delete(oldestKey)
      }
    }
  }

  function touchLru(inst: SandboxInstance): void {
    instances.delete(inst.instanceId)
    instances.set(inst.instanceId, inst)
  }

  function runTimerCallback(inst: SandboxInstance, timerId: number): void {
    if (inst.disposed) return
    const timerMeta = inst.timers.get(timerId)
    if (!timerMeta) return
    if (!timerMeta.repeat) inst.timers.delete(timerId)

    const idHandle = inst.context.newNumber(timerId)
    let outcome: VmEvalOutcome
    try {
      outcome = callBridgeJson(inst, 'runTimer', [idHandle])
    } finally {
      idHandle.dispose()
    }

    if (!outcome.ok) {
      if (outcome.discard) destroyInstance(inst, false)
      options.onEvent?.({
        type: 'update',
        result: {
          instanceId: inst.instanceId,
          status: 'error',
          tree: null,
          error: outcome.error,
          evalMs: outcome.evalMs,
        },
      })
      return
    }
    const parsed = JSON.parse(outcome.json) as {
      changed: boolean
      tree: VelaUiTree | null
    }
    if (parsed.changed && parsed.tree) {
      options.onEvent?.({
        type: 'update',
        result: {
          instanceId: inst.instanceId,
          status: 'ready',
          tree: parsed.tree,
          evalMs: outcome.evalMs,
        },
      })
    }
  }

  async function ensureInstance(
    instanceId: string,
    scope: string,
  ): Promise<SandboxInstance> {
    const existing = instances.get(instanceId)
    if (existing && !existing.disposed) {
      touchLru(existing)
      return existing
    }

    evictLruIfNeeded()
    const qjs = await getModule()
    const runtime = qjs.newRuntime()
    runtime.setMemoryLimit(memoryBytes)
    runtime.setMaxStackSize(stackBytes)
    const context = runtime.newContext()

    const timers = new Map<
      number,
      { handle: ReturnType<typeof setTimeout>; repeat: boolean }
    >()
    let instRef: SandboxInstance | null = null

    const scheduleFn = context.newFunction(
      '__hostScheduleTimer',
      (idHandle, delayHandle, repeatHandle) => {
        if (!instRef || instRef.disposed) return context.undefined
        const timerId = Math.floor(context.getNumber(idHandle))
        const rawDelay = Math.floor(context.getNumber(delayHandle))
        const delay = Math.max(VELA_UI_LIMITS.minTimerDelayMs, rawDelay)
        const repeat = context.dump(repeatHandle) === true
        if (instRef.timers.size >= VELA_UI_LIMITS.maxTimers) {
          throw new Error(
            `RangeError: Maximum of ${VELA_UI_LIMITS.maxTimers} active timers exceeded`,
          )
        }
        const hostHandle = repeat
          ? setInterval(() => {
              if (instRef) runTimerCallback(instRef, timerId)
            }, delay)
          : setTimeout(() => {
              if (instRef) runTimerCallback(instRef, timerId)
            }, delay)
        hostHandle.unref()
        instRef.timers.set(timerId, { handle: hostHandle, repeat })
        return context.undefined
      },
    )

    const clearFn = context.newFunction('__hostClearTimer', (idHandle) => {
      if (!instRef) return context.undefined
      const timerId = Math.floor(context.getNumber(idHandle))
      const existingTimer = instRef.timers.get(timerId)
      if (existingTimer) {
        if (existingTimer.repeat) clearInterval(existingTimer.handle)
        else clearTimeout(existingTimer.handle)
        instRef.timers.delete(timerId)
      }
      return context.undefined
    })

    let factoryHandle: QuickJSHandle | null = null
    let bridgeHandle: QuickJSHandle | null = null
    try {
      const factoryRes = context.evalCode(
        VELA_UI_RUNTIME_SOURCE,
        'vela-ui-runtime.js',
      )
      if (factoryRes.error) {
        const msg = extractErrorMessage(context.dump(factoryRes.error))
        factoryRes.error.dispose()
        throw new Error(`Failed to initialize Intelligent UI runtime: ${msg}`)
      }
      factoryHandle = factoryRes.value

      const initRes = context.callFunction(
        factoryHandle,
        context.undefined,
        scheduleFn,
        clearFn,
      )
      if (initRes.error) {
        const msg = extractErrorMessage(context.dump(initRes.error))
        initRes.error.dispose()
        throw new Error(`Failed to bootstrap Intelligent UI runtime: ${msg}`)
      }
      bridgeHandle = initRes.value
    } catch (err) {
      factoryHandle?.dispose()
      bridgeHandle?.dispose()
      scheduleFn.dispose()
      clearFn.dispose()
      context.dispose()
      runtime.dispose()
      throw err
    } finally {
      factoryHandle?.dispose()
      scheduleFn.dispose()
      clearFn.dispose()
    }

    const inst: SandboxInstance = {
      instanceId,
      scope,
      runtime,
      context,
      bridge: bridgeHandle,
      timers,
      disposed: false,
    }
    instRef = inst
    instances.set(instanceId, inst)
    return inst
  }

  return {
    async render(
      instanceId: string,
      scope: string,
      compiledCode: string,
    ): Promise<VelaUiRenderResult> {
      const inst = await ensureInstance(instanceId, scope)
      const wrappedFactory = `(function(){\n"use strict";\n${compiledCode}\n})()`

      const evalPhase = runWithBudget(
        inst.runtime,
        inst.context,
        evalTimeoutMs,
        () => inst.context.evalCode(wrappedFactory, 'vela-ui-component.js'),
      )
      if (evalPhase.value.error || evalPhase.memoryExceeded) {
        const dumped = evalPhase.value.error
          ? inst.context.dump(evalPhase.value.error)
          : null
        if (evalPhase.value.error) evalPhase.value.error.dispose()
        else evalPhase.value.value.dispose()
        const error = classifyVmError(
          dumped,
          evalPhase.interrupted,
          evalPhase.memoryExceeded,
          evalTimeoutMs,
          memoryBytes,
        )
        if (shouldDiscardInstance(error.code)) destroyInstance(inst, false)
        return {
          instanceId,
          status: 'error',
          tree: null,
          error,
          evalMs: evalPhase.evalMs,
        }
      }

      const fnHandle = evalPhase.value.value
      let outcome: VmEvalOutcome
      try {
        outcome = callBridgeJson(inst, 'setRenderFn', [fnHandle])
      } finally {
        fnHandle.dispose()
      }
      const totalEvalMs =
        Math.round((evalPhase.evalMs + outcome.evalMs) * 100) / 100
      if (!outcome.ok) {
        if (outcome.discard) destroyInstance(inst, false)
        return {
          instanceId,
          status: 'error',
          tree: null,
          error: outcome.error,
          evalMs: totalEvalMs,
        }
      }
      const parsed = JSON.parse(outcome.json) as { tree: VelaUiTree }
      return {
        instanceId,
        status: 'ready',
        tree: parsed.tree,
        evalMs: totalEvalMs,
      }
    },

    async dispatch(
      instanceId: string,
      handlerId: string,
      args: readonly unknown[] = [],
    ): Promise<VelaUiRenderResult> {
      const inst = instances.get(instanceId)
      if (!inst || inst.disposed) {
        return {
          instanceId,
          status: 'error',
          tree: null,
          error: {
            code: 'instance_not_found',
            message: `Intelligent UI instance "${instanceId}" is not active.`,
          },
        }
      }
      touchLru(inst)

      const idHandle = inst.context.newString(handlerId)
      const argsHandle = inst.context.newString(JSON.stringify(args))
      let outcome: VmEvalOutcome
      try {
        outcome = callBridgeJson(inst, 'dispatch', [idHandle, argsHandle])
      } finally {
        argsHandle.dispose()
        idHandle.dispose()
      }

      if (!outcome.ok) {
        if (outcome.discard) destroyInstance(inst, false)
        return {
          instanceId,
          status: 'error',
          tree: null,
          error: outcome.error,
          evalMs: outcome.evalMs,
        }
      }
      const parsed = JSON.parse(outcome.json) as {
        tree: VelaUiTree
        actions: VelaUiAction[]
      }
      return {
        instanceId,
        status: 'ready',
        tree: parsed.tree,
        ...(parsed.actions.length > 0 ? { actions: parsed.actions } : {}),
        evalMs: outcome.evalMs,
      }
    },

    disposeInstance(instanceId: string): boolean {
      const inst = instances.get(instanceId)
      if (!inst) return false
      destroyInstance(inst, true)
      return true
    },

    disposeScope(scope: string): number {
      let removed = 0
      for (const inst of Array.from(instances.values())) {
        if (inst.scope === scope) {
          destroyInstance(inst, true)
          removed++
        }
      }
      return removed
    },

    size(): number {
      return instances.size
    },

    disposeAll(): void {
      for (const inst of Array.from(instances.values())) {
        destroyInstance(inst, true)
      }
    },
  }
}

// Worker thread message loop when spawned by `IntelligentUiPool`.
if (!isMainThread && parentPort) {
  const port = parentPort
  const data = (workerData ?? {}) as SandboxHostOptions
  const host = createSandboxHost({
    ...data,
    onEvent(event) {
      port.postMessage({ type: 'event', event } satisfies WorkerResponseMessage)
    },
  })

  let queue: Promise<void> = Promise.resolve()

  const handleMessage = async (msg: WorkerRequestMessage): Promise<void> => {
    try {
      if (msg.type === 'render') {
        const result = await host.render(msg.instanceId, msg.scope, msg.code)
        port.postMessage({
          id: msg.id,
          type: 'result',
          result,
        } satisfies WorkerResponseMessage)
      } else if (msg.type === 'dispatch') {
        const result = await host.dispatch(
          msg.instanceId,
          msg.handlerId,
          msg.args,
        )
        port.postMessage({
          id: msg.id,
          type: 'result',
          result,
        } satisfies WorkerResponseMessage)
      } else if (msg.type === 'dispose') {
        port.postMessage({
          id: msg.id,
          type: 'bool',
          value: host.disposeInstance(msg.instanceId),
        } satisfies WorkerResponseMessage)
      } else if (msg.type === 'disposeScope') {
        port.postMessage({
          id: msg.id,
          type: 'count',
          value: host.disposeScope(msg.scope),
        } satisfies WorkerResponseMessage)
      } else if (msg.type === 'shutdown') {
        host.disposeAll()
        port.postMessage({
          id: msg.id,
          type: 'ack',
        } satisfies WorkerResponseMessage)
        port.close()
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (msg.type === 'render' || msg.type === 'dispatch') {
        port.postMessage({
          id: msg.id,
          type: 'result',
          result: {
            instanceId: msg.instanceId,
            status: 'error',
            tree: null,
            error: { code: 'runtime_error', message },
          },
        } satisfies WorkerResponseMessage)
      } else if (msg.type === 'dispose') {
        port.postMessage({
          id: msg.id,
          type: 'bool',
          value: false,
        } satisfies WorkerResponseMessage)
      } else if (msg.type === 'disposeScope') {
        port.postMessage({
          id: msg.id,
          type: 'count',
          value: 0,
        } satisfies WorkerResponseMessage)
      } else {
        port.postMessage({
          id: msg.id,
          type: 'ack',
        } satisfies WorkerResponseMessage)
      }
    }
  }

  port.on('message', (msg: WorkerRequestMessage) => {
    queue = queue.then(() => handleMessage(msg))
  })
}
