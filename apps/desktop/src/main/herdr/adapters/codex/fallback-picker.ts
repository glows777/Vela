/**
 * Quarantined Tier 2 TUI screen parser, catalog parser, model matcher, and
 * model-control descriptor for OpenAI Codex CLI (`codex`).
 */

import type { HerdrModelChoice } from '../../../../shared/herdr.ts'
import { stripAnsi } from '../../ansi.ts'
import { asRecord } from '../../parsers/normalize.ts'
import {
  type ComposerBounds,
  countRegexMatches,
  DIVIDER_RE,
  type EngineModelDescriptor,
  findBoxedPromptComposer,
  findLastRegexMatch,
  MODAL_OVERLAY_HINT_RE,
  makePromptBoxScreen,
  type ParsedScreenModelState,
  sortEfforts,
  splitCleanLines,
} from '../fallback-screen-shared.ts'

const CODEX_FOOTER_MODEL_RE =
  /^([A-Za-z0-9._:/-]+(?:\s+[A-Za-z0-9._:/-]+)*)\s+(default|none|minimal|low|medium|high|xhigh|max|ultra|persistent)\s*·/i
const CODEX_FOOTER_NO_EFFORT_RE =
  /^([A-Za-z0-9._:/-]+)\s*·\s*(?:~\/|\/|[A-Za-z]:\\)\S*(?:\s*·.*)?$/
const CODEX_PLAN_MODE_RE = /(?:\bplan\s+mode\b|\bmode:\s*plan\b|\[plan\])/i
const CODEX_PROMPT_RE = /^\s*(›)\s*(.*)$/
const CODEX_PLACEHOLDER_RE =
  /^(?:Ask\s+Codex|Explain\s+this\s+codebase|Improve\s+documentation\s+in\s+@|Find\s+and\s+fix\s+a\s+bug\s+in\s+@|Summarize\s+recent\s+commits|Write\s+tests\s+for\s+@|Implement\s+\{feature\})/i
const CODEX_BRAILLE_SNOW_RE = /[\u2800-\u28ff]/g
const CODEX_MODEL_CHANGED_RE = /\bModel changed to\b/g
const CODEX_UNEXPECTED_ARG_RE = /\bUnexpected argument\b/gi
const CODEX_MODEL_CHANGED_DETAIL_RE =
  /\bModel changed to\s+([A-Za-z0-9._:/-]+)(?:\s+\(?(none|minimal|low|medium|high|xhigh|max|ultra|persistent)\)?\b)?/g
// biome-ignore lint/suspicious/noControlCharactersInRegex: reject whitespace and control characters in Codex slugs
const UNSAFE_CODEX_SLUG_RE = /[\s\x00-\x1f\x7f-\x9f]/

export const countCodexModelChangedLines = (rawScreen: string): number =>
  countRegexMatches(rawScreen, CODEX_MODEL_CHANGED_RE)

export const countCodexUnexpectedArgLines = (rawScreen: string): number =>
  countRegexMatches(rawScreen, CODEX_UNEXPECTED_ARG_RE)

export const parseCodexModelChangedNotice = (
  rawScreen: string,
): { model: string; effort: string | null } | null =>
  findLastRegexMatch(
    stripAnsi(rawScreen),
    CODEX_MODEL_CHANGED_DETAIL_RE,
    (m) => {
      const model = m[1]?.trim()
      return model ? { model, effort: m[2] ? m[2].toLowerCase() : null } : null
    },
  )

const stripCodexBrailleSnow = (line: string) =>
  line.replace(CODEX_BRAILLE_SNOW_RE, ' ')

const isCodexModelFooterLine = (trimmed: string) =>
  CODEX_FOOTER_MODEL_RE.test(trimmed) || CODEX_FOOTER_NO_EFFORT_RE.test(trimmed)

function isCodexFooterLine(trimmed: string): boolean {
  const clean = stripCodexBrailleSnow(trimmed).trim()
  if (!clean || DIVIDER_RE.test(clean)) return true
  if (MODAL_OVERLAY_HINT_RE.test(clean)) return false
  return (
    /\?\s+for\s+shortcuts|shift\+tab|\bcontext\s+left\b|\d+%\s+left\b/i.test(
      clean,
    ) ||
    isCodexModelFooterLine(clean) ||
    CODEX_PLAN_MODE_RE.test(clean)
  )
}

function findCodexComposerBounds(
  cleanLines: readonly string[],
): ComposerBounds | null {
  const bounds = findBoxedPromptComposer(
    cleanLines,
    CODEX_PROMPT_RE,
    isCodexFooterLine,
  )
  if (!bounds || bounds.bodyEnd + 1 !== bounds.footerStart) return bounds
  let seenModelFooter = false
  for (let i = cleanLines.length - 1; i >= bounds.footerStart; i--) {
    const clean = stripCodexBrailleSnow(cleanLines[i]!).trim()
    if (!clean || !isCodexModelFooterLine(clean)) continue
    if (seenModelFooter) return { ...bounds, bodyEnd: i, footerStart: i + 1 }
    seenModelFooter = true
  }
  return bounds
}

