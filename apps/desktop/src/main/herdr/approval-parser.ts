/**
 * Unified terminal approval & unnumbered/bare dialog parser built directly on
 * the `PreparedScreen` AST (numbered menus, multi-select checkboxes, scrollable
 * windows, bare/cycleable menus, Agy subagent bars, confirm & plan-review prompts).
 */

import {
  isFreeTextPlaceholderLabel,
  rowOfApprovalOption,
  terminalCellWidth,
} from '../../shared/herdr-approval-scroll.ts'
import type {
  HerdrApprovalContext,
  HerdrApprovalKind,
  HerdrApprovalOption,
  HerdrApprovalSubmit,
  HerdrParsedApproval,
} from '../../shared/herdr-interactions.ts'
import { createTranslator, SUPPORTED_LOCALES } from '../../shared/i18n/index.ts'
import { getMainLocale, getMainTranslator } from '../i18n.ts'
import { moveKeys } from './approval-prompt-align.ts'
import {
  dividerColumn,
  extractPromptContext,
  panelColumn,
  prefixColumns,
} from './approval-prompt-helpers.ts'
import {
  inputBoxBelow,
  isInsideLiveInputBox,
  underInputBox,
} from './live-input-box.ts'
import { normalizeEngine, sanitizeText } from './parsers/normalize.ts'
import type { ParsedApproval, ParsedApprovalOption } from './parsers/types.ts'
import { inspectTerminalScreen, prepareScreen } from './screen-state/index.ts'
import {
  AGY_RULE_ONLY_RE,
  allIn,
  ESC_RE,
  getOrComputePrepared,
  isRule,
  MODAL_FOOTER_LINE_RE,
  NUMBERED_ROW_EXT_RE,
  PAREN_RE,
  PI_RULE_ROW_RE,
  PROMPT_HINT_RE,
  type PreparedScreen,
  QUESTION_HEADER_RE,
  SPACE_TOGGLE_RE,
  scanBareChoiceBlock,
} from './screen-state/prepared.ts'

const DIVIDER_RE = /^[\s─━═\-_*·]+$/
const CURSOR_MARKERS = new Set(['❯', '›', '>', '▸'])
const PROMPT_MORE_RE = /^… \+(\d+) \S+$/u
const PROMPT_CLOSING_RE =
  /^([❯›>]\s*)?(?:\d{1,3}[.)]\s+)?(Submit|Next)(\s{3,}.*)?$/u
const PROMPT_BOX_RE = /^(?:\[([ xX✓✔☒])\]|(☐|☑))\s+/u
const CONFIRM_RE =
  /^(.*?)\s*(?:\[(Y\/n|y\/N|y\/n|Y\/N)\]|\((Y\/n|y\/N|y\/n|Y\/N)\))\s*[:?]?\s*$/
const PROMPT_LEAD_RE =
  /^(?:do you want|would you like|allow|approve|run|proceed|select|choose|pick|continue|trust|question|permission|confirm|apply|delete|overwrite|edit|write|execute|create|which|what|how|should)\b/i
const PRIMARY_LABEL_RE =
  /^(?:yes\b|allow\b|approve\b|proceed\b|confirm\b|run\b)/i
const AGY_PLAN_REVIEW_RE =
  /\b(?:plan\s+review|review(?:ing)?\s+(?:the\s+)?(?:implementation\s+)?plan|implementation_plan\.md|plan\s+ready\s+for\s+review)\b/i
const AGY_PLAN_TEXT_RE =
  /(?:(?:type|enter|write|leave|provide|send|add)\s+(?:your\s+)?(?:feedback|comments?|reply|changes|response|instructions)|(?:approve|proceed)\s+or\s+(?:type|enter|reply|provide)|feedback\s*:)/i
const AGY_HIDDEN_LINES_RE = /^(?:┃\s*)?⋯\s*\(\d+\s+lines?\s+hidden\)$/u
const AGY_MODEL_FOOTER_RE =
  /\S\s+·\s+(?:none|minimal|extra-low|low|medium|high|xhigh|max)\s*$/i
