/**
 * Generic declarative contract method proxy for Electron preload bridges.
 * Builds plain `contextBridge`-safe method tables (no JS `Proxy`, no runtime
 * `zod` imports, and zero direct `electron` dependency for direct unit testing).
 */

export type ContractMethodSpec =
  | readonly string[]
  | ((...args: readonly unknown[]) => Record<string, unknown>)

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
    } else {
      proxy[method] = (...args: unknown[]) => {
        const payload: Record<string, unknown> = { method }
        for (let i = 0; i < spec.length; i++) {
          const value = args[i]
          if (value !== undefined) payload[spec[i]!] = value
        }
        return invoke(payload as TRequest)
      }
    }
  }
  return proxy as TProxy
}
