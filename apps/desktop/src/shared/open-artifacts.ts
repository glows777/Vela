/**
 * Shared serializable IPC contract and helpers for Vela Desktop's connection
 * to the local `open-artifacts` daemon (`@openartifactsai/harness-kit`).
 *
 * Kept free of Node, Electron, and external runtime imports so main, preload,
 * and renderer share one clean type boundary.
 */

export const OPEN_ARTIFACTS_REQUEST = 'vela:open-artifacts:request'
export const OPEN_ARTIFACTS_EVENT = 'vela:open-artifacts:event'

const OPEN_ARTIFACTS_VELA_SESSION_PREFIX = 'vela:'
const OPEN_ARTIFACTS_HERDR_SESSION_PREFIX = 'herdr:'

export const OPEN_ARTIFACTS_HARNESS_NAME = 'vela'
export const OPEN_ARTIFACTS_AGENT_NAME = 'Vela'
const OPEN_ARTIFACTS_HOST_PROTOCOL = 1

export const OPEN_ARTIFACTS_EXTERNAL_HARNESSES = [
  'claude-code',
  'codex',
  'antigravity',
  'pi',
] as const

export type OpenArtifactsExternalHarness =
  (typeof OPEN_ARTIFACTS_EXTERNAL_HARNESSES)[number]

export type OpenArtifactsNativeHarness =
  | OpenArtifactsExternalHarness
  | typeof OPEN_ARTIFACTS_HARNESS_NAME

export const OPEN_ARTIFACTS_INSTALLABLE_AGENTS = [
  OPEN_ARTIFACTS_HARNESS_NAME,
  ...OPEN_ARTIFACTS_EXTERNAL_HARNESSES,
] as const

export type OpenArtifactsInstallableAgentId =
  (typeof OPEN_ARTIFACTS_INSTALLABLE_AGENTS)[number]

export type OpenArtifactsAgentAction = 'install' | 'update' | 'uninstall'

export type OpenArtifactsAgentInstallState =
  | 'installed'
  | 'outdated'
  | 'not_installed'
  | 'not_found'
  | 'broken'

export type OpenArtifactsAgentIntegration = {
  id: OpenArtifactsInstallableAgentId
  title: string
  found: boolean
  state: OpenArtifactsAgentInstallState
  version: string | null
  actions: OpenArtifactsAgentAction[]
  note?: string
}

export type OpenArtifactsAgentIntegrationsSnapshot = {
  runtimeVersion: string | null
  available: boolean
  agents: OpenArtifactsAgentIntegration[]
  nodeWarning?: string
  error?: string
}

export type OpenArtifactsAgentManageResult = {
  ok: boolean
  id: OpenArtifactsInstallableAgentId
  action: OpenArtifactsAgentAction
  snapshot: OpenArtifactsAgentIntegrationsSnapshot
  error?: string
}

export type OpenArtifactsNativeBinding = {
  harness: OpenArtifactsNativeHarness
  sessionId: string
}

/** Maps a Herdr terminal/transcript engine name to its canonical Open Artifacts harness ID. */
export function mapHerdrEngineToOpenArtifactsHarness(
  engine: string | null | undefined,
): OpenArtifactsNativeHarness | null {
  if (!engine) return null
  switch (engine.trim().toLowerCase()) {
    case 'claude':
    case 'claude-code':
      return 'claude-code'
    case 'codex':
      return 'codex'
    case 'agy':
    case 'antigravity':
      return 'antigravity'
    case 'pi':
      return 'pi'
    case 'vela':
      return OPEN_ARTIFACTS_HARNESS_NAME
    default:
      return null
  }
}

export type OpenArtifactsConnectionState =
  | 'connected'
  | 'offline'
  | 'disabled'
  | 'error'

export type OpenArtifactsStatus = {
  state: OpenArtifactsConnectionState
  version: string | null
  daemonUrl: string | null
  features: string[]
  embedOrigins: string[]
  /** True when a bundled or installed runtime can start the local service. */
  canStart?: boolean
  error?: string
}

