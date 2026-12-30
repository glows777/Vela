/**
 * Pure linear-time classifier for Vela Projects v2 runtime-forwarded and
 * system-injected `role: 'user'` turns (thread wake updates, cross-project P2P
 * deliveries, Main Coordinator handoff bootstraps, routine triggers, and leading
 * thread task prompts).
 *
 * Strictly free of Node, Electron, Bun, DOM, and React imports so Desktop
 * main/renderer, Mobile Bridge, and tests share one exact parser contract.
 */

import type { HerdrTerminal } from './herdr.ts'
import { PROJECT_ROLE_LABEL_KEY } from './projects.ts'

export type ProjectForwardedWakeState = 'waiting_human' | 'completed' | 'failed'

type ProjectForwardedRoutineTriggerKind = 'cron' | 'webhook' | 'manual'

export type ParsedProjectRuntimeForwardedMessage =
  | {
      kind: 'thread_update'
      count: number
      threadTitle?: string
      threadId?: string
      routineName?: string
      state?: ProjectForwardedWakeState
      body: string
    }
  | {
      kind: 'cross_project'
      mode: 'notify' | 'ask'
      fromName: string
      fromSlug: string
      body: string
    }
  | {
      kind: 'main_handoff'
      projectName: string
      projectSlug: string
      body: string
    }
  | {
      kind: 'routine_trigger'
      routineName: string
      triggerKind: ProjectForwardedRoutineTriggerKind
      body: string
    }
  | {
      kind: 'coordinator_relay'
      threadId?: string
      body: string
    }
  | {
      kind: 'project_wake'
      wakeReason:
        | 'event'
        | 'time_limit_wake'
        | 'quiet_wake'
        | 'catch_up_wake'
        | 'turn_unclosed_nudge'
        | 'routine'
      eventKind?: string
      body: string
    }

export type ParsedProjectForwardedMessage =
  | ParsedProjectRuntimeForwardedMessage
  | {
      kind: 'forwarded_prompt'
      body: string
    }

const THREAD_UPDATE_PREFIX = '[Project Thread Update'
const CROSS_PROJECT_PREFIX = '[Cross-Project Message'
const MAIN_HANDOFF_PREFIX = '# Project Main Coordinator Handoff — '
const ROUTINE_PREFIX = '[Routine:'
const WAKE_CONTEXT_HEADER = '[Wake Context — applies to this wake turn only]'
const ROUTINE_NO_OUTPUT_FOOTER =
  'If nothing requires action or reporting, reply with exactly: (no output)'

function isAsciiWhitespace(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13 || code === 12
}

function isValidSlug(value: string): boolean {
  if (!value) return false
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i)
    const isLower = c >= 97 && c <= 122
    const isDigit = c >= 48 && c <= 57
    const isHyphen = c === 45
    if (i === 0 ? !isLower && !isDigit : !isLower && !isDigit && !isHyphen) {
      return false
    }
  }
  return true
}

function isDigitsOnly(value: string): boolean {
  if (!value) return false
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i)
    if (c < 48 || c > 57) return false
  }
  return true
}

function parseThreadUpdateHeader(
  firstLine: string,
): { matched: true; coalescedCount: number } | null {
  if (firstLine === '[Project Thread Update]') {
    return { matched: true, coalescedCount: 0 }
  }
  if (!firstLine.startsWith(THREAD_UPDATE_PREFIX) || !firstLine.endsWith(']')) {
    return null
  }
  const inner = firstLine.slice(THREAD_UPDATE_PREFIX.length, -1).trim()
  if (!inner.startsWith('·')) return null
  const afterDot = inner.slice(1).trim()
  let suffix = ''
  if (afterDot.endsWith('updates coalesced')) {
    suffix = 'updates coalesced'
  } else if (afterDot.endsWith('update coalesced')) {
    suffix = 'update coalesced'
  } else {
    return null
  }
  const beforeSuffix = afterDot.slice(0, afterDot.length - suffix.length)
  if (
    beforeSuffix.length === 0 ||
    !isAsciiWhitespace(beforeSuffix.charCodeAt(beforeSuffix.length - 1))
  ) {
    return null
  }
  const digits = beforeSuffix.trim()
  if (!isDigitsOnly(digits)) return null
  const count = Number.parseInt(digits, 10)
  return Number.isSafeInteger(count) && count >= 1
    ? { matched: true, coalescedCount: count }
    : null
}

