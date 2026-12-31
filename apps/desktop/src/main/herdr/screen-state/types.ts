/**
 * Canonical types, engine normalization, and unified polling primitives
 * (`pollUntil<T>()`, `pollScreenUntil<T>()`, `retryScreenAction()`) for Herdr.
 */

import {
  type HerdrTerminal,
  normalizeHerdrEngine,
  unwrapHerdrShellArgv,
} from '../../../shared/herdr.ts'
import type { SupportedLocale } from '../../../shared/i18n/index.ts'
import { getMainTranslator } from '../../i18n.ts'
import type { ExtractedComposer } from '../live-input-box.ts'
import { type PreparedScreen, prepareScreen } from './prepared.ts'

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

type ScreenRateLimit = {
  readonly message: string
  readonly resetText?: string
  readonly resetAtMs: number | null
  readonly windowKind?: 'five_hour' | 'daily' | 'weekly' | 'monthly' | 'session'
  readonly billingQuotaWithoutReset: boolean
  readonly incidentKey: string
}

type ComposerFields = {
  readonly engine: ScreenEngine
  readonly composer: ExtractedComposer | null
  readonly draft: string
  readonly inputBoxVisible: boolean
}

export type TerminalScreenState =
  | {
      readonly kind: 'booting'
      readonly engine: ScreenEngine
      readonly hasComposer: false
    }
  | ({
      readonly kind: 'ready_for_input'
      readonly hasComposer: true
      readonly piRetrying: false
    } & ComposerFields)
  | ({
      readonly kind: 'working'
      readonly hasComposer: boolean
      readonly piRetrying: boolean
      readonly workSignal: WorkingSignal
    } & ComposerFields)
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
      readonly rateLimit?: ScreenRateLimit
    }
  | ({
      readonly kind: 'rate_limited'
      readonly rateLimit: ScreenRateLimit
      readonly hasComposer: boolean
    } & ComposerFields)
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
  readonly rateLimit: ScreenRateLimit | null
  readonly blockingDialogKind: BlockingDialogKind | null
  readonly blockingReason: string | null
}

export type TerminalScreenClassification = {
  readonly state: TerminalScreenState
  readonly engine: ScreenEngine
  readonly address?: string
  readonly facts: TerminalScreenFacts
}

const SHELLS = new Set(
  'shell zsh bash sh fish dash ksh ash pwsh powershell'.split(' '),
)
const AGENTS = new Set<ScreenEngine>(
  'agy claude codex pi vela grok'.split(' ') as ScreenEngine[],
)
const INTERPRETERS = new Set('node bun deno tsx python python3'.split(' '))
const NON_SCRIPT = new Set('-e --eval -c -m -p --print'.split(' '))
const NAMES: Readonly<Record<Exclude<ScreenEngine, 'shell'>, string>> = {
  agy: 'Antigravity',
  claude: 'Claude Code',
  codex: 'Codex',
  pi: 'pi',
  vela: 'Vela',
  grok: 'Grok',
  unknown: 'Agent',
}

export function normalizeScreenEngine(
  raw: string | null | undefined,
): ScreenEngine {
  const n = normalizeHerdrEngine(raw)
  if (!n) return 'unknown'
  if (n === 'omp') return 'pi'
  return AGENTS.has(n as ScreenEngine)
    ? (n as ScreenEngine)
    : SHELLS.has(n)
      ? 'shell'
      : 'unknown'
}

function engineFromArgv(argv: readonly string[] | undefined): ScreenEngine {
  if (!argv?.length) return 'unknown'
  const eff = unwrapHerdrShellArgv(argv)
  const firstNorm = normalizeHerdrEngine(eff[0])
  if (!firstNorm) return 'unknown'
  const first = normalizeScreenEngine(firstNorm)
  if (first !== 'unknown') return first
  if (INTERPRETERS.has(firstNorm) || /^python\d/.test(firstNorm)) {
    for (const arg of eff.slice(1)) {
      if (NON_SCRIPT.has(arg) || arg === '--') return 'unknown'
      if (!arg.startsWith('-')) return normalizeScreenEngine(arg)
    }
  }
  return 'unknown'
}

export function resolveTerminalScreenEngine(
  terminal:
    | Pick<HerdrTerminal, 'engine' | 'status' | 'foreground' | 'argv'>
    | null
    | undefined,
): ScreenEngine {
  if (!terminal) return 'unknown'
  const list: ScreenEngine[] = [
    engineFromArgv(terminal.foreground?.argv),
    normalizeScreenEngine(terminal.foreground?.name),
    normalizeScreenEngine(terminal.status?.app),
    normalizeScreenEngine(terminal.engine),
    engineFromArgv(terminal.argv),
  ]
  return (
    list.find((e) => e !== 'unknown' && e !== 'shell') ??
    list.find((e) => e === 'shell') ??
    'unknown'
  )
}