const AGY_APPROVAL_CALL_RE = /^[●•]\s*([\w.:-]+)\(([\s\S]*)\)$/u
const BARE_MARK_RE = /^[✓✔]\s+/u
const BARE_SEARCH_RE = /^[>❯›](?:\s.*)?$/u
const SENTENCE_END_RE = /[.?!:;。？！：；…)）]$/u
const BARE_VALUE_RE = /^(.*?\S)\s{2,}(‹\s*(.+?)\s*›|\S.*)$/u
const AGY_DIALOG_TITLE_RE = /^Antigravity CLI\s{2,}\S/

export const AGY_SUBAGENT_DENY_KEYS = ['alt+j', '2', 'esc'] as const

export type ApprovalParseInput = {
  screen: string
  kind?: 'permission' | 'question' | 'auth' | null
  engine: string
  msg?: string
}

const normalizeKind = (raw?: string | null): HerdrApprovalKind =>
  raw === 'question' || raw === 'auth' || raw === 'permission'
    ? raw
    : 'permission'

const fallbackTitle = (kind: HerdrApprovalKind) =>
  getMainTranslator()(
    kind === 'question'
      ? 'main.herdr.approval.needsAnswer'
      : kind === 'auth'
        ? 'main.herdr.approval.authRequired'
        : 'main.herdr.approval.required',
  )

let genericTitles: Set<string> | null = null
export function isGenericApprovalTitle(title: string): boolean {
  const t = title.trim()
  if (!t) return true
  genericTitles ??= new Set(
    SUPPORTED_LOCALES.flatMap((loc) => {
      const tr = createTranslator(loc)
      return [
        tr('main.herdr.approval.required'),
        tr('main.herdr.approval.needsAnswer'),
        tr('main.herdr.approval.authRequired'),
      ]
    }),
  )
  return genericTitles.has(t)
}

const blockedByComposer = (
  p: PreparedScreen,
  first: number,
  last: number,
  h = last,
) => inputBoxBelow(p, last) || isInsideLiveInputBox(p, first, last, h)