function parseCodexScreen(lines: readonly string[]): ParsedScreenModelState {
  const bounds = findCodexComposerBounds(lines)
  const footer = bounds ? lines.slice(bounds.footerStart) : lines.slice(-6)
  let model: string | null = null
  let effort: string | null = null
  let mode: string | null = null
  let sawCodexFooter = bounds !== null

  for (let i = footer.length - 1; i >= 0; i--) {
    const trimmed = stripCodexBrailleSnow(footer[i]!).trim()
    if (!trimmed || DIVIDER_RE.test(trimmed)) continue
    if (
      /\?\s+for\s+shortcuts|\bcontext\s+left\b|\d+%\s+left\b/i.test(trimmed)
    ) {
      sawCodexFooter = true
    }
    if (CODEX_PLAN_MODE_RE.test(trimmed)) {
      mode = 'plan'
      sawCodexFooter = true
    }
    if (!model) {
      const match = CODEX_FOOTER_MODEL_RE.exec(trimmed)
      const noEffort = match ? null : CODEX_FOOTER_NO_EFFORT_RE.exec(trimmed)
      const rawModel = (match?.[1] ?? noEffort?.[1])?.trim()
      if (rawModel && rawModel.toLowerCase() !== 'plan') {
        model = /^GPT-/i.test(rawModel) ? `gpt-${rawModel.slice(4)}` : rawModel
        if (match?.[2]) {
          const rawEffort = match[2].toLowerCase()
          effort = rawEffort === 'default' ? null : rawEffort
        }
        sawCodexFooter = true
      }
    }
  }

  const notice = parseCodexModelChangedNotice(lines.join('\n'))
  return {
    model,
    modelLabel: model,
    effort,
    mode: mode ?? (sawCodexFooter ? 'default' : null),
    ...(notice
      ? { setModelText: notice.model, setEffortText: notice.effort }
      : {}),
  }
}

export const codexScreenDescriptor = makePromptBoxScreen({
  findComposerBounds: findCodexComposerBounds,
  parseScreen: parseCodexScreen,
  promptRe: CODEX_PROMPT_RE,
  placeholderRe: CODEX_PLACEHOLDER_RE,
  preprocessLine: stripCodexBrailleSnow,
})

// --- Catalog parser & model matcher ---

export function parseCodexCatalogModels(jsonText: string): HerdrModelChoice[] {
  let rawModels: unknown
  try {
    rawModels = asRecord(JSON.parse(jsonText))?.models
  } catch {
    return []
  }
  if (!Array.isArray(rawModels)) return []
  const seen = new Set<string>()
  const out: HerdrModelChoice[] = []
  for (const item of rawModels) {
    const rec = asRecord(item)
    const slug = typeof rec?.slug === 'string' ? rec.slug.trim() : ''
    if (
      !rec ||
      !slug ||
      slug.startsWith('-') ||
      UNSAFE_CODEX_SLUG_RE.test(slug) ||
      (rec.visibility !== undefined && rec.visibility !== 'list') ||
      seen.has(slug)
    ) {
      continue
    }
    seen.add(slug)
    const efforts = Array.isArray(rec.supported_reasoning_levels)
      ? sortEfforts(
          rec.supported_reasoning_levels
            .map((entry) => asRecord(entry)?.effort)
            .filter((lvl): lvl is string => typeof lvl === 'string'),
        )
      : undefined
    const rawDefault =
      typeof rec.default_reasoning_level === 'string'
        ? rec.default_reasoning_level.trim().toLowerCase()
        : ''
    out.push({
      id: slug,
      label:
        typeof rec.display_name === 'string' && rec.display_name.trim()
          ? rec.display_name.trim()
          : slug,
      ...(efforts !== undefined ? { efforts } : {}),
      ...(rawDefault && efforts?.length !== 0
        ? { defaultEffort: rawDefault }
        : {}),
    })
  }
  return out
}

const normalizeCodexLookup = (raw: string) =>
  raw
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, '-')

const codexSlugTail = (raw: string) => {
  const slash = raw.lastIndexOf('/')
  return slash >= 0 ? raw.slice(slash + 1) : raw
}

export function resolveCodexModelId(
  raw: string | null | undefined,
  models: readonly HerdrModelChoice[],
  preferredModelId?: string | null,
): string | null {
  const trimmed = raw?.trim()
  if (!trimmed) return null
  const low = trimmed.toLowerCase()
  const norm = normalizeCodexLookup(trimmed)
  const hit =
    models.find((c) => c.id.toLowerCase() === low) ??
    models.find((c) => c.label.toLowerCase() === low) ??
    models.find(
      (c) =>
        normalizeCodexLookup(c.id) === norm ||
        normalizeCodexLookup(c.label) === norm,
    )
  if (hit) return hit.id

  const hasPrefix = trimmed.includes('/')
  const rawTailNorm = normalizeCodexLookup(codexSlugTail(trimmed))
  if (rawTailNorm) {
    const tailMatches = models.filter((c) =>
      hasPrefix
        ? !c.id.includes('/') && normalizeCodexLookup(c.id) === rawTailNorm
        : c.id.includes('/') &&
          normalizeCodexLookup(codexSlugTail(c.id)) === rawTailNorm,
    )
    if (tailMatches.length === 1) return tailMatches[0]!.id
    if (tailMatches.length > 1 && preferredModelId?.trim()) {
      const prefLow = preferredModelId.trim().toLowerCase()
      const prefNorm = normalizeCodexLookup(preferredModelId)
      const preferred = tailMatches.find(
        (c) =>
          c.id.toLowerCase() === prefLow ||
          normalizeCodexLookup(c.id) === prefNorm,
      )
      if (preferred) return preferred.id
    }
  }
  return trimmed
}

