/**
 * Transcript alignment (`alignApprovalPrompt`), unanswered-question fallback
 * (`buildPromptFromCall`), live prompt identity comparison (`isSameApprovalAsk`),
 * and cursor movement helpers for Herdr approval cards.
 */

import type { Message } from '../../shared/bridge.ts'
import {
  encodeApprovalPromptKey,
  isAgyWriteInLabel,
  isFreeTextPlaceholderLabel,
  rowOfApprovalOption,
  sameScrolledApprovalList,
} from '../../shared/herdr-approval-scroll.ts'
import type {
  HerdrApprovalContext,
  HerdrApprovalKind,
  HerdrApprovalOption,
  HerdrParsedApproval,
} from '../../shared/herdr-interactions.ts'
import { isInteractiveQuestionToolName } from '../../shared/herdr-projectors/turn-merge.ts'
import {
  alignBare,
  alignCommandMatches,
  alignFlat,
  promptQueueIndex,
  stripPromptQueueFromRaw,
  trimPromptEllipsis,
} from './approval-prompt-helpers.ts'
import { asRecord } from './parsers/normalize.ts'

export { encodeApprovalPromptKey as encodePromptKey, rowOfApprovalOption }

export type PendingApprovalToolCall = {
  id: string
  name: string
  input: Record<string, unknown>
}

const COMMAND_TOOLS = new Set(['Bash', 'bash', 'run_command', 'shell'])
const VALID_MODES = new Set([
  'numbered',
  'confirm',
  'text-input',
  'inline-terminal',
])

export const extractPendingToolCalls = (
  messages: readonly Message[],
): PendingApprovalToolCall[] =>
  messages.slice(-40).flatMap((m) =>
    (m.tools ?? []).flatMap((t) => {
      const input = t.status === 'pending' ? asRecord(t.input) : null
      return input ? [{ id: t.id, name: t.name, input }] : []
    }),
  )

export const hasUnansweredAskUserQuestion = (
  calls: readonly PendingApprovalToolCall[],
) => calls.some((c) => isInteractiveQuestionToolName(c.name))

const ownCol = (label: string) => {
  const idx = label.indexOf('   ')
  return idx >= 0 ? label.slice(0, idx).trim() : label
}

const sameStart = (word: string, seen: string) => {
  const a = [...word.trim().split(/\s+/).join(' ')]
  const b = [...seen.trim().split(/\s+/).join(' ')]
  const n = Math.min(12, a.length, b.length)
  return n > 0 && a.slice(0, n).join('') === b.slice(0, n).join('')
}

function parseChoice(raw: unknown): { label: string; detail?: string } {
  if (typeof raw === 'string') return { label: raw }
  const rec = asRecord(raw)
  return {
    label: typeof rec?.label === 'string' ? rec.label : '',
    ...(typeof rec?.description === 'string' && rec.description
      ? { detail: rec.description }
      : {}),
  }
}

