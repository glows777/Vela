/**
 * Pure request validation, dispatch, and attach-stream registry for `window.vela.herdr`.
 * Kept free of `electron` imports so unit tests can exercise it directly under Bun.
 */

import type {
  HerdrApprovalAction,
  HerdrAttachEvent,
  HerdrAttachHandle,
  HerdrAttachInfo,
  HerdrAttachOptions,
  HerdrResolveApprovalInput,
  HerdrRunInput,
  HerdrSendOptions,
  HerdrSettings,
  HerdrSideChatAskInput,
  HerdrSideChatCancelInput,
  HerdrSideChatCloseInput,
  HerdrTerminal,
} from '../../shared/herdr.ts'
import type { SessionDiffOptions } from '../../shared/worktree.ts'
import { getHerdrApproval, resolveHerdrApproval } from './approval-service.ts'
import type { HerdrClient } from './client.ts'
import { validatePutPayload } from './commands.ts'
import { readHerdrTerminalDiff } from './diff.ts'
import { MAX_FRAME_PAYLOAD_BYTES } from './framing.ts'
import type { SeenTracker } from './labels.ts'
import { type HerdrLaunchOptions, launchHerdrTerminal } from './launch.ts'
import { isRecord } from './model.ts'
import {
  dispatchHerdrModelRequest,
  type HerdrModelServiceLike,
} from './model-ipc.ts'
import { openTerminalInHerdr, renameHerdrTerminal } from './open-herdr.ts'
import type { HerdrSideChatService } from './side-chat.ts'
import { SIDE_CHAT_MAX_QUESTION_CHARS } from './side-chat-engines.ts'
import {
  dispatchHerdrListCommands,
  type HerdrSlashCommandServiceLike,
  shouldCloseMentionForAddress,
} from './slash-commands.ts'
import type { HerdrTranscriptService } from './transcript-service.ts'

const MAX_TERMINAL_LENGTH = 256
const MAX_STREAM_ID_LENGTH = 128
const MAX_LABEL_COUNT = 64
const MAX_LABEL_KEY_LENGTH = 256
const MAX_LABEL_VALUE_LENGTH = 16 * 1024
const MAX_TEXT_LENGTH = 1024 * 1024
const MAX_KEYS_COUNT = 1024
const MAX_KEY_LENGTH = 64
const MAX_ARGV_COUNT = 256
const MAX_HISTORY_LINES = 1_000_000
// biome-ignore lint/suspicious/noControlCharactersInRegex: reject NUL and C0 controls in identifiers
const CONTROL_CHARS = /[\x00-\x1f\x7f]/
const TRAILING_MENTION_RE = /(?:^|\s)@\S+$/

/** Appends a trailing space when a non-slash prompt ends with `@mention` so CLI autocomplete does not swallow Enter. */
export function closeMention(text: string): string {
  const trimmed = text.trimEnd()
  if (!trimmed || trimmed.trimStart().startsWith('/')) return text
  if (!TRAILING_MENTION_RE.test(trimmed)) return text
  return text[trimmed.length] === ' ' ? text : `${trimmed} `
}

function assertString(value: unknown, name: string, maxLen: number): string {
  if (typeof value !== 'string') throw new TypeError(`${name} must be a string`)
  if (value.length > maxLen) {
    throw new RangeError(`${name} exceeds ${maxLen} characters`)
  }
  return value
}

function assertIdentifier(
  value: unknown,
  name: string,
  maxLen: number,
): string {
  const text = assertString(value, name, maxLen)
  if (text.length === 0 || CONTROL_CHARS.test(text)) {
    throw new TypeError(`${name} must be a non-empty valid identifier`)
  }
  return text
}

function assertTerminal(value: unknown): string {
  return assertIdentifier(value, 'terminal', MAX_TERMINAL_LENGTH)
}

function assertOptionalString(
  value: unknown,
  name: string,
  maxLen = 4096,
): string | undefined {
  return value === undefined ? undefined : assertString(value, name, maxLen)
}

function assertOptionalBoolean(
  value: unknown,
  name: string,
): boolean | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'boolean') {
    throw new TypeError(`${name} must be a boolean`)
  }
  return value
}

function assertIntRange(
  value: unknown,
  name: string,
  min: number,
  max: number,
): number {
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < min ||
    value > max
  ) {
    throw new RangeError(`${name} must be an integer in [${min}, ${max}]`)
  }
  return value
}

