/**
 * Transcript alignment (`alignApprovalPrompt`), unanswered-question fallback
 * (`buildPromptFromCall`), live prompt identity comparison (`isSameApprovalAsk`),
 * and cursor movement helpers for Herdr approval cards.
 */

import type { Message } from '../../shared/bridge.ts'
import {
  rowOfApprovalOption,
  sameScrolledApprovalList,
} from '../../shared/herdr-approval-scroll.ts'
import type {
  HerdrApprovalContext,
  HerdrApprovalKind,
  HerdrApprovalOption,
  HerdrParsedApproval,
} from '../../shared/herdr-interactions.ts'
import {
  alignBare,
  alignCommandMatches,
  alignFlat,
  promptQueueIndex,
  stripPromptQueueFromRaw,
  trimPromptEllipsis,
} from './approval-prompt-helpers.ts'

export type PendingApprovalToolCall = {
  id: string
  name: string
  input: Record<string, unknown>
}

const ASK_TOOL_NAMES = new Set(['AskUserQuestion', 'ask_user_question'])
const COMMAND_TOOL_NAMES = new Set(['Bash', 'bash', 'run_command', 'shell'])
const MAX_PENDING_MESSAGES_LOOKBACK = 40

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null
  }
  return value as Record<string, unknown>
}

/** Collects pending (unanswered) tool calls from the latest messages of a transcript. */
export function extractPendingToolCalls(
  messages: readonly Message[],
): PendingApprovalToolCall[] {
  const recent =
    messages.length > MAX_PENDING_MESSAGES_LOOKBACK
      ? messages.slice(-MAX_PENDING_MESSAGES_LOOKBACK)
      : messages
  const out: PendingApprovalToolCall[] = []
  for (const msg of recent) {
    if (!msg.tools?.length) continue
    for (const tool of msg.tools) {
      if (tool.status !== 'pending') continue
      const input = asRecord(tool.input)
      if (!input) continue
      out.push({ id: tool.id, name: tool.name, input })
    }
  }
  return out
}

/** True when `calls` includes an unanswered `AskUserQuestion` / `ask_user_question` tool call. */
export function hasUnansweredAskUserQuestion(
  calls: readonly PendingApprovalToolCall[],
): boolean {
  return calls.some((call) => ASK_TOOL_NAMES.has(call.name))
}

function alignSqueezed(s: string): string {
  return s.trim().split(/\s+/).join(' ')
}

function alignSameStart(word: string, seen: string): boolean {
  const a = [...alignSqueezed(word)]
  const b = [...alignSqueezed(seen)]
  const n = Math.min(12, a.length, b.length)
  return n > 0 && a.slice(0, n).join('') === b.slice(0, n).join('')
}

function alignOwnColumn(label: string): string {
  const idx = label.indexOf('   ')
  return idx >= 0 ? label.slice(0, idx).trim() : label
}

function alignLabels(q: Record<string, unknown>): string[] {
  const opts = Array.isArray(q.options) ? q.options : []
  return opts.map((raw) => {
    if (typeof raw === 'string') return raw
    const rec = asRecord(raw)
    return typeof rec?.label === 'string' ? rec.label : ''
  })
}

function optionFreeTextFlag(
  option: HerdrApprovalOption,
  index: number,
  options: readonly HerdrApprovalOption[],
  hasSubmit: boolean,
): boolean {
  if (option.label.startsWith('Type something')) return true
  if (!hasSubmit || option.checked === undefined) return false
  let lastChecked = -1
  for (let k = 0; k < options.length; k++) {
    if (options[k]!.checked !== undefined) lastChecked = k
  }
  return index === lastChecked
}

/**
 * Aligns a screen-parsed approval prompt with pending transcript tool calls
 * (`AskUserQuestion`, `ask_user_question`, `Bash`), restoring full clipped commands,
 * option descriptions (`detail`), and question headers cleanly.
 */
