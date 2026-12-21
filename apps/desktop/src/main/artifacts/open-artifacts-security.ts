/**
 * Pure security, origin-allowlist, IPC request validation, and wake-routing
 * helpers for Open Artifacts (`@openartifactsai/harness-kit`).
 *
 * Kept free of `electron` imports so unit tests exercise every boundary directly.
 */

import type { Harness } from '@openartifactsai/harness-kit'
import {
  isValidOpenArtifactsThemeAccent,
  OPEN_ARTIFACTS_EXTERNAL_HARNESSES,
  OPEN_ARTIFACTS_HARNESS_NAME,
  OPEN_ARTIFACTS_INSTALLABLE_AGENTS,
  type OpenArtifactsAgentAction,
  type OpenArtifactsAgentBridge,
  type OpenArtifactsClientBridge,
  type OpenArtifactsHostCaps,
  type OpenArtifactsHostDestination,
  type OpenArtifactsInstallableAgentId,
  type OpenArtifactsListFilter,
  type OpenArtifactsNativeBinding,
  type OpenArtifactsNativeHarness,
  type OpenArtifactsReconnectOptions,
  type OpenArtifactsRequest,
  type OpenArtifactsSessionCaller,
  type OpenArtifactsSessionMeta,
  type OpenArtifactsSessionStatus,
  type OpenArtifactsShellCommand,
  type OpenArtifactsTheme,
} from '../../shared/open-artifacts.ts'

export type OpenArtifactsEmbedOrigins = Awaited<
  ReturnType<Harness['embedOrigins']>
>

