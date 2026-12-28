/**
 * Mobile Bridge `scope: 'ui'` RPC handler (`ui.compile`).
 *
 * Compiles `vela-ui` JSX/TS source on the host using the canonical offline
 * streaming compiler (`shared/intelligent-ui/compiler.ts`) behind a bounded
 * SHA-256 LRU cache (256 entries) and optionally returns the canonical
 * `VELA_UI_RUNTIME_SOURCE` so iOS 26 runs the exact same Hooks + VNode runtime
 * as Desktop with zero client-side TS/JSX compiler.
 */

import { createHash } from 'node:crypto'
import { compileIntelligentUi } from '../shared/intelligent-ui/compiler.ts'
import { VELA_UI_RUNTIME_SOURCE } from '../shared/intelligent-ui/runtime-source.ts'
import {
  VELA_UI_LIMITS,
  type VelaUiCompileResult,
} from '../shared/intelligent-ui/types.ts'
import { parseContractRequest } from '../shared/protocol/contract.ts'
import {
  type UiContractRequest,
  uiRpcContract,
} from '../shared/protocol/ui-contract.ts'

export const BRIDGE_UI_COMPILE_CACHE_LIMIT = 256

export type BridgeUiCompileResponse = VelaUiCompileResult & {
  readonly cached: boolean
  readonly hash: string
  readonly runtimeSource?: string
}

export type BridgeUiCompilerOptions = {
  readonly maxEntries?: number
}

export type BridgeUiCompiler = {
  dispatch(payload: unknown): BridgeUiCompileResponse
  dispatchValidated(
    req: Extract<UiContractRequest, { method: 'compile' }>,
  ): BridgeUiCompileResponse
  size(): number
}

function sha256Hex(source: string): string {
  return createHash('sha256').update(source, 'utf8').digest('hex')
}

export function createBridgeUiCompiler(
  options: BridgeUiCompilerOptions = {},
): BridgeUiCompiler {
  const maxEntries = Math.max(
    1,
    Math.trunc(options.maxEntries ?? BRIDGE_UI_COMPILE_CACHE_LIMIT),
  )
  const cache = new Map<string, VelaUiCompileResult>()

  function readCached(key: string): VelaUiCompileResult | undefined {
    const hit = cache.get(key)
    if (!hit) return undefined
    // Promote to most-recently-used position.
    cache.delete(key)
    cache.set(key, hit)
    return hit
  }

  function writeCached(key: string, result: VelaUiCompileResult): void {
    if (cache.has(key)) {
      cache.delete(key)
    } else if (cache.size >= maxEntries) {
      const oldestKey = cache.keys().next().value
      if (oldestKey !== undefined) cache.delete(oldestKey)
    }
    cache.set(key, result)
  }

  const dispatchValidated = (
    req: Extract<UiContractRequest, { method: 'compile' }>,
  ): BridgeUiCompileResponse => {
    const source = req.source
    const streaming = req.streaming ?? false
    const includeRuntime = req.includeRuntime ?? false
    const mode = req.mode ?? 'fenced'
    const ptySoftWrap = req.ptySoftWrap ?? false
    const runtimeExtra = includeRuntime
      ? { runtimeSource: VELA_UI_RUNTIME_SOURCE }
      : {}

    // Reject oversized inputs directly without hashing or occupying cache slots.
    if (Buffer.byteLength(source, 'utf8') > VELA_UI_LIMITS.maxSourceBytes) {
      const result = compileIntelligentUi(source, {
        streaming,
        mode,
        ptySoftWrap,
      })
      return {
        ...result,
        cached: false,
        hash: '',
        ...runtimeExtra,
      }
    }

    const hash = sha256Hex(source)
    const cacheKey = `${mode}:${streaming ? '1' : '0'}:${ptySoftWrap ? '1' : '0'}:${hash}`
    const cachedResult = readCached(cacheKey)
    if (cachedResult) {
      return {
        ...cachedResult,
        cached: true,
        hash,
        ...runtimeExtra,
      }
    }

    const compiled = compileIntelligentUi(source, {
      streaming,
      mode,
      ptySoftWrap,
    })
    writeCached(cacheKey, compiled)
    return {
      ...compiled,
      cached: false,
      hash,
      ...runtimeExtra,
    }
  }

  return {
    dispatch(payload: unknown): BridgeUiCompileResponse {
      const parsed = parseContractRequest(uiRpcContract, payload)
      if (parsed.method !== 'compile') {
        throw new Error(`Unsupported bridge ui method: ${parsed.method}`)
      }
      return dispatchValidated(parsed)
    },
    dispatchValidated,
    size(): number {
      return cache.size
    },
  }
}
