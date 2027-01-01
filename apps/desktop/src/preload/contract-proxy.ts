/**
 * Generic declarative contract method proxy and IPC event subscriber for
 * Electron preload bridges. Builds plain `contextBridge`-safe method tables
 * (no JS `Proxy`, no runtime `zod` imports, and zero direct `electron`
 * dependency for direct unit testing).
 */

import type { ContractMethodSpec } from '../shared/protocol/preload-specs.ts'

export type { ContractMethodSpec }

/** Forwards a single plain-object parameter argument directly onto the IPC request payload. */
export const forwardParamsObject = (
  params?: unknown,
): Record<string, unknown> =>
  params && typeof params === 'object' && !Array.isArray(params)
    ? (params as Record<string, unknown>)
    : {}

type IpcEventSource = {
  on(
    channel: string,
    listener: (_event: unknown, ...args: unknown[]) => void,
  ): unknown
  off(
    channel: string,
    listener: (_event: unknown, ...args: unknown[]) => void,
  ): unknown
}

export function createIpcEventSubscriber<TPayload>(
  ipc: IpcEventSource,
  channel: string,
): (listener: (payload: TPayload) => void) => () => void {
  return (listener) => {
    const wrapped = (_event: unknown, payload: unknown) => {
      listener(payload as TPayload)
    }
    ipc.on(channel, wrapped)
    return () => {
      ipc.off(channel, wrapped)
    }
  }
}

export function createContractMethodProxy<
  TProxy extends object,
  TRequest extends { method: string } = { method: string },
>(
  invoke: <TResult = unknown>(request: TRequest) => Promise<TResult>,
  methods: Readonly<
    Record<keyof TProxy & TRequest['method'], ContractMethodSpec>
  >,
): TProxy {
  const proxy: Record<string, (...args: unknown[]) => Promise<unknown>> = {}
  for (const [method, spec] of Object.entries(methods) as [
    string,
    ContractMethodSpec,
  ][]) {
    if (typeof spec === 'function') {
      proxy[method] = (...args: unknown[]) =>
        invoke({ method, ...spec(...args) } as TRequest)
    } else if (!Array.isArray(spec) && 'forwardObject' in spec) {
      proxy[method] = (...args: unknown[]) =>
        invoke({ method, ...forwardParamsObject(args[0]) } as TRequest)
    } else if (Array.isArray(spec)) {
      proxy[method] = (...args: unknown[]) => {
        const payload: Record<string, unknown> = { method }
        for (let i = 0; i < spec.length; i++) {
          const value = args[i]
          if (value !== undefined) payload[spec[i]!] = value
        }
        return invoke(payload as TRequest)
      }
    } else {
      const { args: argNames, pickFromLast } = spec as {
        readonly args: readonly string[]
        readonly pickFromLast?: readonly string[]
      }
      proxy[method] = (...args: unknown[]) => {
        const payload: Record<string, unknown> = { method }
        for (let i = 0; i < argNames.length; i++) {
          const value = args[i]
          if (value !== undefined) payload[argNames[i]!] = value
        }
        const optionArg = args[argNames.length]
        if (
          pickFromLast &&
          optionArg !== null &&
          typeof optionArg === 'object' &&
          !Array.isArray(optionArg)
        ) {
          const record = optionArg as Record<string, unknown>
          for (const key of pickFromLast) {
            const value = record[key]
            if (value !== undefined) payload[key] = value
          }
        }
        return invoke(payload as TRequest)
      }
    }
  }
  return proxy as TProxy
}
