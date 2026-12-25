/** Serializable Herdr protocol types and IPC contract shared across Electron processes. */

import type { Message, MessageToolCall } from './bridge-messages.ts'
import type {
  CanonicalLiveTurn,
  CanonicalTurn,
  HerdrLaunchAgentIntent,
  HerdrSidebarTree,
} from './herdr-canonical.ts'
import type {
  HerdrArchivedChat,
  HerdrExtrasBridge,
  HerdrExtrasRequest,
  HerdrScheduledSend,
} from './herdr-extras.ts'
import type {
  HerdrApprovalSnapshot,
  HerdrResolveApprovalInput,
  HerdrResolveApprovalResult,
  HerdrSideChatAskInput,
  HerdrSideChatAskResult,
  HerdrSideChatCancelInput,
  HerdrSideChatCloseInput,
} from './herdr-interactions.ts'
import {
  DEFAULT_HERDR_SETTINGS,
  type HerdrAgyHostContextHookAction,
  type HerdrAgyHostContextHookResult,
  type HerdrAgyHostContextHookStatus,
  type HerdrMachineAddInput,
  type HerdrMachineRenameInput,
  type HerdrSettings,
  type HerdrSpaceRenameInput,
} from './herdr-machines.ts'
import type {
  HerdrModelChangeInput,
  HerdrModelChangeResult,
  HerdrModelState,
} from './herdr-model.ts'
import {
  HERDR_MAX_QUEUE_ATTACHMENTS,
  HERDR_MAX_QUEUE_ITEMS,
  type HerdrEnqueueMessageInput,
  type HerdrQueuedItemSummary,
  type HerdrQueueItemInput,
  type HerdrSendQueuedNowInput,
  type HerdrSendQueuedNowResult,
  type HerdrSteerMessageInput,
  type HerdrSteerMessageResult,
  type HerdrTakenQueuedItem,
  type HerdrTerminalQueueState,
} from './herdr-queue.ts'
import type * as HerdrRewind from './herdr-rewind.ts'
import type { OutputImage } from './images.ts'

export type * from './herdr-extras.ts'
export type * from './herdr-interactions.ts'
export type * from './herdr-machines.ts'
export type * from './herdr-model.ts'
export type * from './herdr-queue.ts'
export type * from './herdr-rewind.ts'
export {
  HERDR_ATTACH_CONTROL,
  HERDR_ATTACH_EVENT,
  HERDR_HOST_CONTEXT_HOOK,
  HERDR_LIVE_PREVIEW,
  HERDR_NAVIGATE_TERMINAL,
  HERDR_REQUEST,
  HERDR_SNAPSHOT,
  HERDR_TRANSCRIPT_UPDATE,
} from './protocol/methods.ts'
export {
  DEFAULT_HERDR_SETTINGS,
  HERDR_MAX_QUEUE_ATTACHMENTS,
  HERDR_MAX_QUEUE_ITEMS,
}

/** Maximum raw byte length accepted by `terminal.put` (8 MiB). */
export const HERDR_MAX_PUT_BYTES = 8 * 1024 * 1024

export const HERDR_APP_DOC = 'herdr-app'
export const HERDR_SPACE_LABEL = 'herdr.space'
export const HERDR_TAB_LABEL = 'herdr.tab'
export const HERDR_SEEN_LABEL = 'herdr.seen'
export const HERDR_PINNED_LABEL = 'herdr.pinned'
export const HERDR_GUI_LAUNCH_LABEL = 'vela.gui'
export const HERDR_TITLE_LABEL = 'vela.title'

export type HerdrConnectionState =
  | 'connected'
  | 'disconnected'
  | 'unavailable'
  | 'disabled'

export type HerdrStatus = {
  state: string
  app?: string
  title?: string
  msg?: string
  kind?: string | null
  progress?: number | null
}

export type HerdrForeground = {
  pid: number
  name: string
  argv: string[]
  cwd: string
}

export type HerdrFirstMessage = {
  sent: boolean
  reason?: string | null
  started?: boolean | null
  turn?: number | null
}

