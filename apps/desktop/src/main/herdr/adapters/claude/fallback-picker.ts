/**
 * Quarantined Tier 2 TUI screen parser, catalog parser, model matcher, and
 * `Switch model?` / `shift+tab` model-control descriptor for Claude Code (`claude`).
 */

import type { HerdrModelChoice } from '../../../../shared/herdr.ts'
import { asRecord } from '../../parsers/normalize.ts'
import { parseJsonObjectLines } from '../engine-driver-helpers.ts'
import {
  AGY_EFFORT_TOKEN_RE,
  BOX_DIVIDER_RE,
  type ComposerBounds,
  countRegexMatches,
  DIVIDER_RE,
  type EngineModelDescriptor,
  findBoxedPromptComposer,
  findLastRegexMatch,
  MODAL_CONFIRM_RE,
  MODAL_FOOTER_LINE_RE,
  MODAL_OVERLAY_HINT_RE,
  makePromptBoxScreen,
  NUMBERED_OPTION_RE,
  type ParsedScreenModelState,
  PROMPT_QUESTION_RE,
  sortEfforts,
  splitCleanLines,
} from '../fallback-screen-shared.ts'

const CLAUDE_MODE_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bbypass\s+permissions\s+on\b/i, 'bypassPermissions'],
  [/\baccept\s+edits\s+on\b/i, 'acceptEdits'],
  [/\bplan\s+mode\s+on\b/i, 'plan'],
  [/\bauto\s+mode\s+on\b/i, 'auto'],
]
const CLAUDE_SET_MODEL_LINE_RE =
  /\bSet model to\s+(?:`([^`]+)`|"([^"]+)"|([^\r\n]+))/gi
const CLAUDE_SET_EFFORT_LINE_RE =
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
  /(?:\beffort(?:\s+level)?\s*[:=]\s*|\b(low|medium|high|xhigh|max)\s+effort\b)/i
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

const CLAUDE_INITIALIZE_STDIN = `${JSON.stringify({
  type: 'control_request',
  request_id: 'vela-models',
  request: { subtype: 'initialize' },
})}\n`

const CLAUDE_MODELS_ARGV = [
  'claude',
  '-p',
  '--input-format',
  'stream-json',
  '--output-format',
  'stream-json',
  '--verbose',
  '--no-session-persistence',
  '--strict-mcp-config',
  '--settings',
  '{"disableAllHooks":true}',
] as const

function isClaudeFooterLine(trimmed: string): boolean {
  if (!trimmed || DIVIDER_RE.test(trimmed)) return true
  if (MODAL_OVERLAY_HINT_RE.test(trimmed)) return false
  return (
    /\?\s+for\s+shortcuts|shift\+tab|\b(?:tokens?|ctx|context)\b|\$\d|\d+%/i.test(
      trimmed,
    ) ||
    CLAUDE_MODE_RULES.some(([re]) => re.test(trimmed)) ||
    CLAUDE_EFFORT_HINT_RE.test(trimmed)
  )
}

function isClaudeCustomFooterLine(trimmed: string): boolean {
  return (
    !MODAL_OVERLAY_HINT_RE.test(trimmed) &&
    !MODAL_CONFIRM_RE.test(trimmed) &&
    !NUMBERED_OPTION_RE.test(trimmed) &&
    !CLAUDE_PROMPT_RE.test(trimmed) &&
    !PROMPT_QUESTION_RE.test(trimmed) &&
    !(trimmed.endsWith('?') && !/\?\s+for\s+shortcuts/i.test(trimmed))
  )
}

const findClaudeComposerBounds = (
  cleanLines: readonly string[],
): ComposerBounds | null =>
  findBoxedPromptComposer(
    cleanLines,
    CLAUDE_PROMPT_RE,
    isClaudeFooterLine,
    isClaudeCustomFooterLine,
  )

export function extractClaudeSetModelTarget(
  rawMatch: RegExpExecArray,
): string | null {
  const quoted = (rawMatch[1] ?? rawMatch[2])?.trim()
  if (quoted) return quoted
  const rawRest = rawMatch[3] ?? ''
  const breakIdx = rawRest.search(/\.(?:\s+(?=[A-Z])|\s*$)/)
  const rest = (breakIdx >= 0 ? rawRest.slice(0, breakIdx) : rawRest).trim()
  if (!rest) return null
  const paren = /^(.+?)\s*\(([^()]+)\)\s*$/.exec(rest)
  if (!paren) return rest
  const head = paren[1]!.trim()
  const inner = paren[2]!.trim()
  return /^(?:default|opus|sonnet|haiku)$/i.test(head) &&
    /[/-]/.test(inner) &&
    !/\s/.test(inner)
    ? inner
    : head
}

export const countClaudeSetModelLines = (rawScreen: string): number =>
  countRegexMatches(rawScreen, CLAUDE_SET_MODEL_LINE_RE)

export const countClaudeSetEffortLines = (rawScreen: string): number =>
  countRegexMatches(rawScreen, CLAUDE_SET_EFFORT_LINE_RE)

function stripClaudeBannerSegment(raw: string): {
  text: string
  effort: string | null
} {
  let text = raw.trim()
  const m = CLAUDE_WITH_EFFORT_RE.exec(text)
  const effort = m?.[1] ? m[1].toLowerCase() : null
  if (m) text = text.slice(0, m.index).trim()
  return { text: text.replace(CLAUDE_CONTEXT_SUFFIX_RE, '').trim(), effort }
}

function parseClaudeScreen(lines: readonly string[]): ParsedScreenModelState {
  const bounds = findClaudeComposerBounds(lines)
  const footer = bounds ? lines.slice(bounds.footerStart) : lines.slice(-6)
  const footerText = footer.join('\n')

  const mode =
    CLAUDE_MODE_RULES.find(([re]) => re.test(footerText))?.[1] ??
    (bounds !== null ||
    footer.some(
      (l) =>
        /\?\s+for\s+shortcuts|shift\+tab/i.test(l) || BOX_DIVIDER_RE.test(l),
    )
      ? 'default'
      : null)

  const fullText = lines.join('\n')
  const setModelText = findLastRegexMatch(
    fullText,
    CLAUDE_SET_MODEL_LINE_RE,
    extractClaudeSetModelTarget,
  )
  const setEffortText = findLastRegexMatch(
    fullText,
    CLAUDE_SET_EFFORT_LINE_RE,
    (m) => (m[1] ? m[1].toLowerCase() : null),
  )

  let modelLabel: string | null = null
  let bannerEffort: string | null = null
  let effort: string | null = setEffortText

  for (let i = 0; i < Math.min(lines.length, 15); i++) {
    if (!CLAUDE_BANNER_HEADER_RE.test(lines[i]!)) continue
    for (let j = i + 1; j < Math.min(lines.length, i + 4); j++) {
      const candidate = lines[j]!.replace(/^[\s│┃▐▛▜▝▘█▀▄]+/, '').trim()
      if (!candidate || DIVIDER_RE.test(candidate)) continue
      const parts = candidate
        .split(/\s*·\s*/)
        .map((p) => p.trim())
        .filter(Boolean)
      if (parts.length < 2) continue
      const firstPart = stripClaudeBannerSegment(parts[0]!)
      if (firstPart.effort) bannerEffort = firstPart.effort
      if (
        !firstPart.text ||
        firstPart.text.startsWith('/') ||
        firstPart.text.startsWith('~')
      ) {
        continue
      }
      const secondPart = stripClaudeBannerSegment(parts[1]!)
      if (secondPart.effort) bannerEffort ??= secondPart.effort
      modelLabel =
        parts.length >= 3 &&
        secondPart.text &&
        !CLAUDE_BANNER_META_RE.test(secondPart.text) &&
        !AGY_EFFORT_TOKEN_RE.test(secondPart.text)
          ? `${firstPart.text} · ${secondPart.text}`
          : firstPart.text
      break
    }
    break
  }

  if (!effort && bounds) {
    for (
      let i = bounds.bodyStart - 1;
      i >= Math.max(0, bounds.bodyStart - 4);
      i--
    ) {
      const m = CLAUDE_TOP_EFFORT_RE.exec(lines[i]!)
      if (m?.[1]) {
        effort = m[1].toLowerCase()
        break
      }
    }
  }

  if (!effort) {
    for (let i = footer.length - 1; i >= 0; i--) {
      const line = footer[i]!
      const match = CLAUDE_EFFORT_HINT_RE.exec(line)
      if (!match) continue
      const hit =
        match[1]?.toLowerCase() ??
        /\beffort(?:\s+level)?\s*[:=]\s*(low|medium|high|xhigh|max)\b/i
          .exec(line)?.[1]
          ?.toLowerCase()
      if (hit) {
        effort = hit
        break
      }
    }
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

export function parseClaudeSwitchConfirmDialog(rawScreen: string): {
  confirmLabel: string
  yesSelected: boolean
  noSelected: boolean
} | null {
  const lines = splitCleanLines(rawScreen)
  let headingIdx = -1
  for (let i = lines.length - 1; i >= 0; i--) {
    if (CLAUDE_SWITCH_HEADING_RE.test(lines[i]!)) {
      headingIdx = i
      break
    }
  }
  if (headingIdx < 0) return null

  let confirmLabel: string | null = null
  let yesIdx = -1
  let noIdx = -1
  let yesSelected = false
  let noSelected = false
  for (
    let i = headingIdx + 1;
    i < Math.min(lines.length, headingIdx + 16);
    i++
  ) {
    const yesMatch = yesIdx < 0 ? CLAUDE_SWITCH_YES_RE.exec(lines[i]!) : null
    if (yesMatch) {
      yesIdx = i
      confirmLabel = yesMatch[2]!.trim()
      yesSelected = Boolean(yesMatch[1])
      continue
    }
    const noMatch =
      yesIdx >= 0 && noIdx < 0 ? CLAUDE_SWITCH_NO_RE.exec(lines[i]!) : null
    if (noMatch) {
      noIdx = i
      noSelected = Boolean(noMatch[1])
      break
    }
  }
  if (!confirmLabel || yesIdx < 0 || noIdx < 0 || yesSelected === noSelected) {
    return null
  }
  for (let i = noIdx + 1; i < lines.length; i++) {
    const trimmed = lines[i]!.trim()
    if (
      trimmed &&
      !DIVIDER_RE.test(trimmed) &&
      !MODAL_FOOTER_LINE_RE.test(trimmed)
    ) {
      return null
    }
  }
  return { confirmLabel, yesSelected, noSelected }
}

export const claudeScreenDescriptor = makePromptBoxScreen({
  findComposerBounds: findClaudeComposerBounds,
  parseScreen: parseClaudeScreen,
  promptRe: CLAUDE_PROMPT_RE,
  placeholderRe: CLAUDE_PLACEHOLDER_RE,
  extraOpenModal: (rawScreen) =>
    parseClaudeSwitchConfirmDialog(rawScreen) !== null,
})

// --- Catalog parser & model matcher ---

function readClaudeModelsArray(stdout: string): unknown[] | null {
  let fallback: unknown[] | null = null
  for (const rec of parseJsonObjectLines(stdout)) {
    if (rec.type !== 'control_response') continue
    const outer = asRecord(rec.response)
    const inner = asRecord(outer?.response)
    if (!Array.isArray(inner?.models)) continue
    if (outer?.request_id === 'vela-models') return inner.models
    if (outer?.subtype === 'success' && fallback === null) {
      fallback = inner.models
    }
  }
  return fallback
}

export function parseClaudeInitializeModels(
  stdout: string,
): HerdrModelChoice[] {
  const rawModels = readClaudeModelsArray(stdout)
  if (!rawModels) return []
  const byId = new Map<string, { choice: HerdrModelChoice; isAlias: boolean }>()
  const order: string[] = []
  for (const item of rawModels) {
    const rec = asRecord(item)
    if (!rec) continue
    const value = typeof rec.value === 'string' ? rec.value.trim() : ''
    if (value.toLowerCase() === 'default') continue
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
                (entry): entry is string => typeof entry === 'string',
              ),
            )
          : undefined
    const rawDefault = (
      typeof rec.defaultEffort === 'string'
        ? rec.defaultEffort
        : typeof rec.defaultEffortLevel === 'string'
          ? rec.defaultEffortLevel
          : ''
    )
      .trim()
      .toLowerCase()
    const choice: HerdrModelChoice = {
      id,
      label,
      ...(efforts !== undefined ? { efforts } : {}),
      ...(rawDefault ? { defaultEffort: rawDefault } : {}),
    }
    const isAlias =
      CLAUDE_ALIAS_VALUES.has(value.toLowerCase()) &&
      resolved.length > 0 &&
      resolved.toLowerCase() !== value.toLowerCase()
    const existing = byId.get(id)
    if (!existing) {
      byId.set(id, { choice, isAlias })
      order.push(id)
    } else if (existing.isAlias && !isAlias) {
      byId.set(id, { choice, isAlias })
    }
  }
  return order.map((id) => byId.get(id)!.choice)
}

const normalizeClaudeId = (raw: string) =>
  raw.trim().replace(CLAUDE_CTX_SUFFIX_RE, '').toLowerCase()

function extractAnthropicFamilyVersion(text: string): string | null {
  const m = /\b(opus|sonnet|haiku|fable)[\s-]+(\d+(?:[.-]\d+)?)\b/i.exec(text)
  return m ? `${m[1]!.toLowerCase()}-${m[2]!.replaceAll('-', '.')}` : null
}

function resolveClaudeModelId(
  raw: string | null | undefined,
  models: readonly HerdrModelChoice[],
): string | null {
  const trimmed = raw?.trim()
  if (!trimmed) return null
  const norm = normalizeClaudeId(trimmed)
  const labelNorm = trimmed.replace(CLAUDE_CONTEXT_SUFFIX_RE, '').toLowerCase()
  const byId = models.find((c) => normalizeClaudeId(c.id) === norm)
  if (byId) return byId.id
  const byLabel = models.find(
    (c) =>
      c.label.replace(CLAUDE_CONTEXT_SUFFIX_RE, '').toLowerCase() === labelNorm,
  )
  if (byLabel) return byLabel.id
  const familyVer = extractAnthropicFamilyVersion(trimmed)
  if (familyVer) {
    const hits = models.filter(
      (c) =>
        extractAnthropicFamilyVersion(c.id) === familyVer ||
        extractAnthropicFamilyVersion(c.label) === familyVer,
    )
    if (hits.length === 1) return hits[0]!.id
  }
  return trimmed
}

const shortModelSlug = (id: string) => {
  const n = normalizeClaudeId(id)
  return n.includes('/') ? n.slice(n.lastIndexOf('/') + 1) : n
}

const primaryModelLabel = (label: string) =>
  label.toLowerCase().split('·')[0]!.trim()

function matchesClaudeTarget(
  candidate: string | null | undefined,
  targetId: string,
  targetChoice: HerdrModelChoice | undefined,
  models: readonly HerdrModelChoice[],
): boolean {
  const trimmed = candidate?.trim()
  if (!trimmed) return false
  const targetNorm = normalizeClaudeId(targetId)
  const resolved = resolveClaudeModelId(trimmed, models)
  if (resolved) {
    if (normalizeClaudeId(resolved) === targetNorm) return true
    if (
      models.some(
        (m) => normalizeClaudeId(m.id) === normalizeClaudeId(resolved),
      )
    ) {
      return false
    }
  }
  const low = trimmed.toLowerCase()
  const prefixOf = (id: string) =>
    id.indexOf('/') > 0 ? id.slice(0, id.indexOf('/')).toLowerCase() : null
  const gatewayOf = (label: string) =>
    label.split('·').map((p) => p.trim().toLowerCase())[1] || null
  const tPref = prefixOf(targetNorm)
  const cPref = prefixOf(normalizeClaudeId(trimmed))
  if (cPref && tPref && cPref !== tPref) return false
  const tGw = targetChoice ? gatewayOf(targetChoice.label) : null
  const cGw = gatewayOf(trimmed)
  if (cGw && tGw && cGw !== tGw) return false
  if (low === targetNorm || low.includes(targetNorm)) return true
  if (targetChoice) {
    const labelLow = targetChoice.label.toLowerCase()
    if (low === labelLow || low.startsWith(labelLow)) return true
  }
  const isUnique = (pred: (m: HerdrModelChoice) => boolean) =>
    models.filter(pred).length <= 1
  const shortId = shortModelSlug(targetId)
  if (
    shortId &&
    low.includes(shortId) &&
    isUnique((m) => shortModelSlug(m.id) === shortId)
  ) {
    return true
  }
  if (targetChoice) {
    const primary = primaryModelLabel(targetChoice.label)
    if (
      primary &&
      (low === primary ||
        low.startsWith(`${primary} `) ||
        low.startsWith(`${primary}·`)) &&
      isUnique((m) => primaryModelLabel(m.label) === primary)
    ) {
      return true
    }
  }
  const targetFam =
    extractAnthropicFamilyVersion(targetId) ??
    (targetChoice ? extractAnthropicFamilyVersion(targetChoice.label) : null)
  const candFam = extractAnthropicFamilyVersion(trimmed)
  return Boolean(
    targetFam &&
      candFam &&
      targetFam === candFam &&
      isUnique(
        (m) =>
          extractAnthropicFamilyVersion(m.id) === targetFam ||
          extractAnthropicFamilyVersion(m.label) === targetFam,
      ),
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
    const dialog = parseClaudeSwitchConfirmDialog(screen)
    return dialog
      ? {
          confirmLabel: dialog.confirmLabel,
          matched: matchesClaudeTarget(
            dialog.confirmLabel,
            targetModel,
            targetChoice,
            models,
          ),
          noSelected: dialog.noSelected,
        }
      : null
  },
}
