/**
 * Quarantined Tier 2 TUI screen parser, catalog parser, model matcher, and
 * `Switch model?` / `shift+tab` model-control descriptor for Claude Code (`claude`),
 * unified onto `PreparedScreen`.
 */

import type { HerdrModelChoice } from '../../../../shared/herdr.ts'
import { asRecord } from '../../parsers/normalize.ts'
import {
  type PreparedScreen,
  prepareScreen,
} from '../../screen-state/prepared.ts'
import { parseJsonObjectLines } from '../engine-driver-helpers.ts'
import {
  AGY_EFFORT_TOKEN_RE,
  BOX_DIVIDER_RE,
  type ComposerBounds,
  countStyledMatches,
  DIVIDER_RE,
  type EngineModelDescriptor,
  findComposerBox,
  findLastRegexMatch,
  footerLinesOf,
  MODAL_CONFIRM_RE,
  MODAL_FOOTER_LINE_RE,
  MODAL_OVERLAY_HINT_RE,
  makeEngineScreenDescriptor,
  NUMBERED_OPTION_RE,
  type ParsedScreenModelState,
  PROMPT_QUESTION_RE,
  sortEfforts,
} from '../fallback-screen-shared.ts'

const CLAUDE_MODE_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bbypass\s+permissions\s+on\b/i, 'bypassPermissions'],
  [/\baccept\s+edits\s+on\b/i, 'acceptEdits'],
  [/\bplan\s+mode\s+on\b/i, 'plan'],
  [/\bauto\s+mode\s+on\b/i, 'auto'],
]
const CLAUDE_SET_MODEL_RE =
  /\bSet model to\s+(?:`([^`]+)`|"([^"]+)"|([^\r\n]+))/gi
const CLAUDE_SET_EFFORT_RE =
  /\b(?:Set effort(?: level)? to|Effort(?: level)? set to)\s+(off|none|minimal|extra-low|low|medium|high|xhigh|max)\b/gi
const CLAUDE_BANNER_HEADER_RE = /\bClaude Code\s+v[\d.]+/i
const CLAUDE_BANNER_META_RE =
  /^(?:Claude\s+(?:Max|Pro|Team|Enterprise|API)\b|API\s+Usage\s+Billing\b|API\s+Key\b|Anthropic\s+(?:API|Console)\b|(?:AWS\s+)?Bedrock\b|(?:Google\s+)?Vertex(?:\s+AI)?\b|(?:Microsoft\s+|Azure\s+)?Foundry\b|Organization\b|Console\b|Free\b)|\bOrganization$/i
const CLAUDE_WITH_EFFORT_RE =
  /\s+with\s+(low|medium|high|xhigh|max)\s+effort\s*$/i
const CLAUDE_CONTEXT_SUFFIX_RE = /\s*\([^)]*context\)\s*$/i
const CLAUDE_TOP_EFFORT_RE =
  /(?:^|\s)[●•○◐]\s*(low|medium|high|xhigh|max)\s*·\s*\/effort\b/i
const CLAUDE_EFFORT_HINT_RE =
  /(?:\beffort(?:\s+level)?\s*[:=]\s*(low|medium|high|xhigh|max)\b|\b(low|medium|high|xhigh|max)\s+effort\b)/i
const CLAUDE_PROMPT_RE = /^\s*(❯)\s*(.*)$/
const CLAUDE_PLACEHOLDER_RE =
  /^(?:Try\s+".*"|Ask\s+anything\.\.\.|Type\s+a\s+message\.\.\.)$/i
const CLAUDE_SWITCH_HEADING_RE = /\bSwitch model\?/i
const CLAUDE_SWITCH_YES_RE =
  /^\s*([❯›>▸•])?\s*1\.\s+Yes,\s+switch\s+to\s+(.+?)\s*$/i
const CLAUDE_SWITCH_NO_RE =
  /^\s*([❯›>▸•])?\s*2\.\s+No,\s+(?:go\s+back|keep|cancel)/i
const CLAUDE_CTX_SUFFIX_RE = /\[[^\]]+\]$/
const CLAUDE_ALIAS_VALUES = new Set(['opus', 'sonnet', 'haiku'])
const CLAUDE_INITIALIZE_STDIN = `${JSON.stringify({ type: 'control_request', request_id: 'vela-models', request: { subtype: 'initialize' } })}\n`
const CLAUDE_MODELS_ARGV = [
  ...'claude -p --input-format stream-json --output-format stream-json --verbose --no-session-persistence --strict-mcp-config'.split(
    ' ',
  ),
  '--settings',
  '{"disableAllHooks":true}',
]

const isClaudeFooterLine = (t: string) =>
  !t ||
  DIVIDER_RE.test(t) ||
  (!MODAL_OVERLAY_HINT_RE.test(t) &&
    (/\?\s+for\s+shortcuts|shift\+tab|\b(?:tokens?|ctx|context)\b|\$\d|\d+%/i.test(
      t,
    ) ||
      CLAUDE_MODE_RULES.some(([re]) => re.test(t)) ||
      CLAUDE_EFFORT_HINT_RE.test(t)))

const isClaudeCustomFooterLine = (t: string) =>
  !MODAL_OVERLAY_HINT_RE.test(t) &&
  !MODAL_CONFIRM_RE.test(t) &&
  !NUMBERED_OPTION_RE.test(t) &&
  !CLAUDE_PROMPT_RE.test(t) &&
  !PROMPT_QUESTION_RE.test(t) &&
  !(t.endsWith('?') && !/\?\s+for\s+shortcuts/i.test(t))

export function extractClaudeSetModelTarget(
  rawMatch: RegExpExecArray,
): string | null {
  const quoted = (rawMatch[1] ?? rawMatch[2])?.trim()
  if (quoted) return quoted
  const rawRest = rawMatch[3] ?? ''
  const idx = rawRest.search(/\.(?:\s+(?=[A-Z])|\s*$)/)
  const rest = (idx >= 0 ? rawRest.slice(0, idx) : rawRest).trim()
  if (!rest) return null
  const paren = /^(.+?)\s*\(([^()]+)\)\s*$/.exec(rest)
  if (!paren) return rest
  const [head, inner] = [paren[1]!.trim(), paren[2]!.trim()]
  return /^(?:default|opus|sonnet|haiku)$/i.test(head) &&
    /[/-]/.test(inner) &&
    !/\s/.test(inner)
    ? inner
    : head
}

export const countClaudeSetModelLines = (raw: string) =>
  countStyledMatches(raw, CLAUDE_SET_MODEL_RE)
export const countClaudeSetEffortLines = (raw: string) =>
  countStyledMatches(raw, CLAUDE_SET_EFFORT_RE)

function parseClaudeScreen(
  prepared: PreparedScreen,
  bounds: ComposerBounds | null,
): ParsedScreenModelState {
  const lines = prepared.styledCleanRows
  const footer = footerLinesOf(prepared, bounds)
  const mode =
    CLAUDE_MODE_RULES.find(([re]) => re.test(footer.join('\n')))?.[1] ??
    (bounds !== null ||
    footer.some(
      (l) =>
        /\?\s+for\s+shortcuts|shift\+tab/i.test(l) || BOX_DIVIDER_RE.test(l),
    )
      ? 'default'
      : null)
  const setModelText = findLastRegexMatch(
    prepared.styledText,
    CLAUDE_SET_MODEL_RE,
    extractClaudeSetModelTarget,
  )
  const setEffortText = findLastRegexMatch(
    prepared.styledText,
    CLAUDE_SET_EFFORT_RE,
    (m) => m[1]?.toLowerCase() ?? null,
  )
  let modelLabel: string | null = null
  let bannerEffort: string | null = null
  const stripSeg = (raw: string) => {
    const m = CLAUDE_WITH_EFFORT_RE.exec(raw.trim())
    return {
      text: (m ? raw.trim().slice(0, m.index) : raw)
        .replace(CLAUDE_CONTEXT_SUFFIX_RE, '')
        .trim(),
      effort: m?.[1]?.toLowerCase() ?? null,
    }
  }
  const hdrIdx = lines
    .slice(0, 15)
    .findIndex((l) => CLAUDE_BANNER_HEADER_RE.test(l))
  if (hdrIdx >= 0) {
    for (const line of lines.slice(hdrIdx + 1, hdrIdx + 4)) {
      const cand = line.replace(/^[\s│┃▐▛▜▝▘█▀▄]+/, '').trim()
      if (!cand || DIVIDER_RE.test(cand)) continue
      const parts = cand
        .split(/\s*·\s*/)
        .map((p) => p.trim())
        .filter(Boolean)
      if (parts.length < 2) continue
      const a = stripSeg(parts[0]!)
      if (a.effort) bannerEffort = a.effort
      if (!a.text || a.text.startsWith('/') || a.text.startsWith('~')) continue
      const b = stripSeg(parts[1]!)
      if (b.effort) bannerEffort ??= b.effort
      modelLabel =
        parts.length >= 3 &&
        b.text &&
        !CLAUDE_BANNER_META_RE.test(b.text) &&
        !AGY_EFFORT_TOKEN_RE.test(b.text)
          ? `${a.text} · ${b.text}`
          : a.text
      break
    }
  }

  let effort = setEffortText
  if (!effort && bounds) {
    for (
      let i = bounds.bodyStart - 1;
      i >= Math.max(0, bounds.bodyStart - 4) && !effort;
      i--
    )
      effort = CLAUDE_TOP_EFFORT_RE.exec(lines[i]!)?.[1]?.toLowerCase() ?? null
  }
  for (let i = footer.length - 1; i >= 0 && !effort; i--) {
    const m = CLAUDE_EFFORT_HINT_RE.exec(footer[i]!)
    effort = (m?.[1] ?? m?.[2])?.toLowerCase() ?? null
  }
  return {
    model: null,
    modelLabel,
    effort: effort ?? bannerEffort,
    mode,
    setModelText,
    setEffortText,
  }
}

function parseClaudeSwitchConfirmDialogOn(prepared: PreparedScreen) {
  const lines = prepared.styledCleanRows
  let headingIdx = lines.length - 1
  while (headingIdx >= 0 && !CLAUDE_SWITCH_HEADING_RE.test(lines[headingIdx]!))
    headingIdx--
  if (headingIdx < 0) return null
  let confirmLabel: string | null = null
  let [yesIdx, noIdx] = [-1, -1]
  let [yesSel, noSel] = [false, false]
  for (
    let i = headingIdx + 1;
    i < Math.min(lines.length, headingIdx + 16);
    i++
  ) {
    const ym = yesIdx < 0 ? CLAUDE_SWITCH_YES_RE.exec(lines[i]!) : null
    if (ym) {
      yesIdx = i
      confirmLabel = ym[2]!.trim()
      yesSel = Boolean(ym[1])
    } else if (yesIdx >= 0) {
      const nm = CLAUDE_SWITCH_NO_RE.exec(lines[i]!)
      if (nm) {
        noIdx = i
        noSel = Boolean(nm[1])
        break
      }
    }
  }
  if (
    !confirmLabel ||
    yesIdx < 0 ||
    noIdx < 0 ||
    yesSel === noSel ||
    lines
      .slice(noIdx + 1)
      .some(
        (l) =>
          l.trim() &&
          !DIVIDER_RE.test(l.trim()) &&
          !MODAL_FOOTER_LINE_RE.test(l.trim()),
      )
  )
    return null
  return { confirmLabel, yesSelected: yesSel, noSelected: noSel }
}

export const parseClaudeSwitchConfirmDialog = (rawScreen: string) =>
  parseClaudeSwitchConfirmDialogOn(prepareScreen(rawScreen))

export const claudeScreenDescriptor = makeEngineScreenDescriptor({
  cacheKey: 'claude',
  findComposerBounds: (lines) =>
    findComposerBox(lines, {
      promptRe: CLAUDE_PROMPT_RE,
      isFooter: isClaudeFooterLine,
      isExtraBoxedFooter: isClaudeCustomFooterLine,
    }),
  parseScreen: parseClaudeScreen,
  promptRe: CLAUDE_PROMPT_RE,
  placeholderRe: CLAUDE_PLACEHOLDER_RE,
  extraOpenModal: (p) => parseClaudeSwitchConfirmDialogOn(p) !== null,
})

export function parseClaudeInitializeModels(
  stdout: string,
): HerdrModelChoice[] {
  let rawModels: unknown[] | null = null
  for (const rec of parseJsonObjectLines(stdout)) {
    if (rec.type !== 'control_response') continue
    const outer = asRecord(rec.response)
    const inner = asRecord(outer?.response)
    if (!Array.isArray(inner?.models)) continue
    if (outer?.request_id === 'vela-models') {
      rawModels = inner.models
      break
    }
    if (outer?.subtype === 'success' && rawModels === null)
      rawModels = inner.models
  }
  if (!rawModels) return []

  const byId = new Map<string, { choice: HerdrModelChoice; isAlias: boolean }>()
  for (const item of rawModels) {
    const rec = asRecord(item)
    const value = typeof rec?.value === 'string' ? rec.value.trim() : ''
    if (!rec || value.toLowerCase() === 'default') continue
    const resolved =
      typeof rec.resolvedModel === 'string' ? rec.resolvedModel.trim() : ''
    const id = resolved || value
    if (!id) continue
    const label =
      typeof rec.displayName === 'string' && rec.displayName.trim()
        ? rec.displayName.trim()
        : id
    const efforts =
      rec.supportsEffort === false
        ? []
        : Array.isArray(rec.supportedEffortLevels)
          ? sortEfforts(
              rec.supportedEffortLevels.filter(
                (e): e is string => typeof e === 'string',
              ),
            )
          : undefined
    const def = (
      typeof rec.defaultEffort === 'string'
        ? rec.defaultEffort
        : typeof rec.defaultEffortLevel === 'string'
          ? rec.defaultEffortLevel
          : ''
    )
      .trim()
      .toLowerCase()
    const isAlias =
      CLAUDE_ALIAS_VALUES.has(value.toLowerCase()) &&
      resolved.length > 0 &&
      resolved.toLowerCase() !== value.toLowerCase()
    const prev = byId.get(id)
    if (!prev || (prev.isAlias && !isAlias))
      byId.set(id, {
        choice: {
          id,
          label,
          ...(efforts !== undefined ? { efforts } : {}),
          ...(def ? { defaultEffort: def } : {}),
        },
        isAlias,
      })
  }
  return [...byId.values()].map((e) => e.choice)
}

const normId = (raw: string) =>
  raw.trim().replace(CLAUDE_CTX_SUFFIX_RE, '').toLowerCase()
const famVer = (text: string) => {
  const m = /\b(opus|sonnet|haiku|fable)[\s-]+(\d+(?:[.-]\d+)?)\b/i.exec(text)
  return m ? `${m[1]!.toLowerCase()}-${m[2]!.replaceAll('-', '.')}` : null
}

function resolveClaudeModelId(
  raw: string | null | undefined,
  models: readonly HerdrModelChoice[],
): string | null {
  const trimmed = raw?.trim()
  if (!trimmed) return null
  const norm = normId(trimmed)
  const labelNorm = trimmed.replace(CLAUDE_CONTEXT_SUFFIX_RE, '').toLowerCase()
  const direct =
    models.find((c) => normId(c.id) === norm) ??
    models.find(
      (c) =>
        c.label.replace(CLAUDE_CONTEXT_SUFFIX_RE, '').toLowerCase() ===
        labelNorm,
    )
  if (direct) return direct.id
  const fv = famVer(trimmed)
  const hits = fv
    ? models.filter((c) => famVer(c.id) === fv || famVer(c.label) === fv)
    : []
  return hits.length === 1 ? hits[0]!.id : trimmed
}

function matchesClaudeTarget(
  candidate: string | null | undefined,
  targetId: string,
  targetChoice: HerdrModelChoice | undefined,
  models: readonly HerdrModelChoice[],
): boolean {
  const trimmed = candidate?.trim()
  if (!trimmed) return false
  const tNorm = normId(targetId)
  const resolved = resolveClaudeModelId(trimmed, models)
  if (resolved) {
    if (normId(resolved) === tNorm) return true
    if (models.some((m) => normId(m.id) === normId(resolved))) return false
  }
  const low = trimmed.toLowerCase()
  const pref = (id: string) =>
    id.indexOf('/') > 0 ? id.slice(0, id.indexOf('/')).toLowerCase() : null
  const gw = (l: string) =>
    l.split('·').map((p) => p.trim().toLowerCase())[1] || null
  if (
    pref(normId(trimmed)) &&
    pref(tNorm) &&
    pref(normId(trimmed)) !== pref(tNorm)
  )
    return false
  if (
    targetChoice &&
    gw(trimmed) &&
    gw(targetChoice.label) &&
    gw(trimmed) !== gw(targetChoice.label)
  )
    return false
  const lbl = targetChoice?.label.toLowerCase()
  if (
    low === tNorm ||
    low.includes(tNorm) ||
    (lbl && (low === lbl || low.startsWith(lbl)))
  )
    return true

  const uniq = (pred: (m: HerdrModelChoice) => boolean) =>
    models.filter(pred).length <= 1
  const slug = (id: string) => normId(id).split('/').at(-1) ?? ''
  const pri = (l: string) => l.toLowerCase().split('·')[0]!.trim()
  const shortId = slug(targetId)
  const primary = targetChoice ? pri(targetChoice.label) : ''
  const tFam =
    famVer(targetId) ?? (targetChoice ? famVer(targetChoice.label) : null)
  return Boolean(
    (shortId && low.includes(shortId) && uniq((m) => slug(m.id) === shortId)) ||
      (primary &&
        (low === primary ||
          low.startsWith(`${primary} `) ||
          low.startsWith(`${primary}·`)) &&
        uniq((m) => pri(m.label) === primary)) ||
      (tFam &&
        famVer(trimmed) === tFam &&
        uniq((m) => famVer(m.id) === tFam || famVer(m.label) === tFam)),
  )
}

export const claudeModelDescriptor: EngineModelDescriptor = {
  catalog: {
    kind: 'cli',
    argv: CLAUDE_MODELS_ARGV,
    stdin: CLAUDE_INITIALIZE_STDIN,
    parseModels: parseClaudeInitializeModels,
  },
  persistsDefault: true,
  minEffortsForLive: 1,
  defaultEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
  fallbackToFirstModelEfforts: true,
  modes: [
    { id: 'default', labelKey: 'main.herdr.model.mode.default' },
    { id: 'acceptEdits', labelKey: 'main.herdr.model.mode.acceptEdits' },
    { id: 'plan', labelKey: 'main.herdr.model.mode.plan' },
    { id: 'auto', labelKey: 'main.herdr.model.mode.auto' },
    {
      id: 'bypassPermissions',
      labelKey: 'main.herdr.model.mode.bypass',
      onlyWhenCurrent: true,
      terminalOnlyReason:
        'Bypass permissions mode can only be enabled directly in Terminal.',
    },
  ],
  autoDismissLimitMenu: true,
  usesTranscriptMetaForApply: true,
  footerEffortRequiresChange: true,
  effortCommandPrefix: '/effort',
  resolveModelId: resolveClaudeModelId,
  resolveCurrentState: ({ parsed, meta, models }) => ({
    model:
      resolveClaudeModelId(parsed.setModelText, models) ??
      resolveClaudeModelId(meta?.model, models) ??
      resolveClaudeModelId(parsed.modelLabel, models),
    effort: parsed.setEffortText ?? meta?.effort ?? parsed.effort,
    mode: parsed.mode ?? meta?.permissionMode ?? null,
  }),
  countSetModelLines: countClaudeSetModelLines,
  countSetEffortLines: countClaudeSetEffortLines,
  matchesModelText: matchesClaudeTarget,
  parseConfirmDialog(screen, targetModel, targetChoice, models) {
    const d = parseClaudeSwitchConfirmDialog(screen)
    return d
      ? {
          confirmLabel: d.confirmLabel,
          matched: matchesClaudeTarget(
            d.confirmLabel,
            targetModel,
            targetChoice,
            models,
          ),
          noSelected: d.noSelected,
        }
      : null
  },
}
