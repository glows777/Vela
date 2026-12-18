/** Shared renderer contract for Herdr live model, effort, and mode controls. */

export type HerdrModelVia = 'claude' | 'agy' | 'pi' | 'codex'

export type HerdrControlCapability = 'live' | 'terminal_only' | 'unsupported'

export type HerdrModelChoice = {
  id: string
  label: string
  efforts?: string[]
  defaultEffort?: string
}

export type HerdrModeChoice = {
  id: string
  label: string
}

export type HerdrModelState = {
  terminal: string
  via: HerdrModelVia
  binding: string
  capabilities: {
    model: HerdrControlCapability
    effort: HerdrControlCapability
    mode: HerdrControlCapability
  }
  models: HerdrModelChoice[]
  efforts: string[]
  defaultEffort?: string
  modes: HerdrModeChoice[]
  current: { model: string | null; effort: string | null; mode: string | null }
  persistsDefault?: boolean
  terminalHint?: string
  error?: string
}

export type HerdrModelChangeInput = {
  terminal: string
  binding: string
  change:
    | { kind: 'model'; model: string }
    | { kind: 'effort'; effort: string }
    | { kind: 'mode'; mode: string }
}

export type HerdrModelChangeErrorCode =
  | 'busy'
  | 'blocked'
  | 'draft_present'
  | 'stale'
  | 'unsupported'
  | 'timeout'
  | 'failed'

export type HerdrModelChangeResult =
  | { ok: true; applied: boolean; state: HerdrModelState }
  | {
      ok: false
      code: HerdrModelChangeErrorCode
      message: string
      state?: HerdrModelState
    }

export type HerdrModelApi = {
  getModelControl: (
    terminal: string,
    refresh?: boolean,
  ) => Promise<HerdrModelState | null>
  applyModelChange: (
    input: HerdrModelChangeInput,
  ) => Promise<HerdrModelChangeResult>
}
