/**
 * Pure model/effort/mode state assembly and target validation helpers for
 * `HerdrModelControlService`, driven by `HerdrEngineAdapter.model` descriptors.
 * Kept free of `electron` imports.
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
import { resolveCodexModelId } from './adapters/codex/fallback-picker.ts'
import type { ParsedScreenModelState } from './adapters/fallback-model-dispatch.ts'
import type { TranscriptModelMeta } from './adapters/fallback-screen-shared.ts'
import {
  isHerdrEngineId,
  requireHerdrEngineAdapter,
} from './adapters/registry.ts'
import { detectTerminalEngine } from './parsers/normalize.ts'
import { toBindingTerminal } from './transcript-watch.ts'

export { resolveCodexModelId, type TranscriptModelMeta }

export function isSupportedVia(engine: string): engine is HerdrModelVia {
  return isHerdrEngineId(engine)
}

export function isLiveTerminal(terminal: HerdrTerminal): boolean {
  return terminal.state === 'live' && terminal.finished_ms === null
}

function buildBindingToken(
  terminal: HerdrTerminal,
  via: HerdrModelVia,
): string {
  return `${via}:${terminal.created_ms}:${terminal.pid ?? ''}:${terminal.foreground?.pid ?? ''}`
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
    return { code: 'busy', message: t('main.herdr.model.agentBusy') }
  }
  if (status === 'blocked') {
    return { code: 'blocked', message: t('main.herdr.model.agentBlocked') }
  }
  return { code: 'busy', message: t('main.herdr.model.agentNotIdle') }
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
  const adapter = requireHerdrEngineAdapter(via)
  const desc = adapter.model
  const resolved = desc.resolveCurrentState({
    parsed,
    meta,
    models,
    activeConfigModel,
  })

  const currentModel =
    overrideCurrent?.model !== undefined
      ? overrideCurrent.model
      : resolved.model
  const currentEffort =
    overrideCurrent?.effort !== undefined
      ? overrideCurrent.effort
      : resolved.effort
  const currentMode =
    overrideCurrent?.mode !== undefined ? overrideCurrent.mode : resolved.mode

  const activeChoice = currentModel
    ? models.find((m) => m.id === currentModel)
    : undefined
  const fallbackEfforts = desc.fallbackToFirstModelEfforts
    ? (models[0]?.efforts ?? desc.defaultEfforts ?? [])
    : (desc.defaultEfforts ?? [])
  const efforts = [
    ...(activeChoice?.efforts !== undefined
      ? activeChoice.efforts
      : fallbackEfforts),
  ]

  const t = getMainTranslator()
  const modes: HerdrModeChoice[] = desc.modes
    .filter((m) => !m.onlyWhenCurrent || currentMode === m.id)
    .map((m) => ({ id: m.id, label: t(m.labelKey) }))

  const effortCap: HerdrControlCapability =
    efforts.length >= desc.minEffortsForLive ? 'live' : 'unsupported'

  return {
    terminal: terminal.address,
    via,
    binding: buildBindingToken(terminal, via),
    capabilities: {
      model: 'live',
      effort: effortCap,
      mode: adapter.capabilities.supportsModes ? 'live' : 'unsupported',
    },
    models,
    efforts,
    ...(activeChoice?.defaultEffort
      ? { defaultEffort: activeChoice.defaultEffort }
      : {}),
    modes,
    current: {
      model: currentModel,
      effort: currentEffort,
      mode: currentMode,
    },
    persistsDefault: desc.persistsDefault,
    ...(catalogError ? { error: catalogError } : {}),
  }
}

export function validateChangeTarget(
  via: HerdrModelVia,
  change: HerdrModelChangeInput['change'],
  state: HerdrModelState,
): { code: HerdrModelChangeErrorCode; message: string } | null {
  if (change.kind === 'mode') {
    return state.modes.some((m) => m.id === change.mode)
      ? null
      : {
          code: 'unsupported',
          message: `Mode "${change.mode}" is not supported for ${via}.`,
        }
  }
  if (change.kind === 'effort') {
    const level = change.effort.toLowerCase()
    if (
      state.capabilities.effort !== 'live' ||
      !state.efforts.includes(level)
    ) {
      return {
        code: 'unsupported',
        message:
          state.capabilities.effort !== 'live' || state.efforts.length === 0
            ? `Effort switching is not supported for the current ${via} model.`
            : `Effort "${level}" is not supported for the current ${via} model.`,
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
  return state.models.some((m) => m.id === change.model)
    ? null
    : {
        code: 'unsupported',
        message: `Model "${change.model}" is not in the ${via} catalog.`,
      }
}

export function classifySendError(
  error: unknown,
  live: HerdrTerminal | null,
): { code: HerdrModelChangeErrorCode; message: string } {
  const t = getMainTranslator()
  if (live?.status?.state === 'working') {
    return { code: 'busy', message: t('main.herdr.model.agentBusy') }
  }
  if (live?.status?.state === 'blocked') {
    return { code: 'blocked', message: t('main.herdr.model.agentBlocked') }
  }
  const msg = error instanceof Error ? error.message : String(error)
  if (
    live?.status?.state !== 'done' &&
    /\b(?:not idle|busy|working)\b/i.test(msg)
  ) {
    return { code: 'busy', message: t('main.herdr.model.agentBusy') }
  }
  if (/\bblocked\b/i.test(msg)) {
    return { code: 'blocked', message: t('main.herdr.model.agentBlocked') }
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
