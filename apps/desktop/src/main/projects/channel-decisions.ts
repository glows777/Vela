/**
 * Strict validation, normalization, atomic decision resolution, and human-reply
 * formatting for Projects v3 structured 80/20 decision cards.
 */

import {
  PROJECT_DECISION_ID_MAX_CHARS,
  PROJECT_DECISION_MAX_OPTIONS,
  PROJECT_DECISION_MAX_QUESTIONS,
  PROJECT_DECISION_MIN_OPTIONS,
  PROJECT_DECISION_OPTION_KEY_MAX_CHARS,
  PROJECT_DECISION_OPTION_LABEL_MAX_CHARS,
  PROJECT_DECISION_QUESTION_MAX_CHARS,
  type ProjectDecisionOption,
  type ProjectDecisionPrompt,
  type ProjectDecisionResolution,
  type ProjectDecisionSelection,
  type ProjectMessage,
} from '../../shared/projects.ts'
import { PROTOCOL_CONTROL_CHARS_RE } from '../../shared/protocol/common.ts'
import { BridgeRpcError } from '../../shared/protocol/methods.ts'
import {
  assertFiniteTimestamp,
  assertNonEmptyString,
  isRecord,
} from './store-schemas.ts'

const FORBIDDEN_RECORD_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function defineOwnRecordProp<T>(
  record: Record<string, T>,
  key: string,
  value: T,
): void {
  Object.defineProperty(record, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  })
}

function assertBoundedString(
  raw: unknown,
  label: string,
  maxChars: number,
  opts?: {
    filePath?: string
    rejectControlChars?: boolean
    rejectForbiddenRecordKey?: boolean
  },
): string {
  const filePath = opts?.filePath
  const value = assertNonEmptyString(raw, label, filePath)
  if (value.length > maxChars) {
    throw new Error(
      `${label}${filePath ? ` in ${filePath}` : ''} exceeds maximum length of ${maxChars} characters (got ${value.length}).`,
    )
  }
  if (opts?.rejectControlChars && PROTOCOL_CONTROL_CHARS_RE.test(value)) {
    throw new Error(
      `Invalid ${label}${filePath ? ` in ${filePath}` : ''}: control characters are not allowed.`,
    )
  }
  if (opts?.rejectForbiddenRecordKey && FORBIDDEN_RECORD_KEYS.has(value)) {
    throw new Error(
      `Invalid ${label}${filePath ? ` in ${filePath}` : ''}: reserved property name "${value}" is not allowed.`,
    )
  }
  return value
}

export function validateProjectDecisions(
  raw: unknown,
  filePath?: string,
): ProjectDecisionPrompt[] | undefined {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw)) {
    throw new Error(
      `Invalid decisions${filePath ? ` in ${filePath}` : ''}: expected an array.`,
    )
  }
  if (raw.length === 0) return undefined
  if (raw.length > PROJECT_DECISION_MAX_QUESTIONS) {
    throw new Error(
      `decisions${filePath ? ` in ${filePath}` : ''} exceeds maximum count of ${PROJECT_DECISION_MAX_QUESTIONS} (got ${raw.length}).`,
    )
  }

  const seenDecisionIds = new Set<string>()
  return raw.map((item, idx) => {
    const prefix = `decisions[${idx}]`
    if (!isRecord(item)) {
      throw new Error(
        `Invalid ${prefix}${filePath ? ` in ${filePath}` : ''}: expected an object.`,
      )
    }
    const id = assertBoundedString(
      item.id,
      `${prefix}.id`,
      PROJECT_DECISION_ID_MAX_CHARS,
      { filePath, rejectControlChars: true, rejectForbiddenRecordKey: true },
    )
    if (seenDecisionIds.has(id)) {
      throw new Error(
        `Duplicate decision id "${id}"${filePath ? ` in ${filePath}` : ''}.`,
      )
    }
    seenDecisionIds.add(id)

    const question = assertBoundedString(
      item.question,
      `${prefix}.question`,
      PROJECT_DECISION_QUESTION_MAX_CHARS,
      { filePath },
    )
    if (!Array.isArray(item.options)) {
      throw new Error(
        `Invalid ${prefix}.options${filePath ? ` in ${filePath}` : ''}: expected an array.`,
      )
    }
    if (
      item.options.length < PROJECT_DECISION_MIN_OPTIONS ||
      item.options.length > PROJECT_DECISION_MAX_OPTIONS
    ) {
      throw new Error(
        `Invalid ${prefix}.options${filePath ? ` in ${filePath}` : ''}: expected ${PROJECT_DECISION_MIN_OPTIONS}-${PROJECT_DECISION_MAX_OPTIONS} options (got ${item.options.length}).`,
      )
    }

    const seenKeys = new Set<string>()
    const options: ProjectDecisionOption[] = item.options.map((opt, oIdx) => {
      const optPrefix = `${prefix}.options[${oIdx}]`
      if (!isRecord(opt)) {
        throw new Error(
          `Invalid ${optPrefix}${filePath ? ` in ${filePath}` : ''}: expected an object.`,
        )
      }
      const key = assertBoundedString(
        opt.key,
        `${optPrefix}.key`,
        PROJECT_DECISION_OPTION_KEY_MAX_CHARS,
        { filePath, rejectControlChars: true },
      )
      if (seenKeys.has(key)) {
        throw new Error(
          `Duplicate option key "${key}" in decision "${id}"${filePath ? ` in ${filePath}` : ''}.`,
        )
      }
      seenKeys.add(key)

      const label = assertBoundedString(
        opt.label,
        `${optPrefix}.label`,
        PROJECT_DECISION_OPTION_LABEL_MAX_CHARS,
        { filePath },
      )
      if (
        opt.recommended !== undefined &&
        typeof opt.recommended !== 'boolean'
      ) {
        throw new Error(
          `Invalid ${optPrefix}.recommended${filePath ? ` in ${filePath}` : ''}: expected boolean.`,
        )
      }
      return {
        key,
        label,
        ...(opt.recommended !== undefined
          ? { recommended: opt.recommended }
          : {}),
      }
    })

    if (
      item.multiSelect !== undefined &&
      typeof item.multiSelect !== 'boolean'
    ) {
      throw new Error(
        `Invalid ${prefix}.multiSelect${filePath ? ` in ${filePath}` : ''}: expected boolean.`,
      )
    }

    return {
      id,
      question,
      options,
      ...(item.multiSelect !== undefined
        ? { multiSelect: item.multiSelect }
        : {}),
    }
  })
}