export function alignApprovalPrompt(
  prompt: HerdrParsedApproval | null,
  calls: readonly PendingApprovalToolCall[],
): HerdrParsedApproval | null {
  if (!prompt?.options?.length || calls.length === 0) return prompt

  const outOptions = prompt.options.map((o) => ({ ...o }))
  const out: HerdrParsedApproval = {
    ...prompt,
    options: outOptions,
  }

  for (let k = calls.length - 1; k >= 0; k--) {
    const call = calls[k]!
    if (!ASK_TOOL_NAMES.has(call.name)) continue
    const questions = Array.isArray(call.input.questions)
      ? call.input.questions
      : []
    let best: Record<string, unknown> | null = null
    let bestScore = 0
    for (const raw of questions) {
      const q = asRecord(raw)
      if (!q) continue
      const labels = alignLabels(q)
      if (labels.length === 0 || labels.length > prompt.options.length) {
        continue
      }
      let score = 0
      for (let i = 0; i < labels.length; i++) {
        if (alignSameStart(labels[i]!, prompt.options[i]!.label)) score++
      }
      const threshold = Math.max(1, Math.floor((labels.length + 1) / 2))
      if (score >= threshold && score > bestScore) {
        best = q
        bestScore = score
      }
    }
    if (!best) continue

    const choices = Array.isArray(best.options) ? best.options : []
    for (let i = 0; i < choices.length; i++) {
      const raw = choices[i]
      if (typeof raw === 'string') {
        outOptions[i]!.label = raw
        continue
      }
      const choice = asRecord(raw)
      if (typeof choice?.label === 'string') {
        outOptions[i]!.label = choice.label
      }
      if (typeof choice?.description === 'string' && choice.description) {
        outOptions[i]!.detail = choice.description
      }
    }
    for (let i = choices.length; i < outOptions.length; i++) {
      outOptions[i]!.label = alignOwnColumn(outOptions[i]!.label)
      if (
        optionFreeTextFlag(outOptions[i]!, i, outOptions, Boolean(out.submit))
      ) {
        outOptions[i]!.freeText = true
      }
    }
    if (typeof best.question === 'string' && best.question) {
      out.title = best.question
    }
    if (typeof best.header === 'string' && best.header) {
      out.header = best.header
    } else {
      delete out.header
    }
    delete out.context
    return out
  }

  for (let i = 0; i < outOptions.length; i++) {
    outOptions[i]!.label = alignOwnColumn(outOptions[i]!.label)
  }
  out.title = alignOwnColumn(out.title)

  let seenCommandText = prompt.context?.command ?? ''
  if (!seenCommandText && prompt.context?.raw) {
    const rawLines = prompt.context.raw
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
    if (
      rawLines.length >= 2 &&
      /^(?:bash\s+command|command|shell\s+command)$/i.test(rawLines[0]!)
    ) {
      seenCommandText = rawLines.slice(1).join('\n')
    }
  }

  if (prompt.context && seenCommandText) {
    const rawSeen = trimPromptEllipsis(seenCommandText)
    const seenBare = alignBare(rawSeen)
    const seenRunes = [...seenBare]
    let matched: PendingApprovalToolCall | null = null
    let matchedCmd = ''

    for (let k = calls.length - 1; k >= 0 && seenRunes.length > 0; k--) {
      const call = calls[k]!
      if (!COMMAND_TOOL_NAMES.has(call.name)) continue
      const command =
        typeof call.input.command === 'string' ? call.input.command : ''
      if (!command) continue
      const whole = alignBare(command)
      if (prompt.context.clipped) {
        const n = Math.min(32, seenRunes.length)
        if (
          n < 8 ||
          !whole.includes(seenRunes.slice(0, n).join('')) ||
          !alignCommandMatches(rawSeen, whole)
        ) {
          continue
        }
      } else {
        const wholeRunes = [...whole]
        const n = Math.min(24, seenRunes.length, wholeRunes.length)
        if (
          n < 4 ||
          seenRunes.slice(0, n).join('') !== wholeRunes.slice(0, n).join('') ||
          !alignCommandMatches(rawSeen, whole)
        ) {
          continue
        }
      }
      if (seenBare === whole) {
        matched = call
        matchedCmd = command
        break
      }
      if (!matched) {
        matched = call
        matchedCmd = command
      }
    }

    if (matched) {
      const nextCtx: HerdrApprovalContext = {
        ...prompt.context,
        command: matchedCmd,
        fromCall: true,
        title: prompt.context.title || 'Bash command',
      }
      if (
        typeof matched.input.description === 'string' &&
        matched.input.description
      ) {
        nextCtx.detail = [matched.input.description]
      }
      out.context = nextCtx
    }
  }

  return out
}

/**
 * Builds a structured approval prompt directly from an unanswered `AskUserQuestion`
 * / `ask_user_question` tool call when the screen cannot be parsed or `herdr-core`
 * prematurely reported `done`.
 */
