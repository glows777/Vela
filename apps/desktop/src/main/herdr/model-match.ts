/**
 * Pure model/effort/mode matching, state assembly, and target validation helpers
 * for `HerdrModelControlService`. Kept free of `electron` imports.
 */

import type {
  HerdrControlCapability,
  HerdrModeChoice,
  HerdrModelChangeErrorCode,
  HerdrModelChangeInput,
  HerdrModelChoice,
  HerdrModelState,
  HerdrModelVia,
  HerdrTerminal,
} from '../../shared/herdr.ts'
import { getMainTranslator } from '../i18n.ts'
import type { ParsedScreenModelState } from './adapters/fallback-model-dispatch.ts'
import { detectTerminalEngine } from './parsers/normalize.ts'
import { toBindingTerminal } from './transcript-watch.ts'

const AGY_SPLIT_EFFORT_RE =
  /^(.+?)-(extra-low|none|minimal|low|medium|high|xhigh|max)$/i
const CLAUDE_CTX_SUFFIX_RE = /\[[^\]]+\]$/
const CLAUDE_LABEL_CTX_RE = /\s*\([^)]*context\)\s*$/i

const CLAUDE_DEFAULT_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max']
const CODEX_DEFAULT_EFFORTS = ['low', 'medium', 'high', 'xhigh']

export type TranscriptModelMeta = {
  model?: string
  effort?: string
  permissionMode?: string
}

export function isSupportedVia(engine: string): engine is HerdrModelVia {
  return (
    engine === 'claude' ||
    engine === 'agy' ||
    engine === 'pi' ||
    engine === 'codex' ||
    engine === 'vela'
  )
}

export function isLiveTerminal(terminal: HerdrTerminal): boolean {
  return terminal.state === 'live' && terminal.finished_ms === null
}

export function validateGateTerminal(
  live: HerdrTerminal,
  expectedBinding: string,
):
  | { ok: true; via: HerdrModelVia }
  | { ok: false; code: HerdrModelChangeErrorCode; message: string } {
  const t = getMainTranslator()
  if (!isLiveTerminal(live)) {
    return {
      ok: false,
      code: 'stale',
      message: t('main.herdr.model.terminalNotRunning'),
    }
  }
  const engine = detectTerminalEngine(toBindingTerminal(live))
  if (!isSupportedVia(engine)) {
    return {
      ok: false,
      code: 'unsupported',
      message: `Live model switching is not supported for ${engine}.`,
    }
  }
  if (buildBindingToken(live, engine) !== expectedBinding) {
    return {
      ok: false,
      code: 'stale',
      message: t('main.herdr.model.processChanged'),
    }
  }
  return { ok: true, via: engine }
}

export function checkIdleStatus(
  live: HerdrTerminal,
): { code: HerdrModelChangeErrorCode; message: string } | null {
  const status = live.status?.state
  if (status === 'idle' || status === 'done') return null
  const t = getMainTranslator()
  if (status === 'working') {
    return {
      code: 'busy',
      message: t('main.herdr.model.agentBusy'),
    }
  }
  if (status === 'blocked') {
    return {
      code: 'blocked',
      message: t('main.herdr.model.agentBlocked'),
    }
  }
  return {
    code: 'busy',
    message: t('main.herdr.model.agentNotIdle'),
  }
}

function buildBindingToken(
  terminal: HerdrTerminal,
  via: HerdrModelVia,
): string {
  return `${via}:${terminal.created_ms}:${terminal.pid ?? ''}:${terminal.foreground?.pid ?? ''}`
}

function normalizeClaudeId(raw: string): string {
  return raw.trim().replace(CLAUDE_CTX_SUFFIX_RE, '').toLowerCase()
}

function extractAnthropicFamilyVersion(text: string): string | null {
  const m = /\b(opus|sonnet|haiku|fable)[\s-]+(\d+(?:[.-]\d+)?)\b/i.exec(text)
  if (!m) return null
  return `${m[1]!.toLowerCase()}-${m[2]!.replaceAll('-', '.')}`
}