export type OpenArtifactsTheme = {
  scheme: 'light' | 'dark'
  /** Optional `#rrggbb` accent hex color synced into `--open-artifacts-accent`. */
  accent?: string
}

export type OpenArtifactsSessionStatus = 'idle' | 'running'

export type OpenArtifactsSessionCaller = {
  session?: string | null
  workspace?: string | null
  /** Optional native CLI engine session identity bound to a local Herdr terminal. */
  nativeBinding?: OpenArtifactsNativeBinding
}

export type OpenArtifactsSessionMeta = {
  title?: string
  status?: OpenArtifactsSessionStatus
}

export type OpenArtifactsAttachResult = {
  key: string
  inboxCount: number
}

type OpenArtifactsRemotePage = {
  type: string
  origins: string[]
}

export type OpenArtifactsRemoteRequest = {
  origin: string
  type: string
  title?: string
}

export type OpenArtifactsViewResult = {
  session: string | null
  /** Stable `open-artifacts://artifact/<id>` link. */
  url: string
  /** Local Shell URL (`http://127.0.0.1:<port>/a/<id>`). */
  viewUrl: string
  /** Ticketed Shell URL (`http://127.0.0.1:<port>/a/<id>?oa_view=<ticket>`). */
  embedUrl: string
  /** One-time view ticket used for `sendShellCommand(view, cmd)`. */
  view?: string
  title?: string
  remote?: OpenArtifactsRemotePage
}

type OpenArtifactsArtifact = {
  url: string
  id: string
  title: string
  type: string
  viewUrl: string | null
  publicUrl: string | null
  thumbnail: string | null
  updatedAt: string
  /** Optional local filesystem root directory reported by the daemon (used to suppress duplicate sub-file cards). */
  root?: string | null
}

export type OpenArtifactsArtifactCard = OpenArtifactsArtifact & {
  /** Owning Open Artifacts harness name reported by the daemon (e.g. `vela`, `claude-code`, `codex`, `antigravity`, `pi`). */
  ownerHarness?: string | null
  session: string | null
  workspace: string | null
  author?: string
  paths?: string[]
}

type OpenArtifactsArtifactChange = 'created' | 'updated' | 'removed'

export type OpenArtifactsArtifactReport = {
  /** Owning Open Artifacts harness name reported by the daemon when known. */
  ownerHarness?: string | null
  session: string | null
  workspace: string | null
  artifact: OpenArtifactsArtifact
  change: OpenArtifactsArtifactChange
  author?: string
  paths?: string[]
}

export type OpenArtifactsHostCaps = {
  sessions?: boolean
  toolbar?: boolean
  artifacts?: boolean
  switcher?: boolean
  home?: boolean
  browser?: boolean
}

export type OpenArtifactsHostDestination = {
  id: string
  label: string
}

export type OpenArtifactsHostHelloCommand = {
  openArtifacts: 'host_hello'
  caps: OpenArtifactsHostCaps
  agentName?: string
  harness?: string
  protocol?: number
  theme?: OpenArtifactsTheme
  destinations?: OpenArtifactsHostDestination[]
  sidebar?: boolean
}

export type OpenArtifactsShellCommand =
  | OpenArtifactsHostHelloCommand
  | {
      openArtifacts: 'goto'
      hash: string
    }
  | {
      openArtifacts: 'embed_input'
      input: unknown
    }

type OpenArtifactsSavedState =
  | 'saved'
  | 'saving'
  | 'unsaved'
  | 'reconnecting'
  | 'readonly'
  | 'waiting'

