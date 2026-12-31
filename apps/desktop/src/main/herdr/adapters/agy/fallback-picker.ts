/**
 * Quarantined Tier 2 TUI screen parser, catalog parser, model matcher, and
 * model-control descriptor for Antigravity (`agy`), backed by `PreparedScreen`.
 */

import type { HerdrModelChoice } from '../../../../shared/herdr.ts'
import { stripAnsi } from '../../ansi.ts'
import type { PreparedScreen } from '../../screen-state/prepared.ts'
import {
  AGY_EFFORT_TOKEN_RE,
  type ComposerBounds,
  DIVIDER_RE,
  type EngineModelDescriptor,
  findComposerBox,
  footerLinesOf,
  MODAL_OVERLAY_HINT_RE,
  makeEngineScreenDescriptor,
  NUMBERED_OPTION_RE,
  type ParsedScreenModelState,
  sortEfforts,
} from '../fallback-screen-shared.ts'

const AGY_TASKS_SUFFIX_RE = /\s*·\s*(?:\d+\s+tasks?\s*·\s*)?\/tasks\b.*$/i
const AGY_USAGE_SUFFIX_RE =
  /\s*(?:·\s*)?(?:[▁▂▃▄▅▆▇█]+\s*\d+%.*|\d+%\s*(?:left|used|ctx|context)\b.*|resets\s+\d+[hm]\b.*)$/i
const AGY_PROMPT_RE = /^\s*(?:[│┃]\s*)?([>❯›])\s*(.*?)(?:\s*[│┃])?$/
const AGY_PLACEHOLDER_RE =
  /^(?:Ask\s+anything|Type\s+(?:a\s+|your\s+)?message|Describe\s+a\s+task|Message\s+Antigravity|Press\s+\/|What\s+would\s+you\s+like\s+to|shift\+tab\s+to\s+(?:cycle|switch)|(?:plan|auto|accept[\s-]edits|best[\s-]of[\s-]n)\s+mode\s*[:—–-])/i
const AGY_ID_EFFORT_RE =
  /^(.+?)-(extra-low|none|minimal|low|medium|high|xhigh|max)$/i
const AGY_LABEL_EFFORT_RE =
  /^(.+?)\s*\((extra[\s-]low|none|minimal|low|medium|high|xhigh|max)\)$/i
const AGY_MODE_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/\baccept[\s-]?edits\b/i, 'accept-edits'],
  [/\bplan\s+mode\b/i, 'plan'],
  [/\bauto\s+mode\b/i, 'auto'],
  [/\bbest[\s-]?of[\s-]?n(?:\s+mode)?\b/i, 'best-of-n'],
]

const cleanAgyFooter = (line: string) =>
  line
    .trim()
    .replace(AGY_TASKS_SUFFIX_RE, '')
    .replace(AGY_USAGE_SUFFIX_RE, '')
    .replace(/\s*·\s*$/, '')
    .trim()

function isAgyFooterLine(trimmed: string): boolean {
  if (!trimmed || DIVIDER_RE.test(trimmed)) return true
  if (MODAL_OVERLAY_HINT_RE.test(trimmed)) return false
  const cleaned = cleanAgyFooter(trimmed)
  const right = cleaned.split(/\s{2,}/).at(-1) ?? ''
  return (
    AGY_EFFORT_TOKEN_RE.test(right.split(/\s*·\s*/).at(-1) ?? '') ||
    /\?\s+for\s+shortcuts|shift\+tab|\/tasks\b/i.test(trimmed) ||
    AGY_MODE_RULES.some(([re]) => re.test(trimmed)) ||
    (cleaned.split(/\s{2,}/).length >= 2 &&
      !NUMBERED_OPTION_RE.test(cleaned) &&
      !/^[>❯›]/.test(cleaned))
  )
}