export type HerdrTerminal = {
  address: string
  machine: string | null
  engine: string | null
  name: string | null
  title: string
  labels: Record<string, string>
  argv: string[]
  cwd: string
  state: string
  created_ms: number
  finished_ms: number | null
  pid: number | null
  parent: string | null
  cols: number
  rows: number
  keep: boolean
  reason: string | null
  exit_code: number | null
  signal: number | null
  turn: number
  reported: boolean
  status: HerdrStatus | null
  status_ms: number | null
  records: Record<string, HerdrStatus>
  foreground: HerdrForeground | null
  first_message: HerdrFirstMessage | null
  template: string | null
  identity: string
}

export type HerdrMachine = {
  name: string
  target: string
  id: string
  host: string
  version: string
  state: string
  session: string | null
  temporary: boolean
  via: boolean
  since_ms: number | null
  why: string | null
  keeps_running_after_logout?: boolean | null
  logout_linger_user?: string | null
}

export type HerdrTabPane = {
  paneId: string
  title?: string
}

export type HerdrTab = {
  id: string
  name: string
  /** Terminal addresses, prefixed with `<machine>/` for remote docs. */
  terminals: string[]
  /** Pane metadata keyed by qualified terminal address (when parsed from `herdr-app` doc). */
  panes?: Record<string, HerdrTabPane>
}

export type HerdrSpace = {
  id: string
  name: string
  folder: string | null
  tabs: HerdrTab[]
}

export type HerdrAppDoc = {
  machine: string | null
  version: number
  spaces: HerdrSpace[]
}

export type HerdrTemplate = {
  name: string
  description: string
  command: string
  error: string | null
}

export type HerdrSnapshot = {
  connection: HerdrConnectionState
  socketPath: string | null
  version: string | null
  coreName: string | null
  features: string[]
  terminals: HerdrTerminal[]
  machines: HerdrMachine[]
  /** Keyed by `machine ?? ''` so the empty string cannot collide with a machine name. */
  docs: Record<string, HerdrAppDoc>
  templates: HerdrTemplate[]
  herdrAppAvailable: boolean
  /** Auto-resolved session titles keyed by qualified terminal address. */
  sessionTitles: Record<string, string>
  /** Host-canonical sidebar projection (machine -> space -> agent/process/shell + attention + panes). */
  sidebarTree?: HerdrSidebarTree<HerdrTerminal>
  /** Desktop-managed per-terminal follow-up message queues keyed by qualified terminal address. */
  queues?: Record<string, HerdrTerminalQueueState>
  /** Desktop-managed per-terminal scheduled prompts keyed by qualified terminal address. */
  scheduledSends?: Record<string, HerdrScheduledSend>
  /** Desktop-managed archived Herdr chats available for read-only preview and Reopen. */
  archivedChats?: HerdrArchivedChat[]
  error?: string
}

export type HerdrAttachMode = 'observe' | 'interactive'

export type HerdrAttachOptions = {
  terminal: string
  cols: number
  rows: number
  observe?: boolean
  resizeNotifications?: boolean
  history?: number
  resumed?: boolean
}

export type HerdrAttachInfo = {
  streamId: string
  terminal: HerdrTerminal
  automaticInput: boolean
  resizeNotifications: boolean
  mode: HerdrAttachMode
}

export type HerdrAttachEvent =
  | { type: 'data'; data: Uint8Array }
  | { type: 'resize'; cols: number; rows: number }
  | { type: 'closed'; reason: Record<string, unknown> | null }
  | { type: 'mode'; mode: HerdrAttachMode; cols?: number; rows?: number }

export type HerdrAttachControl =
  | {
      type: 'write'
      streamId: string
      data: string | Uint8Array
      automatic?: boolean
    }
  | { type: 'resize'; streamId: string; cols: number; rows: number }
  | { type: 'focus'; streamId: string; focused: boolean }
  | { type: 'ack'; streamId: string; bytes: number }

