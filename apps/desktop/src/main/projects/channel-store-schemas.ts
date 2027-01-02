/**
 * Strict runtime schema validators and JSONL parser for Project Channel & Thread
 * message logs (`channel/messages.jsonl`, `threads/<threadId>/messages.jsonl`).
 * Fails loudly with file/line-scoped errors on malformed inputs or corrupt logs.
 */

import type {
  ProjectAttachedOutput,
  ProjectMessage,
  ProjectMessageAuthor,
} from '../../shared/projects.ts'
import {
  validateDecisionResolution,
  validateProjectDecisions,
} from './channel-decisions.ts'
import {
  assertFiniteTimestamp,
  assertNonEmptyString,
  isRecord,
} from './store-schemas.ts'

export const SAFE_CHANNEL_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/
const CHANNEL_MESSAGE_MAX_CHARS = 64_000
const MAX_ATTACHED_OUTPUTS = 50
const MAX_OUTPUT_LABEL_CHARS = 512
const MAX_OUTPUT_PATH_OR_URL_CHARS = 4_096
const MAX_OUTPUT_DESCRIPTION_CHARS = 2_000

const VALID_AUTHOR_KINDS = new Set<ProjectMessageAuthor['kind']>([
  'human',
  'coordinator',
  'thread',
  'system',
])
const VALID_OUTPUT_KINDS = new Set<ProjectAttachedOutput['kind']>([
  'artifact',
  'file',
  'url',
])

export function assertSafeChannelId(value: unknown, label: string): string {
  if (typeof value !== 'string' || !SAFE_CHANNEL_ID_RE.test(value)) {
    throw new Error(
      `Invalid ${label} "${String(value)}": expected 1-128 safe ASCII characters with no path separators or leading dots.`,
    )
  }
  return value
}

export function validateChannelMessageContent(
  content: unknown,
  filePath?: string,
  allowEmpty = false,
): string {
  if (typeof content !== 'string') {
    throw new Error(
      `Invalid message content${filePath ? ` in ${filePath}` : ''}: expected a string.`,
    )
  }
  if (content.includes('\0')) {
    throw new Error(
      `Invalid message content${filePath ? ` in ${filePath}` : ''}: NUL bytes are not allowed.`,
    )
  }
  if (!allowEmpty && !content.trim()) {
    throw new Error(
      `Invalid message content${filePath ? ` in ${filePath}` : ''}: content cannot be empty.`,
    )
  }
  if (content.length > CHANNEL_MESSAGE_MAX_CHARS) {
    throw new Error(
      `Message content exceeds maximum length of ${CHANNEL_MESSAGE_MAX_CHARS} characters (got ${content.length}).`,
    )
  }
  return content
}

export function validateChannelMessageAuthor(
  raw: unknown,
  filePath?: string,
): ProjectMessageAuthor {
  if (!isRecord(raw) || typeof raw.kind !== 'string') {
    throw new Error(
      `Invalid message author${filePath ? ` in ${filePath}` : ''}: expected an object with kind.`,
    )
  }
  if (!VALID_AUTHOR_KINDS.has(raw.kind as ProjectMessageAuthor['kind'])) {
    throw new Error(
      `Invalid message author.kind "${raw.kind}"${filePath ? ` in ${filePath}` : ''}.`,
    )
  }
  if (raw.kind === 'human') return { kind: 'human' }
  if (raw.kind === 'system') return { kind: 'system' }
  if (raw.kind === 'coordinator') {
    const threadId =
      raw.threadId === undefined
        ? undefined
        : assertSafeChannelId(raw.threadId, 'author.threadId')
    return {
      kind: 'coordinator',
      ...(threadId !== undefined ? { threadId } : {}),
    }
  }
  const threadId = assertSafeChannelId(raw.threadId, 'author.threadId')
  const threadTitle =
    raw.threadTitle === undefined
      ? undefined
      : assertNonEmptyString(raw.threadTitle, 'author.threadTitle', filePath)
  return {
    kind: 'thread',
    threadId,
    ...(threadTitle !== undefined ? { threadTitle } : {}),
  }
}