export const codexModelDescriptor: EngineModelDescriptor = {
  catalog: { kind: 'codex-files' },
  persistsDefault: false,
  minEffortsForLive: 1,
  defaultEfforts: ['low', 'medium', 'high', 'xhigh'],
  modes: [
    { id: 'default', labelKey: 'main.herdr.model.mode.default' },
    { id: 'plan', labelKey: 'main.herdr.model.mode.plan' },
  ],
  maxModeCycleSteps: 3,
  directModeCommands: { plan: '/plan' },
  usesTranscriptMetaForApply: true,
  propagateMetaEffortOnModelSwitch: true,
  skipGenericScreenConfirm: true,
  resolveModelId: resolveCodexModelId,
  resolveCurrentState({ parsed, meta, models, activeConfigModel }) {
    const screenModel = resolveCodexModelId(
      parsed.model,
      models,
      activeConfigModel,
    )
    return {
      model:
        screenModel !== null && models.some((m) => m.id === screenModel)
          ? screenModel
          : (resolveCodexModelId(meta?.model, models, activeConfigModel) ??
            resolveCodexModelId(
              parsed.setModelText,
              models,
              activeConfigModel,
            ) ??
            screenModel),
      effort: parsed.effort ?? meta?.effort ?? parsed.setEffortText ?? null,
      mode: parsed.mode ?? meta?.permissionMode ?? null,
    }
  },
  buildEffortCommand(targetEffort, initialState) {
    const currentModel = resolveCodexModelId(
      initialState.current.model?.trim(),
      initialState.models,
    )?.trim()
    return !currentModel ||
      currentModel.startsWith('-') ||
      UNSAFE_CODEX_SLUG_RE.test(currentModel)
      ? {
          ok: false,
          error:
            'Could not determine the active Codex model; switch reasoning effort in Terminal (/model).',
        }
      : {
          ok: true,
          command: `/model ${currentModel} --reasoning=${targetEffort}`,
        }
  },
  checkSwitchBlocker({ kind, screen, baselineScreen, target, targetLabel }) {
    if (
      countCodexUnexpectedArgLines(screen) >
      countCodexUnexpectedArgLines(baselineScreen)
    ) {
      return {
        code: 'unsupported',
        message:
          kind === 'model'
            ? 'This Codex version does not support /model arguments; switch in Terminal instead.'
            : 'This Codex version does not support /model --reasoning; switch in Terminal instead.',
        freshTranscript: true,
      }
    }
    if (
      codexScreenDescriptor.detectOpenModal(splitCleanLines(screen), screen)
    ) {
      return {
        code: 'failed',
        message:
          kind === 'model'
            ? `Codex opened an interactive selector instead of switching directly to "${targetLabel}".`
            : `Codex opened an interactive selector instead of switching effort to "${target}".`,
        sendEsc: true,
      }
    }
    return null
  },
  checkModelConfirmExtra({
    screen,
    baselineScreen,
    baselineParsed,
    parsed,
    targetModel,
    models,
  }) {
    const notice = parseCodexModelChangedNotice(screen)
    const countIncreased =
      countCodexModelChangedLines(screen) >
      countCodexModelChangedLines(baselineScreen)
    const noticeChanged =
      resolveCodexModelId(baselineParsed.setModelText, models) !==
        targetModel &&
      resolveCodexModelId(notice?.model, models) === targetModel
    const footerChanged =
      resolveCodexModelId(baselineParsed.model, models) !== targetModel &&
      resolveCodexModelId(parsed.model, models) === targetModel
    if (!countIncreased && !noticeChanged && !footerChanged) return null
    const effort =
      countIncreased || noticeChanged
        ? (notice?.effort ?? parsed.effort ?? undefined)
        : (parsed.effort ?? undefined)
    return effort ? { effort } : {}
  },
  checkEffortConfirmExtra({
    screen,
    baselineScreen,
    baselineParsed,
    parsed,
    targetEffort,
  }) {
    const notice = parseCodexModelChangedNotice(screen)
    if (
      countCodexModelChangedLines(screen) >
      countCodexModelChangedLines(baselineScreen)
    ) {
      return notice?.effort && notice.effort !== targetEffort
        ? {
            ok: false,
            code: 'unsupported',
            message: `Codex applied effort "${notice.effort}" instead of "${targetEffort}".`,
          }
        : { ok: true }
    }
    return (baselineParsed.effort !== targetEffort &&
      parsed.effort === targetEffort) ||
      (baselineParsed.setEffortText !== targetEffort &&
        notice?.effort === targetEffort)
      ? { ok: true }
      : null
  },
}