function parseNumberedMenu(
  preparedIn: PreparedScreen,
  kind: HerdrApprovalKind,
  screen: string,
  msg: string | undefined,
): { endRow: number; prompt: HerdrParsedApproval } | null {
  const off = Math.max(0, preparedIn.trimmedOwnRows.length - 40)
  const col =
    dividerColumn(preparedIn.trimmedOwnRows.slice(off)) ??
    panelColumn(preparedIn.trimmedOwnRows.slice(off))
  const p =
    col !== null
      ? prepareScreen(
          preparedIn.trimmedOwnRows
            .map((l) => prefixColumns(l, col))
            .join('\n'),
        )
      : preparedIn
  const whole = p.trimmedOwnRows
  const raw = off === 0 ? whole : whole.slice(off)
  const lines = p.framedOwnRows.slice(off, whole.length)

  type Opt = {
    number: string
    label: string
    selected: boolean
    cursor: boolean
    checked?: boolean
  }
  type Sub = { label: string; after: number; selected: boolean }
  type BestMenu = {
    start: number
    end: number
    opts: Opt[]
    sub: Sub | null
    base: number
    moreBelow: number
  }
  const bestBox: { value: BestMenu | null } = { value: null }
  let cur: Opt[] = []
  let sub: Sub | null = null
  let start = 0
  let base = 1
  let wrapAt = -1
  const snap = (end: number) => {
    if (cur.length >= 2)
      bestBox.value = {
        start,
        end,
        opts: cur.map((o) => ({ ...o })),
        sub,
        base,
        moreBelow: 0,
      }
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    const more = PROMPT_MORE_RE.exec(line)
    if (
      more &&
      bestBox.value?.start === start &&
      cur.length === bestBox.value.opts.length
    ) {
      bestBox.value.moreBelow = Number(more[1])
      continue
    }
    if (
      i === wrapAt + 1 &&
      cur.length > 0 &&
      line &&
      raw[i] &&
      !/^[ \t]/.test(raw[i]!) &&
      line === raw[i]!.trim() &&
      !NUMBERED_ROW_EXT_RE.test(line) &&
      !PROMPT_CLOSING_RE.test(line) &&
      !isRule(line) &&
      !PI_RULE_ROW_RE.test(raw[i]!) &&
      !allIn(line, '─━═╭╮╰╯') &&
      !PROMPT_HINT_RE.test(line.replace(PAREN_RE, ''))
    ) {
      const prev = cur.at(-1)!
      const gap =
        prev.label &&
        terminalCellWidth([...prev.label].at(-1)!) === 2 &&
        terminalCellWidth([...line][0]!) === 2
          ? ''
          : ' '
      prev.label = prev.label ? prev.label + gap + line : line
      wrapAt = i
      snap(i)
      continue
    }
    const closing = PROMPT_CLOSING_RE.exec(line)
    if (closing && cur.some((o) => o.checked !== undefined)) {
      sub = {
        label: closing[2]!,
        after: cur.length,
        selected: Boolean(closing[1]),
      }
      snap(i)
      continue
    }
    const m = NUMBERED_ROW_EXT_RE.exec(line)
    if (!m) continue
    const numStr = m[3]!
    if (numStr === '1' || ((m[2] ?? '').startsWith('↑') && numStr !== '0')) {
      cur = []
      sub = null
      start = i
      base = Number(numStr)
    } else if (numStr !== String(base + cur.length)) {
      cur = []
      sub = null
      base = 1
      continue
    }
    let label = (m[4] ?? '').trim()
    let checked: boolean | undefined
    const box = PROMPT_BOX_RE.exec(label)
    if (box) {
      checked = box[2] ? box[2] === '☑' : box[1] !== ' '
      label = label.slice(box[0].length).trim()
    }
    const marker = m[1]?.trim() ?? ''
    const cursor = CURSOR_MARKERS.has(marker)
    cur.push({
      number: numStr,
      label,
      selected: cursor || marker === '•',
      cursor,
      ...(checked !== undefined ? { checked } : {}),
    })
    wrapAt = i
    snap(i)
  }

  const best = bestBox.value
  if (
    !best ||
    best.opts.some((o) => !o.label) ||
    best.opts.filter((o) => o.cursor).length > 1
  )
    return null
  const h = p.hintRowIndex >= off ? p.hintRowIndex - off : -1
  if (
    blockedByComposer(
      p,
      best.start + off,
      best.end + off,
      (h >= 0 ? h : best.end) + off,
    )
  )
    return null

  let qRow = best.start - 1
  while (qRow >= 0 && (!lines[qRow] || allIn(lines[qRow]!, '─━═╭╮╰╯'))) qRow--
  const question = qRow >= 0 ? lines[qRow]! : null
  const hasHint = h > best.start && !underInputBox(p, h + off)
  const isQ = Boolean(
    question &&
      (question.endsWith('?') ||
        QUESTION_HEADER_RE.test(question) ||
        PROMPT_LEAD_RE.test(question)),
  )
  if (
    !best.sub &&
    !best.opts.some((o) => o.checked !== undefined || o.selected) &&
    !hasHint &&
    !isQ
  )
    return null
  const title = question ?? msg?.trim()
  if (!title) return null

  const cancel = h >= 0 && ESC_RE.test(lines[h]!.replace(PAREN_RE, ''))
  const hints =
    h > best.start
      ? (lines
          .slice(best.end + 1, h)
          .find((l) => l && PROMPT_HINT_RE.test(l.replace(PAREN_RE, ''))) ??
          lines[h]) ||
        undefined
      : undefined
  const submit: HerdrApprovalSubmit | undefined = best.sub
    ? { label: best.sub.label, row: best.sub.after }
    : undefined
  const selIdx = best.opts.findIndex((o) => o.selected)
  const cursor = best.sub?.selected
    ? best.sub.after
    : selIdx >= 0
      ? rowOfApprovalOption({ submit }, selIdx)
      : -1
  const lastChecked = best.opts.reduce(
    (a, o, i) => (o.checked !== undefined ? i : a),
    -1,
  )
  const options: HerdrApprovalOption[] = best.opts.map((o, i) => {
    const primary =
      selIdx >= 0 ? i === selIdx : i === 0 && PRIMARY_LABEL_RE.test(o.label)
    const freeText =
      isFreeTextPlaceholderLabel(o.label) ||
      (Boolean(submit) && o.checked !== undefined && i === lastChecked)
    return {
      number: o.number,
      label: o.label,
      keys: [o.number, 'enter'],
      ...(primary ? { primary: true } : {}),
      ...(o.selected ? { selected: true } : {}),
      ...(o.checked !== undefined ? { checked: o.checked } : {}),
      ...(freeText ? { freeText: true } : {}),
    }
  })

  const context = qRow >= 0 ? extractPromptContext(whole, off + qRow) : null
  const moreAbove = best.base - 1
  return {
    endRow: best.end,
    prompt: {
      kind,
      mode: 'numbered',
      title,
      screen,
      options,
      ...(context ? { context } : {}),
      ...(submit ? { submit } : {}),
      cursor,
      bare: false,
      cancel,
      ...(hints ? { hints } : {}),
      ...(hints && SPACE_TOGGLE_RE.test(hints) ? { spaceToggles: true } : {}),
      ...(moreAbove > 0 ? { moreAbove } : {}),
      ...(best.moreBelow > 0 ? { moreBelow: best.moreBelow } : {}),
    },
  }
}

