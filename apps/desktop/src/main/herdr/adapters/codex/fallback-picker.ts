/**
 * Quarantined Tier 2 TUI screen parser, catalog parser, model matcher, and
 * model-control descriptor for OpenAI Codex CLI (`codex`), backed by `PreparedScreen`.
 */

import type { HerdrModelChoice } from '../../../../shared/herdr.ts'
import { asRecord } from '../../parsers/normalize.ts'
import {
  type PreparedScreen,
  prepareScreen,
} from '../../screen-state/prepared.ts'
import {
  type ComposerBounds,
  countStyledMatches,
  DIVIDER_RE,
  type EngineModelDescriptor,
  findComposerBox,
  findLastRegexMatch,
  footerLinesOf,
  MODAL_OVERLAY_HINT_RE,
  makeEngineScreenDescriptor,
  type ParsedScreenModelState,
  sortEfforts,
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
const UNSAFE_CODEX_SLUG_RE =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: reject whitespace and control characters in Codex slugs
  /[\s\x00-\x1f\x7f-\x9f]/

export const countCodexModelChangedLines = (raw: string) =>
  countStyledMatches(raw, CODEX_MODEL_CHANGED_RE)
export const countCodexUnexpectedArgLines = (raw: string) =>
  countStyledMatches(raw, CODEX_UNEXPECTED_ARG_RE)

const parseNoticeOn = (text: string) =>
  findLastRegexMatch(text, CODEX_MODEL_CHANGED_DETAIL_RE, (m) =>
    m[1]?.trim()
      ? { model: m[1].trim(), effort: m[2]?.toLowerCase() ?? null }
      : null,
  )

export const parseCodexModelChangedNotice = (raw: string) =>
  parseNoticeOn(prepareScreen(raw).styledText)

const stripSnow = (line: string) => line.replace(CODEX_BRAILLE_SNOW_RE, ' ')
const isModelFooter = (t: string) =>
  CODEX_FOOTER_MODEL_RE.test(t) || CODEX_FOOTER_NO_EFFORT_RE.test(t)

function isCodexFooterLine(trimmed: string): boolean {
  const clean = stripSnow(trimmed).trim()
  return (
    !clean ||
    DIVIDER_RE.test(clean) ||
    (!MODAL_OVERLAY_HINT_RE.test(clean) &&
      (/\?\s+for\s+shortcuts|shift\+tab|\bcontext\s+left\b|\d+%\s+left\b/i.test(
        clean,
      ) ||
        isModelFooter(clean) ||
        CODEX_PLAN_MODE_RE.test(clean)))
  )
}

function findCodexComposerBounds(
  lines: readonly string[],
): ComposerBounds | null {
  const bounds = findComposerBox(lines, {
    promptRe: CODEX_PROMPT_RE,
    isFooter: isCodexFooterLine,
  })
  if (!bounds || bounds.bodyEnd + 1 !== bounds.footerStart) return bounds
  let seen = false
  for (let i = lines.length - 1; i >= bounds.footerStart; i--) {
    const clean = stripSnow(lines[i]!).trim()
    if (!clean || !isModelFooter(clean)) continue
    if (seen) return { ...bounds, bodyEnd: i, footerStart: i + 1 }
    seen = true
  }
  return bounds
}

function parseCodexScreen(
  prepared: PreparedScreen,
  bounds: ComposerBounds | null,
): ParsedScreenModelState {
  let model: string | null = null
  let effort: string | null = null
  let mode: string | null = null
  let sawFooter = bounds !== null
  for (const raw of [...footerLinesOf(prepared, bounds)].reverse()) {
    const t = stripSnow(raw).trim()
    if (!t || DIVIDER_RE.test(t)) continue
    if (/\?\s+for\s+shortcuts|\bcontext\s+left\b|\d+%\s+left\b/i.test(t))
      sawFooter = true
    if (CODEX_PLAN_MODE_RE.test(t)) {
      mode = 'plan'
      sawFooter = true
    }
    if (!model) {
      const m = CODEX_FOOTER_MODEL_RE.exec(t)
      const rawModel = (
        m?.[1] ?? CODEX_FOOTER_NO_EFFORT_RE.exec(t)?.[1]
      )?.trim()
      if (rawModel && rawModel.toLowerCase() !== 'plan') {
        model = /^GPT-/i.test(rawModel) ? `gpt-${rawModel.slice(4)}` : rawModel
        if (m?.[2])
          effort = m[2].toLowerCase() === 'default' ? null : m[2].toLowerCase()
        sawFooter = true
      }
    }
  }
  const notice = parseNoticeOn(prepared.styledText)
  return {
    model,
    modelLabel: model,
    effort,
    mode: mode ?? (sawFooter ? 'default' : null),
    ...(notice
      ? { setModelText: notice.model, setEffortText: notice.effort }
      : {}),
  }
}

export const codexScreenDescriptor = makeEngineScreenDescriptor({
  cacheKey: 'codex',
  findComposerBounds: findCodexComposerBounds,
  parseScreen: parseCodexScreen,
  promptRe: CODEX_PROMPT_RE,
  placeholderRe: CODEX_PLACEHOLDER_RE,
  preprocessLine: stripSnow,
})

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
    )
      continue
    seen.add(slug)
    const efforts = Array.isArray(rec.supported_reasoning_levels)
      ? sortEfforts(
          rec.supported_reasoning_levels
            .map((e) => asRecord(e)?.effort)
            .filter((l): l is string => typeof l === 'string'),
        )
      : undefined
    const def =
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
      ...(def && efforts?.length !== 0 ? { defaultEffort: def } : {}),
    })
  }
  return out
}

