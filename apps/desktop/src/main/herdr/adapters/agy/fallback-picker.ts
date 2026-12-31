/**
 * Quarantined Tier 2 TUI screen parser, catalog parser, model matcher, and
 * model-control descriptor for Antigravity (`agy`).
 */

import type { HerdrModelChoice } from '../../../../shared/herdr.ts'
import { stripAnsi } from '../../ansi.ts'
import {
  AGY_EFFORT_TOKEN_RE,
  DIVIDER_RE,
  type EngineModelDescriptor,
  findBoxedPromptComposer,
  MODAL_OVERLAY_HINT_RE,
  makePromptBoxScreen,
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
  if (
    AGY_EFFORT_TOKEN_RE.test(right.split(/\s*·\s*/).at(-1) ?? '') ||
    /\?\s+for\s+shortcuts|shift\+tab|\/tasks\b/i.test(trimmed) ||
    AGY_MODE_RULES.some(([re]) => re.test(trimmed))
  ) {
    return true
  }
  return (
    cleaned.split(/\s{2,}/).length >= 2 &&
    !NUMBERED_OPTION_RE.test(cleaned) &&
    !/^[>❯›]/.test(cleaned)
  )
}

const findAgyComposerBounds = (cleanLines: readonly string[]) =>
  findBoxedPromptComposer(cleanLines, AGY_PROMPT_RE, isAgyFooterLine)

function normalizeAgyMode(raw: string): string | null {
  const base = raw
    .trim()
    .toLowerCase()
    .replace(/\s+mode$/, '')
  if (/^(?:default|normal|ask)$/.test(base)) return 'default'
  return AGY_MODE_RULES.find(([re]) => re.test(`${base} mode`))?.[1] ?? null
}

function parseAgyScreen(lines: readonly string[]): ParsedScreenModelState {
  const bounds = findAgyComposerBounds(lines)
  const footer = bounds ? lines.slice(bounds.footerStart) : lines.slice(-6)
  let modelLabel: string | null = null
  let effort: string | null = null
  let mode: string | null = null

  for (let i = footer.length - 1; i >= 0; i--) {
    const cleaned = cleanAgyFooter(footer[i]!)
    if (!cleaned || DIVIDER_RE.test(cleaned)) continue
    const wideParts = cleaned.split(/\s{2,}/)
    const dotParts = wideParts
      .at(-1)!
      .trim()
      .split(/\s*·\s*/)
      .map((p) => p.trim())
      .filter(Boolean)

    if (dotParts.length >= 2) {
      const last = dotParts.at(-1)!
      if (AGY_EFFORT_TOKEN_RE.test(last)) {
        effort = last.toLowerCase().replace(/\s+/g, '-')
        modelLabel = dotParts.at(-2)!
        mode =
          dotParts.length >= 3
            ? (normalizeAgyMode(dotParts.at(-3)!) ?? 'default')
            : 'default'
        break
      }
      if (dotParts.length === 2) {
        const maybeMode = normalizeAgyMode(dotParts[0]!)
        if (maybeMode && !/shift\+tab|for shortcuts/i.test(dotParts[1]!)) {
          mode = maybeMode
          modelLabel = dotParts[1]!
          break
        }
      }
    } else if (
      dotParts.length === 1 &&
      wideParts.length >= 2 &&
      !/shift\+tab|for shortcuts|ctrl\+|esc\b/i.test(dotParts[0]!) &&
      !/^[>❯›]/.test(dotParts[0]!)
    ) {
      modelLabel = dotParts[0]!
      mode = 'default'
      break
    }
  }

  if (mode === null || mode === 'default') {
    for (let i = footer.length - 1; i >= 0; i--) {
      const hit = AGY_MODE_RULES.find(([re]) => re.test(footer[i]!))
      if (hit) {
        mode = hit[1]
        break
      }
    }
  }
  return { model: null, modelLabel, effort, mode }
}

export const agyScreenDescriptor = makePromptBoxScreen({
  findComposerBounds: findAgyComposerBounds,
  parseScreen: parseAgyScreen,
  promptRe: AGY_PROMPT_RE,
  placeholderRe: AGY_PLACEHOLDER_RE,
})

// --- Catalog parser & model matcher ---

