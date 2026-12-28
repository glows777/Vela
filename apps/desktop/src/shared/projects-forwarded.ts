/**
 * Pure classifier for Vela Projects v2 runtime-forwarded and system-injected
 * `role: 'user'` turns (thread wake updates, cross-project P2P deliveries,
 * Main Coordinator handoff bootstraps, routine triggers, and leading thread
 * task prompts).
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

export type ParsedProjectForwardedMessage =
  | ParsedProjectRuntimeForwardedMessage
  | {
      kind: 'forwarded_prompt'
      body: string
    }

const THREAD_UPDATE_HEADER_RE =
  /^\[Project Thread Update(?:\s*·\s*(\d+)\s+updates?\s+coalesced)?\]$/
const CROSS_PROJECT_HEADER_RE =
  /^\[Cross-Project Message\s*·\s*(notify|ask)\s*·\s*from\s+(.+)\s+\(([a-z0-9][a-z0-9-]*)\)\]$/
const MAIN_HANDOFF_HEADER_RE =
  /^# Project Main Coordinator Handoff — (.+) \(`([a-z0-9][a-z0-9-]*)`\)$/
const ROUTINE_HEADER_RE = /^\[Routine:\s+(.+)\s+\((cron|webhook|manual)\)\]$/
const ROUTINE_NO_OUTPUT_FOOTER =
  'If nothing requires action or reporting, reply with exactly: (no output)'

function parseWakeStateToken(
  token: string | undefined,
): ProjectForwardedWakeState | undefined {
  const normalized = token?.trim().toLowerCase()
  if (normalized === 'waiting for human input') return 'waiting_human'
  if (normalized === 'completed') return 'completed'
  if (normalized === 'failed') return 'failed'
  return undefined
}

function parseSingleWakeBullet(bulletLine: string): {
  threadTitle?: string
  threadId?: string
  routineName?: string
  state?: ProjectForwardedWakeState
} {
  const sepIdx = bulletLine.indexOf(' — ')
  if (sepIdx < 0) return {}
  const left = bulletLine.slice(2, sepIdx).trim()
  const right = bulletLine.slice(sepIdx + 3).trim()
  const state = parseWakeStateToken(right.split(' · ')[0])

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

/**
 * Parses a runtime-prefixed Projects v2 forwarded/injected `role: 'user'` message.
 * Requires both the exact runtime header line and its structural envelope marker
 * so ordinary human messages quoting a tag mid-text never false-trigger.
 */
export function parseProjectForwardedMessage(
  rawText: string,
): ParsedProjectRuntimeForwardedMessage | null {
  const normalized = rawText.replace(/\r\n?/g, '\n').trim()
  if (!normalized) return null
  const lines = normalized.split('\n')
  const firstLine = lines[0]?.trim() ?? ''
  if (!firstLine) return null

  const updateMatch = THREAD_UPDATE_HEADER_RE.exec(firstLine)
  if (updateMatch) {
    const bullets = lines.filter((line) => line.startsWith('- '))
    if (bullets.length === 0) return null
    const parsedCount = updateMatch[1] ? Number.parseInt(updateMatch[1], 10) : 0
    const count =
      Number.isFinite(parsedCount) && parsedCount >= 1
        ? parsedCount
        : bullets.length
    const single = count === 1 ? parseSingleWakeBullet(bullets[0]!) : {}
    return {
      kind: 'thread_update',
      count,
      ...single,
      body: normalized,
    }
  }

  const p2pMatch = CROSS_PROJECT_HEADER_RE.exec(firstLine)
  if (p2pMatch) {
    const secondLine = lines[1]?.trim() ?? ''
    if (!secondLine.startsWith('correlationId: ')) return null
    const mode = p2pMatch[1] as 'notify' | 'ask'
    const fromName = p2pMatch[2]!.trim()
    const fromSlug = p2pMatch[3]!.trim()
    if (!fromName || !fromSlug) return null
    return {
      kind: 'cross_project',
      mode,
      fromName,
      fromSlug,
      body: normalized,
    }
  }

  const handoffMatch = MAIN_HANDOFF_HEADER_RE.exec(firstLine)
  if (handoffMatch) {
    if (!lines.some((line) => line.trim() === '## Next Steps')) return null
    const projectName = handoffMatch[1]!.trim()
    const projectSlug = handoffMatch[2]!.trim()
    if (!projectName || !projectSlug) return null
    return {
      kind: 'main_handoff',
      projectName,
      projectSlug,
      body: normalized,
    }
  }

  const routineMatch = ROUTINE_HEADER_RE.exec(firstLine)
  if (routineMatch) {
    if (!lines.some((line) => line.trim() === ROUTINE_NO_OUTPUT_FOOTER)) {
      return null
    }
    const routineName = routineMatch[1]!.trim()
    const triggerKind = routineMatch[2] as ProjectForwardedRoutineTriggerKind
    if (!routineName) return null
    return {
      kind: 'routine_trigger',
      routineName,
      triggerKind,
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