export function alignApprovalPrompt(
  prompt: HerdrParsedApproval | null,
  calls: readonly PendingApprovalToolCall[],
): HerdrParsedApproval | null {
  if (!prompt?.options?.length || calls.length === 0) return prompt
  const opts = prompt.options.map((o) => ({ ...o }))
  const out: HerdrParsedApproval = { ...prompt, options: opts }

  for (let k = calls.length - 1; k >= 0; k--) {
    const call = calls[k]!
    if (!isInteractiveQuestionToolName(call.name)) continue
    let best: Record<string, unknown> | null = null
    let bestScore = 0
    for (const raw of Array.isArray(call.input.questions)
      ? call.input.questions
      : []) {
      const q = asRecord(raw)
      const choices = Array.isArray(q?.options) ? q.options : []
      if (!q || !choices.length || choices.length > prompt.options.length)
        continue
      const score = choices.reduce(
        (acc, c, i) =>
          acc +
          (sameStart(parseChoice(c).label, prompt.options![i]!.label) ? 1 : 0),
        0,
      )
      if (
        score >= Math.max(1, Math.floor((choices.length + 1) / 2)) &&
        score > bestScore
      ) {
        best = q
        bestScore = score
      }
    }
    if (!best) continue

    const choices = Array.isArray(best.options) ? best.options : []
    for (let i = 0; i < choices.length; i++) {
      const { label, detail } = parseChoice(choices[i])
      if (label) opts[i]!.label = label
      if (detail) opts[i]!.detail = detail
    }
    const lastChecked = out.submit
      ? opts.reduce((a, o, i) => (o.checked !== undefined ? i : a), -1)
      : -1
    for (let i = choices.length; i < opts.length; i++) {
      opts[i]!.label = ownCol(opts[i]!.label)
      if (isFreeTextPlaceholderLabel(opts[i]!.label) || i === lastChecked)
        opts[i]!.freeText = true
    }
    if (typeof best.question === 'string' && best.question)
      out.title = best.question
    if (typeof best.header === 'string' && best.header) out.header = best.header
    else delete out.header
    delete out.context
    return out
  }

  for (const o of opts) o.label = ownCol(o.label)
  out.title = ownCol(out.title)

  let seenCmd = prompt.context?.command ?? ''
  if (!seenCmd && prompt.context?.raw) {
    const ls = prompt.context.raw
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
    if (
      ls.length >= 2 &&
      /^(?:bash\s+command|command|shell\s+command)$/i.test(ls[0]!)
    )
      seenCmd = ls.slice(1).join('\n')
  }
  if (!prompt.context || !seenCmd) return out

  const rawSeen = trimPromptEllipsis(seenCmd)
  const seenBare = alignBare(rawSeen)
  const seenRunes = [...seenBare]
  let matched: PendingApprovalToolCall | null = null
  let matchedCmd = ''
  for (let k = calls.length - 1; k >= 0 && seenRunes.length > 0; k--) {
    const call = calls[k]!
    const cmd =
      COMMAND_TOOLS.has(call.name) && typeof call.input.command === 'string'
        ? call.input.command
        : ''
    if (!cmd) continue
    const whole = alignBare(cmd)
    const wRunes = [...whole]
    const n = Math.min(24, seenRunes.length, wRunes.length)
    const ok = prompt.context.clipped
      ? seenRunes.length >= 8 && whole.includes(seenRunes.slice(0, 32).join(''))
      : n >= 4 && seenRunes.slice(0, n).join('') === wRunes.slice(0, n).join('')
    if (!ok || !alignCommandMatches(rawSeen, whole)) continue
    matched = call
    matchedCmd = cmd
    if (seenBare === whole) break
  }
  if (matched) {
    out.context = {
      ...prompt.context,
      command: matchedCmd,
      fromCall: true,
      title: prompt.context.title || 'Bash command',
      ...(typeof matched.input.description === 'string' &&
      matched.input.description
        ? { detail: [matched.input.description] }
        : {}),
    }
  }
  return out
}