export type HerdrRunInput = {
  argv?: string[]
  line?: string
  cwd?: string
  env?: Record<string, string>
  labels?: Record<string, string>
  name?: string
  on?: string
  parent?: string
  keep?: boolean
  outliveParent?: boolean
  noNotify?: boolean
  rm?: boolean
  size?: { cols: number; rows: number }
  /** Optional target `Herdr.app` space ID (unqualified or `<machine>/<spaceId>`). */
  spaceId?: string
  /** Optional per-launch override for bypassing tool/sandbox permission prompts (`claude`, `codex`, `agy`). */
  bypassPermissions?: boolean
  /** Optional per-launch opt-in override for injecting Vela Desktop host context (`claude`, `codex`, `pi`, `vela`). */
  injectHostContext?: boolean
  /** Optional local-only flag: launch the agent inside a freshly created Git worktree of `cwd`. */
  worktree?: boolean
}

export type HerdrSendOptions = {
  force?: boolean
  if?: 'idle' | 'working'
  wait?: boolean
  timeout?: number
}

export type HerdrSendResult = {
  turn: number
  started: boolean | null
  status: string | null
}

export type HerdrKeysResult = {
  turn: number
  status: string | null
}

export type HerdrInterruptResult = {
  outcome: string
  key: string
}

export type HerdrPutResult = {
  path: string
  bytes: number
}

export type HerdrReadResult = {
  text: string
  complete: boolean
  how: string
  why: string | null
}

/** Main-process-only `file.read` input; never exposed directly on `HerdrBridge`. */
export type HerdrFileReadOptions = {
  path: string
  on?: string
  cwd?: string
  offset?: number
  limit?: number
}

/** Main-process-only `file.read` result; never exposed directly on `HerdrBridge`. */
export type HerdrFileReadResult = {
  text: string
  first: number
  last: number
  lines: number
}

/** Main-process-only `machine.exec` input; never exposed directly on `HerdrBridge`. */
export type HerdrExecOptions = {
  argv?: string[]
  line?: string
  on?: string
  cwd?: string
  env?: Record<string, string>
  /** Raw stdin bytes (UTF-8 if string), encoded as base64 on the wire; max 8 MiB. */
  input?: Uint8Array | string
  timeout?: number
}

/** Main-process-only `machine.exec` result; never exposed directly on `HerdrBridge`. */
export type HerdrExecResult = {
  /** UTF-8 decoded stdout (preserves NUL bytes; use `stdoutBytes` for non-UTF-8 binary). */
  stdout: string
  /** UTF-8 decoded stderr. */
  stderr: string
  /** Exact raw stdout bytes decoded from wire base64 (Node `Buffer` in main). */
  stdoutBytes: Uint8Array
  /** Exact raw stderr bytes decoded from wire base64 (Node `Buffer` in main). */
  stderrBytes: Uint8Array
  /** Original wire base64 stdout (up to 8 MiB raw). */
  stdoutBase64: string
  /** Original wire base64 stderr (up to 1 MiB raw). */
  stderrBase64: string
  code: number | null
  signal: number | null
  truncated: boolean
  timed_out: boolean
  ms: number
}

export interface HerdrAttachHandle {
  readonly terminal: HerdrTerminal
  readonly automaticInput: boolean
  readonly resizeNotifications: boolean
  write(data: string | Uint8Array, automatic?: boolean): void
  resize(cols: number, rows: number): void
  focus(focused: boolean): void
  ack(bytes: number): void
  /** Synchronously drains any output buffered in the local coalescer before closing. */
  flush?(): void
  close(): Promise<void>
}

type HerdrTranscriptEngine = 'claude' | 'agy' | 'pi' | 'codex'

export type HerdrTranscriptBinding =
  | {
      kind: 'file'
      engine: HerdrTranscriptEngine
      sessionId: string
      source: 'manual' | 'label' | 'pid' | 'lock' | 'argv'
    }
  | {
      kind: 'vela-rpc'
      engine: 'vela'
      sessionId: string
      source: 'manual' | 'label' | 'argv'
    }
  | {
      kind: 'pending'
      engine: string
      sessionId?: string
      reason: 'awaiting_transcript'
    }
  | {
      kind: 'unbound'
      engine: string
      reason: string
    }