function buildBareAbove(
  framed: readonly string[],
  first: number,
  fallback: string,
): { title: string; context?: HerdrApprovalContext } {
  const trim = (arr: string[]) => {
    while (arr[0] === '') arr.shift()
    while (arr.at(-1) === '') arr.pop()
  }
  let above: string[] = []
  for (let i = first - 1; i >= 0 && first - i <= 14; i--) {
    if (framed[i] && allIn(framed[i]!, '─━═╭╮╰╯├┤┌┐└┘▔▁')) break
    above.unshift(framed[i]!)
  }
  trim(above)
  if (above.length > 1 && AGY_DIALOG_TITLE_RE.test(above[0]!)) {
    above.shift()
    trim(above)
  }
  if (above.length >= 3 && above[0]!.endsWith(':')) {
    const askIdx = above.findIndex(
      (r, idx) => idx >= 2 && above[idx - 1] === '' && r.endsWith('?'),
    )
    if (askIdx >= 2)
      above = [
        above[askIdx]!,
        '',
        above.slice(0, askIdx).filter(Boolean).join(' '),
        ...above.slice(askIdx + 1),
      ]
  }
  if (above.length > 0 && BARE_SEARCH_RE.test(above.at(-1)!)) {
    above.pop()
    trim(above)
  }
  if (above.length === 0) return { title: fallback }

  let title = above[0]!
  let k = 1
  while (k < above.length && above[k] && !SENTENCE_END_RE.test(title))
    title += ` ${above[k++]!}`
  const detail = above
    .slice(k)
    .join('\n')
    .split(/\n{2,}/)
    .map((p) => p.replace(/\n/g, ' ').trim())
    .filter(Boolean)
  return detail.length > 0
    ? {
        title,
        context: { title: detail[0]!, detail: detail.slice(1), notes: [] },
      }
    : { title }
}