function assertOptionalTimeout(value: unknown): number | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new RangeError('timeout must be a non-negative finite number')
  }
  return value
}

function assertStringRecord(
  value: unknown,
  name: string,
  maxKeys: number,
  maxKeyLen: number,
  maxValLen: number,
): Record<string, string> {
  if (!isRecord(value)) throw new TypeError(`${name} must be an object`)
  const entries = Object.entries(value)
  if (entries.length > maxKeys) {
    throw new RangeError(`${name} exceeds ${maxKeys} entries`)
  }
  const out: Record<string, string> = {}
  for (const [k, v] of entries) {
    if (k.length === 0 || k.length > maxKeyLen || CONTROL_CHARS.test(k)) {
      throw new TypeError(`Invalid key in ${name}`)
    }
    out[k] = assertString(v, `${name}.${k}`, maxValLen)
  }
  return out
}

function assertRunInput(value: unknown): HerdrRunInput {
  if (!isRecord(value)) throw new TypeError('run input must be an object')
  const out: HerdrRunInput = {}
  if (value.argv !== undefined) {
    if (!Array.isArray(value.argv) || value.argv.length > MAX_ARGV_COUNT) {
      throw new TypeError('argv must be an array of strings')
    }
    out.argv = value.argv.map((arg, i) =>
      assertString(arg, `argv[${i}]`, MAX_LABEL_VALUE_LENGTH),
    )
  }
  const line = assertOptionalString(value.line, 'line', MAX_TEXT_LENGTH)
  if (line !== undefined) out.line = line
  const cwd = assertOptionalString(value.cwd, 'cwd', 4096)
  if (cwd !== undefined) out.cwd = cwd
  if (value.env !== undefined) {
    out.env = assertStringRecord(value.env, 'env', 128, 256, 32 * 1024)
  }
  if (value.labels !== undefined) {
    out.labels = assertStringRecord(
      value.labels,
      'labels',
      MAX_LABEL_COUNT,
      MAX_LABEL_KEY_LENGTH,
      MAX_LABEL_VALUE_LENGTH,
    )
  }
  const name = assertOptionalString(value.name, 'name', 256)
  if (name !== undefined) out.name = name
  const on = assertOptionalString(value.on, 'on', 256)
  if (on !== undefined) out.on = on
  const parent = assertOptionalString(
    value.parent,
    'parent',
    MAX_TERMINAL_LENGTH,
  )
  if (parent !== undefined) out.parent = parent
  const keep = assertOptionalBoolean(value.keep, 'keep')
  if (keep !== undefined) out.keep = keep
  const outliveParent = assertOptionalBoolean(
    value.outliveParent,
    'outliveParent',
  )
  if (outliveParent !== undefined) out.outliveParent = outliveParent
  const noNotify = assertOptionalBoolean(value.noNotify, 'noNotify')
  if (noNotify !== undefined) out.noNotify = noNotify
  const rm = assertOptionalBoolean(value.rm, 'rm')
  if (rm !== undefined) out.rm = rm
  if (value.size !== undefined) {
    if (!isRecord(value.size)) throw new TypeError('size must be an object')
    out.size = {
      cols: assertIntRange(value.size.cols, 'size.cols', 1, 65_535),
      rows: assertIntRange(value.size.rows, 'size.rows', 1, 65_535),
    }
  }
  const spaceId = assertOptionalString(value.spaceId, 'spaceId', 256)
  if (spaceId !== undefined) out.spaceId = spaceId
  return out
}

function assertSendOptions(value: unknown): HerdrSendOptions | undefined {
  if (value === undefined) return undefined
  if (!isRecord(value)) throw new TypeError('send opts must be an object')
  const out: HerdrSendOptions = {}
  const force = assertOptionalBoolean(value.force, 'force')
  if (force !== undefined) out.force = force
  if (value.if !== undefined) {
    if (value.if !== 'idle' && value.if !== 'working') {
      throw new TypeError("opts.if must be 'idle' or 'working'")
    }
    out.if = value.if
  }
  const wait = assertOptionalBoolean(value.wait, 'wait')
  if (wait !== undefined) out.wait = wait
  const timeout = assertOptionalTimeout(value.timeout)
  if (timeout !== undefined) out.timeout = timeout
  return out
}