const DISABLED_VALUES = new Set(['off', 'disabled', '0'])
const MAX_IDENTIFIER_LENGTH = 256
const MAX_WORKSPACE_LENGTH = 1024
const MAX_URL_LENGTH = 2048
const MAX_HASH_LENGTH = 512
const MAX_DESTINATIONS = 8
const MAX_EMBED_INPUT_BYTES = 262_144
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
  if (
    typeof rawUrl !== 'string' ||
    rawUrl.length === 0 ||
    rawUrl.length > MAX_URL_LENGTH ||
    CONTROL_CHARS_RE.test(rawUrl)
  ) {
    return false
  }
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    return false
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
  if (parsed.username !== '' || parsed.password !== '') return false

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
  if (
    typeof rawUrl !== 'string' ||
    rawUrl.length === 0 ||
    rawUrl.length > MAX_URL_LENGTH ||
    CONTROL_CHARS_RE.test(rawUrl)
  ) {
    return false
  }
  if (!daemonOrigin || !isLoopbackDaemonOrigin(daemonOrigin)) return false
  let daemonParsed: URL
  let parsed: URL
  try {
    daemonParsed = new URL(daemonOrigin)
    parsed = new URL(rawUrl)
  } catch {
    return false
  }
  if (
    parsed.protocol !== 'http:' ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.port !== daemonParsed.port
  ) {
    return false
  }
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
  if (
    typeof rawUrl !== 'string' ||
    rawUrl.length === 0 ||
    rawUrl.length > MAX_URL_LENGTH ||
    CONTROL_CHARS_RE.test(rawUrl)
  ) {
    return false
  }
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    return false
  }
  return (
    (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
    parsed.username === '' &&
    parsed.password === ''
  )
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function assertBoundedString(
  value: unknown,
  label: string,
  maxLen: number,
  allowEmpty = false,
): string {
  if (typeof value !== 'string') {
    throw new TypeError(`${label} must be a string`)
  }
  if ((!allowEmpty && value.length === 0) || value.length > maxLen) {
    throw new RangeError(
      `${label} must be ${allowEmpty ? 0 : 1}..${maxLen} characters`,
    )
  }
  if (CONTROL_CHARS_RE.test(value)) {
    throw new TypeError(`${label} contains forbidden control characters`)
  }
  return value
}

function assertOptionalNullableString(
  value: unknown,
  label: string,
  maxLen: number,
): string | null | undefined {
  if (value === undefined || value === null) return value
  return assertBoundedString(value, label, maxLen)
}

const ALLOWED_NATIVE_HARNESSES = new Set<string>([
  ...OPEN_ARTIFACTS_EXTERNAL_HARNESSES,
  OPEN_ARTIFACTS_HARNESS_NAME,
])

function assertNativeBinding(
  value: unknown,
): OpenArtifactsNativeBinding | undefined {
  if (value === undefined) return undefined
  if (!isRecord(value)) {
    throw new TypeError('caller.nativeBinding must be an object')
  }
  if (
    typeof value.harness !== 'string' ||
    !ALLOWED_NATIVE_HARNESSES.has(value.harness)
  ) {
    throw new TypeError('caller.nativeBinding.harness is not allowlisted')
  }
  const sessionId = assertBoundedString(
    value.sessionId,
    'caller.nativeBinding.sessionId',
    MAX_IDENTIFIER_LENGTH,
  )
  if (sessionId.trim().length === 0) {
    throw new TypeError('caller.nativeBinding.sessionId must be non-empty')
  }
  return {
    harness: value.harness as OpenArtifactsNativeHarness,
    sessionId,
  }
}

function assertCaller(
  value: unknown,
  requireTarget: boolean,
): OpenArtifactsSessionCaller {
  if (!isRecord(value)) {
    throw new TypeError('caller must be an object')
  }
  const session = assertOptionalNullableString(
    value.session,
    'caller.session',
    MAX_IDENTIFIER_LENGTH,
  )
  const workspace = assertOptionalNullableString(
    value.workspace,
    'caller.workspace',
    MAX_WORKSPACE_LENGTH,
  )
  const nativeBinding = assertNativeBinding(value.nativeBinding)
  if (requireTarget && !session && !workspace) {
    throw new TypeError('caller must specify session or workspace')
  }
  return {
    ...(session !== undefined ? { session } : {}),
    ...(workspace !== undefined ? { workspace } : {}),
    ...(nativeBinding !== undefined ? { nativeBinding } : {}),
  }
}

function assertSessionStatus(value: unknown): OpenArtifactsSessionStatus {
  if (value !== 'idle' && value !== 'running') {
    throw new TypeError('status must be "idle" or "running"')
  }
  return value
}

function assertTheme(value: unknown): OpenArtifactsTheme {
  if (!isRecord(value)) {
    throw new TypeError('theme must be an object')
  }
  if (value.scheme !== 'light' && value.scheme !== 'dark') {
    throw new TypeError('theme.scheme must be "light" or "dark"')
  }
  if (value.accent !== undefined) {
    if (
      typeof value.accent !== 'string' ||
      !isValidOpenArtifactsThemeAccent(value.accent)
    ) {
      throw new TypeError('theme.accent must be a #rrggbb hex color')
    }
    return { scheme: value.scheme, accent: value.accent.toLowerCase() }
  }
  return { scheme: value.scheme }
}

function assertHostCaps(value: unknown): OpenArtifactsHostCaps {
  if (!isRecord(value)) {
    throw new TypeError('command.caps must be an object')
  }
  const caps: OpenArtifactsHostCaps = {}
  for (const key of [
    'sessions',
    'toolbar',
    'artifacts',
    'switcher',
    'home',
    'browser',
  ] as const) {
    if (value[key] === undefined) continue
    if (typeof value[key] !== 'boolean') {
      throw new TypeError(`command.caps.${key} must be a boolean`)
    }
    caps[key] = value[key]
  }
  return caps
}

function assertDestinations(
  value: unknown,
): OpenArtifactsHostDestination[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) {
    throw new TypeError('command.destinations must be an array')
  }
  if (value.length > MAX_DESTINATIONS) {
    throw new RangeError(`command.destinations exceeds ${MAX_DESTINATIONS}`)
  }
  return value.map((item, idx) => {
    if (!isRecord(item)) {
      throw new TypeError(`command.destinations[${idx}] must be an object`)
    }
    return {
      id: assertBoundedString(
        item.id,
        `command.destinations[${idx}].id`,
        MAX_IDENTIFIER_LENGTH,
      ),
      label: assertBoundedString(
        item.label,
        `command.destinations[${idx}].label`,
        MAX_IDENTIFIER_LENGTH,
      ),
    }
  })
}

