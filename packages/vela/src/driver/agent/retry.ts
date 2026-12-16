import { inspectProviderApiError } from '../../providers/index.ts'
import {
  isNonRetryableSubscriptionError,
  isRetryableSubscriptionError,
  subscriptionErrorCode,
  subscriptionErrorKind,
  subscriptionHint,
} from '../../providers/subscription-errors.ts'
import type { AgentErrorKind } from './events.ts'
import { isContextOverflow } from './overflow.ts'
import { CONTENT_FILTER_ERROR } from './step.ts'

// --- Error classification ---

// Like pi's quota exclusions, billing evidence takes precedence over a generic 429.
const BILLING =
  /insufficient[_ ](?:quota|balance|credits?|funds)|credit balance.*(?:too low|exhausted)|billing[_ ](?:error|limit|hard_limit)|out of (?:credits?|budget)|quota exceeded|exceeded (?:your )?current quota|subscription limit/i
const NETWORK =
  /ECONNRESET|EPIPE|ETIMEDOUT|ECONNREFUSED|EAI_AGAIN|UND_ERR_SOCKET|timeout|timed out|fetch failed|network/i
const MISSING_PROVIDER_API_KEY = /^Provider .+ has no API key \(/m

/** Classify only the terminal error. Retry and compaction decisions keep their existing rules. */
export function classifyAgentError(error: unknown): AgentErrorKind {
  // SDK transport errors may put their code in a cause (pi also follows causes up to five levels).
  let current = error
  let text = ''
  let status: number | undefined
  let provider = false
  let contextOverflow = false
  for (let depth = 0; depth < 5 && current != null; depth++) {
    contextOverflow ||= isContextOverflow(current)
    const apiError = inspectProviderApiError(current)
    if (apiError) {
      provider = true
      status ??= apiError.statusCode
      text += `\n${apiError.responseBody ?? ''}`
    }
    text += `\n${current instanceof Error ? current.message : String(current)}`
    if (current instanceof Error) {
      if ('code' in current) text += `\n${String(current.code)}`
      current = current.cause
    } else break
  }
  // Faux/string provider errors carry their status at the beginning, not in an SDK field.
  if (status === undefined) {
    const message = error instanceof Error ? error.message : String(error)
    const match = /^(?:HTTP[ :]+)?([45]\d{2})\b/i.exec(message)
    if (match) status = Number(match[1])
  }
  // A plan code carries its own category (OpenAI's recovery table): an exhausted allowance is billing, a refused
  // credential or grant is auth, a request the plan route does not serve is a provider error. None of them is a
  // reason to sign in again with another billing path, and none is retried.
  const planKind = subscriptionErrorKind(text)
  if (planKind) return planKind
  if (isNonRetryableSubscriptionError(text)) return 'billing'
  if (
    status === 401 ||
    status === 403 ||
    (status === undefined && MISSING_PROVIDER_API_KEY.test(text))
  )
    return 'auth'
  if (status === 402 || BILLING.test(text)) return 'billing'
  if (contextOverflow) return 'context_overflow'
  if (status === 429) return 'rate_limit'
  if (status === undefined && NETWORK.test(text)) return 'network'
  if (provider || status !== undefined) return 'provider'
  return 'unknown'
}

const ERROR_HINTS: Record<AgentErrorKind, string> = {
  auth: 'Check your API key: /login or vela setup.',
  billing: 'Check your provider balance and billing limits.',
  rate_limit: 'Wait a moment and retry, or use another model.',
  network: 'Check your connection and provider URL, then retry.',
  context_overflow: 'Shorten the conversation or start a new session.',
  provider: 'Check the provider status and model settings, then retry.',
  unknown: 'Check the error above and retry; if it persists, report it.',
}

/** One shared presentation hint; hosts must also retain the raw error. */
export function agentErrorHint(
  kind: AgentErrorKind | undefined,
): string | undefined {
  return kind === undefined ? undefined : ERROR_HINTS[kind]
}

export const PROVIDER_SAFETY_HINT =
  'The model provider declined this request for safety reasons. If this seems mistaken, report it to the provider’s support team.'

const SAFETY_REFUSAL =
  /^(?:HTTP[ :]+)?(?:[45]\d{2}[: ]+)?Your request was (?:rejected|blocked) (?:by|as a result of) (?:the|our) safety system(?:[.!]|$)/i

function isSafetyRefusal(kind: AgentErrorKind | undefined, error: unknown) {
  const message = error instanceof Error ? error.message : String(error)
  if (message === CONTENT_FILTER_ERROR) return true
  const api = inspectProviderApiError(error)
  if (!api && kind !== 'provider') return false
  if (SAFETY_REFUSAL.test(message)) return true
  if (!api?.responseBody) return false
  try {
    const detail = JSON.parse(api.responseBody)?.error
    return (
      detail?.code === 'content_policy_violation' ||
      (typeof detail?.message === 'string' &&
        SAFETY_REFUSAL.test(detail.message))
    )
  } catch {
    return false
  }
}

/**
 * The hint for a failed run: the documented plan sentence when the failure carries a plan code (it names what the
 * user can change and, for a plan limit, where usage is managed), otherwise the hint for its category. Reading the
 * error text rather than the category is what makes a plan limit that arrives mid-stream read the same as one that
 * arrives as an HTTP error.
 */
export function failureHint(
  kind: AgentErrorKind | undefined,
  error: unknown,
): string | undefined {
  const code = subscriptionErrorCode(errorText(error))
  const planHint = code && subscriptionHint(code)
  if (planHint) return planHint
  if (isSafetyRefusal(kind, error)) return PROVIDER_SAFETY_HINT
  return agentErrorHint(kind)
}

/** Every message and response body the error and its causes carry, for the hint lookup */
function errorText(error: unknown): string {
  let current = error
  let text = ''
  for (let depth = 0; depth < 5 && current != null; depth++) {
    const apiError = inspectProviderApiError(current)
    if (apiError) text += `\n${apiError.responseBody ?? ''}`
    text += `\n${current instanceof Error ? current.message : String(current)}`
    current = current instanceof Error ? current.cause : undefined
  }
  return text
}

const TRANSIENT_NETWORK =
  /ECONNRESET|EPIPE|ETIMEDOUT|ECONNREFUSED|EAI_AGAIN|UND_ERR_SOCKET|timeout|timed out|fetch failed|network|No output generated/i
const STRICT_HTTP_STATUS =
  /(?:^|\bHTTP[ :]+|\bstatus(?: code)?[ :]+)([45]\d{2})\b/i

function errorChainInfo(error: unknown): {
  apiError?: ReturnType<typeof inspectProviderApiError>
  text: string
  headers?: Record<string, string>
} {
  let current = error
  let text = ''
  let firstApiError: ReturnType<typeof inspectProviderApiError>
  let headers: Record<string, string> | undefined
  for (let depth = 0; depth < 5 && current != null; depth++) {
    const apiError = inspectProviderApiError(current)
    if (apiError) {
      firstApiError ??= apiError
      headers ??= apiError.responseHeaders
      text += `\n${apiError.responseBody ?? ''}`
    }
    text += `\n${current instanceof Error ? current.message : String(current)}`
    if (current instanceof Error) {
      if ('code' in current && current.code !== undefined)
        text += `\n${String(current.code)}`
      current = current.cause
    } else break
  }
  return { apiError: firstApiError, text, headers }
}

export function isRetryable(error: unknown): boolean {
  // Provider HTTP errors: message is the response body text (e.g. "Rate limit reached ...") without
  // the status code, so use statusCode (AI SDK retries 408/409/429/5xx by default). A ChatGPT plan code
  // decides on its own, because the status would be wrong both ways: a plan limit is a 429 not to retry,
  // and an unavailable plan check is a 503 to retry. Billing/quota exhaustion also takes precedence over 429.
  const { apiError, text } = errorChainInfo(error)
  if (isNonRetryableSubscriptionError(text)) return false
  if (isRetryableSubscriptionError(text)) return true
  if (BILLING.test(text)) return false
  if (apiError) return apiError.statusCode !== 402 && apiError.isRetryable
  if (!(error instanceof Error)) return false

  const message = error.message || ''
  const statusMatch = STRICT_HTTP_STATUS.exec(message)
  if (statusMatch) {
    const status = parseInt(statusMatch[1]!, 10)
    // 429 Too Many Requests, 529 Site is overloaded, 408 Request Timeout: transient, retry
    if ([429, 529, 408].includes(status)) return true

    // 5xx: server error, retry
    if (status >= 500 && status < 600) return true

    // 4xx: client error, do not retry
    if (status >= 400 && status < 500) return false
  }

  // Network problems across the error/cause chain (reset, pipe, socket close, timeout, fetch failed) are retryable
  return TRANSIENT_NETWORK.test(text)
}

function headerValue(
  headers: Record<string, string> | undefined,
  name: string,
): string | undefined {
  if (!headers) return undefined
  const lower = name.toLowerCase()
  for (const [key, value] of Object.entries(headers))
    if (key.toLowerCase() === lower) return value
  return undefined
}

/** Parses `retry-after-ms` or `retry-after` (seconds or HTTP date) from response headers, or returns undefined. */
function parseRetryAfterMs(error: unknown): number | undefined {
  const { headers } = errorChainInfo(error)
  if (!headers) return undefined
  const msHeader = headerValue(headers, 'retry-after-ms')
  if (msHeader !== undefined) {
    const parsed = Number(msHeader.trim())
    if (Number.isFinite(parsed) && parsed >= 0) return parsed
  }
  const afterHeader = headerValue(headers, 'retry-after')
  if (afterHeader !== undefined) {
    const trimmed = afterHeader.trim()
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const seconds = Number(trimmed)
      if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000
    }
    const timestamp = Date.parse(trimmed)
    if (Number.isFinite(timestamp)) return Math.max(0, timestamp - Date.now())
  }
  return undefined
}

/** Delay before retrying a failed request: honors Retry-After headers when present, else exponential backoff. */
export function retryDelayMs(
  error: unknown,
  attempt: number,
  baseMs = 500,
  maxMs = 30000,
): number {
  const hinted = parseRetryAfterMs(error)
  if (hinted !== undefined) {
    const ceiling = Math.max(maxMs, 60_000)
    return Math.min(Math.max(0, Math.round(hinted)), ceiling)
  }
  return calculateDelay(attempt, baseMs, maxMs)
}

// --- Exponential backoff with jitter ---
export function calculateDelay(
  attempt: number,
  baseMs = 500,
  maxMs = 30000,
): number {
  const exponential = baseMs * 2 ** (attempt - 1)
  const capped = Math.min(exponential, maxMs)
  const jitterRange = capped * 0.25
  const jittered = capped + (Math.random() * 2 - 1) * jitterRange
  return Math.max(0, Math.round(jittered))
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted()
  return new Promise((resolve, reject) => {
    const stop = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', stop)
      reject(signal?.reason)
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', stop)
      resolve()
    }, ms)
    signal?.addEventListener('abort', stop, { once: true })
  })
}