function parseCrossProjectHeader(
  firstLine: string,
): { mode: 'notify' | 'ask'; fromName: string; fromSlug: string } | null {
  if (
    !firstLine.startsWith(CROSS_PROJECT_PREFIX) ||
    !firstLine.endsWith(')]')
  ) {
    return null
  }
  const restAfterPrefix = firstLine
    .slice(CROSS_PROJECT_PREFIX.length, -1)
    .trim()
  if (!restAfterPrefix.startsWith('·')) return null
  const afterFirstDot = restAfterPrefix.slice(1).trim()
  const secondDotIdx = afterFirstDot.indexOf('·')
  if (secondDotIdx < 0) return null
  const mode = afterFirstDot.slice(0, secondDotIdx).trim()
  if (mode !== 'notify' && mode !== 'ask') return null

  const fromSegment = afterFirstDot.slice(secondDotIdx + 1).trim()
  if (
    !fromSegment.startsWith('from') ||
    fromSegment.length <= 4 ||
    !isAsciiWhitespace(fromSegment.charCodeAt(4))
  ) {
    return null
  }
  const nameAndSlug = fromSegment.slice(4).trim()
  const openParenIdx = nameAndSlug.lastIndexOf('(')
  if (openParenIdx <= 0) return null
  if (!isAsciiWhitespace(nameAndSlug.charCodeAt(openParenIdx - 1))) return null
  const fromName = nameAndSlug.slice(0, openParenIdx).trim()
  const fromSlug = nameAndSlug.slice(openParenIdx + 1, -1)
  if (!fromName || !isValidSlug(fromSlug)) return null
  return { mode, fromName, fromSlug }
}

function parseMainHandoffHeader(
  firstLine: string,
): { projectName: string; projectSlug: string } | null {
  if (!firstLine.startsWith(MAIN_HANDOFF_PREFIX) || !firstLine.endsWith('`)')) {
    return null
  }
  const slugStartMarker = ' (`'
  const markerIdx = firstLine.lastIndexOf(slugStartMarker)
  if (markerIdx < MAIN_HANDOFF_PREFIX.length) return null
  const projectName = firstLine
    .slice(MAIN_HANDOFF_PREFIX.length, markerIdx)
    .trim()
  const projectSlug = firstLine.slice(markerIdx + slugStartMarker.length, -2)
  if (!projectName || !isValidSlug(projectSlug)) return null
  return { projectName, projectSlug }
}

function parseRoutineHeader(firstLine: string): {
  routineName: string
  triggerKind: ProjectForwardedRoutineTriggerKind
} | null {
  if (!firstLine.startsWith(ROUTINE_PREFIX) || !firstLine.endsWith(')]')) {
    return null
  }
  if (
    firstLine.length <= ROUTINE_PREFIX.length + 2 ||
    !isAsciiWhitespace(firstLine.charCodeAt(ROUTINE_PREFIX.length))
  ) {
    return null
  }
  const inner = firstLine.slice(ROUTINE_PREFIX.length, -1).trim()
  const openParenIdx = inner.lastIndexOf('(')
  if (openParenIdx <= 0) return null
  if (!isAsciiWhitespace(inner.charCodeAt(openParenIdx - 1))) return null
  const routineName = inner.slice(0, openParenIdx).trim()
  const trigger = inner.slice(openParenIdx + 1, -1)
  if (
    !routineName ||
    (trigger !== 'cron' && trigger !== 'webhook' && trigger !== 'manual')
  ) {
    return null
  }
  return { routineName, triggerKind: trigger }
}

function parseWakeStateToken(
  token: string | undefined,
): ProjectForwardedWakeState | undefined {
  const normalized = token?.trim().toLowerCase()
  if (normalized === 'waiting for human input') return 'waiting_human'
  if (normalized === 'completed') return 'completed'
  if (normalized === 'failed') return 'failed'
  return undefined
}

function splitWakeBullet(
  bulletLine: string,
): { left: string; state?: ProjectForwardedWakeState } | null {
  const sep = ' — '
  let fallbackIdx = -1
  let searchFrom = 2
  while (searchFrom < bulletLine.length) {
    const idx = bulletLine.indexOf(sep, searchFrom)
    if (idx < 0) break
    fallbackIdx = idx
    const right = bulletLine.slice(idx + sep.length).trim()
    const state = parseWakeStateToken(right.split(' · ')[0])
    if (state) {
      return {
        left: bulletLine.slice(2, idx).trim(),
        state,
      }
    }
    searchFrom = idx + sep.length
  }
  if (fallbackIdx < 0) return null
  return { left: bulletLine.slice(2, fallbackIdx).trim() }
}