export type HerdrTranscriptCandidate = {
  engine: HerdrTranscriptEngine | 'vela'
  sessionId: string
  path: string
  title?: string
  cwd?: string
  updatedAtMs?: number
}

export type HerdrResumeTerminalResult =
  | { resumed: true; terminal: HerdrTerminal; reused: boolean }
  | {
      resumed: false
      reason: 'not_found' | 'no_session' | 'unsupported_engine'
    }

export type HerdrContextUsage = {
  usedTokens: number
  maxTokens: number | null
  percent: number | null
}

type HerdrSlashCommandSource = 'builtin' | 'skill' | 'prompt'

export type HerdrSlashCommand = {
  name: string
  description: string
  source: HerdrSlashCommandSource
  opensTerminal?: boolean
}

export type HerdrLivePreviewPhase = 'streaming' | 'settling'

export type HerdrLivePreviewSource = 'structured' | 'pty'

export type HerdrLivePreview = {
  terminal: string
  engine: string
  /** Live preview text (<= 64 KiB UTF-8), or `null` when cleared. */
  text: string | null
  /** Optional live streaming reasoning text (<= 64 KiB UTF-8). */
  thinking?: string | null
  /** Provenance: lossless structured deltas (`daemon-rpc` / `OSC 7599`) vs Tier 2 PTY scraping. */
  source?: HerdrLivePreviewSource
  phase: HerdrLivePreviewPhase
  baseTotalLines: number
  baseLastMessageId: string | null
  turn: number
  updatedAt: number
}

export type HerdrTranscriptState<TMessage = Message> = {
  terminal: string
  binding: HerdrTranscriptBinding
  messages: TMessage[]
  canonicalTurns?: CanonicalTurn<TMessage, MessageToolCall, OutputImage>[]
  liveTurn?: CanonicalLiveTurn | null
  model?: string
  sessionTitle?: string
  effort?: string
  permissionMode?: string
  contextUsage?: HerdrContextUsage
  hasEarlier: boolean
  totalLines: number
  /** Set when pushed from a cached-session background refresh so UI does not replay history. */
  backgroundRefresh?: boolean
  error?: string
}

export type HerdrRewindResult = HerdrRewind.HerdrRewindResultOf<HerdrTerminal>
export type HerdrRewindForResendResult =
  HerdrRewind.HerdrRewindForResendResultOf<HerdrTerminal>
export type HerdrBranchResult = HerdrRewind.HerdrBranchResultOf<HerdrTerminal>