export function resolveClaudeModelId(
  raw: string | null | undefined,
  models: readonly HerdrModelChoice[],
): string | null {
  const trimmed = raw?.trim()
  if (!trimmed) return null
  const norm = normalizeClaudeId(trimmed)
  const labelNorm = trimmed.replace(CLAUDE_LABEL_CTX_RE, '').toLowerCase()

  for (const choice of models) {
    if (normalizeClaudeId(choice.id) === norm) return choice.id
  }
  for (const choice of models) {
    const choiceLabel = choice.label
      .replace(CLAUDE_LABEL_CTX_RE, '')
      .toLowerCase()
    if (choiceLabel === labelNorm) return choice.id
  }
  const familyVer = extractAnthropicFamilyVersion(trimmed)
  if (familyVer) {
    const hits = models.filter(
      (choice) =>
        extractAnthropicFamilyVersion(choice.id) === familyVer ||
        extractAnthropicFamilyVersion(choice.label) === familyVer,
    )
    if (hits.length === 1) return hits[0]!.id
  }
  return trimmed
}

function gatewayTagOfLabel(label: string): string | null {
  const parts = label.split('·').map((p) => p.trim().toLowerCase())
  return parts.length >= 2 && parts[1] ? parts[1] : null
}

function providerPrefixOfId(id: string): string | null {
  const slash = id.indexOf('/')
  return slash > 0 ? id.slice(0, slash).toLowerCase() : null
}

export function matchesClaudeTarget(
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
  const targetPrefix = providerPrefixOfId(targetNorm)
  const candPrefix = providerPrefixOfId(normalizeClaudeId(trimmed))
  if (candPrefix && targetPrefix && candPrefix !== targetPrefix) return false

  const targetGateway = targetChoice
    ? gatewayTagOfLabel(targetChoice.label)
    : null
  const candGateway = gatewayTagOfLabel(trimmed)
  if (candGateway && targetGateway && candGateway !== targetGateway) {
    return false
  }

  if (low === targetNorm || low.includes(targetNorm)) return true
  if (targetChoice) {
    const labelLow = targetChoice.label.toLowerCase()
    if (low === labelLow || low.startsWith(labelLow)) return true
  }

  // Fallback shortId / primaryLabel / family-version matching ONLY when unambiguous across catalog gateways.
  const shortId = targetNorm.includes('/')
    ? targetNorm.slice(targetNorm.lastIndexOf('/') + 1)
    : targetNorm
  if (shortId && low.includes(shortId)) {
    const sameShortCount = models.filter((m) => {
      const mNorm = normalizeClaudeId(m.id)
      const mShort = mNorm.includes('/')
        ? mNorm.slice(mNorm.lastIndexOf('/') + 1)
        : mNorm
      return mShort === shortId
    }).length
    if (sameShortCount <= 1) return true
  }

  if (targetChoice) {
    const primaryLabel = targetChoice.label.toLowerCase().split('·')[0]!.trim()
    if (
      primaryLabel &&
      (low === primaryLabel ||
        low.startsWith(`${primaryLabel} `) ||
        low.startsWith(`${primaryLabel}·`))
    ) {
      const samePrimaryCount = models.filter(
        (m) => m.label.toLowerCase().split('·')[0]!.trim() === primaryLabel,
      ).length
      if (samePrimaryCount <= 1) return true
    }
  }

  const targetFam =
    extractAnthropicFamilyVersion(targetId) ??
    (targetChoice ? extractAnthropicFamilyVersion(targetChoice.label) : null)
  const candFam = extractAnthropicFamilyVersion(trimmed)
  if (targetFam && candFam && targetFam === candFam) {
    const sameFamCount = models.filter(
      (m) =>
        extractAnthropicFamilyVersion(m.id) === targetFam ||
        extractAnthropicFamilyVersion(m.label) === targetFam,
    ).length
    return sameFamCount <= 1
  }
  return false
}

