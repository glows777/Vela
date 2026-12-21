import type { ExternalDriverId } from '../../shared/external-drivers.ts'
import type { AgentErrorKind } from '../../shared/provider-types.ts'
import { agentErrorHint } from '../agent/retry.ts'
import { extractErrorDetail, sanitizeErrorDetail } from './error-detail.ts'

export type WireEngine = ExternalDriverId

type TransportDropReason =
  | 'stream_closed'
  | 'invalid_json'
  | 'invalid_frame'
  | 'write_failed'

export type ClassifiedWireError =
  | {
      kind: 'ExplicitRefusal'
      engine: WireEngine
      method: string
      code?: number
      safeExcerpt?: string
      inactive?: boolean
      missing?: boolean
    }
  | {
      kind: 'AuthError'
      engine: WireEngine
      method?: string
      code?: number
      reason?: string
    }
  | {
      kind: 'QuotaOrRateLimit'
      engine: WireEngine
      category: 'billing' | 'rate_limit'
      method?: string
      code?: number
      safeExcerpt?: string
    }
  | {
      kind: 'TransportDrop'
      engine: WireEngine
      reason: TransportDropReason
      safeExcerpt?: string
    }
  | {
      kind: 'ProcessExit'
      engine: WireEngine
      exitCode?: number | null
      signal?: NodeJS.Signals | null
      safeExcerpt?: string
    }
  | {
      kind: 'UnknownPeerError'
      engine: WireEngine
      method?: string
      code?: number
      safeExcerpt?: string
    }

const AUTH_RE =
  /\b(?:unauthorized|not logged in|authentication required|not authenticated|login required|invalid api key|unauthenticated|401 unauthorized)\b/i
const BILLING_RE =
  /\b(?:insufficient[_ ](?:quota|balance|credits?|funds)|credit balance.*(?:too low|exhausted)|quota exceeded|exceeded (?:your )?current quota|billing[_ ](?:error|limit)|out of (?:credits?|budget))\b/i
const RATE_LIMIT_RE = /\b(?:rate[_ ]limit(?:ed| hit)?|too many requests|429)\b/i
const TRANSPORT_RE =
  /\b(?:closed its (?:app server|rpc )?stream|invalid (?:stream json|stream frame|codex app server frame)|ECONNRESET|EPIPE|ETIMEDOUT)\b/i
const PROCESS_EXIT_RE = /^External driver exited \(([^)]+)\)$/

function engineName(engine: WireEngine): string {
  return engine === 'claude-code'
    ? 'Claude'
    : engine === 'codex'
      ? 'Codex'
      : 'Pi'
}

export function wireErrorKind(classified: ClassifiedWireError): AgentErrorKind {
  switch (classified.kind) {
    case 'AuthError':
      return 'auth'
    case 'QuotaOrRateLimit':
      return classified.category
    case 'TransportDrop':
      return 'network'
    case 'ProcessExit':
    case 'ExplicitRefusal':
      return 'provider'
    case 'UnknownPeerError':
      return 'unknown'
  }
}

export function wireErrorHint(kind: AgentErrorKind): string {
  return (
    agentErrorHint(kind) ??
    'Check the error above and retry; if it persists, report it.'
  )
}