export function buildPromptFromCall(
  calls: readonly PendingApprovalToolCall[],
  screen: string,
  kind: HerdrApprovalKind = 'question',
): HerdrParsedApproval | null {
  let call: PendingApprovalToolCall | null = null
  for (let k = calls.length - 1; k >= 0; k--) {
    if (ASK_TOOL_NAMES.has(calls[k]!.name)) {
      call = calls[k]!
      break
    }
  }
  if (!call) return null
  const questions = Array.isArray(call.input.questions)
    ? call.input.questions
    : []
  if (questions.length === 0) return null

  const seen = alignFlat(screen)
  let q = asRecord(questions[0])
  for (const raw of questions) {
    const candidate = asRecord(raw)
    const text =
      typeof candidate?.question === 'string' ? candidate.question : ''
    const words = [...alignFlat(text)]
    if (
      words.length >= 8 &&
      seen.includes(words.slice(0, Math.min(24, words.length)).join(''))
    ) {
      q = candidate
      break
    }
  }
  if (!q || typeof q.question !== 'string' || !q.question) return null

  const multi = q.multiSelect === true
  const rawChoices = Array.isArray(q.options) ? q.options : []
  const options: HerdrApprovalOption[] = []

  for (let i = 0; i < rawChoices.length; i++) {
    const raw = rawChoices[i]
    const num = String(i + 1)
    let label = ''
    let detail: string | undefined
    if (typeof raw === 'string') {
      label = raw
    } else {
      const rec = asRecord(raw)
      if (typeof rec?.label === 'string') label = rec.label
      if (typeof rec?.description === 'string' && rec.description) {
        detail = rec.description
      }
    }
    if (!label) continue
    options.push({
      number: num,
      label,
      keys: [num, 'enter'],
      ...(detail ? { detail } : {}),
      ...(multi ? { checked: false } : {}),
    })
  }
  if (options.length === 0) return null

  if (call.name === 'AskUserQuestion' && !multi) {
    for (const label of ['Type something.', 'Chat about this']) {
      const num = String(options.length + 1)
      options.push({
        number: num,
        label,
        keys: [num, 'enter'],
        ...(label.startsWith('Type something') ? { freeText: true } : {}),
      })
    }
  }

  const header = typeof q.header === 'string' && q.header ? q.header : undefined
  return {
    kind,
    mode: 'numbered',
    title: q.question,
    screen,
    options,
    ...(header ? { header } : {}),
    cursor: -1,
    cancel: true,
    fromCall: true,
  }
}

/** True when `screen` shows `prompt`'s question and first numbered choice. */
export function isPromptShownOnScreen(
  prompt: HerdrParsedApproval | null,
  screen: string,
): boolean {
  if (!prompt?.title || !prompt.options?.length) return false
  const seen = alignFlat(screen)
  const q = [...alignFlat(prompt.title)]
  const first = [...alignFlat(`1. ${prompt.options[0]!.label}`)]
  if (q.length === 0 || first.length === 0) return false
  return (
    seen.includes(q.slice(0, Math.min(24, q.length)).join('')) &&
    seen.includes(first.slice(0, Math.min(16, first.length)).join(''))
  )
}

export function stepsToRow(
  prompt: Pick<HerdrParsedApproval, 'cursor'>,
  targetRow: number,
): number | null {
  if (prompt.cursor === undefined || prompt.cursor < 0) return null
  return targetRow - prompt.cursor
}

export function moveKeys(steps: number): string[] {
  const dir = steps < 0 ? 'up' : 'down'
  return Array.from({ length: Math.abs(steps) }, () => dir)
}

export function resolvePromptOptionIndex(
  index: number,
  seen: HerdrParsedApproval | null,
  now: HerdrParsedApproval,
): number {
  const nowOpts = now.options ?? []
  const seenOpts = seen?.options ?? []
  if (!seen || index < 0 || index >= seenOpts.length) return index
  const target = seenOpts[index]!
  if (!seen.fromCall || now.fromCall) {
    // Match by number if scrolled window shifted.
    if (target.number) {
      const byNum = nowOpts.findIndex((o) => o.number === target.number)
      if (byNum >= 0) return byNum
    }
    return index
  }
  const exact = nowOpts.findIndex((o) => o.label === target.label)
  if (exact >= 0) return exact
  const trimmed = target.label.replace(/\.+$/, '')
  const prefix = nowOpts.findIndex((o) => o.label.startsWith(trimmed))
  return prefix >= 0 ? prefix : index
}