export function resolveAgyFromLabel(
  label: string | null | undefined,
  models: readonly HerdrModelChoice[],
): string | null {
  const trimmed = label?.trim().toLowerCase()
  if (!trimmed) return null
  const hit = models.find((m) => m.label.toLowerCase() === trimmed)
  return hit ? hit.id : null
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
  const m = AGY_SPLIT_EFFORT_RE.exec(trimmed)
  if (m) {
    const base = m[1]!
    const level = m[2]!.toLowerCase()
    const grouped = models.find(
      (choice) => choice.id.toLowerCase() === base.toLowerCase(),
    )
    return { model: grouped ? grouped.id : base, effort: level }
  }
  return { model: trimmed, effort: null }
}

export function resolvePiModelId(
  raw: string | null | undefined,
  models: readonly HerdrModelChoice[],
): string | null {
  const trimmed = raw?.trim()
  if (!trimmed) return null
  const exact = models.find((m) => m.id.toLowerCase() === trimmed.toLowerCase())
  return exact ? exact.id : trimmed
}

function normalizeCodexLookup(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, '-')
}

function codexSlugTail(raw: string): string {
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
  for (const choice of models) {
    if (choice.id.toLowerCase() === low) return choice.id
  }
  for (const choice of models) {
    if (choice.label.toLowerCase() === low) return choice.id
  }
  const norm = normalizeCodexLookup(trimmed)
  for (const choice of models) {
    if (
      normalizeCodexLookup(choice.id) === norm ||
      normalizeCodexLookup(choice.label) === norm
    ) {
      return choice.id
    }
  }
  // Match short slugs to gateway-prefixed catalog entries (e.g. `gpt-5.4` <-> `gate/gpt-5.4`).
  const hasPrefix = trimmed.includes('/')
  const rawTailNorm = normalizeCodexLookup(codexSlugTail(trimmed))
  if (rawTailNorm) {
    const tailMatches = models.filter((choice) => {
      if (hasPrefix) {
        return (
          !choice.id.includes('/') &&
          normalizeCodexLookup(choice.id) === rawTailNorm
        )
      }
      return (
        choice.id.includes('/') &&
        normalizeCodexLookup(codexSlugTail(choice.id)) === rawTailNorm
      )
    })
    if (tailMatches.length === 1) return tailMatches[0]!.id
    if (tailMatches.length > 1 && preferredModelId?.trim()) {
      const prefLow = preferredModelId.trim().toLowerCase()
      const prefNorm = normalizeCodexLookup(preferredModelId)
      const preferred = tailMatches.find(
        (choice) =>
          choice.id.toLowerCase() === prefLow ||
          normalizeCodexLookup(choice.id) === prefNorm,
      )
      if (preferred) return preferred.id
    }
  }
  return trimmed
}

function modesFor(
  via: HerdrModelVia,
  currentMode: string | null,
): HerdrModeChoice[] {
  const t = getMainTranslator()
  if (via === 'claude') {
    const modes: HerdrModeChoice[] = [
      { id: 'default', label: t('main.herdr.model.mode.default') },
      { id: 'acceptEdits', label: t('main.herdr.model.mode.acceptEdits') },
      { id: 'plan', label: t('main.herdr.model.mode.plan') },
      { id: 'auto', label: t('main.herdr.model.mode.auto') },
    ]
    if (currentMode === 'bypassPermissions') {
      modes.push({
        id: 'bypassPermissions',
        label: t('main.herdr.model.mode.bypass'),
      })
    }
    return modes
  }
  if (via === 'agy') {
    const modes: HerdrModeChoice[] = [
      { id: 'default', label: t('main.herdr.model.mode.default') },
      { id: 'accept-edits', label: t('main.herdr.model.mode.acceptEdits') },
      { id: 'plan', label: t('main.herdr.model.mode.plan') },
      { id: 'auto', label: t('main.herdr.model.mode.auto') },
    ]
    if (currentMode === 'best-of-n') {
      modes.push({
        id: 'best-of-n',
        label: t('main.herdr.model.mode.bestOfN'),
      })
    }
    return modes
  }
  if (via === 'codex') {
    return [
      { id: 'default', label: t('main.herdr.model.mode.default') },
      { id: 'plan', label: t('main.herdr.model.mode.plan') },
    ]
  }
  return []
}