function parseSingleWakeBullet(bulletLine: string): {
  threadTitle?: string
  threadId?: string
  routineName?: string
  state?: ProjectForwardedWakeState
} {
  const split = splitWakeBullet(bulletLine)
  if (!split) return {}
  const { left, state } = split

  if (left.startsWith('[[thread:')) {
    const closeIdx = left.indexOf(']]')
    if (closeIdx > 9) {
      const threadId = left.slice(9, closeIdx).trim() || undefined
      const suffix = left.slice(closeIdx + 2).trim()
      const threadTitle =
        suffix.startsWith('(') && suffix.endsWith(')')
          ? suffix.slice(1, -1).trim() || undefined
          : undefined
      return {
        ...(threadId ? { threadId } : {}),
        ...(threadTitle ? { threadTitle } : {}),
        ...(state ? { state } : {}),
      }
    }
  }

  if (left.startsWith('Routine `') && left.endsWith('`')) {
    const routineName = left.slice(9, -1).trim() || undefined
    return {
      ...(routineName ? { routineName } : {}),
      ...(state ? { state } : {}),
    }
  }

  return state ? { state } : {}
}

function parseWakeEventMeta(line: string): {
  threadId?: string
  threadTitle?: string
  eventKind?: string
} {
  if (!line.startsWith('--- Event (') || !line.endsWith(') ---')) return {}
  const inner = line.slice('--- Event ('.length, -') ---'.length)
  const threadIdMatch = /(?:^|, )thread_id=([^,]+)/.exec(inner)
  const eventMatch = /(?:^|, )event=([^,]+)/.exec(inner)
  let threadTitle: string | undefined
  const titleMatch = /(?:^|, )thread_title="/.exec(inner)
  if (titleMatch) {
    const start = titleMatch.index + titleMatch[0].length - 1
    let end = start + 1
    let escaped = false
    while (end < inner.length) {
      const ch = inner[end]!
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === '"') {
        try {
          const parsed = JSON.parse(inner.slice(start, end + 1))
          if (typeof parsed === 'string' && parsed.trim()) {
            threadTitle = parsed.trim()
          }
        } catch {
          // Ignore malformed title quote and fall back to thread_id.
        }
        break
      }
      end++
    }
  }
  return {
    ...(threadIdMatch?.[1]?.trim()
      ? { threadId: threadIdMatch[1].trim() }
      : {}),
    ...(threadTitle ? { threadTitle } : {}),
    ...(eventMatch?.[1]?.trim() ? { eventKind: eventMatch[1].trim() } : {}),
  }
}

function parseV3WakeContextEnvelope(
  lines: readonly string[],
  normalized: string,
): ParsedProjectRuntimeForwardedMessage | null {
  if (lines[0]?.trim() !== WAKE_CONTEXT_HEADER) return null
  let wakeReason = ''
  const maxHeaderLines = Math.min(lines.length, 14)
  for (let i = 1; i < maxHeaderLines; i++) {
    const trimmed = lines[i]?.trim() ?? ''
    if (!trimmed) break
    if (trimmed.startsWith('wake_reason:')) {
      wakeReason = trimmed.slice('wake_reason:'.length).trim()
      break
    }
  }
  if (!wakeReason || wakeReason === 'user_message') return null

  const eventLines = lines
    .map((line) => line.trim())
    .filter((line) => line.startsWith('--- Event (') && line.endsWith(') ---'))
  const firstMeta = eventLines[0] ? parseWakeEventMeta(eventLines[0]) : {}

  if (wakeReason === 'relay') {
    return {
      kind: 'coordinator_relay',
      ...(firstMeta.threadId ? { threadId: firstMeta.threadId } : {}),
      body: normalized,
    }
  }

  if (wakeReason === 'thread_message') {
    return {
      kind: 'thread_update',
      count: Math.max(1, eventLines.length),
      ...(firstMeta.threadTitle ? { threadTitle: firstMeta.threadTitle } : {}),
      ...(firstMeta.threadId ? { threadId: firstMeta.threadId } : {}),
      body: normalized,
    }
  }

  if (wakeReason === 'p2p_message') {
    for (const line of lines) {
      const p2p = parseCrossProjectHeader(line.trim())
      if (p2p) return { kind: 'cross_project', ...p2p, body: normalized }
    }
    return {
      kind: 'project_wake',
      wakeReason: 'event',
      eventKind: 'p2p_message',
      body: normalized,
    }
  }

  if (
    wakeReason === 'event' ||
    wakeReason === 'time_limit_wake' ||
    wakeReason === 'quiet_wake' ||
    wakeReason === 'catch_up_wake' ||
    wakeReason === 'turn_unclosed_nudge' ||
    wakeReason === 'routine'
  ) {
    return {
      kind: 'project_wake',
      wakeReason,
      ...(firstMeta.eventKind ? { eventKind: firstMeta.eventKind } : {}),
      body: normalized,
    }
  }

  return null
}

