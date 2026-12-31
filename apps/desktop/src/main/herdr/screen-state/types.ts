/**
 * Canonical types and engine normalization for the unified Herdr terminal
 * screen-state classifier and delivery gate (zero Electron dependencies).
 */

import {
  type HerdrTerminal,
  normalizeHerdrEngine,
  unwrapHerdrShellArgv,
} from '../../../shared/herdr.ts'
import type { SupportedLocale } from '../../../shared/i18n/index.ts'
import { getMainTranslator } from '../../i18n.ts'
import type { ExtractedComposer } from '../submit-composer-extract.ts'

export type ScreenEngine =
  | 'agy'
  | 'claude'
  | 'codex'
  | 'pi'
  | 'vela'
  | 'grok'
  | 'shell'
  | 'unknown'

export type BlockingDialogKind =
  | 'sign_in'
  | 'folder_trust'
  | 'approval'
  | 'question'
  | 'confirmation'
  | 'credential'
  | 'continuation'
  | 'picker'
  | 'generic_dialog'

export type DismissibleOverlayKind =
  | 'claude_limit_menu'
  | 'codex_goal_prompt'
  | 'codex_open_elsewhere'
  | 'pi_picker'
  | 'agy_model_picker'

export type WorkingSignal =
  | 'spinner'
  | 'interrupt_hint'
  | 'retrying'
  | 'status_working'

export type TerminalScreenRateLimit = {
  readonly message: string
  readonly resetText?: string
  readonly resetAtMs: number | null
  readonly windowKind?: 'five_hour' | 'daily' | 'weekly' | 'monthly' | 'session'
  readonly billingQuotaWithoutReset: boolean
  readonly incidentKey: string
}

export type TerminalScreenState =
  | {
      readonly kind: 'booting'
      readonly engine: ScreenEngine
      readonly hasComposer: false
    }
  | {
      readonly kind: 'ready_for_input'
      readonly engine: ScreenEngine
      readonly hasComposer: true
      readonly composer: ExtractedComposer | null
      readonly draft: string
      readonly inputBoxVisible: boolean
      readonly piRetrying: false
    }
  | {
      readonly kind: 'working'
      readonly engine: ScreenEngine
      readonly hasComposer: boolean
      readonly composer: ExtractedComposer | null
      readonly draft: string
      readonly inputBoxVisible: boolean
      readonly piRetrying: boolean
      readonly workSignal: WorkingSignal
    }
  | {
      readonly kind: 'modal_blocking'
      readonly engine: ScreenEngine
      readonly dialogKind: BlockingDialogKind
      readonly reason: string
      readonly hasComposer: false
    }
  | {
      readonly kind: 'dismissible_overlay'
      readonly engine: ScreenEngine
      readonly overlayKind: DismissibleOverlayKind
      readonly dismissKey: 'esc' | 'r'
      readonly reason: string
      readonly hasComposer: boolean
      readonly rateLimit?: TerminalScreenRateLimit
    }
  | {
      readonly kind: 'rate_limited'
      readonly engine: ScreenEngine
      readonly rateLimit: TerminalScreenRateLimit
      readonly hasComposer: boolean
      readonly inputBoxVisible: boolean
      readonly composer: ExtractedComposer | null
      readonly draft: string
    }
  | {
      readonly kind: 'shell_idle'
      readonly engine: 'shell'
      readonly hasComposer: false
    }

export type TerminalScreenFacts = {
  readonly inputBoxVisible: boolean
  readonly agyInputBoxVisible: boolean
  readonly composer: ExtractedComposer | null
  readonly draft: string
  readonly waitsOnPerson: boolean
  readonly pickerOpen: boolean
  readonly blockedOrModal: boolean
  readonly piDismissiblePickerOpen: boolean
  readonly screenDialog: boolean
  readonly agyModelGoBack: boolean
  readonly claudeLimitMenuOpen: boolean
  readonly claudeSigningIn: boolean
  readonly codexSigningIn: boolean
  readonly codexHeldElsewhere: boolean
  readonly codexGoalPromptOpen: boolean
  readonly piRetrying: boolean
  readonly rateLimit: TerminalScreenRateLimit | null
  readonly blockingDialogKind: BlockingDialogKind | null
  readonly blockingReason: string | null
}