function promptOptionKey(
  p: HerdrParsedApproval,
  includeChecked: boolean,
): string {
  return (p.options ?? [])
    .map((o) => {
      const checked = !includeChecked
        ? '-'
        : o.checked === undefined
          ? '-'
          : o.checked
            ? 'true'
            : 'false'
      return `${o.number ?? ''}\0${o.label}\0${checked}`
    })
    .join('\x01')
}

function isSameApprovalQuestion(
  a: HerdrParsedApproval,
  b: HerdrParsedApproval,
  includeChecked = true,
): boolean {
  const sa = a.submit ?? { label: '', row: -1 }
  const sb = b.submit ?? { label: '', row: -1 }
  return (
    a.title === b.title &&
    sa.label === sb.label &&
    sa.row === sb.row &&
    promptOptionKey(a, includeChecked) === promptOptionKey(b, includeChecked)
  )
}

function isSameApprovalSubject(
  a: HerdrParsedApproval | null,
  b: HerdrParsedApproval | null,
): boolean {
  if (!a || !b) return a === b
  const ca = a.context
  const cb = b.context
  const pa = promptQueueIndex(ca?.queue)
  const pb = promptQueueIndex(cb?.queue)
  if (pa > 0 && pb > 0 && pa !== pb) return false
  const clipped = Boolean(ca?.clipped || cb?.clipped)
  if (!clipped && ((pa === 0 && pb > 1) || (pb === 0 && pa > 1))) {
    return false
  }
  if (!ca || !cb) {
    if (!ca && !cb) return true
    if (ca?.command && alignBare(ca.command) !== '') return false
    if (cb?.command && alignBare(cb.command) !== '') return false
    return true
  }

  const sa = ca.command ? alignBare(ca.command) : ''
  const sb = cb.command ? alignBare(cb.command) : ''
  if (sa || sb) {
    if (!sa || !sb) return false
    const endOnly = (c: HerdrApprovalContext) =>
      Boolean(c.clipped && !c.fromCall)
    if (
      endOnly(ca) ||
      endOnly(cb) ||
      Boolean(ca.fromCall) !== Boolean(cb.fromCall)
    ) {
      const ta = trimPromptEllipsis(sa)
      const tb = trimPromptEllipsis(sb)
      if (!ta || !tb) return false
      if (ta.includes(tb) || tb.includes(ta)) return true
      if (
        ca.fromCall &&
        !cb.fromCall &&
        !cb.clipped &&
        alignCommandMatches(cb.command!, sa)
      ) {
        return true
      }
      if (
        cb.fromCall &&
        !ca.fromCall &&
        !ca.clipped &&
        alignCommandMatches(ca.command!, sb)
      ) {
        return true
      }
      return false
    }
    return sa === sb
  }

  if (ca.raw || cb.raw) {
    if (!ca.raw || !cb.raw) return false
    return (
      alignBare(stripPromptQueueFromRaw(ca.raw, ca.queue)) ===
      alignBare(stripPromptQueueFromRaw(cb.raw, cb.queue))
    )
  }

  return (
    alignBare(ca.title) === alignBare(cb.title) &&
    alignBare(ca.detail.join('\n')) === alignBare(cb.detail.join('\n'))
  )
}

/**
 * Reports whether `a` and `b` are the same prompt about the same underlying subject
 * (ignoring checkbox tick states so rapid multi-select clicks land on the same ask,
 * while separating queued prompts with identical `"Do you want to proceed?"` choices).
 */
export function isSameApprovalAsk(
  a: HerdrParsedApproval | null,
  b: HerdrParsedApproval | null,
): boolean {
  if (!a || !b) return a === b
  return (
    (isSameApprovalQuestion(a, b, false) || sameScrolledApprovalList(a, b)) &&
    isSameApprovalSubject(a, b)
  )
}

type SerializedPromptIdentity = {
  kind: HerdrApprovalKind
  mode: HerdrParsedApproval['mode']
  title: string
  options?: { number?: string; label: string; keys: string[] }[]
  submit?: { label: string; row: number }
  context?: HerdrApprovalContext
  bare?: boolean
  fromCall?: boolean
  moreAbove?: number
  moreBelow?: number
}

const MAX_CONTEXT_FIELD_CHARS = 8_192

function boundStr(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  return value.length <= MAX_CONTEXT_FIELD_CHARS
    ? value
    : value.slice(0, MAX_CONTEXT_FIELD_CHARS)
}

