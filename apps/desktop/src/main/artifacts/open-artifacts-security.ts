/**
 * Pure security, origin-allowlist, IPC request dispatch, and wake-routing
 * helpers for Open Artifacts (`@openartifactsai/harness-kit`).
 *
 * Kept free of `electron` imports so unit tests exercise every boundary directly.
 */

import type { Harness } from '@openartifactsai/harness-kit'
import type {
  OpenArtifactsAgentBridge,
  OpenArtifactsClientBridge,
  OpenArtifactsRequest,
} from '../../shared/open-artifacts.ts'
import { parseContractRequest } from '../../shared/protocol/contract.ts'
import { BridgeRpcError } from '../../shared/protocol/methods.ts'
import { openArtifactsRpcContract } from '../../shared/protocol/open-artifacts-contract.ts'

export type OpenArtifactsEmbedOrigins = Awaited<
  ReturnType<Harness['embedOrigins']>
>

const DISABLED_VALUES = new Set(['off', 'disabled', '0'])
const MAX_URL_LENGTH = 2048
export const MAX_WAKE_TEXT_BYTES = 64 * 1024
// biome-ignore lint/suspicious/noControlCharactersInRegex: reject NUL and C0 controls across IPC boundaries
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/
// biome-ignore lint/suspicious/noControlCharactersInRegex: reject NUL, ESC/ANSI, DEL, and C0/C1 controls except tab/LF/CR in wake payloads
const WAKE_FORBIDDEN_CONTROLS_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\x80-\x9f]/
const SUBDOMAIN_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i

export type OpenArtifactsWakeRoute = {
  rawSession: string | null
  workspace: string | null
  artifact: string
  artifactId: string
  title: string
  viewUrl: string
  reason: 'comment' | 'request' | 'task'
  from:
    | { kind: 'owner' }
    | { kind: 'collaborator'; name: string; role: string }
    | { kind: 'system' }
  summary: string
  /** True only when `from.kind === 'owner'` (safe to deliver as user turn). */
  isOwner: boolean
}

type OpenArtifactsWakeStatus =
  | 'delivered'
  | 'resumed'
  | 'queued'
  | 'drafted'
  | 'held'
  | 'failed'

export type OpenArtifactsWakeAnswer =
  | OpenArtifactsWakeStatus
  | { status: OpenArtifactsWakeStatus; session?: string }

/** Returns true when `VELA_OPEN_ARTIFACTS` is set to a disable sentinel (`off`, `disabled`, `0`). */
export function isOpenArtifactsDisabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  const raw = env.VELA_OPEN_ARTIFACTS?.trim().toLowerCase()
  return Boolean(raw && DISABLED_VALUES.has(raw))
}