export const screenEngineDisplayName = (
  engine: ScreenEngine,
  locale?: SupportedLocale,
) =>
  engine === 'shell'
    ? getMainTranslator(locale)('main.hud.engine.shell')
    : NAMES[engine]

// --- Unified Polling Primitives ---

export const defaultScreenSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms))

type PollStep<T> = { done: true; value: T } | { done: false }
type PollStop = 'timeout' | 'cancelled' | 'null'
type PollTiming = {
  timeoutMs?: number
  maxAttempts?: number
  intervalMs: number
  delayFirst?: boolean
  clockMode?: 'clock' | 'steps'
  isCancelled?: () => boolean
  now?: () => number
  sleep?: (ms: number) => Promise<void>
}

export async function pollUntil<T>(
  opts: PollTiming & {
    step: (ctx: {
      attempt: number
      elapsedMs: number
    }) => Promise<PollStep<T>> | PollStep<T>
    fallback: (reason: Exclude<PollStop, 'null'>) => T
  },
): Promise<T> {
  const sleep = opts.sleep ?? defaultScreenSleep
  const now = opts.now ?? Date.now
  const interval = Math.max(0, opts.intervalMs)
  const timeout =
    opts.timeoutMs !== undefined ? Math.max(0, opts.timeoutMs) : null
  const maxAttempts =
    opts.maxAttempts !== undefined ? Math.max(1, opts.maxAttempts) : Infinity
  const useClock = opts.clockMode === 'clock'
  const start = now()
  let waited = 0
  const elapsed = () => (useClock ? Math.max(0, now() - start) : waited)

  if (opts.delayFirst && timeout === 0 && opts.maxAttempts === undefined)
    return opts.fallback('timeout')
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (opts.isCancelled?.()) return opts.fallback('cancelled')
    if (opts.delayFirst) {
      if (interval > 0) await sleep(interval)
      waited += interval
      if (opts.isCancelled?.()) return opts.fallback('cancelled')
    }
    const res = await opts.step({ attempt, elapsedMs: elapsed() })
    if (res.done) return res.value
    if (
      attempt + 1 >= maxAttempts ||
      (timeout !== null && elapsed() >= timeout)
    )
      break
    if (!opts.delayFirst) {
      if (interval > 0) await sleep(interval)
      waited += interval
    }
  }
  return opts.fallback('timeout')
}

export async function pollScreenUntil<T>(
  opts: PollTiming & {
    read: () => Promise<string | null>
    ignoreReadErrors?: boolean
    check: (ctx: {
      screen: string
      prepared: PreparedScreen
      attempt: number
      elapsedMs: number
      stillMs: number
    }) => Promise<PollStep<T>> | PollStep<T>
    fallback: (ctx: { lastScreen: string | null; reason: PollStop }) => T
  },
): Promise<T> {
  const now = opts.now ?? Date.now
  let lastScreen: string | null = null
  let stillSince = now()
  return pollUntil<T>({
    ...opts,
    now,
    step: async ({ attempt, elapsedMs }) => {
      let screen: string | null
      try {
        screen = await opts.read()
      } catch (err) {
        if (opts.ignoreReadErrors) return { done: false }
        throw err
      }
      if (screen === null)
        return {
          done: true,
          value: opts.fallback({ lastScreen, reason: 'null' }),
        }
      if (screen !== lastScreen) {
        lastScreen = screen
        stillSince = now()
      }
      return opts.check({
        screen,
        prepared: prepareScreen(screen),
        attempt,
        elapsedMs,
        stillMs: Math.max(0, now() - stillSince),
      })
    },
    fallback: (reason) => opts.fallback({ lastScreen, reason }),
  })
}

export async function retryScreenAction(opts: {
  read: () => Promise<string | null>
  needsAction: (screen: string, prepared: PreparedScreen) => boolean
  act: (screen: string, prepared: PreparedScreen) => Promise<void>
  maxAttempts: number
  settleMs: number
  initialScreen?: string | null
  hasInitialScreen?: boolean
  sleep?: (ms: number) => Promise<void>
}): Promise<{ screen: string | null; acted: boolean; attempts: number }> {
  const sleep = opts.sleep ?? defaultScreenSleep
  const settle = Math.max(0, opts.settleMs)
  const max = Math.max(1, opts.maxAttempts)
  let screen = opts.hasInitialScreen
    ? (opts.initialScreen ?? null)
    : await opts.read()
  let inspected = true
  let attempts = 0
  for (; attempts < max; attempts++) {
    if (!inspected) {
      screen = await opts.read()
      inspected = true
    }
    if (screen === null || !opts.needsAction(screen, prepareScreen(screen)))
      break
    await opts.act(screen, prepareScreen(screen))
    inspected = false
    screen = null
    if (settle > 0) await sleep(settle)
  }
  return {
    screen: inspected ? screen : await opts.read(),
    acted: attempts > 0,
    attempts,
  }
}