function assertAttachOptions(value: unknown): HerdrAttachOptions {
  if (!isRecord(value)) throw new TypeError('attach opts must be an object')
  const out: HerdrAttachOptions = {
    terminal: assertTerminal(value.terminal),
    cols: assertIntRange(value.cols, 'cols', 1, 65_535),
    rows: assertIntRange(value.rows, 'rows', 1, 65_535),
  }
  const observe = assertOptionalBoolean(value.observe, 'observe')
  if (observe !== undefined) out.observe = observe
  const resizeNotifications = assertOptionalBoolean(
    value.resizeNotifications,
    'resizeNotifications',
  )
  if (resizeNotifications !== undefined) {
    out.resizeNotifications = resizeNotifications
  }
  if (value.history !== undefined) {
    out.history = assertIntRange(value.history, 'history', 0, MAX_HISTORY_LINES)
  }
  const resumed = assertOptionalBoolean(value.resumed, 'resumed')
  if (resumed !== undefined) out.resumed = resumed
  return out
}

function assertPutName(value: unknown): string {
  const name = assertIdentifier(value, 'name', 256)
  if (
    name.includes('/') ||
    name.includes('\\') ||
    name === '.' ||
    name === '..'
  ) {
    throw new TypeError('put name must be a plain filename')
  }
  return name
}

function assertDiffOptions(value: unknown): SessionDiffOptions {
  if (!isRecord(value)) throw new TypeError('diff options must be an object')
  if (value.scope !== 'working' && value.scope !== 'branch') {
    throw new TypeError("diff options.scope must be 'working' or 'branch'")
  }
  const out: SessionDiffOptions = { scope: value.scope }
  if (value.path !== undefined) {
    out.path = assertIdentifier(value.path, 'diff.path', 4096)
  }
  return out
}

function assertAttachPayload(value: unknown): string | Uint8Array {
  if (typeof value === 'string') {
    if (Buffer.byteLength(value, 'utf8') > MAX_FRAME_PAYLOAD_BYTES) {
      throw new RangeError('attach write payload exceeds frame limit')
    }
    return value
  }
  if (value instanceof Uint8Array) {
    if (value.byteLength > MAX_FRAME_PAYLOAD_BYTES) {
      throw new RangeError('attach write payload exceeds frame limit')
    }
    return value
  }
  throw new TypeError('attach write payload must be a string or Uint8Array')
}

function assertResolveApprovalInput(value: unknown): HerdrResolveApprovalInput {
  if (!isRecord(value)) {
    throw new TypeError('resolveApproval input must be an object')
  }
  const terminal = assertTerminal(value.terminal)
  const rawPid = value.expectedForegroundPid
  if (
    rawPid !== null &&
    (typeof rawPid !== 'number' || !Number.isSafeInteger(rawPid) || rawPid <= 0)
  ) {
    throw new TypeError(
      'expectedForegroundPid must be null or a positive integer',
    )
  }
  const rawTurn = value.expectedTurn
  if (
    typeof rawTurn !== 'number' ||
    !Number.isSafeInteger(rawTurn) ||
    rawTurn < 0
  ) {
    throw new TypeError('expectedTurn must be a non-negative integer')
  }
  if (!isRecord(value.action)) {
    throw new TypeError('approval action must be an object')
  }
  let action: HerdrApprovalAction
  if (value.action.kind === 'text') {
    action = {
      kind: 'text',
      text: assertString(value.action.text, 'action.text', MAX_TEXT_LENGTH),
    }
  } else if (value.action.kind === 'keys') {
    if (
      !Array.isArray(value.action.keys) ||
      value.action.keys.length === 0 ||
      value.action.keys.length > MAX_KEYS_COUNT
    ) {
      throw new TypeError('action.keys must be a non-empty array of key names')
    }
    action = {
      kind: 'keys',
      keys: value.action.keys.map((key, i) =>
        assertIdentifier(key, `action.keys[${i}]`, MAX_KEY_LENGTH),
      ),
    }
  } else {
    throw new TypeError("action.kind must be 'keys' or 'text'")
  }
  return {
    terminal,
    expectedForegroundPid: rawPid,
    expectedTurn: rawTurn,
    action,
  }
}

function assertSettingsPatch(value: unknown): Partial<HerdrSettings> {
  if (!isRecord(value)) throw new TypeError('settings patch must be an object')
  const out: Partial<HerdrSettings> = {}
  const suppress = assertOptionalBoolean(
    value.suppressWhenHerdrFrontmost,
    'suppressWhenHerdrFrontmost',
  )
  if (suppress !== undefined) out.suppressWhenHerdrFrontmost = suppress
  return out
}