export type HerdrRequest =
  | { method: 'getSnapshot' }
  | { method: 'reconnect' }
  | { method: 'run'; input: HerdrRunInput }
  | { method: 'launchAgent'; intent: HerdrLaunchAgentIntent }
  | { method: 'resumeTerminal'; terminal: string }
  | { method: 'get'; terminal: string }
  | { method: 'kill'; terminal: string }
  | { method: 'rm'; terminal: string }
  | { method: 'label'; terminal: string; labels: Record<string, string> }
  | { method: 'rename'; terminal: string; title: string }
  | { method: 'markSeen'; terminal: string; again?: boolean }
  | { method: 'markUnread'; terminal: string }
  | { method: 'setPinned'; terminal: string; pinned: boolean }
  | {
      method: 'send'
      terminal: string
      text: string
      opts?: HerdrSendOptions
    }
  | { method: 'keys'; terminal: string; keys: string[] }
  | { method: 'interrupt'; terminal: string; timeout?: number }
  | { method: 'put'; terminal: string; name: string; dataBase64: string }
  | {
      method: 'readAttachmentImage'
      terminal: string
      path: string
      thumbnail?: boolean
    }
  | {
      method: 'readAssistantImage'
      terminal: string
      path: string
      thumbnail?: boolean
    }
  | { method: 'readScreen'; terminal: string; styled?: boolean }
  | { method: 'openInHerdr'; terminal: string }
  | { method: 'renameSpace'; input: HerdrSpaceRenameInput }
  | { method: 'machineConnect'; machine: string }
  | { method: 'machineAdd'; input: HerdrMachineAddInput }
  | { method: 'machineRename'; input: HerdrMachineRenameInput }
  | { method: 'machineRm'; machine: string }
  | { method: 'attach'; streamId: string; opts: HerdrAttachOptions }
  | { method: 'detach'; streamId: string }
  | { method: 'getTranscript'; terminal: string; watch?: boolean }
  | { method: 'unwatchTranscript'; terminal: string }
  | { method: 'loadEarlierTranscript'; terminal: string }
  | { method: 'listTranscriptCandidates'; terminal: string }
  | {
      method: 'bindTranscript'
      terminal: string
      sessionId: string
      path: string
    }
  | { method: 'getApproval'; terminal: string; probeUnreported?: boolean }
  | { method: 'resolveApproval'; input: HerdrResolveApprovalInput }
  | { method: 'setActiveTerminal'; terminal: string | null }
  | { method: 'getSettings' }
  | { method: 'saveSettings'; patch: Partial<HerdrSettings> }
  | { method: 'askSideChat'; input: HerdrSideChatAskInput }
  | { method: 'cancelSideChat'; input: HerdrSideChatCancelInput }
  | { method: 'closeSideChat'; input: HerdrSideChatCloseInput }
  | { method: 'getModelControl'; terminal: string; refresh?: boolean }
  | { method: 'applyModelChange'; input: HerdrModelChangeInput }
  | { method: 'listCommands'; terminal: string }
  | { method: 'enqueueMessage'; input: HerdrEnqueueMessageInput }
  | { method: 'steerMessage'; input: HerdrSteerMessageInput }
  | { method: 'sendQueuedNow'; input: HerdrSendQueuedNowInput }
  | { method: 'takeQueuedMessage'; input: HerdrQueueItemInput }
  | { method: 'removeQueuedMessage'; input: HerdrQueueItemInput }
  | { method: 'clearQueue'; terminal: string }
  | HerdrRewind.HerdrRewindRequest
  | HerdrExtrasRequest

/**
 * Renderer-facing Herdr contract (`window.vela.herdr`).
 * Intentionally omits raw `fileRead`, `machineExec`, and `doc.set`.
 */
