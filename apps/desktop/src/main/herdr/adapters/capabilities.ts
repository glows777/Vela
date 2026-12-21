/**
 * Cycle-free capability declarations for the 5 Herdr engines (`vela`, `claude`, `pi`, `codex`, `agy`).
 * Shared by adapters, live-preview gating, and model-control fallback gating.
 */

import { normalizeHerdrEngine } from '../../../shared/herdr.ts'

export type HerdrAdapterCapabilities = {
  readonly liveStreamMode: 'daemon-rpc' | 'jsonl-plus-hook' | 'pty-fallback'
  readonly modelControlMode: 'native-rpc' | 'slash' | 'tui-picker-fallback'
  readonly supportsSideChat: boolean
  readonly supportsBypassPermissions: boolean
  readonly bypassFlag?: string
  readonly closesMention: boolean
  readonly supportsModes: boolean
  readonly supportsModelSwitch: boolean
  readonly supportsEffortSwitch: boolean
  readonly unsupportedModelHint?: string
}

const CODEX_TERMINAL_HINT =
  'Switch Codex model or reasoning effort in Terminal (/model).'

export const ADAPTER_CAPABILITIES: Readonly<
  Record<'claude' | 'codex' | 'agy' | 'pi' | 'vela', HerdrAdapterCapabilities>
> = {
  vela: {
    liveStreamMode: 'daemon-rpc',
    modelControlMode: 'slash',
    supportsSideChat: true,
    supportsBypassPermissions: false,
    closesMention: false,
    supportsModes: false,
    supportsModelSwitch: true,
    supportsEffortSwitch: true,
  },
  claude: {
    liveStreamMode: 'jsonl-plus-hook',
    modelControlMode: 'tui-picker-fallback',
    supportsSideChat: true,
    supportsBypassPermissions: true,
    bypassFlag: '--dangerously-skip-permissions',
    closesMention: true,
    supportsModes: true,
    supportsModelSwitch: true,
    supportsEffortSwitch: true,
  },
  pi: {
    liveStreamMode: 'jsonl-plus-hook',
    modelControlMode: 'slash',
    supportsSideChat: true,
    supportsBypassPermissions: false,
    closesMention: false,
    supportsModes: false,
    supportsModelSwitch: true,
    supportsEffortSwitch: true,
  },
  codex: {
    liveStreamMode: 'jsonl-plus-hook',
    modelControlMode: 'tui-picker-fallback',
    supportsSideChat: true,
    supportsBypassPermissions: true,
    bypassFlag: '--dangerously-bypass-approvals-and-sandbox',
    closesMention: true,
    supportsModes: true,
    supportsModelSwitch: false,
    supportsEffortSwitch: false,
    unsupportedModelHint: CODEX_TERMINAL_HINT,
  },
  agy: {
    liveStreamMode: 'pty-fallback',
    modelControlMode: 'tui-picker-fallback',
    supportsSideChat: true,
    supportsBypassPermissions: true,
    bypassFlag: '--dangerously-skip-permissions',
    closesMention: false,
    supportsModes: true,
    supportsModelSwitch: true,
    supportsEffortSwitch: true,
  },
}

export function getHerdrAdapterCapabilities(
  engine: string | null | undefined,
): HerdrAdapterCapabilities | undefined {
  const norm = normalizeHerdrEngine(engine)
  if (!norm) return undefined
  return ADAPTER_CAPABILITIES[norm as keyof typeof ADAPTER_CAPABILITIES]
}