const normalizeAgyMode = (raw: string) => {
  const base = raw
    .trim()
    .toLowerCase()
    .replace(/\s+mode$/, '')
  return /^(?:default|normal|ask)$/.test(base)
    ? 'default'
    : (AGY_MODE_RULES.find(([re]) => re.test(`${base} mode`))?.[1] ?? null)
}

function parseAgyScreen(
  prepared: PreparedScreen,
  bounds: ComposerBounds | null,
): ParsedScreenModelState {
  const footer = [...footerLinesOf(prepared, bounds)].reverse()
  let [modelLabel, effort, mode]: [
    string | null,
    string | null,
    string | null,
  ] = [null, null, null]
  for (const raw of footer) {
    const cleaned = cleanAgyFooter(raw)
    if (!cleaned || DIVIDER_RE.test(cleaned)) continue
    const wide = cleaned.split(/\s{2,}/)
    const dots = wide
      .at(-1)!
      .trim()
      .split(/\s*·\s*/)
      .map((p) => p.trim())
      .filter(Boolean)
    if (dots.length >= 2) {
      if (AGY_EFFORT_TOKEN_RE.test(dots.at(-1)!)) {
        effort = dots.at(-1)!.toLowerCase().replace(/\s+/g, '-')
        modelLabel = dots.at(-2)!
        mode =
          dots.length >= 3
            ? (normalizeAgyMode(dots.at(-3)!) ?? 'default')
            : 'default'
        break
      }
      if (dots.length === 2) {
        const m = normalizeAgyMode(dots[0]!)
        if (m && !/shift\+tab|for shortcuts/i.test(dots[1]!)) {
          mode = m
          modelLabel = dots[1]!
          break
        }
      }
    } else if (
      dots.length === 1 &&
      wide.length >= 2 &&
      !/shift\+tab|for shortcuts|ctrl\+|esc\b/i.test(dots[0]!) &&
      !/^[>❯›]/.test(dots[0]!)
    ) {
      modelLabel = dots[0]!
      mode = 'default'
      break
    }
  }
  if (!mode || mode === 'default')
    mode =
      footer
        .map((raw) => AGY_MODE_RULES.find(([re]) => re.test(raw))?.[1])
        .find(Boolean) ?? mode
  return { model: null, modelLabel, effort, mode }
}

export const agyScreenDescriptor = makeEngineScreenDescriptor({
  cacheKey: 'agy',
  findComposerBounds: (lines) =>
    findComposerBox(lines, {
      promptRe: AGY_PROMPT_RE,
      isFooter: isAgyFooterLine,
    }),
  parseScreen: parseAgyScreen,
  promptRe: AGY_PROMPT_RE,
  placeholderRe: AGY_PLACEHOLDER_RE,
})