/**
 * Parses a runtime-prefixed Projects v2/v3 forwarded/injected `role: 'user'` message.
 * Uses strictly linear `O(N)` header parsing and requires each envelope's structural
 * body marker so ordinary human messages never false-trigger or stall the UI thread.
 */
export function parseProjectForwardedMessage(
  rawText: string,
): ParsedProjectRuntimeForwardedMessage | null {
  const normalized = rawText.replace(/\r\n?/g, '\n').trim()
  if (!normalized) return null
  const lines = normalized.split('\n')
  const firstLine = lines[0]?.trim() ?? ''
  if (!firstLine) return null

  const v3Wake = parseV3WakeContextEnvelope(lines, normalized)
  if (v3Wake) return v3Wake

  const updateHeader = parseThreadUpdateHeader(firstLine)
  if (updateHeader) {
    const bullets = lines.filter((line) => line.startsWith('- '))
    if (bullets.length === 0) return null
    const count =
      updateHeader.coalescedCount >= 1
        ? updateHeader.coalescedCount
        : bullets.length
    const single = count === 1 ? parseSingleWakeBullet(bullets[0]!) : {}
    return {
      kind: 'thread_update',
      count,
      ...single,
      body: normalized,
    }
  }

  const p2pHeader = parseCrossProjectHeader(firstLine)
  if (p2pHeader) {
    const secondLine = lines[1]?.trim() ?? ''
    if (!secondLine.startsWith('correlationId: ')) return null
    return {
      kind: 'cross_project',
      ...p2pHeader,
      body: normalized,
    }
  }

  const handoffHeader = parseMainHandoffHeader(firstLine)
  if (handoffHeader) {
    const hasMarker = lines.some((line) => {
      const trimmed = line.trim()
      return trimmed === '## Next Steps' || trimmed === '## Active work'
    })
    if (!hasMarker) return null
    return {
      kind: 'main_handoff',
      ...handoffHeader,
      body: normalized,
    }
  }

  const routineHeader = parseRoutineHeader(firstLine)
  if (routineHeader) {
    if (!lines.some((line) => line.trim() === ROUTINE_NO_OUTPUT_FOOTER)) {
      return null
    }
    return {
      kind: 'routine_trigger',
      ...routineHeader,
      body: normalized,
    }
  }

  return null
}

/** Returns true when a Herdr terminal is labelled as a Projects v2 worker thread. */
export function isProjectThreadTerminal(
  terminal: Pick<HerdrTerminal, 'labels'> | null | undefined,
): boolean {
  return terminal?.labels[PROJECT_ROLE_LABEL_KEY]?.trim() === 'thread'
}

/** Resolves whether index-0 leading user turn should collapse as a thread's forwarded task prompt. */
export function resolveFoldLeadingForwardedPrompt(
  mode: boolean | 'auto' | undefined,
  terminal: Pick<HerdrTerminal, 'labels'> | null | undefined,
  hasEarlier: boolean,
): boolean {
  if (hasEarlier || mode === false) return false
  if (mode === true) return true
  return isProjectThreadTerminal(terminal)
}

/**
 * Classifies the leading user message of a Projects v2 worker thread.
 * Recognizes runtime-prefixed envelopes (e.g. `[Routine: ...]`) first so routine
 * worker threads keep their specific disclosure label, falling back to
 * `forwarded_prompt` for ordinary coordinator-forwarded task prompts.
 */
export function classifyLeadingThreadForwardedMessage(
  rawText: string,
): ParsedProjectForwardedMessage | null {
  const runtimeForwarded = parseProjectForwardedMessage(rawText)
  if (runtimeForwarded) return runtimeForwarded
  const trimmed = rawText.trim()
  if (!trimmed) return null
  return {
    kind: 'forwarded_prompt',
    body: trimmed,
  }
}