export function validateDecisionResolution(
  raw: unknown,
  filePath: string,
  assertSafeId: (value: unknown, label: string) => string,
): ProjectDecisionResolution | undefined {
  if (raw === undefined) return undefined
  if (!isRecord(raw)) {
    throw new Error(
      `Invalid decisionResolution in ${filePath}: expected an object.`,
    )
  }
  if (!isRecord(raw.selections)) {
    throw new Error(
      `Invalid decisionResolution.selections in ${filePath}: expected an object.`,
    )
  }
  const selections: Record<string, string[]> = {}
  for (const [decisionId, rawKeys] of Object.entries(raw.selections)) {
    const safeId = assertBoundedString(
      decisionId,
      'decisionResolution.selections key',
      PROJECT_DECISION_ID_MAX_CHARS,
      { filePath, rejectControlChars: true, rejectForbiddenRecordKey: true },
    )
    if (!Array.isArray(rawKeys) || rawKeys.length === 0) {
      throw new Error(
        `Invalid decisionResolution.selections["${safeId}"] in ${filePath}: expected non-empty array.`,
      )
    }
    defineOwnRecordProp(
      selections,
      safeId,
      rawKeys.map((k, idx) =>
        assertBoundedString(
          k,
          `decisionResolution.selections["${safeId}"][${idx}]`,
          PROJECT_DECISION_OPTION_KEY_MAX_CHARS,
          { filePath, rejectControlChars: true },
        ),
      ),
    )
  }
  const replyMessageId =
    raw.replyMessageId === undefined
      ? undefined
      : assertSafeId(raw.replyMessageId, 'decisionResolution.replyMessageId')
  const resolvedAt = assertFiniteTimestamp(
    raw.resolvedAt,
    'decisionResolution.resolvedAt',
    filePath,
  )
  return {
    selections,
    ...(replyMessageId !== undefined ? { replyMessageId } : {}),
    resolvedAt,
  }
}

function formatDecisionReplyContent(
  decisions: readonly ProjectDecisionPrompt[],
  selectionsById: Readonly<Record<string, readonly string[]>>,
): string {
  const lines: string[] = []
  for (const prompt of decisions) {
    const chosenKeys = selectionsById[prompt.id] ?? []
    const optionByKey = new Map(prompt.options.map((opt) => [opt.key, opt]))
    const formatted = chosenKeys.map((key) => {
      const opt = optionByKey.get(key)
      return opt ? `${opt.key} (${opt.label})` : key
    })
    if (formatted.length > 0) lines.push(formatted.join(', '))
  }
  return lines.join('\n')
}