export type TerminalScreenClassification = {
  readonly state: TerminalScreenState
  readonly engine: ScreenEngine
  readonly address?: string
  readonly facts: TerminalScreenFacts
}

export type TerminalEngineHint = Pick<
  HerdrTerminal,
  'engine' | 'status' | 'foreground' | 'argv'
>

const SHELL_ENGINE_NAMES = new Set([
  'shell',
  'zsh',
  'bash',
  'sh',
  'fish',
  'dash',
  'ksh',
  'ash',
  'pwsh',
  'powershell',
])

const KNOWN_AGENT_ENGINES: ReadonlySet<ScreenEngine> = new Set([
  'agy',
  'claude',
  'codex',
  'pi',
  'vela',
  'grok',
])

/** Normalizes any raw engine, CLI name, or shell name into a canonical `ScreenEngine`. */
export function normalizeScreenEngine(
  raw: string | null | undefined,
): ScreenEngine {
  const norm = normalizeHerdrEngine(raw)
  if (!norm) return 'unknown'
  if (norm === 'omp') return 'pi'
  if (KNOWN_AGENT_ENGINES.has(norm as ScreenEngine)) {
    return norm as ScreenEngine
  }
  if (SHELL_ENGINE_NAMES.has(norm)) return 'shell'
  return 'unknown'
}

const RUNTIME_INTERPRETERS = new Set([
  'node',
  'bun',
  'deno',
  'tsx',
  'python',
  'python3',
])
const NON_SCRIPT_FLAGS = new Set(['-e', '--eval', '-c', '-m', '-p', '--print'])

function engineFromArgv(argv: readonly string[] | undefined): ScreenEngine {
  if (!argv || argv.length === 0) return 'unknown'
  const effective = unwrapHerdrShellArgv(argv)
  const firstNorm = normalizeHerdrEngine(effective[0])
  if (!firstNorm) return 'unknown'
  const firstEngine = normalizeScreenEngine(firstNorm)
  if (firstEngine !== 'unknown') return firstEngine
  if (RUNTIME_INTERPRETERS.has(firstNorm) || /^python\d/.test(firstNorm)) {
    for (let i = 1; i < effective.length; i++) {
      const arg = effective[i]!
      if (NON_SCRIPT_FLAGS.has(arg) || arg === '--') return 'unknown'
      if (!arg.startsWith('-')) {
        return normalizeScreenEngine(arg)
      }
    }
  }
  return 'unknown'
}

/**
 * Resolves the canonical `ScreenEngine` for a Herdr terminal snapshot using the
 * live foreground command first (unwrapping shell and runtime wrappers), then
 * OSC status app, terminal engine, and launch argv.
 */
export function resolveTerminalScreenEngine(
  terminal: TerminalEngineHint | null | undefined,
): ScreenEngine {
  if (!terminal) return 'unknown'
  const candidates: ScreenEngine[] = [
    engineFromArgv(terminal.foreground?.argv),
    normalizeScreenEngine(terminal.foreground?.name),
    normalizeScreenEngine(terminal.status?.app),
    normalizeScreenEngine(terminal.engine),
    engineFromArgv(terminal.argv),
  ]
  for (const engine of candidates) {
    if (engine !== 'unknown' && engine !== 'shell') return engine
  }
  for (const engine of candidates) {
    if (engine === 'shell') return 'shell'
  }
  return 'unknown'
}

const STATIC_ENGINE_DISPLAY_NAMES: Readonly<
  Record<Exclude<ScreenEngine, 'shell'>, string>
> = {
  agy: 'Antigravity',
  claude: 'Claude Code',
  codex: 'Codex',
  pi: 'pi',
  vela: 'Vela',
  grok: 'Grok',
  unknown: 'Agent',
}

/** Returns the human-readable product name for `engine` in user-facing blocking messages. */
export function screenEngineDisplayName(
  engine: ScreenEngine,
  locale?: SupportedLocale,
): string {
  if (engine === 'shell') {
    return getMainTranslator(locale)('main.hud.engine.shell')
  }
  return STATIC_ENGINE_DISPLAY_NAMES[engine]
}