function formatClassifiedWireError(
  classified: ClassifiedWireError,
  context: 'wire' | 'turn' = 'wire',
): string {
  const name = engineName(classified.engine)
  switch (classified.kind) {
    case 'AuthError':
      if (classified.reason) return classified.reason
      if (classified.engine === 'codex')
        return 'Authentication required. Sign in to Codex on the daemon host.'
      return `Authentication required. Check ${classified.engine === 'claude-code' ? 'Claude Code' : classified.engine} credentials on the daemon host and retry.`
    case 'TransportDrop':
      if (classified.safeExcerpt) return classified.safeExcerpt
      switch (classified.reason) {
        case 'invalid_json':
          return `${name} returned invalid stream JSON.`
        case 'invalid_frame':
          return `${name} returned an invalid stream frame.`
        case 'write_failed':
          return `${name} stream write failed.`
        case 'stream_closed':
          return `${name} closed its stream.`
      }
      break
    case 'ProcessExit':
      return (
        classified.safeExcerpt ??
        `External driver exited (${classified.signal ?? classified.exitCode ?? 'unknown'})`
      )
    case 'QuotaOrRateLimit':
    case 'ExplicitRefusal': {
      const detail = classified.safeExcerpt
      if (classified.method) {
        if (classified.engine === 'codex') {
          const code = classified.code ?? -32000
          return detail
            ? `Codex rejected ${classified.method} (${code}): ${detail}`
            : `Codex rejected ${classified.method} (${code}). Check CLI compatibility and configuration.`
        }
        if (classified.engine === 'claude-code') {
          return detail
            ? `Claude rejected ${classified.method}: ${detail}`
            : `Claude rejected ${classified.method}. Check CLI compatibility and settings.`
        }
        return `Pi rejected ${classified.method}: ${detail ?? 'invalid command in response'}`
      }
      if (context === 'turn') {
        if (classified.engine === 'claude-code') {
          return detail
            ? `Claude Code failed to complete the request: ${detail}`
            : 'Claude Code failed to complete the request. Check authentication and model availability.'
        }
        if (classified.engine === 'codex') {
          return detail
            ? `Codex turn failed: ${detail}`
            : 'Codex turn failed. Check provider and authentication on the daemon host.'
        }
        return detail ?? 'Pi inference failed'
      }
      return (
        detail ??
        `${name} request failed. Check configuration and provider status.`
      )
    }
    case 'UnknownPeerError':
      if (context === 'turn') {
        if (classified.engine === 'claude-code') {
          return classified.safeExcerpt
            ? `Claude Code failed to complete the request: ${classified.safeExcerpt}`
            : 'Claude Code failed to complete the request. Check authentication and model availability.'
        }
        if (classified.engine === 'codex') {
          return classified.safeExcerpt
            ? `Codex turn failed: ${classified.safeExcerpt}`
            : 'Codex turn failed. Check provider and authentication on the daemon host.'
        }
      }
      return (
        classified.safeExcerpt ??
        `${name} failed. Check provider and configuration on the daemon host.`
      )
  }
}

export class WireError extends Error {
  readonly classified: ClassifiedWireError
  readonly errorKind: AgentErrorKind
  readonly errorHint: string

  constructor(
    classified: ClassifiedWireError,
    message = formatClassifiedWireError(classified),
  ) {
    super(message)
    this.classified = classified
    this.errorKind = wireErrorKind(classified)
    this.errorHint = wireErrorHint(this.errorKind)
  }
}

export interface ClassifyWireErrorInput {
  engine: WireEngine
  kind?: 'refusal' | 'transport' | 'exit' | 'turn' | 'unknown'
  method?: string
  code?: number
  raw?: unknown
  threadId?: unknown
  dropReason?: TransportDropReason
  exitCode?: number | null
  signal?: NodeJS.Signals | null
  secrets?: readonly (string | undefined)[]
  fallbackMessage?: string
}

