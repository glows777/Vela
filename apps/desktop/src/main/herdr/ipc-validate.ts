/**
 * Pure request-boundary validators for `window.vela.herdr` IPC payloads.
 * Kept free of `electron` imports so unit tests can exercise them directly under Bun.
 */

import type {
  HerdrApprovalAction,
  HerdrAttachOptions,
  HerdrResolveApprovalInput,
  HerdrRunInput,
  HerdrSendOptions,
  HerdrSettings,
  HerdrSideChatAskInput,
  HerdrSideChatCancelInput,
  HerdrSideChatCloseInput,
} from '../../shared/herdr.ts'
import type { SessionDiffOptions } from '../../shared/worktree.ts'
import { MAX_FRAME_PAYLOAD_BYTES } from './framing.ts'
import { isRecord } from './model.ts'
import { validateHerdrAddress } from './open-herdr.ts'
import { SIDE_CHAT_MAX_QUESTION_CHARS } from './side-chat-engines.ts'

const MAX_TERMINAL_LENGTH = 256
export const MAX_STREAM_ID_LENGTH = 128
export const MAX_LABEL_COUNT = 64
export const MAX_LABEL_KEY_LENGTH = 256
export const MAX_LABEL_VALUE_LENGTH = 16 * 1024
export const MAX_TEXT_LENGTH = 1024 * 1024
export const MAX_KEYS_COUNT = 1024
export const MAX_KEY_LENGTH = 64
const MAX_ARGV_COUNT = 256
const MAX_HISTORY_LINES = 1_000_000
// biome-ignore lint/suspicious/noControlCharactersInRegex: reject NUL and C0 controls in identifiers
const CONTROL_CHARS = /[\x00-\x1f\x7f]/

export function assertString(
  value: unknown,
  name: string,
  maxLen: number,
): string {
  if (typeof value !== 'string') throw new TypeError(`${name} must be a string`)
  if (value.length > maxLen) {
    throw new RangeError(`${name} exceeds ${maxLen} characters`)
  }
  return value
}

export function assertIdentifier(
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

export function assertTerminal(value: unknown): string {
  return assertIdentifier(value, 'terminal', MAX_TERMINAL_LENGTH)
}

function assertOptionalString(
  value: unknown,
  name: string,
  maxLen = 4096,
): string | undefined {
  return value === undefined ? undefined : assertString(value, name, maxLen)
}

export function assertOptionalBoolean(
  value: unknown,
  name: string,
): boolean | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'boolean') {
    throw new TypeError(`${name} must be a boolean`)
  }
  return value
}

export function assertIntRange(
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

export function assertOptionalTimeout(value: unknown): number | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new RangeError('timeout must be a non-negative finite number')
  }
  return value
}

export function assertStringRecord(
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

export function assertRunInput(value: unknown): HerdrRunInput {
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
  const bypassPermissions = assertOptionalBoolean(
    value.bypassPermissions,
    'bypassPermissions',
  )
  if (bypassPermissions !== undefined) out.bypassPermissions = bypassPermissions
  return out
}

export function assertSendOptions(
  value: unknown,
): HerdrSendOptions | undefined {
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

export function assertAttachOptions(value: unknown): HerdrAttachOptions {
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

export function assertPutName(value: unknown): string {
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

export function assertDiffOptions(value: unknown): SessionDiffOptions {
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

export function assertAttachPayload(value: unknown): string | Uint8Array {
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

export function assertResolveApprovalInput(
  value: unknown,
): HerdrResolveApprovalInput {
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

const MAX_MUTED_ENTRIES = 500
const MAX_MUTED_ENTRY_LENGTH = 512

function assertMutedList(
  value: unknown,
  field: string,
  validateItem?: (entry: string) => string,
): string[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) {
    throw new TypeError(`${field} must be an array of strings`)
  }
  if (value.length > MAX_MUTED_ENTRIES) {
    throw new RangeError(`${field} exceeds ${MAX_MUTED_ENTRIES} entries`)
  }
  const out: string[] = []
  const seen = new Set<string>()
  for (let i = 0; i < value.length; i++) {
    const raw = assertIdentifier(
      value[i],
      `${field}[${i}]`,
      MAX_MUTED_ENTRY_LENGTH,
    ).trim()
    if (!raw) throw new TypeError(`${field}[${i}] must not be empty`)
    const entry = validateItem ? validateItem(raw) : raw
    if (!seen.has(entry)) {
      seen.add(entry)
      out.push(entry)
    }
  }
  return out
}

export function assertSettingsPatch(value: unknown): Partial<HerdrSettings> {
  if (!isRecord(value)) throw new TypeError('settings patch must be an object')
  const out: Partial<HerdrSettings> = {}
  const suppress = assertOptionalBoolean(
    value.suppressWhenHerdrFrontmost,
    'suppressWhenHerdrFrontmost',
  )
  if (suppress !== undefined) out.suppressWhenHerdrFrontmost = suppress
  const bypass = assertOptionalBoolean(
    value.bypassPermissionsByDefault,
    'bypassPermissionsByDefault',
  )
  if (bypass !== undefined) out.bypassPermissionsByDefault = bypass
  const turnComplete = assertOptionalBoolean(
    value.notifyOnTurnComplete,
    'notifyOnTurnComplete',
  )
  if (turnComplete !== undefined) out.notifyOnTurnComplete = turnComplete
  const mutedTerminals = assertMutedList(
    value.mutedTerminals,
    'mutedTerminals',
    validateHerdrAddress,
  )
  if (mutedTerminals !== undefined) out.mutedTerminals = mutedTerminals
  const mutedSpaces = assertMutedList(value.mutedSpaces, 'mutedSpaces')
  if (mutedSpaces !== undefined) out.mutedSpaces = mutedSpaces
  return out
}

export function assertSideChatAskInput(value: unknown): HerdrSideChatAskInput {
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

export function assertSideChatCancelInput(
  value: unknown,
): HerdrSideChatCancelInput {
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

export function assertSideChatCloseInput(
  value: unknown,
): HerdrSideChatCloseInput {
  if (!isRecord(value)) {
    throw new TypeError('closeSideChat input must be an object')
  }
  return {
    thread: assertIdentifier(value.thread, 'thread', MAX_STREAM_ID_LENGTH),
  }
}