export function validateAttachedOutputs(
  raw: unknown,
  filePath?: string,
): ProjectAttachedOutput[] | undefined {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw)) {
    throw new Error(
      `Invalid attachedOutputs${filePath ? ` in ${filePath}` : ''}: expected an array.`,
    )
  }
  if (raw.length > MAX_ATTACHED_OUTPUTS) {
    throw new Error(
      `attachedOutputs exceeds maximum count of ${MAX_ATTACHED_OUTPUTS} (got ${raw.length}).`,
    )
  }
  if (raw.length === 0) return undefined
  return raw.map((item, idx) => {
    const labelPrefix = `attachedOutputs[${idx}]`
    if (!isRecord(item)) {
      throw new Error(
        `Invalid ${labelPrefix}${filePath ? ` in ${filePath}` : ''}: expected an object.`,
      )
    }
    if (
      typeof item.kind !== 'string' ||
      !VALID_OUTPUT_KINDS.has(item.kind as ProjectAttachedOutput['kind'])
    ) {
      throw new Error(
        `Invalid ${labelPrefix}.kind${filePath ? ` in ${filePath}` : ''}: expected artifact, file, or url.`,
      )
    }
    const label = assertNonEmptyString(
      item.label,
      `${labelPrefix}.label`,
      filePath,
    )
    if (label.length > MAX_OUTPUT_LABEL_CHARS) {
      throw new Error(
        `${labelPrefix}.label exceeds maximum length of ${MAX_OUTPUT_LABEL_CHARS} characters (got ${label.length}).`,
      )
    }
    const pathOrUrl = assertNonEmptyString(
      item.pathOrUrl,
      `${labelPrefix}.pathOrUrl`,
      filePath,
    )
    if (pathOrUrl.length > MAX_OUTPUT_PATH_OR_URL_CHARS) {
      throw new Error(
        `${labelPrefix}.pathOrUrl exceeds maximum length of ${MAX_OUTPUT_PATH_OR_URL_CHARS} characters (got ${pathOrUrl.length}).`,
      )
    }
    if (item.kind === 'url') {
      let parsed: URL
      try {
        parsed = new URL(pathOrUrl)
      } catch {
        throw new Error(
          `Invalid ${labelPrefix}.pathOrUrl "${pathOrUrl}": expected a valid http(s) URL.`,
        )
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error(
          `Invalid ${labelPrefix}.pathOrUrl "${pathOrUrl}": only http and https URLs are allowed.`,
        )
      }
    }
    const description =
      item.description === undefined
        ? undefined
        : assertNonEmptyString(
            item.description,
            `${labelPrefix}.description`,
            filePath,
          )
    if (
      description !== undefined &&
      description.length > MAX_OUTPUT_DESCRIPTION_CHARS
    ) {
      throw new Error(
        `${labelPrefix}.description exceeds maximum length of ${MAX_OUTPUT_DESCRIPTION_CHARS} characters (got ${description.length}).`,
      )
    }
    return {
      kind: item.kind as ProjectAttachedOutput['kind'],
      label,
      pathOrUrl,
      ...(description !== undefined ? { description } : {}),
    }
  })
}

function validateQuotedSnapshot(
  raw: unknown,
  filePath: string,
): ProjectMessage['quotedMessage'] {
  if (raw === undefined) return undefined
  if (!isRecord(raw)) {
    throw new Error(`Invalid quotedMessage in ${filePath}: expected an object.`)
  }
  const id = assertSafeChannelId(raw.id, 'quotedMessage.id')
  if (
    typeof raw.authorKind !== 'string' ||
    !VALID_AUTHOR_KINDS.has(raw.authorKind as ProjectMessageAuthor['kind'])
  ) {
    throw new Error(`Invalid quotedMessage.authorKind in ${filePath}.`)
  }
  const content = validateChannelMessageContent(raw.content, filePath, true)
  const timestamp = assertFiniteTimestamp(
    raw.timestamp,
    'quotedMessage.timestamp',
    filePath,
  )
  return {
    id,
    authorKind: raw.authorKind as ProjectMessageAuthor['kind'],
    content,
    timestamp,
  }
}

