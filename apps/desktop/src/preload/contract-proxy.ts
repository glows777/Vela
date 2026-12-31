/**
 * Generic declarative contract method proxy for Electron preload bridges.
 * Builds plain `contextBridge`-safe method tables (no JS `Proxy`, no runtime
 * `zod` imports, and zero direct `electron` dependency for direct unit testing).
 */

import type { ContractMethodSpec } from '../shared/protocol/preload-specs.ts'

export type { ContractMethodSpec }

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