/** Strictly validates a remote origin candidate before ever passing it to `allowRemote`. */
export function isValidRemoteOrigin(origin: string): boolean {
  if (typeof origin !== 'string') return false
  const trimmed = origin.trim()
  if (
    !trimmed ||
    trimmed.length > MAX_URL_LENGTH ||
    CONTROL_CHARS_RE.test(trimmed)
  ) {
    return false
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return false
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false
  if (parsed.username !== '' || parsed.password !== '') return false
  return parsed.origin === trimmed
}

/** True when `rawOrigin` is a strict local loopback daemon origin (`http://127.0.0.1[:port]`). */
export function isLoopbackDaemonOrigin(rawOrigin: string): boolean {
  if (typeof rawOrigin !== 'string') return false
  let parsed: URL
  try {
    parsed = new URL(rawOrigin)
  } catch {
    return false
  }
  return (
    parsed.protocol === 'http:' &&
    parsed.hostname === '127.0.0.1' &&
    parsed.username === '' &&
    parsed.password === '' &&
    parsed.origin === rawOrigin
  )
}

/** Matches CSP-style wildcard origin patterns such as `http://*.frame.localhost:4123`. */
function matchesWildcardOriginPattern(
  parsedUrl: URL,
  pattern: string,
): boolean {
  const match = /^(https?):\/\/\*\.([a-z0-9.-]+)(?::(\d{1,5}))?$/i.exec(
    pattern.trim(),
  )
  if (!match) return false
  const expectedProto = `${match[1]!.toLowerCase()}:`
  const expectedSuffix = `.${match[2]!.toLowerCase()}`
  const expectedPort = match[3] ?? ''
  if (parsedUrl.protocol !== expectedProto) return false
  if (parsedUrl.port !== expectedPort) return false
  const host = parsedUrl.hostname.toLowerCase()
  if (!host.endsWith(expectedSuffix)) return false
  const prefix = host.slice(0, host.length - expectedSuffix.length)
  if (!prefix) return false
  return prefix.split('.').every((label) => SUBDOMAIN_LABEL_RE.test(label))
}

function parseBoundedHttpUrl(rawUrl: string): URL | null {
  if (
    typeof rawUrl !== 'string' ||
    rawUrl.length === 0 ||
    rawUrl.length > MAX_URL_LENGTH ||
    CONTROL_CHARS_RE.test(rawUrl)
  ) {
    return null
  }
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    return null
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
  if (parsed.username !== '' || parsed.password !== '') return null
  return parsed
}

/**
 * Validates that a Shell or artifact URL belongs to the daemon's `embedOrigins()`
 * allowlist. Remote entries (`entry.remote === true`) are NEVER trusted unless
 * that exact origin was also explicitly approved through `allowRemote`.
 */
export function isAllowedShellUrl(
  rawUrl: string,
  allowlist: OpenArtifactsEmbedOrigins | null,
  approvedRemoteOrigins: ReadonlySet<string>,
  fallbackDaemonOrigin?: string | null,
): boolean {
  const parsed = parseBoundedHttpUrl(rawUrl)
  if (!parsed) return false

  if (allowlist) {
    for (const entry of allowlist.entries) {
      if (entry.remote) {
        if (
          entry.origin &&
          parsed.origin === entry.origin &&
          approvedRemoteOrigins.has(parsed.origin)
        ) {
          return true
        }
        continue
      }
      if (entry.origin && parsed.origin === entry.origin) return true
      if (
        entry.pattern &&
        matchesWildcardOriginPattern(parsed, entry.pattern)
      ) {
        return true
      }
    }
    return false
  }

  return Boolean(
    fallbackDaemonOrigin &&
      isLoopbackDaemonOrigin(fallbackDaemonOrigin) &&
      parsed.origin === fallbackDaemonOrigin,
  )
}

export type OpenArtifactsSubframeContext = {
  isInitiatedByMainFrame: boolean
  frameUrl?: string | null
  initiatorUrl?: string | null
  parentFrameUrl?: string | null
}

function isBlankContextUrl(raw: string | null | undefined): boolean {
  return !raw || raw === 'about:blank'
}

/**
 * Matches local Open Artifacts daemon-proxied type/frame sandbox origins on the
 * exact connected daemon port (`http://<label>.type.localhost:<port>` and
 * `http://<label>.frame.localhost:<port>`), preventing a synchronous
 * `will-frame-navigate` race before the async `embed/origins` broadcast arrives.
 */
function isDaemonSubdomainUrl(
  rawUrl: string,
  daemonOrigin: string | null | undefined,
): boolean {
  if (!daemonOrigin || !isLoopbackDaemonOrigin(daemonOrigin)) return false
  const parsed = parseBoundedHttpUrl(rawUrl)
  if (parsed?.protocol !== 'http:') return false
  let daemonParsed: URL
  try {
    daemonParsed = new URL(daemonOrigin)
  } catch {
    return false
  }
  if (parsed.port !== daemonParsed.port) return false
  const host = parsed.hostname.toLowerCase()
  for (const suffix of ['.type.localhost', '.frame.localhost']) {
    if (!host.endsWith(suffix)) continue
    const prefix = host.slice(0, host.length - suffix.length)
    if (!prefix) return false
    return prefix.split('.').every((label) => SUBDOMAIN_LABEL_RE.test(label))
  }
  return false
}

/**
 * Authorizes Electron `will-frame-navigate` events for Open Artifacts Shell
 * frames and their nested type/frame sandbox iframes (e.g. `*.type.localhost:<port>`
 * and `*.frame.localhost:<port>` from `embedOrigins()`).
 *
 * Strictly fail-closed:
 * - Target URL MUST pass `isAllowedShellUrl` against the live daemon's allowlist
 *   or match a daemon-proxied `*.type.localhost` / `*.frame.localhost` origin on
 *   the exact connected daemon port.
 * - For subframe-initiated or grandchild navigations, EVERY non-blank origin-bearing
 *   context URL (`frameUrl`, `initiatorUrl`, `parentFrameUrl`) MUST also belong to
 *   the live daemon's allowed origins, guaranteeing untrusted `vela-artifact://`
 *   frames can never navigate themselves or child frames to loopback or daemon origins.
 */
export function isAllowedOpenArtifactsSubframeUrl(
  targetUrl: string,
  context: OpenArtifactsSubframeContext,
  allowlist: OpenArtifactsEmbedOrigins | null,
  approvedRemoteOrigins: ReadonlySet<string>,
  fallbackDaemonOrigin?: string | null,
): boolean {
  if (!allowlist && !fallbackDaemonOrigin) return false
  const isAllowed = (raw: string) =>
    isAllowedShellUrl(
      raw,
      allowlist,
      approvedRemoteOrigins,
      fallbackDaemonOrigin,
    ) || isDaemonSubdomainUrl(raw, fallbackDaemonOrigin)

  if (!isAllowed(targetUrl)) return false
  if (context.isInitiatedByMainFrame) return true

  const contextUrls = [
    context.frameUrl,
    context.initiatorUrl,
    context.parentFrameUrl,
  ].filter((raw): raw is string => !isBlankContextUrl(raw))
  if (contextUrls.length === 0) return false
  return contextUrls.every(isAllowed)
}

/** Validates an external `http:`/`https:` link with no embedded credentials. */
export function isSafeExternalHttpUrl(rawUrl: string): boolean {
  return parseBoundedHttpUrl(rawUrl) !== null
}

/**
 * Validates incoming Open Artifacts wake text before delivery to Vela sessions
 * or live Herdr PTYs. Rejects empty, oversized (> 64 KiB UTF-8), NUL, ESC/ANSI,
 * and C0/C1 control sequences while preserving normal whitespace (`\t`, `\n`, `\r`).
 */
export function validateWakeText(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  if (raw.trim().length === 0) return null
  if (Buffer.byteLength(raw, 'utf8') > MAX_WAKE_TEXT_BYTES) return null
  if (WAKE_FORBIDDEN_CONTROLS_RE.test(raw)) return null
  return raw
}

/** Validates an incoming renderer IPC payload into a typed `OpenArtifactsRequest` via `openArtifactsRpcContract`. */
export function validateOpenArtifactsRequest(
  request: unknown,
): OpenArtifactsRequest {
  try {
    return parseContractRequest(
      openArtifactsRpcContract,
      request,
    ) as OpenArtifactsRequest
  } catch (error) {
    if (error instanceof BridgeRpcError && error.code === 'invalid_request') {
      throw new TypeError(error.message)
    }
    throw error
  }
}

/** Validates and dispatches an IPC request against an `OpenArtifactsClientBridge` (+ optional `OpenArtifactsAgentBridge`). */
export async function dispatchOpenArtifactsRequest(
  client: OpenArtifactsClientBridge,
  request: unknown,
  agents?: OpenArtifactsAgentBridge,
): Promise<unknown> {
  const valid = validateOpenArtifactsRequest(request)
  switch (valid.method) {
    case 'getStatus':
      return client.getStatus()
    case 'listArtifacts':
      return client.listArtifacts(valid.filter)
    case 'view':
      return client.view(valid.url)
    case 'sendShellCommand':
      return client.sendShellCommand(valid.view, valid.command)
    case 'getContext':
      return client.getContext(valid.url, valid.caller)
    case 'reconnect':
      return client.reconnect(valid.options)
    case 'attachSession':
      return client.attachSession(valid.caller, valid.meta)
    case 'detachSession':
      return client.detachSession(valid.caller)
    case 'setSessionStatus':
      return client.setSessionStatus(valid.caller, valid.status)
    case 'setTheme':
      return client.setTheme(valid.theme)
    case 'listAgentIntegrations':
      if (!agents) {
        return { runtimeVersion: null, available: false, agents: [] }
      }
      return agents.listAgentIntegrations()
    case 'manageAgentIntegration':
      if (!agents) {
        throw new Error('Agent integrations manager is not configured')
      }
      return agents.manageAgentIntegration(valid.id, valid.action)
  }
}