function validateStoredMessage(
  raw: unknown,
  filePath: string,
  lineNumber: number,
): ProjectMessage {
  const loc = `${filePath}:${lineNumber}`
  if (!isRecord(raw)) {
    throw new Error(`Invalid message record at ${loc}: expected an object.`)
  }
  const id = assertSafeChannelId(raw.id, 'message id')
  const projectSlug = assertNonEmptyString(raw.projectSlug, 'projectSlug', loc)
  const target =
    raw.target === 'channel'
      ? 'channel'
      : assertSafeChannelId(raw.target, 'target')
  const author = validateChannelMessageAuthor(raw.author, loc)
  const attachedOutputs = validateAttachedOutputs(raw.attachedOutputs, loc)
  const proposalId =
    raw.proposalId === undefined
      ? undefined
      : assertSafeChannelId(raw.proposalId, 'proposalId')
  const content = validateChannelMessageContent(
    raw.content,
    loc,
    Boolean(
      (attachedOutputs && attachedOutputs.length > 0) ||
        proposalId !== undefined,
    ),
  )
  const timestamp = assertFiniteTimestamp(raw.timestamp, 'timestamp', loc)
  const quotedMessageId =
    raw.quotedMessageId === undefined
      ? undefined
      : assertSafeChannelId(raw.quotedMessageId, 'quotedMessageId')
  const quotedMessage = validateQuotedSnapshot(raw.quotedMessage, loc)
  if (raw.notify !== undefined && typeof raw.notify !== 'boolean') {
    throw new Error(`Invalid notify at ${loc}: expected boolean.`)
  }
  const decisions = validateProjectDecisions(raw.decisions, loc)
  const decisionResolution = validateDecisionResolution(
    raw.decisionResolution,
    loc,
    assertSafeChannelId,
  )
  return {
    id,
    projectSlug,
    target,
    author,
    content,
    timestamp,
    ...(quotedMessageId !== undefined ? { quotedMessageId } : {}),
    ...(quotedMessage !== undefined ? { quotedMessage } : {}),
    ...(attachedOutputs !== undefined ? { attachedOutputs } : {}),
    ...(raw.notify !== undefined ? { notify: raw.notify } : {}),
    ...(proposalId !== undefined ? { proposalId } : {}),
    ...(decisions !== undefined ? { decisions } : {}),
    ...(decisionResolution !== undefined ? { decisionResolution } : {}),
  }
}

export function parseChannelJsonlLine(
  rawLine: string,
  filePath: string,
  lineNumber: number,
): ProjectMessage | null {
  const trimmed = rawLine.trim()
  if (!trimmed) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new Error(`Malformed JSONL at ${filePath}:${lineNumber}: ${detail}`)
  }
  return validateStoredMessage(parsed, filePath, lineNumber)
}

export function sliceChannelMessagesPage(
  all: readonly ProjectMessage[],
  opts: {
    limit: number
    beforeId?: string
    aroundId?: string
    target: string
    slug: string
  },
): { messages: ProjectMessage[]; hasMore: boolean } {
  const { limit, beforeId, aroundId, target, slug } = opts
  if (beforeId !== undefined) {
    const idx = all.findIndex((msg) => msg.id === beforeId)
    if (idx === -1) {
      throw new Error(
        `Message "${beforeId}" not found in "${target}" log for project "${slug}".`,
      )
    }
    const start = Math.max(0, idx - limit)
    return { messages: all.slice(start, idx), hasMore: start > 0 }
  }
  if (aroundId !== undefined) {
    const idx = all.findIndex((msg) => msg.id === aroundId)
    if (idx === -1) {
      throw new Error(
        `Message "${aroundId}" not found in "${target}" log for project "${slug}".`,
      )
    }
    const beforeCount = Math.floor((limit - 1) / 2)
    const afterCount = limit - 1 - beforeCount
    let start = idx - beforeCount
    let end = idx + afterCount + 1
    if (start < 0) {
      end = Math.min(all.length, end - start)
      start = 0
    }
    if (end > all.length) {
      start = Math.max(0, start - (end - all.length))
      end = all.length
    }
    return {
      messages: all.slice(start, end),
      hasMore: start > 0 || end < all.length,
    }
  }
  const start = Math.max(0, all.length - limit)
  return { messages: all.slice(start), hasMore: start > 0 }
}

export function validateChannelClockState(
  raw: unknown,
  filePath: string,
): { lastTimestamp: number } {
  if (!isRecord(raw)) {
    throw new Error(
      `Invalid channel clock state in ${filePath}: expected an object.`,
    )
  }
  return {
    lastTimestamp: assertFiniteTimestamp(
      raw.lastTimestamp,
      'lastTimestamp',
      filePath,
    ),
  }
}