function assertShellCommand(value: unknown): OpenArtifactsShellCommand {
  if (!isRecord(value) || typeof value.openArtifacts !== 'string') {
    throw new TypeError('command must be a valid OpenArtifactsShellCommand')
  }
  switch (value.openArtifacts) {
    case 'host_hello': {
      const caps = assertHostCaps(value.caps)
      const agentName =
        value.agentName !== undefined
          ? assertBoundedString(
              value.agentName,
              'command.agentName',
              MAX_IDENTIFIER_LENGTH,
            )
          : undefined
      const harness =
        value.harness !== undefined
          ? assertBoundedString(
              value.harness,
              'command.harness',
              MAX_IDENTIFIER_LENGTH,
            )
          : undefined
      if (
        value.protocol !== undefined &&
        (typeof value.protocol !== 'number' ||
          !Number.isInteger(value.protocol) ||
          value.protocol < 1 ||
          value.protocol > 100)
      ) {
        throw new TypeError('command.protocol must be a positive integer')
      }
      const theme =
        value.theme !== undefined ? assertTheme(value.theme) : undefined
      const destinations = assertDestinations(value.destinations)
      if (value.sidebar !== undefined && typeof value.sidebar !== 'boolean') {
        throw new TypeError('command.sidebar must be a boolean')
      }
      return {
        openArtifacts: 'host_hello',
        caps,
        ...(agentName !== undefined ? { agentName } : {}),
        ...(harness !== undefined ? { harness } : {}),
        ...(value.protocol !== undefined ? { protocol: value.protocol } : {}),
        ...(theme !== undefined ? { theme } : {}),
        ...(destinations !== undefined ? { destinations } : {}),
        ...(value.sidebar !== undefined ? { sidebar: value.sidebar } : {}),
      }
    }
    case 'goto': {
      const hash = assertBoundedString(
        value.hash,
        'command.hash',
        MAX_HASH_LENGTH,
        true,
      )
      return { openArtifacts: 'goto', hash }
    }
    case 'embed_input': {
      let json: string
      try {
        json = JSON.stringify(value.input ?? null)
      } catch {
        throw new TypeError('command.input must be JSON-serializable')
      }
      if (Buffer.byteLength(json, 'utf8') > MAX_EMBED_INPUT_BYTES) {
        throw new RangeError(
          `command.input exceeds ${MAX_EMBED_INPUT_BYTES}-byte limit`,
        )
      }
      return { openArtifacts: 'embed_input', input: JSON.parse(json) }
    }
    default:
      throw new TypeError(
        `Unsupported shell command: ${String(value.openArtifacts)}`,
      )
  }
}

function assertListFilter(value: unknown): OpenArtifactsListFilter | undefined {
  if (value === undefined) return undefined
  if (!isRecord(value)) {
    throw new TypeError('filter must be an object')
  }
  const session =
    value.session !== undefined
      ? assertBoundedString(
          value.session,
          'filter.session',
          MAX_IDENTIFIER_LENGTH,
        )
      : undefined
  const workspace =
    value.workspace !== undefined
      ? assertBoundedString(
          value.workspace,
          'filter.workspace',
          MAX_WORKSPACE_LENGTH,
        )
      : undefined
  return {
    ...(session !== undefined ? { session } : {}),
    ...(workspace !== undefined ? { workspace } : {}),
  }
}

function assertSessionMeta(
  value: unknown,
): OpenArtifactsSessionMeta | undefined {
  if (value === undefined) return undefined
  if (!isRecord(value)) {
    throw new TypeError('meta must be an object')
  }
  const title =
    value.title !== undefined
      ? assertBoundedString(value.title, 'meta.title', MAX_IDENTIFIER_LENGTH)
      : undefined
  const status =
    value.status !== undefined ? assertSessionStatus(value.status) : undefined
  return {
    ...(title !== undefined ? { title } : {}),
    ...(status !== undefined ? { status } : {}),
  }
}

