/**
 * Automatic fallback for OpenAI-compatible gateways (e.g. LiteLLM routing to
 * Anthropic/Gemini/Ollama) that reject `prompt_cache_key` with HTTP 400
 * `UnsupportedParamsError`. Strips `prompt_cache_key`, memoizes per
 * `(baseURL, model)`, and retries once cleanly.
 */

import type { FetchFunction } from './auth/types.ts'

const MAX_MEMOIZED_TARGETS = 512
const unsupportedPromptCacheTargets = new Map<string, true>()

function normalizeBaseUrl(baseURL: string): string {
  return baseURL.trim().replace(/\/+$/, '').toLowerCase()
}

function targetKey(baseURL: string, modelId: string): string {
  return `${normalizeBaseUrl(baseURL)}\0${modelId.trim()}`
}

function rememberUnsupportedTarget(key: string): void {
  unsupportedPromptCacheTargets.delete(key)
  unsupportedPromptCacheTargets.set(key, true)
  while (unsupportedPromptCacheTargets.size > MAX_MEMOIZED_TARGETS) {
    const oldest = unsupportedPromptCacheTargets.keys().next().value
    if (oldest === undefined) break
    unsupportedPromptCacheTargets.delete(oldest)
  }
}

function isPromptCacheKeyUnsupported(
  status: number,
  bodyText: string,
): boolean {
  if (status !== 400 || !bodyText) return false
  if (!/prompt[_-]?cache[_-]?key|promptCacheKey/i.test(bodyText)) return false
  return /unsupported|unknown|unrecognized|not[_ ]allowed|extra_forbidden|additional propert|invalid|unexpected/i.test(
    bodyText,
  )
}

function inspectJsonBody(rawBody: string): {
  modelFromBody?: string
  hasPromptCacheKey: boolean
  strippedBody?: string
} {
  try {
    const parsed = JSON.parse(rawBody) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { hasPromptCacheKey: false }
    }
    const record = parsed as Record<string, unknown>
    const modelFromBody =
      typeof record.model === 'string' && record.model.trim()
        ? record.model
        : undefined
    if (!Object.hasOwn(record, 'prompt_cache_key')) {
      return { modelFromBody, hasPromptCacheKey: false }
    }
    const { prompt_cache_key: _omitted, ...rest } = record
    return {
      modelFromBody,
      hasPromptCacheKey: true,
      strippedBody: JSON.stringify(rest),
    }
  } catch {
    return { hasPromptCacheKey: false }
  }
}

/**
 * Wraps an OpenAI-compatible HTTP request to proactively omit `prompt_cache_key`
 * for memoized `(baseURL, model)` targets and recover once on 400 rejection.
 */
export async function fetchWithPromptCacheKeyFallback(options: {
  send: FetchFunction
  input: Parameters<FetchFunction>[0]
  init: RequestInit
  baseURL: string
  modelId: string
}): Promise<Response> {
  const { send, input, init, baseURL, modelId } = options
  if (typeof init.body !== 'string') {
    return send(input, init)
  }

  const inspected = inspectJsonBody(init.body)
  if (!inspected.hasPromptCacheKey || inspected.strippedBody === undefined) {
    return send(input, init)
  }

  const key = targetKey(baseURL, inspected.modelFromBody ?? modelId)
  if (unsupportedPromptCacheTargets.has(key)) {
    return send(input, { ...init, body: inspected.strippedBody })
  }

  const response = await send(input, init)
  if (response.status !== 400) {
    return response
  }

  const errorText = await response
    .clone()
    .text()
    .catch(() => '')
  if (!isPromptCacheKeyUnsupported(response.status, errorText)) {
    return response
  }

  rememberUnsupportedTarget(key)
  void response.body?.cancel?.().catch(() => {})
  init.signal?.throwIfAborted?.()
  return send(input, { ...init, body: inspected.strippedBody })
}