function parseBarePrompt(
  prepared: PreparedScreen,
  whole: readonly string[],
  framedWhole: readonly string[],
  kind: HerdrApprovalKind,
  screen: string,
  fallback: string,
): { firstRow: number; prompt: HerdrParsedApproval } | null {
  const off = Math.max(0, whole.length - 40)
  const hAbs = prepared.hintRowIndex
  if (
    hAbs < off ||
    hAbs >= whole.length ||
    underInputBox(prepared, hAbs) ||
    blockedByComposer(prepared, hAbs, hAbs, hAbs)
  )
    return null
  const raw = off === 0 ? whole : whole.slice(off)
  const framed = off === 0 ? framedWhole : framedWhole.slice(off)
  const h = hAbs - off
  const block = scanBareChoiceBlock(raw, framed, h, { markRe: BARE_MARK_RE })
  if (
    !block ||
    blockedByComposer(prepared, block.first + off, block.last + off, hAbs)
  )
    return null

  const { cur, first } = block
  let rows = block.rows
  const details = new Map<number, string>()
  const curIdx = rows.findIndex((r) => r.i === cur)
  if (
    framed[h]!.startsWith('Keyboard: ') &&
    rows.length >= 4 &&
    rows.length % 2 === 0 &&
    curIdx >= 0 &&
    curIdx % 2 === 0 &&
    rows.every(
      (_, k) =>
        k % 2 === 1 ||
        rows[k + 1]!.label.trim().split(/\s+/).length >=
          Math.max(4, rows[k]!.label.trim().split(/\s+/).length + 1),
    )
  ) {
    rows = rows.filter((r, k) => {
      if (k % 2 === 1) return false
      details.set(r.i, rows[k + 1]!.label)
      return true
    })
  }

  const sliderVal = (i: number) => {
    let stops = 0
    let at = -1
    for (const ch of raw[i]!) {
      if (ch === '◉') at = stops++
      else if (ch === '●' || ch === '○') stops++
    }
    if (at < 0) return ''
    const names = i + 1 < h ? framed[i + 1]!.split(/\s+/).filter(Boolean) : []
    return names.length === stops ? names[at]! : `${at + 1}/${stops}`
  }

  const options: HerdrApprovalOption[] = []
  let cursor = -1
  for (const r of rows) {
    if (!r.label) continue
    const labelWithMark = r.marked ? `${r.label} ✓` : r.label
    const selected = r.i === cur
    const detail = details.get(r.i)
    const opt: HerdrApprovalOption = {
      number: String(options.length + 1),
      label: labelWithMark,
      keys: ['enter'],
      ...(selected ? { selected: true, primary: true } : {}),
      ...(detail ? { detail } : {}),
    }
    const vm = BARE_VALUE_RE.exec(labelWithMark)
    if (vm) {
      const v = vm[2]!.trim()
      if (v.startsWith('(') && v.endsWith(')')) opt.label = `${vm[1]!} ${v}`
      else if (vm[3])
        Object.assign(opt, { label: vm[1]!, value: vm[3], cycles: true })
      else if (v.startsWith('◂') && v.includes('▸'))
        Object.assign(opt, {
          label: vm[1]!,
          value: v.slice(v.indexOf('▸') + 1).trim() || sliderVal(r.i),
          cycles: true,
          free: true,
        })
      else Object.assign(opt, { label: vm[1]!, value: v })
    }
    if (selected) cursor = options.length
    options.push(opt)
  }
  if (options.length < 2) return null
  if (cursor >= 0) {
    for (let idx = 0; idx < options.length; idx++)
      options[idx]!.keys = [...moveKeys(idx - cursor), 'enter']
  }
  const hints = framed[h]!
  return {
    firstRow: first,
    prompt: {
      kind,
      mode: 'numbered',
      ...buildBareAbove(framed, first, fallback),
      screen,
      options,
      cursor,
      bare: true,
      cancel: ESC_RE.test(hints),
      ...(hints ? { hints } : {}),
    },
  }
}

function parseConfirmPrompt(
  prepared: PreparedScreen,
  whole: readonly string[],
  msg: string | undefined,
): { title: string; options: ParsedApprovalOption[] } | null {
  for (let i = whole.length - 1, checked = 0; i >= 0 && checked < 3; i--) {
    const t = whole[i]!.trim()
    if (!t || DIVIDER_RE.test(t)) continue
    checked++
    const m = CONFIRM_RE.exec(t)
    if (!m) {
      if (MODAL_FOOTER_LINE_RE.test(t) || AGY_MODEL_FOOTER_RE.test(t)) continue
      return null
    }
    if (blockedByComposer(prepared, i, i, i)) return null
    const title =
      m[1]!.trim() ||
      whole
        .slice(Math.max(0, i - 12), i)
        .reverse()
        .map((l) => l.trim())
        .find(
          (l) =>
            l &&
            !DIVIDER_RE.test(l) &&
            (l.endsWith('?') || PROMPT_LEAD_RE.test(l) || l.endsWith(':')),
        ) ||
      msg?.trim()
    if (!title) return null
    const defaultNo = (m[2] ?? m[3]) === 'y/N'
    const tr = getMainTranslator()
    return {
      title,
      options: [
        {
          number: '1',
          label: tr('main.herdr.approval.yes'),
          keys: ['y', 'enter'],
          ...(!defaultNo ? { primary: true } : {}),
        },
        {
          number: '2',
          label: tr('main.herdr.approval.no'),
          keys: ['n', 'enter'],
          ...(defaultNo ? { primary: true } : {}),
        },
      ],
    }
  }
  return null
}