export function parseAgyModels(stdout: string): HerdrModelChoice[] {
  const grouped = new Map<
    string,
    { label: string; efforts: Set<string>; ambiguous: boolean }
  >()
  const standalone = new Map<string, { label: string; ambiguous: boolean }>()
  const order = new Set<string>()
  for (const rawLine of stdout.split('\n')) {
    const clean = stripAnsi(rawLine, 'basic')
    const trimmed = clean.slice(clean.lastIndexOf('\r') + 1).trim()
    if (!trimmed) continue
    const tab = trimmed.indexOf('\t')
    const cols =
      tab > 0
        ? [trimmed.slice(0, tab), trimmed.slice(tab + 1)]
        : trimmed.split(/\s{2,}/)
    const [rawId, rawLabel] = [
      cols[0]?.trim() ?? '',
      cols.slice(1).join(' ').trim(),
    ]
    if (!rawId || !rawLabel || /\s/.test(rawId)) continue

    const [idM, lblM] = [
      AGY_ID_EFFORT_RE.exec(rawId),
      AGY_LABEL_EFFORT_RE.exec(rawLabel),
    ]
    const idLvl = idM?.[2]?.toLowerCase()
    const lblLvl = lblM?.[2]?.toLowerCase().replace(/\s+/g, '-')
    if (
      idM &&
      lblM &&
      idLvl &&
      idLvl === lblLvl &&
      idM[1]!.trim() &&
      lblM[1]!.trim()
    ) {
      const [slug, label] = [idM[1]!.trim(), lblM[1]!.trim()]
      order.add(slug)
      const g = grouped.get(slug)
      if (!g)
        grouped.set(slug, {
          label,
          efforts: new Set([idLvl]),
          ambiguous: false,
        })
      else {
        if (g.label.toLowerCase() !== label.toLowerCase()) g.ambiguous = true
        g.efforts.add(idLvl)
      }
    } else {
      order.add(rawId)
      const s = standalone.get(rawId)
      if (!s) standalone.set(rawId, { label: rawLabel, ambiguous: false })
      else if (s.label.toLowerCase() !== rawLabel.toLowerCase())
        s.ambiguous = true
    }
  }
  const cands: HerdrModelChoice[] = []
  for (const slug of order) {
    const [g, s] = [grouped.get(slug), standalone.get(slug)]
    if (g && s) continue
    if (g && !g.ambiguous)
      cands.push({
        id: slug,
        label: g.label,
        efforts: sortEfforts([...g.efforts]),
      })
    else if (s && !s.ambiguous)
      cands.push({ id: slug, label: s.label, efforts: [] })
  }
  const counts = new Map<string, number>()
  for (const c of cands)
    counts.set(
      c.label.toLowerCase(),
      (counts.get(c.label.toLowerCase()) ?? 0) + 1,
    )
  return cands.filter((c) => counts.get(c.label.toLowerCase()) === 1)
}

const resolveLabel = (
  label: string | null | undefined,
  models: readonly HerdrModelChoice[],
) => {
  const low = label?.trim().toLowerCase()
  return low
    ? (models.find((m) => m.label.toLowerCase() === low)?.id ?? null)
    : null
}

export const agyModelDescriptor: EngineModelDescriptor = {
  catalog: {
    kind: 'cli',
    argv: ['agy', 'models'],
    parseModels: parseAgyModels,
  },
  persistsDefault: true,
  minEffortsForLive: 1,
  fallbackToFirstModelEfforts: true,
  modes: [
    { id: 'default', labelKey: 'main.herdr.model.mode.default' },
    { id: 'accept-edits', labelKey: 'main.herdr.model.mode.acceptEdits' },
    { id: 'plan', labelKey: 'main.herdr.model.mode.plan' },
    { id: 'auto', labelKey: 'main.herdr.model.mode.auto' },
    {
      id: 'best-of-n',
      labelKey: 'main.herdr.model.mode.bestOfN',
      onlyWhenCurrent: true,
    },
  ],
  usesTranscriptMetaForApply: false,
  effortCommandPrefix: '/effort',
  resolveModelId: resolveLabel,
  resolveCurrentState({ parsed, meta, models }) {
    const fromLabel = resolveLabel(parsed.modelLabel, models)
    if (fromLabel)
      return { model: fromLabel, effort: parsed.effort, mode: parsed.mode }
    const raw = meta?.model?.trim()
    const direct = raw
      ? models.find((m) => m.id.toLowerCase() === raw.toLowerCase())
      : undefined
    const m = raw && !direct ? AGY_ID_EFFORT_RE.exec(raw) : null
    const grouped = m
      ? models.find((c) => c.id.toLowerCase() === m[1]!.toLowerCase())
      : undefined
    return {
      model:
        (direct ? direct.id : m ? (grouped ? grouped.id : m[1]!) : raw) ??
        parsed.modelLabel,
      effort: parsed.effort ?? m?.[2]?.toLowerCase() ?? null,
      mode: parsed.mode,
    }
  },
  matchesModelText: (cand, targetModel, targetChoice, models) =>
    resolveLabel(cand, models) === targetModel ||
    Boolean(
      targetChoice && cand?.toLowerCase() === targetChoice.label.toLowerCase(),
    ),
}