export const WireErrorClassifier = {
  classify(input: ClassifyWireErrorInput): ClassifiedWireError {
    if (input.raw instanceof WireError) return input.raw.classified
    if (input.kind === 'transport') {
      return {
        kind: 'TransportDrop',
        engine: input.engine,
        reason: input.dropReason ?? 'stream_closed',
        safeExcerpt:
          input.fallbackMessage ??
          (typeof input.raw === 'string'
            ? sanitizeErrorDetail(input.raw, input.secrets)
            : undefined),
      }
    }
    if (input.kind === 'exit') {
      return {
        kind: 'ProcessExit',
        engine: input.engine,
        exitCode: input.exitCode,
        signal: input.signal,
        safeExcerpt: input.fallbackMessage,
      }
    }
    const rawText =
      typeof input.raw === 'string'
        ? input.raw
        : input.raw instanceof Error
          ? input.raw.message
          : (extractErrorDetail(input.raw, input.secrets) ?? '')
    const safeExcerpt =
      typeof input.raw === 'string'
        ? sanitizeErrorDetail(input.raw, input.secrets)
        : extractErrorDetail(input.raw, input.secrets)

    if (AUTH_RE.test(rawText)) {
      return {
        kind: 'AuthError',
        engine: input.engine,
        method: input.method,
        code: input.code,
      }
    }
    if (BILLING_RE.test(rawText)) {
      return {
        kind: 'QuotaOrRateLimit',
        engine: input.engine,
        category: 'billing',
        method: input.method,
        code: input.code,
        safeExcerpt,
      }
    }
    if (RATE_LIMIT_RE.test(rawText)) {
      return {
        kind: 'QuotaOrRateLimit',
        engine: input.engine,
        category: 'rate_limit',
        method: input.method,
        code: input.code,
        safeExcerpt,
      }
    }
    if (input.kind === 'refusal' && input.method) {
      const normalized = rawText.trim().toLowerCase()
      const normalizedThreadId =
        typeof input.threadId === 'string' && input.threadId.length > 0
          ? input.threadId.toLowerCase()
          : undefined
      return {
        kind: 'ExplicitRefusal',
        engine: input.engine,
        method: input.method,
        code: input.code,
        safeExcerpt,
        inactive:
          input.engine === 'codex' &&
          input.method === 'turn/steer' &&
          input.code === -32600 &&
          normalized === 'no active turn to steer',
        missing:
          input.engine === 'codex' &&
          input.method === 'thread/resume' &&
          input.code === -32600 &&
          normalizedThreadId !== undefined &&
          normalized === `no rollout found for thread id ${normalizedThreadId}`,
      }
    }
    if (TRANSPORT_RE.test(rawText)) {
      return {
        kind: 'TransportDrop',
        engine: input.engine,
        reason: 'stream_closed',
        safeExcerpt,
      }
    }
    if (PROCESS_EXIT_RE.test(rawText)) {
      return {
        kind: 'ProcessExit',
        engine: input.engine,
        safeExcerpt: rawText,
      }
    }
    return {
      kind: 'UnknownPeerError',
      engine: input.engine,
      method: input.method,
      code: input.code,
      safeExcerpt,
    }
  },

  toError(input: ClassifyWireErrorInput): WireError {
    const classified = WireErrorClassifier.classify(input)
    const message =
      input.fallbackMessage && classified.kind === 'UnknownPeerError'
        ? input.fallbackMessage
        : formatClassifiedWireError(
            classified,
            input.kind === 'turn' ? 'turn' : 'wire',
          )
    return new WireError(classified, message)
  },

  toTurnFailure(
    engine: WireEngine,
    errorOrRaw: unknown,
    secrets?: readonly (string | undefined)[],
  ): {
    status: 'failed'
    error: string
    errorKind: AgentErrorKind
    errorHint: string
  } {
    if (errorOrRaw instanceof WireError) {
      return {
        status: 'failed',
        error: errorOrRaw.message,
        errorKind: errorOrRaw.errorKind,
        errorHint: errorOrRaw.errorHint,
      }
    }
    const classified = WireErrorClassifier.classify({
      engine,
      kind: 'turn',
      raw: errorOrRaw,
      secrets,
    })
    const errorKind = wireErrorKind(classified)
    return {
      status: 'failed',
      error: formatClassifiedWireError(classified, 'turn'),
      errorKind,
      errorHint: wireErrorHint(errorKind),
    }
  },

  toRunFailure(
    engine: WireEngine,
    error: unknown,
  ): {
    status: 'failed'
    error: string
    errorKind: AgentErrorKind
    errorHint: string
  } {
    if (error instanceof WireError) {
      return {
        status: 'failed',
        error: error.message,
        errorKind: error.errorKind,
        errorHint: error.errorHint,
      }
    }
    const classified = WireErrorClassifier.classify({ engine, raw: error })
    const kind = wireErrorKind(classified)
    const rawMessage = error instanceof Error ? error.message : String(error)
    const message =
      sanitizeErrorDetail(rawMessage) ?? formatClassifiedWireError(classified)
    return {
      status: 'failed',
      error: message,
      errorKind: kind,
      errorHint: wireErrorHint(kind),
    }
  },
}