function validateAndNormalizeDecisionSelections(
  decisions: readonly ProjectDecisionPrompt[],
  selections: readonly ProjectDecisionSelection[],
): {
  selectionsRecord: Record<string, string[]>
  replyContent: string
} {
  if (!Array.isArray(selections) || selections.length === 0) {
    throw new BridgeRpcError(
      'invalid_request',
      'At least one decision selection is required.',
    )
  }
  const promptById = new Map(decisions.map((prompt) => [prompt.id, prompt]))
  const selectionsRecord: Record<string, string[]> = {}

  for (const entry of selections) {
    const decisionId = entry.decisionId.trim()
    if (FORBIDDEN_RECORD_KEYS.has(decisionId)) {
      throw new BridgeRpcError(
        'invalid_request',
        `Reserved decisionId "${decisionId}" is not allowed.`,
      )
    }
    const prompt = promptById.get(decisionId)
    if (!prompt) {
      throw new BridgeRpcError(
        'invalid_request',
        `Unknown decisionId "${decisionId}" for this message.`,
      )
    }
    if (Object.hasOwn(selectionsRecord, decisionId)) {
      throw new BridgeRpcError(
        'invalid_request',
        `Duplicate selection submitted for decisionId "${decisionId}".`,
      )
    }
    const validKeys = new Set(prompt.options.map((opt) => opt.key))
    const seenKeys = new Set<string>()
    const normalizedKeys: string[] = []
    for (const rawKey of entry.optionKeys) {
      const key = rawKey.trim()
      if (!validKeys.has(key)) {
        throw new BridgeRpcError(
          'invalid_request',
          `Unknown option key "${key}" for decision "${decisionId}".`,
        )
      }
      if (seenKeys.has(key)) {
        throw new BridgeRpcError(
          'invalid_request',
          `Duplicate option key "${key}" for decision "${decisionId}".`,
        )
      }
      seenKeys.add(key)
      normalizedKeys.push(key)
    }
    if (prompt.multiSelect === true) {
      if (normalizedKeys.length < 1) {
        throw new BridgeRpcError(
          'invalid_request',
          `Decision "${decisionId}" requires at least one selected option.`,
        )
      }
    } else if (normalizedKeys.length !== 1) {
      throw new BridgeRpcError(
        'invalid_request',
        `Single-select decision "${decisionId}" requires exactly 1 option (got ${normalizedKeys.length}).`,
      )
    }
    defineOwnRecordProp(selectionsRecord, decisionId, normalizedKeys)
  }

  for (const prompt of decisions) {
    if (!Object.hasOwn(selectionsRecord, prompt.id)) {
      throw new BridgeRpcError(
        'invalid_request',
        `Missing selection for decision "${prompt.id}".`,
      )
    }
  }

  return {
    selectionsRecord,
    replyContent: formatDecisionReplyContent(decisions, selectionsRecord),
  }
}

/**
 * Pure transition for `ProjectChannelStore.resolveMessageDecisions`: validates
 * target message & selections, builds the settled original message + human
 * reply message, and returns the updated message list ready for atomic write.
 */
export function applyDecisionResolutionToChannelMessages(params: {
  slug: string
  messages: readonly ProjectMessage[]
  messageId: string
  selections: readonly ProjectDecisionSelection[]
  replyMessageId: string
  timestamp: number
}): {
  nextMessages: ProjectMessage[]
  message: ProjectMessage
  replyMessage: ProjectMessage
} {
  const { slug, messages, messageId, selections, replyMessageId, timestamp } =
    params
  const idx = messages.findIndex((m) => m.id === messageId)
  if (idx === -1) {
    throw new BridgeRpcError(
      'invalid_request',
      `Decision message "${messageId}" not found in channel for project "${slug}".`,
    )
  }
  const targetMsg = messages[idx]!
  if (!targetMsg.decisions || targetMsg.decisions.length === 0) {
    throw new BridgeRpcError(
      'invalid_request',
      `Message "${messageId}" does not contain any decision prompts.`,
    )
  }
  if (targetMsg.decisionResolution !== undefined) {
    throw new BridgeRpcError(
      'invalid_request',
      `Decision on message "${messageId}" has already been resolved.`,
    )
  }

  const { selectionsRecord, replyContent } =
    validateAndNormalizeDecisionSelections(targetMsg.decisions, selections)

  const updatedOriginal: ProjectMessage = {
    ...targetMsg,
    decisionResolution: {
      selections: selectionsRecord,
      replyMessageId,
      resolvedAt: timestamp,
    },
  }
  const replyMessage: ProjectMessage = {
    id: replyMessageId,
    projectSlug: slug,
    target: 'channel',
    author: { kind: 'human' },
    content: replyContent,
    timestamp,
    quotedMessageId: targetMsg.id,
    quotedMessage: {
      id: targetMsg.id,
      authorKind: targetMsg.author.kind,
      content: targetMsg.content,
      timestamp: targetMsg.timestamp,
    },
  }

  const nextMessages = messages.slice()
  nextMessages[idx] = updatedOriginal
  nextMessages.push(replyMessage)
  return { nextMessages, message: updatedOriginal, replyMessage }
}

export function filterPendingDecisionMessages(
  messages: readonly ProjectMessage[],
): ProjectMessage[] {
  return messages.filter(
    (m) => (m.decisions?.length ?? 0) > 0 && !m.decisionResolution,
  )
}

/**
 * Strips persisted `decisionResolution` from surviving channel messages whose
 * human reply (or resolution timestamp) was truncated by a Rewind operation,
 * allowing the user to submit a fresh decision after rewinding.
 */
export function clearRewoundDecisionResolutions(
  kept: readonly ProjectMessage[],
  removed: readonly ProjectMessage[],
  targetTimestamp: number,
): ProjectMessage[] {
  if (kept.length === 0 || removed.length === 0) return [...kept]
  const removedIds = new Set(removed.map((m) => m.id))
  return kept.map((msg) => {
    const res = msg.decisionResolution
    if (!res) return msg
    const rewound = res.replyMessageId
      ? removedIds.has(res.replyMessageId)
      : res.resolvedAt >= targetTimestamp
    if (!rewound) return msg
    const { decisionResolution: _cleared, ...rest } = msg
    return rest
  })
}