export function buildPromptFromCall(
  calls: readonly PendingApprovalToolCall[],
  screen: string,
  kind: HerdrApprovalKind = 'question',
): HerdrParsedApproval | null {
  const call = [...calls]
    .reverse()
    .find((c) => isInteractiveQuestionToolName(c.name))
  const questions = Array.isArray(call?.input.questions)
    ? call.input.questions
    : []
  if (!call || questions.length === 0) return null

  const seen = alignFlat(screen)
  const q =
    questions.map(asRecord).find((cand) => {
      const w = [
        ...alignFlat(typeof cand?.question === 'string' ? cand.question : ''),
      ]
      return w.length >= 8 && seen.includes(w.slice(0, 24).join(''))
    }) ?? asRecord(questions[0])
  if (!q || typeof q.question !== 'string' || !q.question) return null

  const multi = q.multiSelect === true || q.is_multi_select === true
  const options: HerdrApprovalOption[] = []
  for (const raw of Array.isArray(q.options) ? q.options : []) {
    const { label, detail } = parseChoice(raw)
    if (!label) continue
    const num = String(options.length + 1)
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
  return {
    kind,
    mode: 'numbered',
    title: q.question,
    screen,
    options,
    ...(typeof q.header === 'string' && q.header ? { header: q.header } : {}),
    cursor: -1,
    cancel: true,
    fromCall: true,
  }
}

export function isPromptShownOnScreen(
  prompt: HerdrParsedApproval | null,
  screen: string,
): boolean {
  if (!prompt?.title || !prompt.options?.length) return false
  const seen = alignFlat(screen)
  const q = [...alignFlat(prompt.title)]
  const first = [...alignFlat(`1. ${prompt.options[0]!.label}`)]
  return (
    q.length > 0 &&
    first.length > 0 &&
    seen.includes(q.slice(0, 24).join('')) &&
    seen.includes(first.slice(0, 16).join(''))
  )
}

export const stepsToRow = (
  prompt: Pick<HerdrParsedApproval, 'cursor'>,
  targetRow: number,
) =>
  prompt.cursor !== undefined && prompt.cursor >= 0
    ? targetRow - prompt.cursor
    : null

export const moveKeys = (steps: number): string[] =>
  Array.from({ length: Math.abs(steps) }, () => (steps < 0 ? 'up' : 'down'))

export function resolvePromptOptionIndex(
  index: number,
  seen: HerdrParsedApproval | null,
  now: HerdrParsedApproval,
): number {
  const opts = now.options ?? []
  if (!seen) return index
  const target = seen.options?.[index]
  if (!target) return -1
  if (!seen.fromCall || now.fromCall) {
    return target.number
      ? opts.findIndex((o) => o.number === target.number)
      : index < opts.length && opts[index]!.label === target.label
        ? index
        : -1
  }
  const exact = opts.findIndex((o) => o.label === target.label)
  return exact >= 0
    ? exact
    : opts.findIndex((o) =>
        o.label.startsWith(target.label.replace(/\.+$/, '')),
      )
}

export function resolveOffWindowScrolledRow(
  index: number,
  seen: HerdrParsedApproval | null,
  now: HerdrParsedApproval,
): number | null {
  if (
    !seen ||
    now.bare ||
    now.submit ||
    !now.options?.length ||
    (now.cursor ?? -1) < 0
  )
    return null
  const [tStr, fStr] = [seen.options?.[index]?.number, now.options[0]!.number]
  if (!tStr || !fStr || !/^\d+$/.test(tStr) || !/^\d+$/.test(fStr)) return null
  const [tNum, liveFirst] = [Number(tStr), Number(fStr)]
  return tNum < Math.max(1, liveFirst - (now.moreAbove ?? 0)) ||
    tNum > liveFirst + now.options.length - 1 + (now.moreBelow ?? 0) ||
    (tNum >= liveFirst && tNum <= liveFirst + now.options.length - 1)
    ? null
    : tNum - liveFirst
}

function isSameSubject(
  a: HerdrParsedApproval,
  b: HerdrParsedApproval,
): boolean {
  const [ca, cb] = [a.context, b.context]
  const [pa, pb] = [promptQueueIndex(ca?.queue), promptQueueIndex(cb?.queue)]
  if (pa > 0 && pb > 0 && pa !== pb) return false
  if (
    !ca?.clipped &&
    !cb?.clipped &&
    ((pa === 0 && pb > 1) || (pb === 0 && pa > 1))
  )
    return false
  if (!ca || !cb)
    return (
      (!ca && !cb) ||
      (!alignBare(ca?.command ?? '') && !alignBare(cb?.command ?? ''))
    )

  const [sa, sb] = [
    ca.command ? alignBare(ca.command) : '',
    cb.command ? alignBare(cb.command) : '',
  ]
  if (sa || sb) {
    if (!sa || !sb) return false
    if (
      (ca.clipped && !ca.fromCall) ||
      (cb.clipped && !cb.fromCall) ||
      Boolean(ca.fromCall) !== Boolean(cb.fromCall)
    ) {
      const [ta, tb] = [trimPromptEllipsis(sa), trimPromptEllipsis(sb)]
      return Boolean(
        ta &&
          tb &&
          (ta.includes(tb) ||
            tb.includes(ta) ||
            (ca.fromCall &&
              !cb.fromCall &&
              !cb.clipped &&
              alignCommandMatches(cb.command!, sa)) ||
            (cb.fromCall &&
              !ca.fromCall &&
              !ca.clipped &&
              alignCommandMatches(ca.command!, sb))),
      )
    }
    return sa === sb
  }
  if (ca.raw || cb.raw)
    return Boolean(
      ca.raw &&
        cb.raw &&
        alignBare(stripPromptQueueFromRaw(ca.raw, ca.queue)) ===
          alignBare(stripPromptQueueFromRaw(cb.raw, cb.queue)),
    )
  return (
    alignBare(ca.title) === alignBare(cb.title) &&
    alignBare(ca.detail.join('\n')) === alignBare(cb.detail.join('\n'))
  )
}

export function isSameApprovalAsk(
  a: HerdrParsedApproval | null,
  b: HerdrParsedApproval | null,
): boolean {
  if (!a || !b) return a === b
  const optKey = (p: HerdrParsedApproval) =>
    (p.options ?? [])
      .map(
        (o) =>
          `${o.number ?? ''}\0${isAgyWriteInLabel(o.label) ? 'Write-in...' : o.label}`,
      )
      .join('\x01')
  const sameQ =
    a.title === b.title &&
    (a.submit?.label ?? '') === (b.submit?.label ?? '') &&
    (a.submit?.row ?? -1) === (b.submit?.row ?? -1) &&
    optKey(a) === optKey(b)
  return (sameQ || sameScrolledApprovalList(a, b)) && isSameSubject(a, b)
}

const str = (v: unknown) => (typeof v === 'string' ? v : undefined)
const num = (v: unknown) => (typeof v === 'number' ? v : undefined)
const strList = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []

export function decodePromptKey(key: string): HerdrParsedApproval | null {
  try {
    const raw = asRecord(JSON.parse(key))
    const [title, modeRaw] = [str(raw?.title), str(raw?.mode)]
    if (!raw || title === undefined || modeRaw === undefined) return null
    const s = asRecord(raw.submit)
    const c = asRecord(raw.context)
    const context: HerdrApprovalContext | undefined = c
      ? {
          title: str(c.title) ?? '',
          detail: strList(c.detail),
          notes: strList(c.notes),
          ...(str(c.command) !== undefined
            ? { command: c.command as string }
            : {}),
          ...(str(c.queue) !== undefined ? { queue: c.queue as string } : {}),
          ...(c.clipped === true ? { clipped: true } : {}),
          ...(str(c.raw) !== undefined ? { raw: c.raw as string } : {}),
          ...(c.fromCall === true ? { fromCall: true } : {}),
        }
      : undefined
    return {
      kind:
        raw.kind === 'question' || raw.kind === 'auth'
          ? raw.kind
          : 'permission',
      mode: VALID_MODES.has(modeRaw)
        ? (modeRaw as HerdrParsedApproval['mode'])
        : 'inline-terminal',
      title,
      screen: '',
      ...(Array.isArray(raw.options)
        ? {
            options: raw.options.flatMap((item): HerdrApprovalOption[] => {
              const r = asRecord(item)
              const label = str(r?.label)
              if (!r || label === undefined) return []
              const n = str(r.number)
              return [
                {
                  label,
                  keys: strList(r.keys),
                  ...(n !== undefined ? { number: n } : {}),
                },
              ]
            }),
          }
        : {}),
      ...(str(s?.label) !== undefined && num(s?.row) !== undefined
        ? { submit: { label: s!.label as string, row: s!.row as number } }
        : {}),
      ...(context ? { context } : {}),
      ...(raw.bare === true ? { bare: true } : {}),
      ...(raw.fromCall === true ? { fromCall: true } : {}),
      ...(num(raw.moreAbove) !== undefined
        ? { moreAbove: raw.moreAbove as number }
        : {}),
      ...(num(raw.moreBelow) !== undefined
        ? { moreBelow: raw.moreBelow as number }
        : {}),
    }
  } catch {
    return null
  }
}