export interface HerdrBridge<TMessage = unknown>
  extends HerdrExtrasBridge<
      HerdrTranscriptState<TMessage>,
      HerdrResumeTerminalResult
    >,
    HerdrRewind.HerdrRewindBridge<HerdrTerminal> {
  getSnapshot(): Promise<HerdrSnapshot>
  onSnapshot(listener: (snapshot: HerdrSnapshot) => void): () => void
  reconnect(): Promise<void>
  run(input: HerdrRunInput): Promise<HerdrTerminal>
  launchAgent?(intent: HerdrLaunchAgentIntent): Promise<HerdrTerminal>
  resumeTerminal?(terminal: string): Promise<HerdrResumeTerminalResult>
  get(terminal: string): Promise<HerdrTerminal>
  kill(terminal: string): Promise<HerdrTerminal>
  rm(terminal: string): Promise<void>
  label(
    terminal: string,
    labels: Record<string, string>,
  ): Promise<HerdrTerminal>
  rename(terminal: string, title: string): Promise<HerdrTerminal>
  markSeen(terminal: string, again?: boolean): Promise<void>
  markUnread(terminal: string): Promise<void>
  setPinned(terminal: string, pinned: boolean): Promise<HerdrTerminal>
  send(
    terminal: string,
    text: string,
    opts?: HerdrSendOptions,
  ): Promise<HerdrSendResult>
  keys(terminal: string, keys: string[]): Promise<HerdrKeysResult>
  interrupt(terminal: string, timeout?: number): Promise<HerdrInterruptResult>
  put(
    terminal: string,
    name: string,
    dataBase64: string,
  ): Promise<HerdrPutResult>
  readAttachmentImage(
    terminal: string,
    path: string,
    options?: { thumbnail?: boolean },
  ): Promise<string | undefined>
  readAssistantImage?(
    terminal: string,
    path: string,
    options?: { thumbnail?: boolean },
  ): Promise<string | undefined>
  readScreen(
    terminal: string,
    opts?: { styled?: boolean },
  ): Promise<HerdrReadResult>
  openInHerdr(terminal: string): Promise<void>
  renameSpace(input: HerdrSpaceRenameInput): Promise<void>
  machineConnect(machine: string): Promise<HerdrMachine>
  machineAdd(input: HerdrMachineAddInput): Promise<HerdrMachine>
  machineRename(input: HerdrMachineRenameInput): Promise<HerdrMachine>
  machineRm(machine: string): Promise<void>
  attach(
    opts: HerdrAttachOptions,
    onEvent: (event: HerdrAttachEvent) => void,
  ): Promise<HerdrAttachHandle>
  getTranscript(
    terminal: string,
    watch?: boolean,
  ): Promise<HerdrTranscriptState<TMessage>>
  unwatchTranscript(terminal: string): Promise<void>
  loadEarlierTranscript(
    terminal: string,
  ): Promise<HerdrTranscriptState<TMessage>>
  listTranscriptCandidates(
    terminal: string,
  ): Promise<HerdrTranscriptCandidate[]>
  bindTranscript(
    terminal: string,
    sessionId: string,
    path: string,
  ): Promise<HerdrTranscriptState<TMessage>>
  onTranscriptUpdate(
    listener: (state: HerdrTranscriptState<TMessage>) => void,
  ): () => void
  onLivePreview(listener: (preview: HerdrLivePreview) => void): () => void
  getApproval(
    terminal: string,
    opts?: { probeUnreported?: boolean },
  ): Promise<HerdrApprovalSnapshot | null>
  resolveApproval(
    input: HerdrResolveApprovalInput,
  ): Promise<HerdrResolveApprovalResult>
  setActiveTerminal(terminal: string | null): Promise<void>
  onNavigateTerminal(listener: (address: string) => void): () => void
  getSettings(): Promise<HerdrSettings>
  saveSettings(patch: Partial<HerdrSettings>): Promise<HerdrSettings>
  getHostContextHookStatus?(): Promise<HerdrAgyHostContextHookStatus>
  manageHostContextHook?(
    action: HerdrAgyHostContextHookAction,
  ): Promise<HerdrAgyHostContextHookResult>
  askSideChat(input: HerdrSideChatAskInput): Promise<HerdrSideChatAskResult>
  cancelSideChat(input: HerdrSideChatCancelInput): Promise<void>
  closeSideChat(input: HerdrSideChatCloseInput): Promise<void>
  getModelControl(
    terminal: string,
    refresh?: boolean,
  ): Promise<HerdrModelState | null>
  applyModelChange(
    input: HerdrModelChangeInput,
  ): Promise<HerdrModelChangeResult>
  listCommands(terminal: string): Promise<HerdrSlashCommand[]>
  enqueueMessage(
    input: HerdrEnqueueMessageInput,
  ): Promise<HerdrQueuedItemSummary>
  steerMessage(input: HerdrSteerMessageInput): Promise<HerdrSteerMessageResult>
  sendQueuedNow(
    input: HerdrSendQueuedNowInput,
  ): Promise<HerdrSendQueuedNowResult>
  takeQueuedMessage(
    input: HerdrQueueItemInput,
  ): Promise<HerdrTakenQueuedItem | null>
  removeQueuedMessage(input: HerdrQueueItemInput): Promise<boolean>
  clearQueue(terminal: string): Promise<void>
}

const ENGINE_ALIASES: Readonly<Record<string, string>> = {
  'claude-code': 'claude',
  antigravity: 'agy',
  'kimi-code': 'kimi',
  'qwen-code': 'qwen',
  'grok-build': 'grok',
  'command-code': 'cmd',
  commandcode: 'cmd',
}

