/**
 * Live screen approval parser & transcript aligner shared by `getHerdrApproval`
 * and `resolveHerdrApproval` (handles blocked screens, Agy false-blocked suppression,
 * unreported interactive dialogs, and Claude unanswered `AskUserQuestion` fake `done`).
 */

import type {
  HerdrApprovalKind,
  HerdrParsedApproval,
  HerdrTerminal,
} from '../../shared/herdr.ts'
import { stripAnsi } from './ansi.ts'
import {
  parseApprovalScreen,
  parseUnreportedApprovalScreen,
} from './approval-parser.ts'
import {
  alignApprovalPrompt,
  buildPromptFromCall,
  hasUnansweredAskUserQuestion,
  isPromptShownOnScreen,
  type PendingApprovalToolCall,
} from './approval-prompt-align.ts'
import { inputBoxShows } from './approval-prompt-helpers.ts'
import { normalizeEngine } from './parsers/normalize.ts'

function normalizeStatusKind(
  raw: string | null | undefined,
): HerdrApprovalKind | null {
  if (raw === 'permission' || raw === 'question' || raw === 'auth') return raw
  return null
}

export function engineOfTerminal(terminal: HerdrTerminal): string {
  return (
    terminal.engine ||
    terminal.status?.app ||
    terminal.foreground?.name ||
    'unknown'
  )
}

async function safeReadPendingCalls(
  address: string,
  readPendingCalls?: (address: string) => Promise<PendingApprovalToolCall[]>,
): Promise<PendingApprovalToolCall[]> {
  if (!readPendingCalls) return []
  try {
    return await readPendingCalls(address)
  } catch {
    return []
  }
}

export async function parseLiveScreenPrompt(input: {
  screen: string
  terminal: HerdrTerminal
  allowUnreported: boolean
  readPendingCalls?: (address: string) => Promise<PendingApprovalToolCall[]>
}): Promise<{
  parsed: HerdrParsedApproval | null
  statusKind: HerdrApprovalKind | null
  unreported: boolean
}> {
  const { screen, terminal, allowUnreported, readPendingCalls } = input
  const isBlocked = terminal.status?.state === 'blocked'
  const statusKind = normalizeStatusKind(terminal.status?.kind)
  const engine = engineOfTerminal(terminal)
  const normEngine = normalizeEngine(engine)

  if (isBlocked) {
    if (normEngine === 'agy' && inputBoxShows(screen)) {
      return { parsed: null, statusKind, unreported: false }
    }
    const rawParsed = parseApprovalScreen({
      screen,
      kind: statusKind,
      engine,
      msg: terminal.status?.msg,
    })
    const calls = await safeReadPendingCalls(terminal.address, readPendingCalls)
    if (rawParsed.mode === 'inline-terminal') {
      const fromCall = buildPromptFromCall(
        calls,
        stripAnsi(screen, 'basic'),
        statusKind ?? 'question',
      )
      if (fromCall) {
        return { parsed: fromCall, statusKind: 'question', unreported: false }
      }
      return { parsed: rawParsed, statusKind, unreported: false }
    }
    const aligned = alignApprovalPrompt(rawParsed, calls) ?? rawParsed
    return { parsed: aligned, statusKind, unreported: false }
  }

  if (!allowUnreported || normEngine === 'shell') {
    return { parsed: null, statusKind, unreported: false }
  }

  // 1. Check screen directly for unreported interactive dialogs (trust, pi menus, agy quota).
  const direct = parseUnreportedApprovalScreen({
    screen,
    kind: statusKind ?? 'question',
    engine,
    msg: terminal.status?.msg,
  })
  const calls = await safeReadPendingCalls(terminal.address, readPendingCalls)
  if (direct) {
    const aligned = alignApprovalPrompt(direct, calls) ?? direct
    return {
      parsed: aligned,
      statusKind: statusKind ?? aligned.kind,
      unreported: true,
    }
  }

  // 2. Catch Claude (or agy) unanswered AskUserQuestion where herdr-core prematurely reported `done`/`idle`.
  if (hasUnansweredAskUserQuestion(calls) && !inputBoxShows(screen)) {
    const plain = stripAnsi(screen, 'basic')
    const rawParsed = parseApprovalScreen({
      screen,
      kind: 'question',
      engine,
      msg: terminal.status?.msg,
    })
    if (rawParsed.mode !== 'inline-terminal') {
      const aligned = alignApprovalPrompt(rawParsed, calls) ?? rawParsed
      return { parsed: aligned, statusKind: 'question', unreported: true }
    }
    const fromCall = buildPromptFromCall(calls, plain, 'question')
    const state = terminal.status?.state
    if (
      fromCall &&
      (isPromptShownOnScreen(fromCall, plain) ||
        (normEngine === 'claude' && (state === 'done' || state === 'idle')))
    ) {
      return { parsed: fromCall, statusKind: 'question', unreported: true }
    }
  }

  return { parsed: null, statusKind, unreported: false }
}