function capabilitiesFor(
  via: HerdrModelVia,
  efforts: readonly string[],
): HerdrModelState['capabilities'] {
  if (via === 'vela') {
    return {
      model: 'live',
      effort: efforts.length > 1 ? 'live' : 'unsupported',
      mode: 'unsupported',
    }
  }
  const effortCap: HerdrControlCapability =
    efforts.length > 0 ? 'live' : 'unsupported'
  if (via === 'pi') {
    return { model: 'live', effort: effortCap, mode: 'unsupported' }
  }
  return { model: 'live', effort: effortCap, mode: 'live' }
}

export function assembleHerdrModelState(input: {
  terminal: HerdrTerminal
  via: HerdrModelVia
  models: HerdrModelChoice[]
  parsed: ParsedScreenModelState
  meta: TranscriptModelMeta | null
  activeConfigModel?: string
  catalogError?: string
  overrideCurrent?: Partial<HerdrModelState['current']>
}): HerdrModelState {
  const {
    terminal,
    via,
    models,
    parsed,
    meta,
    activeConfigModel,
    catalogError,
    overrideCurrent,
  } = input

  let currentModel: string | null = null
  let currentEffort: string | null = null
  let currentMode: string | null = null

  if (via === 'claude') {
    currentModel =
      resolveClaudeModelId(parsed.setModelText, models) ??
      resolveClaudeModelId(meta?.model, models) ??
      resolveClaudeModelId(parsed.modelLabel, models)
    currentEffort = parsed.setEffortText ?? meta?.effort ?? parsed.effort
    currentMode = parsed.mode ?? meta?.permissionMode ?? null
  } else if (via === 'agy') {
    const fromLabel = resolveAgyFromLabel(parsed.modelLabel, models)
    if (fromLabel) {
      currentModel = fromLabel
      currentEffort = parsed.effort
    } else {
      const fallback = resolveAgyFromTranscriptModel(meta?.model, models)
      currentModel = fallback.model ?? parsed.modelLabel
      currentEffort = parsed.effort ?? fallback.effort
    }
    currentMode = parsed.mode
  } else if (via === 'pi' || via === 'vela') {
    const screenModel = resolvePiModelId(parsed.model, models)
    const screenExact =
      screenModel !== null &&
      models.some((m) => m.id.toLowerCase() === screenModel.toLowerCase())
    currentModel = screenExact
      ? screenModel
      : (resolvePiModelId(meta?.model, models) ??
        screenModel ??
        (via === 'vela' ? resolvePiModelId(parsed.setModelText, models) : null))
    currentEffort =
      parsed.effort ??
      meta?.effort ??
      (via === 'vela' ? (parsed.setEffortText ?? null) : null)
    currentMode = null
  } else {
    const screenModel = resolveCodexModelId(
      parsed.model,
      models,
      activeConfigModel,
    )
    const screenExact =
      screenModel !== null && models.some((m) => m.id === screenModel)
    currentModel = screenExact
      ? screenModel
      : (resolveCodexModelId(meta?.model, models, activeConfigModel) ??
        resolveCodexModelId(parsed.setModelText, models, activeConfigModel) ??
        screenModel)
    currentEffort =
      parsed.effort ?? meta?.effort ?? parsed.setEffortText ?? null
    currentMode = parsed.mode ?? meta?.permissionMode ?? null
  }

  if (overrideCurrent?.model !== undefined) currentModel = overrideCurrent.model
  if (overrideCurrent?.effort !== undefined) {
    currentEffort = overrideCurrent.effort
  }
  if (overrideCurrent?.mode !== undefined) currentMode = overrideCurrent.mode

  const activeChoice = currentModel
    ? models.find((m) => m.id === currentModel)
    : undefined
  const efforts =
    via === 'codex'
      ? activeChoice?.efforts !== undefined
        ? [...activeChoice.efforts]
        : [...CODEX_DEFAULT_EFFORTS]
      : activeChoice?.efforts !== undefined
        ? [...activeChoice.efforts]
        : via === 'claude'
          ? [...(models[0]?.efforts ?? CLAUDE_DEFAULT_EFFORTS)]
          : [...(models[0]?.efforts ?? [])]

  const defaultEffort = activeChoice?.defaultEffort
  const modes = modesFor(via, currentMode)
  const capabilities = capabilitiesFor(via, efforts)

  return {
    terminal: terminal.address,
    via,
    binding: buildBindingToken(terminal, via),
    capabilities,
    models,
    efforts,
    ...(defaultEffort ? { defaultEffort } : {}),
    modes,
    current: {
      model: currentModel,
      effort: currentEffort,
      mode: currentMode,
    },
    ...(via === 'claude' || via === 'agy' ? { persistsDefault: true } : {}),
    ...(via === 'pi' || via === 'vela' || via === 'codex'
      ? { persistsDefault: false }
      : {}),
    ...(catalogError ? { error: catalogError } : {}),
  }
}