function assertReconnectOptions(
  value: unknown,
): OpenArtifactsReconnectOptions | undefined {
  if (value === undefined) return undefined
  if (!isRecord(value)) {
    throw new TypeError('reconnect options must be an object')
  }
  if (value.start !== undefined && typeof value.start !== 'boolean') {
    throw new TypeError('options.start must be a boolean')
  }
  return value.start !== undefined ? { start: value.start } : {}
}

const ALLOWED_INSTALLABLE_AGENTS = new Set<string>(
  OPEN_ARTIFACTS_INSTALLABLE_AGENTS,
)
const ALLOWED_AGENT_ACTIONS = new Set<string>([
  'install',
  'update',
  'uninstall',
])

function assertInstallableAgentId(
  value: unknown,
): OpenArtifactsInstallableAgentId {
  if (typeof value !== 'string' || !ALLOWED_INSTALLABLE_AGENTS.has(value)) {
    throw new TypeError('agent id is not allowlisted')
  }
  return value as OpenArtifactsInstallableAgentId
}

function assertAgentAction(value: unknown): OpenArtifactsAgentAction {
  if (typeof value !== 'string' || !ALLOWED_AGENT_ACTIONS.has(value)) {
    throw new TypeError('agent action must be install, update, or uninstall')
  }
  return value as OpenArtifactsAgentAction
}

/** Validates an incoming renderer IPC payload into a typed `OpenArtifactsRequest`. */
export function validateOpenArtifactsRequest(
  request: unknown,
): OpenArtifactsRequest {
  if (!isRecord(request) || typeof request.method !== 'string') {
    throw new TypeError('Invalid Open Artifacts IPC request')
  }
  switch (request.method) {
    case 'getStatus':
      return { method: 'getStatus' }
    case 'listArtifacts': {
      const filter = assertListFilter(request.filter)
      return filter !== undefined
        ? { method: 'listArtifacts', filter }
        : { method: 'listArtifacts' }
    }
    case 'view':
      return {
        method: 'view',
        url: assertBoundedString(request.url, 'url', MAX_URL_LENGTH),
      }
    case 'sendShellCommand':
      return {
        method: 'sendShellCommand',
        view: assertBoundedString(request.view, 'view', MAX_IDENTIFIER_LENGTH),
        command: assertShellCommand(request.command),
      }
    case 'getContext': {
      const url = assertBoundedString(request.url, 'url', MAX_URL_LENGTH)
      const caller =
        request.caller !== undefined
          ? assertCaller(request.caller, false)
          : undefined
      return caller !== undefined
        ? { method: 'getContext', url, caller }
        : { method: 'getContext', url }
    }
    case 'reconnect': {
      const options = assertReconnectOptions(request.options)
      return options !== undefined
        ? { method: 'reconnect', options }
        : { method: 'reconnect' }
    }
    case 'attachSession': {
      const caller = assertCaller(request.caller, true)
      const meta = assertSessionMeta(request.meta)
      return meta !== undefined
        ? { method: 'attachSession', caller, meta }
        : { method: 'attachSession', caller }
    }
    case 'detachSession':
      return {
        method: 'detachSession',
        caller: assertCaller(request.caller, true),
      }
    case 'setSessionStatus':
      return {
        method: 'setSessionStatus',
        caller: assertCaller(request.caller, true),
        status: assertSessionStatus(request.status),
      }
    case 'setTheme':
      return {
        method: 'setTheme',
        theme: assertTheme(request.theme),
      }
    case 'listAgentIntegrations':
      return { method: 'listAgentIntegrations' }
    case 'manageAgentIntegration':
      return {
        method: 'manageAgentIntegration',
        id: assertInstallableAgentId(request.id),
        action: assertAgentAction(request.action),
      }
    default:
      throw new Error(
        `Unsupported Open Artifacts IPC method: ${request.method}`,
      )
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