const normSlug = (raw: string) =>
  raw
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, '-')
const slugTail = (raw: string) =>
  raw.includes('/') ? raw.slice(raw.lastIndexOf('/') + 1) : raw

export function resolveCodexModelId(
  raw: string | null | undefined,
  models: readonly HerdrModelChoice[],
  preferred?: string | null,
): string | null {
  const trimmed = raw?.trim()
  if (!trimmed) return null
  const [low, norm] = [trimmed.toLowerCase(), normSlug(trimmed)]
  const hit =
    models.find((c) => c.id.toLowerCase() === low) ??
    models.find((c) => c.label.toLowerCase() === low) ??
    models.find((c) => normSlug(c.id) === norm || normSlug(c.label) === norm)
  if (hit) return hit.id

  const hasPrefix = trimmed.includes('/')
  const rawTail = normSlug(slugTail(trimmed))
  if (rawTail) {
    const tails = models.filter((c) =>
      hasPrefix
        ? !c.id.includes('/') && normSlug(c.id) === rawTail
        : c.id.includes('/') && normSlug(slugTail(c.id)) === rawTail,
    )
    if (tails.length === 1) return tails[0]!.id
    if (tails.length > 1 && preferred?.trim()) {
      const [pLow, pNorm] = [
        preferred.trim().toLowerCase(),
        normSlug(preferred),
      ]
      const prefHit = tails.find(
        (c) => c.id.toLowerCase() === pLow || normSlug(c.id) === pNorm,
      )
      if (prefHit) return prefHit.id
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
        screenModel && models.some((m) => m.id === screenModel)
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
  buildEffortCommand(targetEffort, state) {
    const cur = resolveCodexModelId(
      state.current.model?.trim(),
      state.models,
    )?.trim()
    return !cur || cur.startsWith('-') || UNSAFE_CODEX_SLUG_RE.test(cur)
      ? {
          ok: false,
          error:
            'Could not determine the active Codex model; switch reasoning effort in Terminal (/model).',
        }
      : { ok: true, command: `/model ${cur} --reasoning=${targetEffort}` }
  },
  checkSwitchBlocker({ kind, screen, baselineScreen, target, targetLabel }) {
    if (
      countCodexUnexpectedArgLines(screen) >
      countCodexUnexpectedArgLines(baselineScreen)
    )
      return {
        code: 'unsupported',
        message: `This Codex version does not support ${kind === 'model' ? '/model arguments' : '/model --reasoning'}; switch in Terminal instead.`,
        freshTranscript: true,
      }
    return codexScreenDescriptor.detectOpenModal(prepareScreen(screen))
      ? {
          code: 'failed',
          message: `Codex opened an interactive selector instead of switching ${kind === 'model' ? `directly to "${targetLabel}"` : `effort to "${target}"`}.`,
          sendEsc: true,
        }
      : null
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
    const inc =
      countCodexModelChangedLines(screen) >
      countCodexModelChangedLines(baselineScreen)
    const noticeChg =
      resolveCodexModelId(baselineParsed.setModelText, models) !==
        targetModel &&
      resolveCodexModelId(notice?.model, models) === targetModel
    const footerChg =
      resolveCodexModelId(baselineParsed.model, models) !== targetModel &&
      resolveCodexModelId(parsed.model, models) === targetModel
    if (!inc && !noticeChg && !footerChg) return null
    const effort =
      inc || noticeChg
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
    )
      return notice?.effort && notice.effort !== targetEffort
        ? {
            ok: false,
            code: 'unsupported',
            message: `Codex applied effort "${notice.effort}" instead of "${targetEffort}".`,
          }
        : { ok: true }
    return (baselineParsed.effort !== targetEffort &&
      parsed.effort === targetEffort) ||
      (baselineParsed.setEffortText !== targetEffort &&
        notice?.effort === targetEffort)
      ? { ok: true }
      : null
  },
}