/** Normalizes a reported OSC 7501 app name or executable path to a canonical engine id. */
export function normalizeHerdrEngine(
  raw: string | null | undefined,
): string | null {
  if (!raw) return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  const normalized = trimmed.replaceAll('\\', '/')
  const base = normalized.slice(normalized.lastIndexOf('/') + 1)
  const stripped = base
    .replace(/^-+/, '')
    .replace(/\.(?:exe|cmd|js|mjs|cjs)$/i, '')
    .toLowerCase()
  if (!stripped) return null
  return Object.hasOwn(ENGINE_ALIASES, stripped)
    ? ENGINE_ALIASES[stripped]!
    : stripped
}

const WRAPPER_SHELLS = new Set([
  'sh',
  'zsh',
  'bash',
  'dash',
  'ksh',
  'ash',
  'fish',
])
const SHELL_C_FLAG_RE = /^-[a-zA-Z]*c[a-zA-Z]*$/
const SHELL_WRAPPER_ARGS_RE = /\$(?:[@*1]|argv\b)/

/**
 * Unwraps `Herdr.app`'s shell-wrapped launch argv (`[shell, '-lic'|'-c', script, arg0, cmd, ...]`)
 * back to `[cmd, ...]`, while leaving plain interactive shells (`['/bin/zsh', '-li']`)
 * and direct `sh -c <script>` invocations intact.
 */
export function unwrapHerdrShellArgv(
  argv: readonly string[],
): readonly string[] {
  if (argv.length < 5) return argv
  const shell = normalizeHerdrEngine(argv[0])
  if (!shell || !WRAPPER_SHELLS.has(shell)) return argv
  const flag = argv[1]
  const script = argv[2]
  if (!flag || !SHELL_C_FLAG_RE.test(flag)) return argv
  if (!script || !SHELL_WRAPPER_ARGS_RE.test(script)) return argv
  return argv.slice(4)
}

/** Extracts the `<machine>` prefix from a remote terminal address (`rohan/t7`), or `null` for local. */
export function terminalMachineOf(address: string): string | null {
  const slash = address.indexOf('/')
  return slash > 0 ? address.slice(0, slash) : null
}

const DEFAULT_NUMERIC_TAB_NAME_RE = /^\d+$/

/**
 * Looks up a terminal's `Herdr.app` layout entry (pane metadata and enclosing tab).
 * When `localOnly` is true, inspects only the local `Herdr.app` doc (`docs['']`),
 * which already holds qualified remote addresses for remote panes opened locally.
 */
export function findHerdrDocEntry(
  address: string,
  machine: string | null,
  docs: Readonly<Record<string, HerdrAppDoc>> | undefined,
  localOnly = false,
):
  | { docKey: string; space: HerdrSpace; pane?: HerdrTabPane; tab: HerdrTab }
  | undefined {
  if (!docs) return undefined
  const machineKey = machine ?? ''
  const order = localOnly ? [''] : machineKey === '' ? [''] : [machineKey, '']
  for (const key of order) {
    const doc = docs[key]
    if (!doc) continue
    for (const space of doc.spaces) {
      for (const tab of space.tabs) {
        const pane = tab.panes?.[address]
        if (pane || tab.terminals.includes(address)) {
          return { docKey: key, space, pane, tab }
        }
      }
    }
  }
  return undefined
}

/**
 * Resolves an explicit `Herdr.app` pane or single-pane tab title for `terminal`.
 * Multi-pane tabs only use per-pane `node.title`; single-pane tabs fall back to
 * `tab.name` when non-empty and not an auto-numbered default (`"1"`, `"2"`, …).
 */
export function resolveHerdrDocTitle(
  terminal: Pick<HerdrTerminal, 'address' | 'machine'>,
  snapshot?: Pick<HerdrSnapshot, 'docs'>,
): string | undefined {
  const entry = findHerdrDocEntry(
    terminal.address,
    terminal.machine,
    snapshot?.docs,
  )
  if (!entry) return undefined
  const paneTitle = entry.pane?.title?.trim()
  if (paneTitle) return paneTitle
  if (entry.tab.terminals.length === 1) {
    const tabName = entry.tab.name.trim()
    if (tabName && !DEFAULT_NUMERIC_TAB_NAME_RE.test(tabName)) return tabName
  }
  return undefined
}