function parseAgySubagentApproval(
  prepared: PreparedScreen,
  whole: readonly string[],
  framed: readonly string[],
  msg: string | undefined,
  kind: HerdrApprovalKind,
) {
  const keysRow = prepared.agySubagentRowIndex
  if (keysRow < 0 || keysRow >= whole.length) return null
  let top = keysRow
  while (top > 0 && /^\s*┃/.test(whole[top - 1]!)) top--
  const [question, ...body] = framed
    .slice(top, keysRow)
    .filter((t) => t && !AGY_RULE_ONLY_RE.test(t))
  const m = body.length > 0 ? AGY_APPROVAL_CALL_RE.exec(body.join('\n')) : null
  const context: HerdrApprovalContext | undefined =
    body.length > 0
      ? m
        ? { title: m[1]!, detail: [], command: m[2]!, notes: [] }
        : { title: '', detail: body, notes: [] }
      : undefined
  const tr = getMainTranslator()
  return {
    title: question || msg?.trim() || fallbackTitle(kind),
    options: [
      {
        number: '1',
        label: tr('main.herdr.approval.approve'),
        keys: ['ctrl+k'],
        primary: true,
      },
      {
        number: '2',
        label: tr('main.herdr.approval.deny'),
        keys: [...AGY_SUBAGENT_DENY_KEYS],
      },
    ],
    ...(context ? { context } : {}),
  }
}

export function parseApprovalScreen(input: ApprovalParseInput): ParsedApproval {
  const kind = normalizeKind(input.kind)
  const engine = normalizeEngine(input.engine)
  const trimmedMsg = input.msg?.trim()

  return getOrComputePrepared(
    prepareScreen(input.screen),
    `approval:${getMainLocale()}:${kind}:${engine}:${trimmedMsg ?? ''}`,
    (p): ParsedApproval => {
      const screen = sanitizeText(input.screen.trimEnd(), 16_384)
      const whole = p.trimmedOwnRows
      const framed = p.framedOwnRows.slice(0, whole.length)
      const inline = (): ParsedApproval => ({
        kind,
        mode: 'inline-terminal',
        title: trimmedMsg || fallbackTitle(kind),
        screen,
      })

      if (engine === 'agy') {
        if (whole.some((l) => AGY_HIDDEN_LINES_RE.test(l.trim())))
          return inline()
        const sub = parseAgySubagentApproval(p, whole, framed, trimmedMsg, kind)
        if (sub)
          return {
            kind,
            mode: 'confirm',
            screen,
            ...sub,
            cursor: -1,
            cancel: false,
          }
      }
      const numbered = parseNumberedMenu(p, kind, screen, trimmedMsg)
      const bare = parseBarePrompt(
        p,
        whole,
        framed,
        kind,
        screen,
        trimmedMsg || fallbackTitle(kind),
      )
      if (
        engine === 'agy' &&
        !numbered &&
        !bare &&
        (AGY_PLAN_REVIEW_RE.test(p.cleanText) ||
          Boolean(trimmedMsg && AGY_PLAN_REVIEW_RE.test(trimmedMsg))) &&
        AGY_PLAN_TEXT_RE.test(p.cleanText)
      )
        return {
          kind,
          mode: 'text-input',
          title: trimmedMsg || 'Plan review',
          screen,
        }
      if (numbered && bare && bare.firstRow > numbered.endRow)
        return bare.prompt
      if (numbered) return numbered.prompt
      if (bare) return bare.prompt
      const confirm = parseConfirmPrompt(p, whole, trimmedMsg)
      return confirm
        ? {
            kind,
            mode: 'confirm',
            screen,
            ...confirm,
            cursor: -1,
            cancel: false,
          }
        : inline()
    },
  )
}

export function parseUnreportedApprovalScreen(
  input: ApprovalParseInput,
): ParsedApproval | null {
  const { facts } = inspectTerminalScreen({
    screen: input.screen,
    engine: input.engine,
  })
  if (!facts.screenDialog || facts.agyModelGoBack) return null
  const parsed = parseApprovalScreen(input)
  return parsed.mode === 'inline-terminal' ? null : parsed
}