function assertSideChatAskInput(value: unknown): HerdrSideChatAskInput {
  if (!isRecord(value)) {
    throw new TypeError('askSideChat input must be an object')
  }
  const terminal = assertTerminal(value.terminal)
  const rawQuestion = assertString(
    value.question,
    'question',
    SIDE_CHAT_MAX_QUESTION_CHARS * 2,
  )
  const question = rawQuestion.trim()
  if (question.length === 0 || question.length > SIDE_CHAT_MAX_QUESTION_CHARS) {
    throw new RangeError(
      `question must be 1..${SIDE_CHAT_MAX_QUESTION_CHARS} characters`,
    )
  }
  const requestId = assertIdentifier(
    value.requestId,
    'requestId',
    MAX_STREAM_ID_LENGTH,
  )
  const thread =
    value.thread === undefined
      ? undefined
      : assertIdentifier(value.thread, 'thread', MAX_STREAM_ID_LENGTH)
  return {
    terminal,
    question,
    requestId,
    ...(thread !== undefined ? { thread } : {}),
  }
}

function assertSideChatCancelInput(value: unknown): HerdrSideChatCancelInput {
  if (!isRecord(value)) {
    throw new TypeError('cancelSideChat input must be an object')
  }
  return {
    requestId: assertIdentifier(
      value.requestId,
      'requestId',
      MAX_STREAM_ID_LENGTH,
    ),
  }
}

function assertSideChatCloseInput(value: unknown): HerdrSideChatCloseInput {
  if (!isRecord(value)) {
    throw new TypeError('closeSideChat input must be an object')
  }
  return {
    thread: assertIdentifier(value.thread, 'thread', MAX_STREAM_ID_LENGTH),
  }
}

export type HerdrDispatchExtras = {
  setActiveTerminal?: (terminal: string | null) => void
  getSettings?: () => HerdrSettings
  saveSettings?: (patch: Partial<HerdrSettings>) => HerdrSettings
  sideChatService?: Pick<HerdrSideChatService, 'ask' | 'cancel' | 'close'>
  modelControlService?: HerdrModelServiceLike
  slashCommandService?: HerdrSlashCommandServiceLike
  launchOptions?: HerdrLaunchOptions
}

export type HerdrIpcSender = {
  id: number
  isDestroyed(): boolean
  sendEvent(streamId: string, event: HerdrAttachEvent): void
}

type AttachEntry = {
  senderId: number
  handle: HerdrAttachHandle
}

export class HerdrAttachRegistry {
  private readonly entries = new Map<string, AttachEntry>()

  async open(
    client: HerdrClient,
    sender: HerdrIpcSender,
    streamId: string,
    opts: HerdrAttachOptions,
  ): Promise<HerdrAttachInfo> {
    const key = `${sender.id}:${streamId}`
    if (this.entries.has(key)) {
      throw new Error(`Attach stream ${streamId} is already open`)
    }
    const handle = await client.attach(opts, {
      onData: (data) => {
        if (!sender.isDestroyed()) {
          sender.sendEvent(streamId, { type: 'data', data })
        }
      },
      onResize: (cols, rows) => {
        if (!sender.isDestroyed()) {
          sender.sendEvent(streamId, { type: 'resize', cols, rows })
        }
      },
      onMode: (mode, cols, rows) => {
        if (!sender.isDestroyed()) {
          sender.sendEvent(streamId, { type: 'mode', mode, cols, rows })
        }
      },
      onClose: (reason) => {
        this.entries.delete(key)
        if (!sender.isDestroyed()) {
          sender.sendEvent(streamId, { type: 'closed', reason })
        }
      },
    })
    if (sender.isDestroyed()) {
      await handle.close()
      throw new Error('Renderer closed before attach completed')
    }
    this.entries.set(key, { senderId: sender.id, handle })
    return {
      streamId,
      terminal: handle.terminal,
      automaticInput: handle.automaticInput,
      resizeNotifications: handle.resizeNotifications,
      mode: opts.observe ? 'observe' : 'interactive',
    }
  }