export type OpenArtifactsShellEvent =
  | {
      openArtifacts: 'shell_hello'
      version: string
      protocol: number
      artifact: string
      id: string
      title: string
      type: string
    }
  | {
      openArtifacts: 'shell_ready'
      artifact: string
    }
  | {
      openArtifacts: 'new_session'
      prompt: string
      artifact: string
    }
  | {
      openArtifacts: 'open_session'
      session: string | null
      harness: string
    }
  | {
      openArtifacts: 'close'
    }
  | {
      openArtifacts: 'place'
      artifact: string
      hash: string
    }
  | {
      openArtifacts: 'comment_summon'
      text: string
    }
  | {
      openArtifacts: 'open_external'
      url: string
    }
  | {
      openArtifacts: 'sidebar'
      show: boolean
    }
  | {
      openArtifacts: 'open_browser'
      url: string
    }
  | {
      openArtifacts: 'saved_file'
      path: string
    }
  | {
      openArtifacts: 'saved'
      state: OpenArtifactsSavedState | null
      leaveLosesWork: boolean
    }
  | {
      openArtifacts: 'model_use'
      artifact: string
      source: string
      running: number
      calls: number
      tokens: number | null
      approx: boolean
    }
  | {
      openArtifacts: 'model_notice'
      artifact: string
      source: string
      scope: 'type' | 'all'
    }
  | {
      openArtifacts: 'embed_size'
      height: number | null
    }
  | {
      openArtifacts: 'embed_emit'
      data: unknown
    }

/**
 * Turn-time artifact selection context returned by `view.context`.
 * Inject `promptBlock` ONLY into user turn messages, never into system prompts.
 */
export type OpenArtifactsContextResult = {
  url: string
  at: string | null
  context: unknown | null
  changed: boolean
  promptBlock: string
}

export type OpenArtifactsListFilter = {
  session?: string
  workspace?: string
}

export type OpenArtifactsReconnectOptions = {
  /** When true, asks the kit to start a local daemon if none is running. */
  start?: boolean
}

export type OpenArtifactsEvent =
  | { type: 'status'; status: OpenArtifactsStatus }
  | { type: 'artifact'; report: OpenArtifactsArtifactReport }
  | { type: 'open'; request: OpenArtifactsViewResult }
  | {
      type: 'shell'
      view: string
      session: string | null
      event: OpenArtifactsShellEvent
    }
  | { type: 'view_context'; url: string; id: string; at: string }
  | { type: 'embed_origins'; origins: string[] }

export type OpenArtifactsRequest =
  | { method: 'getStatus' }
  | { method: 'listArtifacts'; filter?: OpenArtifactsListFilter }
  | { method: 'view'; url: string }
  | {
      method: 'sendShellCommand'
      view: string
      command: OpenArtifactsShellCommand
    }
  | {
      method: 'getContext'
      url: string
      caller?: OpenArtifactsSessionCaller
    }
  | { method: 'reconnect'; options?: OpenArtifactsReconnectOptions }
  | {
      method: 'attachSession'
      caller: OpenArtifactsSessionCaller
      meta?: OpenArtifactsSessionMeta
    }
  | { method: 'detachSession'; caller: OpenArtifactsSessionCaller }
  | {
      method: 'setSessionStatus'
      caller: OpenArtifactsSessionCaller
      status: OpenArtifactsSessionStatus
    }
  | { method: 'setTheme'; theme: OpenArtifactsTheme }
  | { method: 'listAgentIntegrations' }
  | {
      method: 'manageAgentIntegration'
      id: OpenArtifactsInstallableAgentId
      action: OpenArtifactsAgentAction
    }

export interface OpenArtifactsAgentBridge {
  listAgentIntegrations(): Promise<OpenArtifactsAgentIntegrationsSnapshot>
  manageAgentIntegration(
    id: OpenArtifactsInstallableAgentId,
    action: OpenArtifactsAgentAction,
  ): Promise<OpenArtifactsAgentManageResult>
}

