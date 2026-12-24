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
import { isRecord } from '../main/herdr/model.ts'
import { compileIntelligentUi } from '../shared/intelligent-ui/compiler.ts'
import { VELA_UI_RUNTIME_SOURCE } from '../shared/intelligent-ui/runtime-source.ts'
import {
  VELA_UI_LIMITS,
  type VelaUiCompileMode,
  type VelaUiCompileResult,
} from '../shared/intelligent-ui/types.ts'
import { BridgeRpcError } from './protocol.ts'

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
  size(): number
}

type ValidatedCompileInput = {
  readonly source: string
  readonly streaming: boolean
  readonly includeRuntime: boolean
  readonly mode: VelaUiCompileMode
  readonly ptySoftWrap: boolean
}

function validateCompilePayload(payload: unknown): ValidatedCompileInput {
  if (!isRecord(payload) || typeof payload.method !== 'string') {
    throw new BridgeRpcError(
      'invalid_request',
      'UI request payload must contain a string method',
    )
  }
  if (payload.method !== 'compile') {
    throw new BridgeRpcError(
      'invalid_request',
      `Unsupported ui method: ${payload.method}`,
    )
  }
  if (typeof payload.source !== 'string') {
    throw new BridgeRpcError(
      'invalid_request',
      'ui.compile source must be a string',
    )
  }
  if (
    payload.streaming !== undefined &&
    typeof payload.streaming !== 'boolean'
  ) {
    throw new BridgeRpcError(
      'invalid_request',
      'ui.compile streaming must be a boolean',
    )
  }
  if (
    payload.includeRuntime !== undefined &&
    typeof payload.includeRuntime !== 'boolean'
  ) {
    throw new BridgeRpcError(
      'invalid_request',
      'ui.compile includeRuntime must be a boolean',
    )
  }
  if (
    payload.mode !== undefined &&
    payload.mode !== 'fenced' &&
    payload.mode !== 'mdx'
  ) {
    throw new BridgeRpcError(
      'invalid_request',
      "ui.compile mode must be 'fenced' or 'mdx'",
    )
  }
  if (
    payload.ptySoftWrap !== undefined &&
    typeof payload.ptySoftWrap !== 'boolean'
  ) {
    throw new BridgeRpcError(
      'invalid_request',
      'ui.compile ptySoftWrap must be a boolean',
    )
  }
  return {
    source: payload.source,
    streaming: payload.streaming ?? false,
    includeRuntime: payload.includeRuntime ?? false,
    mode: payload.mode ?? 'fenced',
    ptySoftWrap: payload.ptySoftWrap ?? false,
  }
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

  return {
    dispatch(payload: unknown): BridgeUiCompileResponse {
      const { source, streaming, includeRuntime, mode, ptySoftWrap } =
        validateCompilePayload(payload)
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
    },

    size(): number {
      return cache.size
    },
  }
}