  control(senderId: number, payload: unknown): void {
    if (!isRecord(payload)) return
    const streamId =
      typeof payload.streamId === 'string' ? payload.streamId : ''
    const entry = this.entries.get(`${senderId}:${streamId}`)
    if (!entry) return
    switch (payload.type) {
      case 'write':
        entry.handle.write(
          assertAttachPayload(payload.data),
          payload.automatic === true,
        )
        return
      case 'resize':
        entry.handle.resize(
          assertIntRange(payload.cols, 'cols', 1, 65_535),
          assertIntRange(payload.rows, 'rows', 1, 65_535),
        )
        return
      case 'focus':
        if (typeof payload.focused === 'boolean') {
          entry.handle.focus(payload.focused)
        }
        return
      case 'ack':
        entry.handle.ack(assertIntRange(payload.bytes, 'bytes', 0, 0xffff_ffff))
        return
      default:
        return
    }
  }

  async close(senderId: number, streamId: string): Promise<void> {
    const key = `${senderId}:${streamId}`
    const entry = this.entries.get(key)
    if (!entry) return
    this.entries.delete(key)
    await entry.handle.close()
  }

  closeSender(senderId: number): void {
    for (const [key, entry] of this.entries) {
      if (entry.senderId !== senderId) continue
      this.entries.delete(key)
      void entry.handle.close().catch(() => {})
    }
  }

  closeAll(): void {
    const all = [...this.entries.values()]
    this.entries.clear()
    for (const entry of all) {
      void entry.handle.close().catch(() => {})
    }
  }
}