export function parseAgyModels(stdout: string): HerdrModelChoice[] {
  const grouped = new Map<
    string,
    { label: string; efforts: Set<string>; ambiguous: boolean }
  >()
  const standalone = new Map<string, { label: string; ambiguous: boolean }>()
  const order = new Set<string>()

  for (const rawLine of stdout.split('\n')) {
    const cleanLine = stripAnsi(rawLine, 'basic')
    const trimmed = (
      cleanLine.includes('\r')
        ? cleanLine.slice(cleanLine.lastIndexOf('\r') + 1)
        : cleanLine
    ).trim()
    if (!trimmed) continue
    const tabIdx = trimmed.indexOf('\t')
    const cols = tabIdx > 0 ? null : trimmed.split(/\s{2,}/)
    const rawId =
      tabIdx > 0 ? trimmed.slice(0, tabIdx).trim() : (cols?.[0]?.trim() ?? '')
    const rawLabel =
      tabIdx > 0
        ? trimmed.slice(tabIdx + 1).trim()
        : cols && cols.length >= 2
          ? cols.slice(1).join(' ').trim()
          : ''
    if (!rawId || !rawLabel || /\s/.test(rawId)) continue

    const idMatch = AGY_ID_EFFORT_RE.exec(rawId)
    const labelMatch = AGY_LABEL_EFFORT_RE.exec(rawLabel)
    const idLevel = idMatch?.[2]?.toLowerCase() ?? null
    const labelLevel =
      labelMatch?.[2]?.toLowerCase().replace(/\s+/g, '-') ?? null

    if (idMatch && labelMatch && idLevel !== null && idLevel === labelLevel) {
      const baseSlug = idMatch[1]!.trim()
      const baseLabel = labelMatch[1]!.trim()
      if (!baseSlug || !baseLabel) continue
      order.add(baseSlug)
      const entry = grouped.get(baseSlug)
      if (!entry) {
        grouped.set(baseSlug, {
          label: baseLabel,
          efforts: new Set([idLevel]),
          ambiguous: false,
        })
      } else {
        if (entry.label.toLowerCase() !== baseLabel.toLowerCase()) {
          entry.ambiguous = true
        }
        entry.efforts.add(idLevel)
      }
    } else {
      order.add(rawId)
      const existing = standalone.get(rawId)
      if (!existing) {
        standalone.set(rawId, { label: rawLabel, ambiguous: false })
      } else if (existing.label.toLowerCase() !== rawLabel.toLowerCase()) {
        existing.ambiguous = true
      }
    }
  }

  const candidates: HerdrModelChoice[] = []
  for (const slug of order) {
    const g = grouped.get(slug)
    const s = standalone.get(slug)
    if (g && s) continue
    if (g && !g.ambiguous) {
      candidates.push({
        id: slug,
        label: g.label,
        efforts: sortEfforts([...g.efforts]),
      })
    } else if (s && !s.ambiguous) {
      candidates.push({ id: slug, label: s.label, efforts: [] })
    }
  }

  const labelCounts = new Map<string, number>()
  for (const item of candidates) {
    const key = item.label.toLowerCase()
    labelCounts.set(key, (labelCounts.get(key) ?? 0) + 1)
  }
  return candidates.filter(
    (item) => labelCounts.get(item.label.toLowerCase()) === 1,
  )
}

const resolveAgyFromLabel = (
  label: string | null | undefined,
  models: readonly HerdrModelChoice[],
): string | null => {
  const trimmed = label?.trim().toLowerCase()
  return trimmed
    ? (models.find((m) => m.label.toLowerCase() === trimmed)?.id ?? null)
    : null
}

function resolveAgyFromTranscriptModel(
  raw: string | null | undefined,
  models: readonly HerdrModelChoice[],
): { model: string | null; effort: string | null } {
  const trimmed = raw?.trim()
  if (!trimmed) return { model: null, effort: null }
  const direct = models.find(
    (m) => m.id.toLowerCase() === trimmed.toLowerCase(),
  )
  if (direct) return { model: direct.id, effort: null }
  const m = AGY_ID_EFFORT_RE.exec(trimmed)
  if (!m) return { model: trimmed, effort: null }
  const base = m[1]!
  const grouped = models.find((c) => c.id.toLowerCase() === base.toLowerCase())
  return { model: grouped ? grouped.id : base, effort: m[2]!.toLowerCase() }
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
  resolveModelId: resolveAgyFromLabel,
  resolveCurrentState({ parsed, meta, models }) {
    const fromLabel = resolveAgyFromLabel(parsed.modelLabel, models)
    if (fromLabel) {
      return { model: fromLabel, effort: parsed.effort, mode: parsed.mode }
    }
    const fallback = resolveAgyFromTranscriptModel(meta?.model, models)
    return {
      model: fallback.model ?? parsed.modelLabel,
      effort: parsed.effort ?? fallback.effort,
      mode: parsed.mode,
    }
  },
  matchesModelText: (candidate, targetModel, targetChoice, models) =>
    resolveAgyFromLabel(candidate, models) === targetModel ||
    Boolean(
      targetChoice &&
        candidate?.toLowerCase() === targetChoice.label.toLowerCase(),
    ),
}