/** Serializes the compact identity of a parsed prompt for live-screen re-verification. */
export function encodePromptKey(parsed: HerdrParsedApproval): string {
  const payload: SerializedPromptIdentity = {
    kind: parsed.kind,
    mode: parsed.mode,
    title: parsed.title,
    ...(parsed.options
      ? {
          options: parsed.options.map((o) => ({
            ...(o.number ? { number: o.number } : {}),
            label: o.label,
            keys: o.keys,
          })),
        }
      : {}),
    ...(parsed.submit ? { submit: parsed.submit } : {}),
    ...(parsed.context
      ? {
          context: {
            title: parsed.context.title,
            detail: parsed.context.detail,
            notes: parsed.context.notes,
            ...(parsed.context.command !== undefined
              ? { command: boundStr(parsed.context.command) }
              : {}),
            ...(parsed.context.queue ? { queue: parsed.context.queue } : {}),
            ...(parsed.context.clipped ? { clipped: true } : {}),
            ...(parsed.context.raw !== undefined
              ? { raw: boundStr(parsed.context.raw) }
              : {}),
            ...(parsed.context.fromCall ? { fromCall: true } : {}),
          },
        }
      : {}),
    ...(parsed.bare ? { bare: true } : {}),
    ...(parsed.fromCall ? { fromCall: true } : {}),
    ...(parsed.moreAbove ? { moreAbove: parsed.moreAbove } : {}),
    ...(parsed.moreBelow ? { moreBelow: parsed.moreBelow } : {}),
  }
  return JSON.stringify(payload)
}

/** Decodes a prompt identity token created by `encodePromptKey`, or `null` if malformed. */
export function decodePromptKey(key: string): HerdrParsedApproval | null {
  try {
    const raw = asRecord(JSON.parse(key))
    if (!raw || typeof raw.title !== 'string' || typeof raw.mode !== 'string') {
      return null
    }
    const kind: HerdrApprovalKind =
      raw.kind === 'question' || raw.kind === 'auth' ? raw.kind : 'permission'
    const mode =
      raw.mode === 'numbered' ||
      raw.mode === 'confirm' ||
      raw.mode === 'text-input' ||
      raw.mode === 'inline-terminal'
        ? raw.mode
        : 'inline-terminal'
    const options = Array.isArray(raw.options)
      ? raw.options
          .map((item) => {
            const rec = asRecord(item)
            if (!rec || typeof rec.label !== 'string') return null
            const keys = Array.isArray(rec.keys)
              ? rec.keys.filter((k): k is string => typeof k === 'string')
              : []
            return {
              label: rec.label,
              keys,
              ...(typeof rec.number === 'string' ? { number: rec.number } : {}),
            }
          })
          .filter((item): item is HerdrApprovalOption => item !== null)
      : undefined
    const submitRec = asRecord(raw.submit)
    const submit =
      submitRec &&
      typeof submitRec.label === 'string' &&
      typeof submitRec.row === 'number'
        ? { label: submitRec.label, row: submitRec.row }
        : undefined
    const ctxRec = asRecord(raw.context)
    const context: HerdrApprovalContext | undefined = ctxRec
      ? {
          title: typeof ctxRec.title === 'string' ? ctxRec.title : '',
          detail: Array.isArray(ctxRec.detail)
            ? ctxRec.detail.filter((d): d is string => typeof d === 'string')
            : [],
          notes: Array.isArray(ctxRec.notes)
            ? ctxRec.notes.filter((n): n is string => typeof n === 'string')
            : [],
          ...(typeof ctxRec.command === 'string'
            ? { command: ctxRec.command }
            : {}),
          ...(typeof ctxRec.queue === 'string' ? { queue: ctxRec.queue } : {}),
          ...(ctxRec.clipped === true ? { clipped: true } : {}),
          ...(typeof ctxRec.raw === 'string' ? { raw: ctxRec.raw } : {}),
          ...(ctxRec.fromCall === true ? { fromCall: true } : {}),
        }
      : undefined

    return {
      kind,
      mode,
      title: raw.title,
      screen: '',
      ...(options ? { options } : {}),
      ...(submit ? { submit } : {}),
      ...(context ? { context } : {}),
      ...(raw.bare === true ? { bare: true } : {}),
      ...(raw.fromCall === true ? { fromCall: true } : {}),
      ...(typeof raw.moreAbove === 'number'
        ? { moreAbove: raw.moreAbove }
        : {}),
      ...(typeof raw.moreBelow === 'number'
        ? { moreBelow: raw.moreBelow }
        : {}),
    }
  } catch {
    return null
  }
}

export { rowOfApprovalOption }