export async function dispatchHerdrRequest(
  client: HerdrClient,
  seenTracker: SeenTracker<HerdrTerminal>,
  registry: HerdrAttachRegistry,
  sender: HerdrIpcSender,
  request: unknown,
  transcriptService?: HerdrTranscriptService,
  extras?: HerdrDispatchExtras,
): Promise<unknown> {
  if (!isRecord(request) || typeof request.method !== 'string') {
    throw new TypeError('Invalid Herdr IPC request')
  }
  const findTerminal = (address: string) =>
    client.getSnapshot().terminals.find((item) => item.address === address)
  switch (request.method) {
    case 'getSnapshot':
      return client.getSnapshot()
    case 'reconnect':
      client.reconnect()
      return
    case 'run':
      return launchHerdrTerminal(
        client,
        assertRunInput(request.input),
        extras?.launchOptions,
      )
    case 'get':
      return client.get(assertTerminal(request.terminal))
    case 'kill':
      return client.kill(assertTerminal(request.terminal))
    case 'rm':
      return client.rm(assertTerminal(request.terminal))
    case 'label':
      return client.label(
        assertTerminal(request.terminal),
        assertStringRecord(
          request.labels,
          'labels',
          MAX_LABEL_COUNT,
          MAX_LABEL_KEY_LENGTH,
          MAX_LABEL_VALUE_LENGTH,
        ),
      )
    case 'rename':
      return renameHerdrTerminal(
        client,
        assertTerminal(request.terminal),
        assertString(request.title, 'title', 1024),
      )
    case 'markSeen': {
      const terminal = findTerminal(assertTerminal(request.terminal))
      const again = assertOptionalBoolean(request.again, 'again') ?? false
      if (terminal) await seenTracker.markSeen(terminal, again)
      return
    }
    case 'markUnread': {
      const terminal = findTerminal(assertTerminal(request.terminal))
      if (terminal) await seenTracker.markUnread(terminal)
      return
    }
    case 'setPinned': {
      const address = assertTerminal(request.terminal)
      if (typeof request.pinned !== 'boolean') {
        throw new TypeError('pinned must be a boolean')
      }
      return seenTracker.setPinned(address, request.pinned)
    }
    case 'send': {
      const address = assertTerminal(request.terminal)
      const raw = assertString(request.text, 'text', MAX_TEXT_LENGTH)
      const text = shouldCloseMentionForAddress(client, address)
        ? closeMention(raw)
        : raw
      const opts = assertSendOptions(request.opts)
      const result = await client.send(address, text, opts)
      transcriptService?.notifySent(address)
      return result
    }
    case 'keys': {
      const terminal = assertTerminal(request.terminal)
      if (
        !Array.isArray(request.keys) ||
        request.keys.length === 0 ||
        request.keys.length > MAX_KEYS_COUNT
      ) {
        throw new TypeError('keys must be a non-empty array of key names')
      }
      const keys = request.keys.map((key, i) =>
        assertIdentifier(key, `keys[${i}]`, MAX_KEY_LENGTH),
      )
      return client.keys(terminal, keys)
    }
    case 'interrupt':
      return client.interrupt(
        assertTerminal(request.terminal),
        assertOptionalTimeout(request.timeout),
      )
    case 'put': {
      const terminal = assertTerminal(request.terminal)
      const name = assertPutName(request.name)
      if (typeof request.dataBase64 !== 'string') {
        throw new TypeError('dataBase64 must be a string')
      }
      validatePutPayload(request.dataBase64)
      return client.put(terminal, name, request.dataBase64)
    }
    case 'readScreen':
      return client.readScreen(assertTerminal(request.terminal))
    case 'diff':
      return readHerdrTerminalDiff(
        client,
        assertTerminal(request.terminal),
        assertDiffOptions(request.options),
      )
    case 'openInHerdr':
      return openTerminalInHerdr(assertTerminal(request.terminal))
    case 'machineConnect':
      return client.machineConnect(
        assertIdentifier(request.machine, 'machine', 256),
      )
    case 'attach': {
      const streamId = assertIdentifier(
        request.streamId,
        'streamId',
        MAX_STREAM_ID_LENGTH,
      )
      return registry.open(
        client,
        sender,
        streamId,
        assertAttachOptions(request.opts),
      )
    }
    case 'detach':
      return registry.close(
        sender.id,
        assertIdentifier(request.streamId, 'streamId', MAX_STREAM_ID_LENGTH),
      )
    case 'getTranscript': {
      if (!transcriptService) {
        throw new Error('Herdr transcript service is unavailable')
      }
      return transcriptService.getTranscript(
        assertTerminal(request.terminal),
        assertOptionalBoolean(request.watch, 'watch') ?? false,
      )
    }
    case 'unwatchTranscript': {
      if (!transcriptService) return
      transcriptService.unwatch(assertTerminal(request.terminal))
      return
    }
    case 'loadEarlierTranscript': {
      if (!transcriptService) {
        throw new Error('Herdr transcript service is unavailable')
      }
      return transcriptService.loadEarlier(assertTerminal(request.terminal))
    }
    case 'listTranscriptCandidates': {
      if (!transcriptService) {
        throw new Error('Herdr transcript service is unavailable')
      }
      return transcriptService.listCandidates(assertTerminal(request.terminal))
    }
    case 'bindTranscript': {
      if (!transcriptService) {
        throw new Error('Herdr transcript service is unavailable')
      }
      return transcriptService.bindTranscript(
        assertTerminal(request.terminal),
        assertIdentifier(request.sessionId, 'sessionId', 128),
        assertString(request.path, 'path', 4096),
      )
    }
    case 'getApproval':
      return getHerdrApproval(client, assertTerminal(request.terminal))
    case 'resolveApproval':
      return resolveHerdrApproval(
        client,
        assertResolveApprovalInput(request.input),
      )
    case 'setActiveTerminal': {
      const address =
        request.terminal === null ? null : assertTerminal(request.terminal)
      extras?.setActiveTerminal?.(address)
      return
    }
    case 'getSettings':
      return (
        extras?.getSettings?.() ?? {
          suppressWhenHerdrFrontmost: true,
        }
      )
    case 'saveSettings': {
      const patch = assertSettingsPatch(request.patch)
      if (!extras?.saveSettings) {
        return {
          suppressWhenHerdrFrontmost: patch.suppressWhenHerdrFrontmost ?? true,
        }
      }
      return extras.saveSettings(patch)
    }
    case 'askSideChat': {
      const input = assertSideChatAskInput(request.input)
      if (!extras?.sideChatService) {
        return {
          ok: false,
          code: 'side_question_failed',
          message: 'Herdr side chat service is unavailable.',
        }
      }
      return extras.sideChatService.ask(input)
    }
    case 'cancelSideChat':
      extras?.sideChatService?.cancel(
        assertSideChatCancelInput(request.input).requestId,
      )
      return
    case 'closeSideChat':
      await extras?.sideChatService?.close(
        assertSideChatCloseInput(request.input).thread,
      )
      return
    case 'getModelControl':
    case 'applyModelChange':
      return dispatchHerdrModelRequest(
        extras?.modelControlService,
        request.method,
        request,
      )
    case 'listCommands':
      return dispatchHerdrListCommands(
        client,
        request,
        extras?.slashCommandService,
      )
    default:
      throw new Error(`Unsupported Herdr IPC method: ${request.method}`)
  }
}