export interface OpenArtifactsClientBridge {
  getStatus(): Promise<OpenArtifactsStatus>
  listArtifacts(
    filter?: OpenArtifactsListFilter,
  ): Promise<OpenArtifactsArtifactCard[]>
  view(url: string): Promise<OpenArtifactsViewResult>
  sendShellCommand(
    view: string,
    command: OpenArtifactsShellCommand,
  ): Promise<void>
  getContext(
    url: string,
    caller?: OpenArtifactsSessionCaller,
  ): Promise<OpenArtifactsContextResult>
  reconnect(
    options?: OpenArtifactsReconnectOptions,
  ): Promise<OpenArtifactsStatus>
  attachSession(
    caller: OpenArtifactsSessionCaller,
    meta?: OpenArtifactsSessionMeta,
  ): Promise<OpenArtifactsAttachResult>
  detachSession(caller: OpenArtifactsSessionCaller): Promise<void>
  setSessionStatus(
    caller: OpenArtifactsSessionCaller,
    status: OpenArtifactsSessionStatus,
  ): Promise<void>
  setTheme(theme: OpenArtifactsTheme): Promise<void>
}

export interface OpenArtifactsBridge
  extends OpenArtifactsClientBridge,
    OpenArtifactsAgentBridge {
  onEvent(listener: (event: OpenArtifactsEvent) => void): () => void
}

const HEX_ACCENT_RE = /^#[0-9a-fA-F]{6}$/

export type ParsedOpenArtifactsSession =
  | { kind: 'vela'; sessionId: string }
  | { kind: 'herdr'; address: string }

/** Formats a Vela Project session id for Open Artifacts `session.attach`. */
export function formatVelaOpenArtifactsSession(sessionId: string): string {
  return `${OPEN_ARTIFACTS_VELA_SESSION_PREFIX}${sessionId}`
}

/** Formats a Herdr terminal address for Open Artifacts `session.attach`. */
export function formatHerdrOpenArtifactsSession(address: string): string {
  return `${OPEN_ARTIFACTS_HERDR_SESSION_PREFIX}${address}`
}

/** Parses a Vela-encoded Open Artifacts session key back to its routing target. */
export function parseOpenArtifactsSession(
  raw: string | null | undefined,
): ParsedOpenArtifactsSession | null {
  if (typeof raw !== 'string') return null
  if (raw.startsWith(OPEN_ARTIFACTS_VELA_SESSION_PREFIX)) {
    const sessionId = raw.slice(OPEN_ARTIFACTS_VELA_SESSION_PREFIX.length)
    return sessionId.length > 0 ? { kind: 'vela', sessionId } : null
  }
  if (raw.startsWith(OPEN_ARTIFACTS_HERDR_SESSION_PREFIX)) {
    const address = raw.slice(OPEN_ARTIFACTS_HERDR_SESSION_PREFIX.length)
    return address.length > 0 ? { kind: 'herdr', address } : null
  }
  return null
}

/** True when `value` is a canonical `#rrggbb` accent hex color accepted by Shell. */
export function isValidOpenArtifactsThemeAccent(value: string): boolean {
  return HEX_ACCENT_RE.test(value)
}

/**
 * Builds Vela's standard `host_hello` payload for `embed.mode: 'view'`:
 * hides Shell close/switcher chrome, delegates browser opens, and syncs theme.
 */
export function buildVelaHostHello(
  theme?: OpenArtifactsTheme,
  capsOverrides?: Partial<OpenArtifactsHostCaps>,
): OpenArtifactsHostHelloCommand {
  const safeTheme: OpenArtifactsTheme | undefined = theme
    ? {
        scheme: theme.scheme,
        ...(theme.accent && isValidOpenArtifactsThemeAccent(theme.accent)
          ? { accent: theme.accent.toLowerCase() }
          : {}),
      }
    : undefined
  return {
    openArtifacts: 'host_hello',
    protocol: OPEN_ARTIFACTS_HOST_PROTOCOL,
    harness: OPEN_ARTIFACTS_HARNESS_NAME,
    agentName: OPEN_ARTIFACTS_AGENT_NAME,
    caps: {
      toolbar: true,
      switcher: true,
      browser: true,
      sessions: true,
      ...capsOverrides,
    },
    ...(safeTheme ? { theme: safeTheme } : {}),
  }
}