export function validateChangeTarget(
  via: HerdrModelVia,
  change: HerdrModelChangeInput['change'],
  state: HerdrModelState,
): { code: HerdrModelChangeErrorCode; message: string } | null {
  if (change.kind === 'mode') {
    if (!state.modes.some((m) => m.id === change.mode)) {
      return {
        code: 'unsupported',
        message: `Mode "${change.mode}" is not supported for ${via}.`,
      }
    }
    return null
  }
  if (change.kind === 'effort') {
    const level = change.effort.toLowerCase()
    if (state.capabilities.effort !== 'live' || state.efforts.length === 0) {
      return {
        code: 'unsupported',
        message: `Effort switching is not supported for the current ${via} model.`,
      }
    }
    if (!state.efforts.includes(level)) {
      return {
        code: 'unsupported',
        message: `Effort "${level}" is not supported for the current ${via} model.`,
      }
    }
    return null
  }
  if (state.models.length === 0) {
    return {
      code: 'unsupported',
      message: `No models are available in the ${via} catalog.`,
    }
  }
  if (!state.models.some((m) => m.id === change.model)) {
    return {
      code: 'unsupported',
      message: `Model "${change.model}" is not in the ${via} catalog.`,
    }
  }
  return null
}

export function classifySendError(
  error: unknown,
  live: HerdrTerminal | null,
): { code: HerdrModelChangeErrorCode; message: string } {
  const t = getMainTranslator()
  if (live?.status?.state === 'working') {
    return {
      code: 'busy',
      message: t('main.herdr.model.agentBusy'),
    }
  }
  if (live?.status?.state === 'blocked') {
    return {
      code: 'blocked',
      message: t('main.herdr.model.agentBlocked'),
    }
  }
  const msg = error instanceof Error ? error.message : String(error)
  if (
    live?.status?.state !== 'done' &&
    /\b(?:not idle|busy|working)\b/i.test(msg)
  ) {
    return {
      code: 'busy',
      message: t('main.herdr.model.agentBusy'),
    }
  }
  if (/\bblocked\b/i.test(msg)) {
    return {
      code: 'blocked',
      message: t('main.herdr.model.agentBlocked'),
    }
  }
  return { code: 'failed', message: msg || t('main.herdr.model.sendFailed') }
}

export function unsupportedChangeHint(
  caps:
    | {
        supportsModes: boolean
        supportsModelSwitch: boolean
        supportsEffortSwitch: boolean
        unsupportedModelHint?: string
      }
    | null
    | undefined,
  engineId: HerdrModelVia,
  kind: HerdrModelChangeInput['change']['kind'],
): string | null {
  if (!caps) return null
  if (kind === 'mode' && !caps.supportsModes) {
    return `${engineId} does not support permission modes.`
  }
  if (kind === 'model' && !caps.supportsModelSwitch) {
    return (
      caps.unsupportedModelHint ??
      `${engineId} does not support model switching.`
    )
  }
  if (kind === 'effort' && !caps.supportsEffortSwitch) {
    return (
      caps.unsupportedModelHint ??
      `${engineId} does not support effort switching.`
    )
  }
  return null
}
