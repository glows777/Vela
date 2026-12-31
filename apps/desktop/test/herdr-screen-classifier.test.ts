import { afterEach, describe, expect, test } from 'bun:test'
import { HerdrAgyStatusArbitrator } from '../src/main/herdr/chat-busy.ts'
import { HerdrClient } from '../src/main/herdr/client.ts'
import { deliverTerminalPrompt } from '../src/main/herdr/commands.ts'
import {
  type BlockingDialogKind,
  classifyTerminalScreen,
  clearScreenClassifierCache,
  type DeliveryGateDecision,
  type DismissibleOverlayKind,
  evaluateDeliveryGate,
  formatStartupBlockedMessage,
  HerdrAgentStartupBlockedError,
  inspectTerminalScreen,
  pollScreenUntil,
  pollUntil,
  prepareScreen,
  resolveTerminalScreenEngine,
  retryScreenAction,
  type ScreenEngine,
  screenComposerHolds,
  type TerminalScreenState,
} from '../src/main/herdr/screen-state/index.ts'
import {
  clearPreparedScreenCache,
  getOrComputePrepared,
  preparedForOwnRows,
  scanBareChoiceBlock,
} from '../src/main/herdr/screen-state/prepared.ts'
import { screenEngineDisplayName } from '../src/main/herdr/screen-state/types.ts'
import {
  ensureTerminalStartupReady,
  markTerminalAgentStarted,
} from '../src/main/herdr/startup-readiness.ts'
import { setMainLocale } from '../src/main/i18n.ts'
import type { HerdrTerminal } from '../src/shared/herdr.ts'
import {
  FakeHerdrCore,
  makeTerminalRecord,
  waitFor,
} from './herdr-fake-core.ts'

const activeCores: FakeHerdrCore[] = []
const activeClients: HerdrClient[] = []

afterEach(async () => {
  setMainLocale('en')
  clearScreenClassifierCache()
  while (activeClients.length > 0) activeClients.pop()?.stop()
  while (activeCores.length > 0) await activeCores.pop()?.close()
})

const instantSleep = async () => {}

const CODEX_SIGN_IN_SCREEN = [
  '>_ OpenAI Codex (v0.180.0)',
  '',
  'Welcome to Codex',
  'Choose how you want to use Codex',
  '',
  '› 1. Sign in with ChatGPT',
  '  2. Provide your own API key',
  '',
  'Press Enter to continue',
].join('\n')

const CODEX_SIGN_IN_NO_HINT = [
  'Welcome to Codex',
  'Choose how you want to use Codex',
  '',
  '› 1. Sign in with ChatGPT',
  '  2. Sign in with an API key',
].join('\n')

const CODEX_FOLDER_TRUST_SCREEN = [
  'You are in /workspace/repo',
  'Do you trust the contents of this directory?',
  '› 1. Yes, continue',
  '  2. No, quit',
  'Press Enter to continue',
].join('\n')

const CODEX_READY_SCREEN = [
  '• Ready to help.',
  '',
  '› Ask Codex to do anything',
  '',
  '  gpt-5.4 high · 100% left',
].join('\n')

const CLAUDE_SIGN_IN_SCREEN = [
  'Welcome to Claude Code',
  'Select login method:',
  '❯ 1. Claude account with subscription',
  '  2. Anthropic Console account',
].join('\n')

const CLAUDE_FOLDER_TRUST_SCREEN = [
  'Do you trust the files in this folder?',
  '❯ 1. Yes, I trust this folder',
  '  2. No, exit',
  'Enter to confirm · Esc to cancel',
].join('\n')

const CLAUDE_LIMIT_MENU_SCREEN = [
  "You've hit your 5-hour usage limit · resets 5pm (UTC)",
  'What do you want to do?',
  '❯ 1. Stop and wait for limit to reset',
  '  2. Switch to extra usage',
  'Enter to confirm · Esc to cancel',
].join('\n')

const AGY_FOLDER_TRUST_SCREEN = [
  'Do you trust the contents of this folder?',
  '> 1. Yes, I trust this folder',
  '  2. No, exit',
  '  ↑/↓ Navigate · enter Select',
  'esc to cancel',
].join('\n')

const AGY_GENERIC_CONFIRM_SCREEN = [
  'Allow Antigravity to run this command?',
  '> 1. Yes, allow',
  '  2. No, deny',
  '  ↑/↓ Navigate · enter Select',
  'esc to cancel',
].join('\n')

const AGY_READY_SCREEN = [
  'Answer summary:',
  '1. First step',
  '2. Second step',
  '────────────────────────────────────────────────────────────',
  '> ',
  '────────────────────────────────────────────────────────────',
  'esc to cancel                                     auto · Gemini Neon · high',
].join('\n')

const PI_READY_SCREEN = [
  ' ▀▀█  v1.12.0',
  'Ready.',
  '────────────────────────────────────────',
  '',
  '────────────────────────────────────────',
  '~/repo',
].join('\n')

const PI_RETRYING_SCREEN = [
  ' ▀▀█  v1.12.0',
  '── ⠋ Retrying (1/3) in 2s... (escape to cancel) ──────',
  'draft text',
  '────────────────────────────────────────',
  '~/repo',
].join('\n')

const PI_PICKER_SCREEN = [
  'Select model',
  '→ anthropic/claude-sonnet-4-5',
  '  openai/gpt-5',
  'Enter to select · Ctrl+S to set as default · Escape/Ctrl+C to cancel',
  '────────────────────────────────────────',
  '~/repo',
].join('\n')

describe('screen-state classifier: unified discriminated union across 5 engines and shell', () => {
  test('classifies booting, ready_for_input, working, rate_limited, dismissible_overlay, modal_blocking, and shell_idle accurately', () => {
    const cases: Array<{
      name: string
      screen: string
      engine: ScreenEngine
      expectedKind: TerminalScreenState['kind']
      assert?: (state: TerminalScreenState) => void
    }> = [
      {
        name: 'codex booting splash',
        screen: '⠋⠙⠹ Starting Codex...',
        engine: 'codex',
        expectedKind: 'booting',
      },
      {
        name: 'codex ready_for_input',
        screen: CODEX_READY_SCREEN,
        engine: 'codex',
        expectedKind: 'ready_for_input',
      },
      {
        name: 'codex working with esc to interrupt above live composer',
        screen: `• Working (3s • esc to interrupt)\n\n${CODEX_READY_SCREEN}`,
        engine: 'codex',
        expectedKind: 'working',
        assert: (s) => {
          if (s.kind === 'working') {
            expect(s.workSignal).toBe('interrupt_hint')
            expect(s.hasComposer).toBe(true)
          }
        },
      },
      {
        name: 'codex working with esc to interrupt without composer',
        screen: '• Working (3s • esc to interrupt)',
        engine: 'codex',
        expectedKind: 'working',
        assert: (s) => {
          if (s.kind === 'working') {
            expect(s.workSignal).toBe('interrupt_hint')
            expect(s.hasComposer).toBe(false)
          }
        },
      },
      {
        name: 'codex unsigned sign_in modal_blocking',
        screen: CODEX_SIGN_IN_SCREEN,
        engine: 'codex',
        expectedKind: 'modal_blocking',
        assert: (s) => {
          if (s.kind === 'modal_blocking') {
            expect(s.engine).toBe('codex')
            expect(s.dialogKind).toBe('sign_in')
          }
        },
      },
      {
        name: 'codex sign_in without footer hint',
        screen: CODEX_SIGN_IN_NO_HINT,
        engine: 'codex',
        expectedKind: 'modal_blocking',
        assert: (s) => {
          if (s.kind === 'modal_blocking') {
            expect(s.engine).toBe('codex')
            expect(s.dialogKind).toBe('sign_in')
          }
        },
      },
      {
        name: 'codex folder_trust modal_blocking',
        screen: CODEX_FOLDER_TRUST_SCREEN,
        engine: 'codex',
        expectedKind: 'modal_blocking',
        assert: (s) => {
          if (s.kind === 'modal_blocking') {
            expect(s.engine).toBe('codex')
            expect(s.dialogKind).toBe('folder_trust')
          }
        },
      },
      {
        name: 'claude limit menu dismissible_overlay with rateLimit',
        screen: CLAUDE_LIMIT_MENU_SCREEN,
        engine: 'claude',
        expectedKind: 'dismissible_overlay',
        assert: (s) => {
          if (s.kind === 'dismissible_overlay') {
            const overlay: DismissibleOverlayKind = s.overlayKind
            expect(overlay).toBe('claude_limit_menu')
            expect(s.dismissKey).toBe('esc')
            expect(s.rateLimit?.message).toMatch(/usage limit/i)
          }
        },
      },
      {
        name: 'claude rate_limited banner above live composer',
        screen: [
          "You've hit your 5-hour usage limit · resets 5pm (UTC)",
          '────────────────────────────────────────',
          '❯ ',
          '────────────────────────────────────────',
          '  ? for shortcuts',
        ].join('\n'),
        engine: 'claude',
        expectedKind: 'rate_limited',
        assert: (s) => {
          if (s.kind === 'rate_limited') {
            expect(s.inputBoxVisible).toBe(true)
            expect(s.rateLimit.windowKind).toBe('five_hour')
          }
        },
      },
      {
        name: 'pi retrying working state preserves composer draft',
        screen: PI_RETRYING_SCREEN,
        engine: 'pi',
        expectedKind: 'working',
        assert: (s) => {
          if (s.kind === 'working') {
            expect(s.piRetrying).toBe(true)
            expect(s.draft).toBe('draft text')
          }
        },
      },
      {
        name: 'pi model picker dismissible_overlay',
        screen: PI_PICKER_SCREEN,
        engine: 'pi',
        expectedKind: 'dismissible_overlay',
        assert: (s) => {
          if (s.kind === 'dismissible_overlay') {
            expect(s.overlayKind).toBe('pi_picker')
            expect(s.dismissKey).toBe('esc')
          }
        },
      },
      {
        name: 'agy ready_for_input over numbered prose',
        screen: AGY_READY_SCREEN,
        engine: 'agy',
        expectedKind: 'ready_for_input',
      },
      {
        name: 'agy model picker Go Back dismissible_overlay',
        screen: [
          'Antigravity CLI   Models',
          '> Gemini 4 Neon',
          '  Gemini 4 Pro',
          'Keyboard: ↑/↓ Navigate · enter Select · esc Go Back',
        ].join('\n'),
        engine: 'agy',
        expectedKind: 'dismissible_overlay',
        assert: (s) => {
          if (s.kind === 'dismissible_overlay') {
            expect(s.overlayKind).toBe('agy_model_picker')
          }
        },
      },
      {
        name: 'shell_idle prompt',
        screen: 'user@mac ~/repo % ',
        engine: 'shell',
        expectedKind: 'shell_idle',
      },
      {
        name: 'shell continuation modal_blocking',
        screen: 'dquote> ',
        engine: 'shell',
        expectedKind: 'modal_blocking',
        assert: (s) => {
          if (s.kind === 'modal_blocking') {
            expect(s.dialogKind).toBe('continuation')
          }
        },
      },
    ]

    for (const tc of cases) {
      const state = classifyTerminalScreen({
        screen: tc.screen,
        engine: tc.engine,
      })
      expect(state.kind, tc.name).toBe(tc.expectedKind)
      tc.assert?.(state)
    }
  })

  test('ignores Codex sign-in prose above a live composer and inside <hc> notes', () => {
    const proseAboveLiveComposer = [
      '• The user saw:',
      '  Welcome to Codex',
      '  Choose how you want to use Codex',
      '  Sign in with ChatGPT',
      '',
      '› Ask Codex to do anything',
      '',
      '  gpt-5.4 high · 100% left',
    ].join('\n')
    const state = classifyTerminalScreen({
      screen: proseAboveLiveComposer,
      engine: 'codex',
    })
    expect(state.kind).toBe('ready_for_input')

    const quotedInHc = [
      '<hc from="t2">',
      'Welcome to Codex',
      'Choose how you want to use Codex',
      '› 1. Sign in with ChatGPT',
      '</hc>',
      '',
      '› Ask Codex to do anything',
      '',
      '  gpt-5.4 high · 100% left',
    ].join('\n')
    expect(
      classifyTerminalScreen({ screen: quotedInHc, engine: 'codex' }).kind,
    ).toBe('ready_for_input')
  })

  test('memoizes classifications per (address, engine, status, rawScreen) and invalidates cleanly', () => {
    const first = inspectTerminalScreen({
      address: 't-memo',
      engine: 'codex',
      screen: CODEX_READY_SCREEN,
    })
    const second = inspectTerminalScreen({
      address: 't-memo',
      engine: 'codex',
      screen: CODEX_READY_SCREEN,
    })
    expect(second).toBe(first)

    const otherAddr = inspectTerminalScreen({
      address: 't-other',
      engine: 'codex',
      screen: CODEX_READY_SCREEN,
    })
    expect(otherAddr).not.toBe(first)

    clearScreenClassifierCache()
    const afterClear = inspectTerminalScreen({
      address: 't-memo',
      engine: 'codex',
      screen: CODEX_READY_SCREEN,
    })
    expect(afterClear).not.toBe(first)
    expect(afterClear.state).toEqual(first.state)
  })

  test('resolves terminal engines cleanly even when foreground is a runtime wrapper', () => {
    const term: Pick<
      HerdrTerminal,
      'engine' | 'status' | 'foreground' | 'argv'
    > = {
      engine: 'codex',
      status: { state: 'idle', app: 'codex' },
      foreground: { pid: 10, name: 'node', argv: ['node', 'codex'], cwd: '/' },
      argv: ['codex'],
    }
    expect(resolveTerminalScreenEngine(term)).toBe('codex')
    expect(screenEngineDisplayName('codex', 'en')).toBe('Codex')
    expect(screenEngineDisplayName('agy', 'en')).toBe('Antigravity')
    expect(screenEngineDisplayName('claude', 'en')).toBe('Claude Code')
    expect(screenEngineDisplayName('pi', 'en')).toBe('pi')
    expect(screenEngineDisplayName('vela', 'en')).toBe('Vela')
    expect(screenEngineDisplayName('shell', 'zh-Hans')).toBe('终端')
  })
})

describe('delivery gate & startup-blocked localization: zero cross-engine copy leakage', () => {
  test('formats accurate en & zh-Hans copy per (engine, dialogKind) and never leaks Antigravity or folder trust', () => {
    const nonAgyEngines: ScreenEngine[] = ['codex', 'claude', 'pi', 'vela']
    const nonTrustDialogs: BlockingDialogKind[] = [
      'sign_in',
      'approval',
      'question',
      'confirmation',
      'credential',
      'picker',
      'generic_dialog',
    ]

    for (const locale of ['en', 'zh-Hans'] as const) {
      for (const engine of nonAgyEngines) {
        const expectedName = screenEngineDisplayName(engine, locale)
        for (const dialogKind of nonTrustDialogs) {
          const msg = formatStartupBlockedMessage(engine, dialogKind, locale)
          expect(msg, `${locale}:${engine}:${dialogKind}`).toContain(
            expectedName,
          )
          expect(msg, `${locale}:${engine}:${dialogKind}`).not.toMatch(
            /antigravity/i,
          )
          expect(msg, `${locale}:${engine}:${dialogKind}`).not.toMatch(
            /folder trust|目录信任/i,
          )
        }
        const trustMsg = formatStartupBlockedMessage(
          engine,
          'folder_trust',
          locale,
        )
        expect(trustMsg).toContain(expectedName)
        expect(trustMsg).not.toMatch(/antigravity/i)
        expect(trustMsg).toMatch(/folder trust|目录信任/i)
      }

      // Antigravity names folder trust ONLY on folder_trust dialogs, never on generic confirmation.
      const agyTrust = formatStartupBlockedMessage(
        'agy',
        'folder_trust',
        locale,
      )
      expect(agyTrust).toContain('Antigravity')
      expect(agyTrust).toMatch(/folder trust|目录信任/i)

      const agyGeneric = formatStartupBlockedMessage('agy', 'approval', locale)
      expect(agyGeneric).toContain('Antigravity')
      expect(agyGeneric).not.toMatch(/folder trust|目录信任/i)

      for (const dialogKind of [
        'sign_in',
        'folder_trust',
        'credential',
        'picker',
        'generic_dialog',
      ] as const) {
        const manualMsg = formatStartupBlockedMessage(
          'codex',
          dialogKind,
          locale,
        )
        const autoMsg = formatStartupBlockedMessage(
          'codex',
          dialogKind,
          locale,
          {
            autoRecover: true,
          },
        )
        expect(manualMsg).toMatch(/then send again|再重新发送/i)
        expect(autoMsg).toContain('Codex')
        expect(autoMsg).not.toMatch(/then send again|再重新发送/i)
        expect(autoMsg).toMatch(
          /automatically once ready|就绪后会自动发送消息/i,
        )
      }
    }

    // Bare constructor never defaults to Antigravity or folder trust.
    const bare = new HerdrAgentStartupBlockedError()
    expect(bare.code).toBe('agent_blocked')
    expect(bare.engine).toBe('unknown')
    expect(bare.dialogKind).toBe('generic_dialog')
    expect(bare.message).not.toMatch(/antigravity|folder trust/i)
    const autoErr = new HerdrAgentStartupBlockedError({
      engine: 'codex',
      dialogKind: 'sign_in',
      autoRecovering: true,
      turnErrorReason: 'startup_blocked_recovering',
      locale: 'en',
    })
    expect(autoErr.autoRecovering).toBe(true)
    expect(autoErr.turnErrorReason).toBe('startup_blocked_recovering')
    expect(autoErr.message).not.toMatch(/then send again/i)
    expect(autoErr.message).toMatch(/automatically once ready/i)
  })

  test('evaluateDeliveryGate returns deterministic allow/dismiss_overlay/wait/block decisions', () => {
    const check = (
      decision: DeliveryGateDecision,
      expected: DeliveryGateDecision['action'],
    ) => expect(decision.action).toBe(expected)

    check(
      evaluateDeliveryGate({
        screen: 'Starting Codex...',
        engine: 'codex',
        phase: 'startup',
      }),
      'wait',
    )
    check(
      evaluateDeliveryGate({
        screen: CODEX_READY_SCREEN,
        engine: 'codex',
        phase: 'startup',
      }),
      'allow',
    )
    const codexBlock = evaluateDeliveryGate({
      screen: CODEX_SIGN_IN_SCREEN,
      engine: 'codex',
      phase: 'startup',
      locale: 'en',
    })
    expect(codexBlock.action).toBe('block')
    if (codexBlock.action === 'block') {
      expect(codexBlock.engine).toBe('codex')
      expect(codexBlock.dialogKind).toBe('sign_in')
      expect(codexBlock.message).toContain('Codex')
      expect(codexBlock.message).toMatch(/sign-in/i)
      expect(codexBlock.message).not.toMatch(/antigravity|folder trust/i)
    }
    const claudeOverlay = evaluateDeliveryGate({
      screen: CLAUDE_LIMIT_MENU_SCREEN,
      engine: 'claude',
      phase: 'pre_send',
    })
    expect(claudeOverlay.action).toBe('dismiss_overlay')
    if (claudeOverlay.action === 'dismiss_overlay') {
      expect(claudeOverlay.overlayKind).toBe('claude_limit_menu')
      expect(claudeOverlay.dismissKey).toBe('esc')
    }
  })

  test('end-to-end FakeHerdrCore: unsigned Codex sign-in & 5-engine startup blocks write 0 bytes and report accurate localized errors', async () => {
    const screens: Record<string, string> = {
      't-codex': CODEX_SIGN_IN_SCREEN,
      't-claude-trust': CLAUDE_FOLDER_TRUST_SCREEN,
      't-claude-signin': CLAUDE_SIGN_IN_SCREEN,
      't-agy-trust': AGY_FOLDER_TRUST_SCREEN,
      't-agy-confirm': AGY_GENERIC_CONFIRM_SCREEN,
      't-pi-trust': CLAUDE_FOLDER_TRUST_SCREEN,
      't-vela-trust': CLAUDE_FOLDER_TRUST_SCREEN,
    }
    const sent: Array<{ terminal: string; text: string }> = []

    const core = new FakeHerdrCore({
      features: ['automatic_input'],
      attachAutomaticInput: true,
      onRpc: (call) => {
        if (call.method === 'terminal.read') {
          const addr = String(call.params.terminal)
          return {
            text: screens[addr] ?? '',
            complete: true,
            how: 'screen',
            why: null,
          }
        }
        if (call.method === 'terminal.send') {
          sent.push({
            terminal: String(call.params.terminal),
            text: String(call.params.text),
          })
          return { turn: 1, started: true, status: 'working' }
        }
        return undefined
      },
    })
    activeCores.push(core)

    const fixtures: Array<[string, string, number]> = [
      ['t-codex', 'codex', 901],
      ['t-claude-trust', 'claude', 902],
      ['t-claude-signin', 'claude', 903],
      ['t-agy-trust', 'agy', 904],
      ['t-agy-confirm', 'agy', 905],
      ['t-pi-trust', 'pi', 906],
      ['t-vela-trust', 'vela', 907],
    ]
    for (const [addr, engine, pid] of fixtures) {
      core.terminals.set(
        addr,
        makeTerminalRecord(addr, {
          turn: 0,
          argv: [engine],
          status: {
            state: 'idle',
            app: engine === 'agy' ? 'antigravity' : engine,
          },
          foreground: { pid, name: engine, argv: [engine], cwd: '/repo' },
        }),
      )
    }
    await core.listen()
    const client = new HerdrClient({ socketPath: core.socketPath })
    activeClients.push(client)
    client.start()
    await waitFor(
      () => client.getSnapshot().terminals.length === fixtures.length,
    )

    const clock = 100_000
    for (const [addr] of fixtures) {
      markTerminalAgentStarted(addr, clock)
    }

    // 1. Unsigned Codex fresh startup (en): names Codex + sign-in, never Antigravity or folder trust, 0 bytes pasted.
    let codexErr: unknown
    try {
      await deliverTerminalPrompt(
        client,
        't-codex',
        'TASTE_CODEX_BLOCKED_1383',
        { now: () => clock + 50, sleep: instantSleep, pollMs: 10 },
      )
    } catch (err) {
      codexErr = err
    }
    expect(codexErr).toBeInstanceOf(HerdrAgentStartupBlockedError)
    const typedCodexErr = codexErr as HerdrAgentStartupBlockedError
    expect(typedCodexErr.code).toBe('agent_blocked')
    expect(typedCodexErr.engine).toBe('codex')
    expect(typedCodexErr.dialogKind).toBe('sign_in')
    expect(typedCodexErr.message).toContain('Codex')
    expect(typedCodexErr.message).toMatch(/sign-in/i)
    expect(typedCodexErr.message).not.toMatch(/antigravity|folder trust/i)

    // 2. Unsigned Codex (zh-Hans) and post-fresh-window pre-send gate both refuse with 0 bytes pasted.
    setMainLocale('zh-Hans')
    let codexZhErr: unknown
    try {
      await deliverTerminalPrompt(client, 't-codex', 'still unsigned', {
        freshStart: false,
        sleep: instantSleep,
      })
    } catch (err) {
      codexZhErr = err
    }
    expect(codexZhErr).toBeInstanceOf(HerdrAgentStartupBlockedError)
    expect((codexZhErr as Error).message).toContain('Codex')
    expect((codexZhErr as Error).message).toContain('登录')
    expect((codexZhErr as Error).message).not.toMatch(/Antigravity|目录信任/)
    setMainLocale('en')

    // 3. Claude folder trust names Claude Code + folder trust (never Antigravity).
    let claudeTrustErr: unknown
    try {
      await deliverTerminalPrompt(client, 't-claude-trust', 'hi', {
        now: () => clock + 50,
        sleep: instantSleep,
        pollMs: 10,
      })
    } catch (err) {
      claudeTrustErr = err
    }
    expect(claudeTrustErr).toBeInstanceOf(HerdrAgentStartupBlockedError)
    expect((claudeTrustErr as HerdrAgentStartupBlockedError).engine).toBe(
      'claude',
    )
    expect((claudeTrustErr as HerdrAgentStartupBlockedError).dialogKind).toBe(
      'folder_trust',
    )
    expect((claudeTrustErr as Error).message).toContain('Claude Code')
    expect((claudeTrustErr as Error).message).toMatch(/folder trust/i)
    expect((claudeTrustErr as Error).message).not.toMatch(/antigravity/i)

    // 4. Claude sign-in names Claude Code + sign-in (never Antigravity or folder trust).
    let claudeSignErr: unknown
    try {
      await deliverTerminalPrompt(client, 't-claude-signin', 'hi', {
        now: () => clock + 50,
        sleep: instantSleep,
        pollMs: 10,
      })
    } catch (err) {
      claudeSignErr = err
    }
    expect(claudeSignErr).toBeInstanceOf(HerdrAgentStartupBlockedError)
    expect((claudeSignErr as HerdrAgentStartupBlockedError).dialogKind).toBe(
      'sign_in',
    )
    expect((claudeSignErr as Error).message).toContain('Claude Code')
    expect((claudeSignErr as Error).message).not.toMatch(
      /antigravity|folder trust/i,
    )

    // 5. Agy folder trust names Antigravity + folder trust; Agy generic approval does NOT claim folder trust.
    await expect(
      deliverTerminalPrompt(client, 't-agy-trust', 'hi', {
        now: () => clock + 50,
        sleep: instantSleep,
        pollMs: 10,
      }),
    ).rejects.toThrow(/Antigravity.*folder trust/i)

    let agyConfirmErr: unknown
    try {
      await deliverTerminalPrompt(client, 't-agy-confirm', 'hi', {
        now: () => clock + 50,
        sleep: instantSleep,
        pollMs: 10,
      })
    } catch (err) {
      agyConfirmErr = err
    }
    expect(agyConfirmErr).toBeInstanceOf(HerdrAgentStartupBlockedError)
    expect((agyConfirmErr as Error).message).toContain('Antigravity')
    expect((agyConfirmErr as Error).message).not.toMatch(/folder trust/i)

    // 6. pi and Vela trust dialogs name pi / Vela (never Antigravity).
    for (const [addr, expectedAgent] of [
      ['t-pi-trust', 'pi'],
      ['t-vela-trust', 'Vela'],
    ] as const) {
      let errCaught: unknown
      try {
        await deliverTerminalPrompt(client, addr, 'hi', {
          now: () => clock + 50,
          sleep: instantSleep,
          pollMs: 10,
        })
      } catch (err) {
        errCaught = err
      }
      expect(errCaught).toBeInstanceOf(HerdrAgentStartupBlockedError)
      expect((errCaught as Error).message).toContain(expectedAgent)
      expect((errCaught as Error).message).not.toMatch(/antigravity/i)
    }

    // Zero prompt bytes sent or written across all 7 blocked terminals.
    expect(sent).toEqual([])
    expect(core.acceptedViewerInput).toEqual([])
  })

  test('ensureTerminalStartupReady & HerdrAgyStatusArbitrator agree on live Agy input box vs real blocking dialogs', async () => {
    const agyTerm = makeTerminalRecord('t-agy-arb', {
      turn: 2,
      argv: ['agy'],
      status: { state: 'blocked', kind: 'permission', app: 'antigravity' },
      status_ms: 500,
      foreground: { pid: 999, name: 'agy', argv: ['agy'], cwd: '/repo' },
    })

    let currentScreen = AGY_READY_SCREEN
    const overrides: Array<Record<string, unknown>> = []
    const arbitrator = new HerdrAgyStatusArbitrator({
      client: {
        getRawTerminals: () => [agyTerm],
        readScreen: async () => ({ text: currentScreen, cols: 80, rows: 24 }),
        setStatusOverrides: (next) => {
          overrides.push({ ...next })
        },
      },
      now: () => 1_000,
    })

    const readyOutcome = await arbitrator.classifyBlockedTerminal(agyTerm)
    expect(readyOutcome).toBe('false-blocked-done')
    expect(overrides.at(-1)).toMatchObject({
      't-agy-arb': { state: 'done', turn: 2, statusMs: 500 },
    })

    currentScreen = AGY_FOLDER_TRUST_SCREEN
    const blockedOutcome = await arbitrator.classifyBlockedTerminal(agyTerm)
    expect(blockedOutcome).toBe('blocked')

    await expect(
      ensureTerminalStartupReady(
        't-pi-ready',
        'pi',
        undefined,
        {
          readScreen: async () => PI_READY_SCREEN,
          sleep: instantSleep,
          now: (() => {
            let t = 0
            return () => (t += 450)
          })(),
        },
        { freshStart: true, piStillMs: 800, pollMs: 100 },
      ),
    ).resolves.toBeUndefined()
    arbitrator.dispose()
  })

  test('never false-positives Codex sign-in on Claude or pi composer drafts and unwraps shell/runtime argv', () => {
    const claudeDraftScreen = [
      '● Ready.',
      '────────────────────────────────────────',
      '❯ Explain how to sign in with ChatGPT',
      '────────────────────────────────────────',
      '  ? for shortcuts',
    ].join('\n')
    const claudeDraftFacts = inspectTerminalScreen({
      screen: claudeDraftScreen,
      engine: 'claude',
    }).facts
    expect(claudeDraftFacts.waitsOnPerson).toBe(false)
    expect(claudeDraftFacts.draft).toBe('Explain how to sign in with ChatGPT')
    expect(
      screenComposerHolds(
        claudeDraftScreen,
        'Explain how to sign in with ChatGPT',
        'claude',
      ),
    ).toBe(true)
    expect(
      classifyTerminalScreen({ screen: claudeDraftScreen, engine: 'claude' })
        .kind,
    ).toBe('ready_for_input')

    const piDraftScreen = [
      ' ▀▀█  v1.12.0',
      'Ready.',
      '────────────────────────────────────────',
      'Explain how to sign in with ChatGPT or provide your own api key',
      '────────────────────────────────────────',
      '~/repo',
    ].join('\n')
    const piDraftFacts = inspectTerminalScreen({
      screen: piDraftScreen,
      engine: 'pi',
    }).facts
    expect(piDraftFacts.waitsOnPerson).toBe(false)
    expect(piDraftFacts.draft).toBe(
      'Explain how to sign in with ChatGPT or provide your own api key',
    )
    expect(
      screenComposerHolds(
        piDraftScreen,
        'Explain how to sign in with ChatGPT or provide your own api key',
        'pi',
      ),
    ).toBe(true)
    expect(
      classifyTerminalScreen({ screen: piDraftScreen, engine: 'pi' }).kind,
    ).toBe('ready_for_input')

    // Unwraps Herdr.app shell-wrapped argv and Node/Bun runtime wrappers even when engine & status.app are empty.
    expect(
      resolveTerminalScreenEngine({
        engine: '',
        status: null,
        foreground: null,
        argv: ['zsh', '-lic', 'exec "$@"', '--', 'codex', '--no-daemon'],
      }),
    ).toBe('codex')
    expect(
      resolveTerminalScreenEngine({
        engine: '',
        status: null,
        foreground: {
          pid: 42,
          name: 'node',
          argv: ['node', '/opt/homebrew/bin/codex'],
          cwd: '/repo',
        },
        argv: ['zsh', '-li'],
      }),
    ).toBe('codex')
    expect(
      resolveTerminalScreenEngine({
        engine: '',
        status: null,
        foreground: {
          pid: 43,
          name: 'bun',
          argv: ['bun', '--smol', '/usr/local/bin/vela'],
          cwd: '/repo',
        },
        argv: ['zsh'],
      }),
    ).toBe('vela')
    expect(
      resolveTerminalScreenEngine({
        engine: '',
        status: null,
        foreground: {
          pid: 44,
          name: 'node',
          argv: ['node', '-e', 'codex'],
          cwd: '/repo',
        },
        argv: ['node', '-e', 'codex'],
      }),
    ).toBe('unknown')
  })

  test('startup gate waits on composerless working/rate_limited frames, catches all snooze rate limits, and guards agy/vela/credential post-startup sends', async () => {
    // 1. Composerless working & rate_limited frames MUST wait during startup until composer renders.
    expect(
      evaluateDeliveryGate({
        screen: '• Working (2s • esc to interrupt)',
        engine: 'codex',
        phase: 'startup',
      }).action,
    ).toBe('wait')
    expect(
      evaluateDeliveryGate({
        screen: "You've hit your 5-hour usage limit · resets 5pm (UTC)",
        engine: 'codex',
        phase: 'startup',
      }).action,
    ).toBe('wait')

    // 2. Unified classifier delegates directly to parseScreenRateLimitPrepared (zero pre-filter drift).
    const creditLimit = inspectTerminalScreen({
      screen: 'Error: quota limit — out of credits',
      engine: 'codex',
      nowMs: 1_700_000_000_000,
    })
    expect(creditLimit.facts.rateLimit).not.toBeNull()
    expect(creditLimit.facts.rateLimit?.billingQuotaWithoutReset).toBe(true)

    // 3. Old scrollback trust text (>12 non-empty rows above) does not relabel a later approval as folder_trust.
    const staleTrustApproval = [
      'Do you trust the files in this folder?',
      ...Array.from({ length: 14 }, (_, idx) => `log line ${idx + 1}`),
      'Allow running git status?',
      '❯ 1. Yes',
      '  2. No',
      'Esc to cancel',
    ].join('\n')
    const approvalState = classifyTerminalScreen({
      screen: staleTrustApproval,
      engine: 'claude',
    })
    expect(approvalState.kind).toBe('modal_blocking')
    if (approvalState.kind === 'modal_blocking') {
      expect(approvalState.dialogKind).toBe('approval')
    }

    // 4. Post-startup (freshStart: false) delivery blocks unsigned agy, vela, keys-only pi, and unreported credential prompts with 0 sends.
    const sent: Array<{ terminal: string; text: string }> = []
    const screens: Record<string, string> = {
      't-agy-post': AGY_FOLDER_TRUST_SCREEN,
      't-vela-post': CLAUDE_FOLDER_TRUST_SCREEN,
      't-pi-keys': CLAUDE_FOLDER_TRUST_SCREEN,
      't-codex-cred': '[sudo] password for user: ',
    }
    const core = new FakeHerdrCore({
      onRpc: (call) => {
        if (call.method === 'terminal.read') {
          return {
            text: screens[String(call.params.terminal)] ?? '',
            complete: true,
            how: 'screen',
            why: null,
          }
        }
        if (call.method === 'terminal.send') {
          sent.push({
            terminal: String(call.params.terminal),
            text: String(call.params.text),
          })
          return { turn: 2, started: true, status: 'working' }
        }
        return undefined
      },
    })
    activeCores.push(core)
    for (const [addr, engine, pid] of [
      ['t-agy-post', 'agy', 951],
      ['t-vela-post', 'vela', 952],
      ['t-pi-keys', 'pi', 953],
      ['t-codex-cred', 'codex', 954],
    ] as const) {
      core.terminals.set(
        addr,
        makeTerminalRecord(addr, {
          turn: 1,
          argv: [engine],
          status: {
            state: 'idle',
            app: engine === 'agy' ? 'antigravity' : engine,
          },
          foreground: { pid, name: engine, argv: [engine], cwd: '/repo' },
        }),
      )
    }
    await core.listen()
    const client = new HerdrClient({ socketPath: core.socketPath })
    activeClients.push(client)
    client.start()
    await waitFor(() => client.getSnapshot().terminals.length === 4)

    for (const [addr, expectedKind, expectedAgent] of [
      ['t-agy-post', 'folder_trust', 'Antigravity'],
      ['t-vela-post', 'folder_trust', 'Vela'],
      ['t-pi-keys', 'folder_trust', 'pi'],
      ['t-codex-cred', 'credential', 'Codex'],
    ] as const) {
      let caught: unknown
      try {
        await deliverTerminalPrompt(client, addr, 'do not paste', {
          freshStart: false,
          sleep: instantSleep,
        })
      } catch (err) {
        caught = err
      }
      expect(caught).toBeInstanceOf(HerdrAgentStartupBlockedError)
      const typed = caught as HerdrAgentStartupBlockedError
      expect(typed.dialogKind).toBe(expectedKind)
      expect(typed.message).toContain(expectedAgent)
    }
    expect(sent).toEqual([])
  })
})

describe('PreparedScreen AST & unified pollScreenUntil / retryScreenAction primitives', () => {
  test('prepareScreen memoizes frames, auto-upgrades ownRows via WeakMap, blanks <hc> notes, and scans bare choice blocks', () => {
    const raw = [
      '\x1b[32mHeader\x1b[0m\x18kept',
      '<hc id="1">',
      '  Select login method:',
      '</hc>',
      '  ✓ Alpha',
      '  ❯ Beta',
      '      continuation',
      '  Enter to confirm · Esc to cancel',
      '',
    ].join('\n')
    const p1 = prepareScreen(raw)
    expect(prepareScreen(raw)).toBe(p1)
    expect(preparedForOwnRows(p1.ownRows)).toBe(p1)
    expect(p1.cleanRows[2]).toContain('Select login method:')
    expect(p1.ownRows[1]).toBe('')
    expect(p1.ownRows[2]).toBe('')
    expect(p1.ownRows[3]).toBe('')
    expect(p1.cleanText).toContain('\x18')
    expect(p1.styledText).not.toContain('\x18')
    expect(p1.styledText).toContain('Headerkept')
    expect(p1.hintRowIndex).toBe(7)

    let computed = 0
    const v1 = getOrComputePrepared(p1, 'test:k', () => ++computed)
    const v2 = getOrComputePrepared(p1, 'test:k', () => ++computed)
    expect([v1, v2, computed]).toEqual([1, 1, 1])

    const block = scanBareChoiceBlock(p1.ownRows, p1.framedOwnRows, 7, {
      markRe: /^✓\s+/,
      allowIndentedCont: true,
    })
    expect(block?.cur).toBe(5)
    expect(block?.rows).toEqual([
      { i: 4, label: 'Alpha', marked: true },
      { i: 5, label: 'Beta continuation', marked: false },
    ])

    clearPreparedScreenCache()
    expect(prepareScreen(raw)).not.toBe(p1)
  })

  test('pollScreenUntil, pollUntil, and retryScreenAction handle stillness, errors, cancellation, null stop, and bounded retries', async () => {
    let clock = 0
    const frames = ['boot', 'ready', 'ready', 'ready']
    let idx = 0
    const stillOut = await pollScreenUntil<string>({
      read: async () => frames[Math.min(idx++, frames.length - 1)]!,
      timeoutMs: 2_000,
      intervalMs: 100,
      clockMode: 'clock',
      now: () => clock,
      sleep: async (ms) => {
        clock += ms
      },
      check: ({ screen, prepared, stillMs }) =>
        prepared.cleanText === 'ready' && stillMs >= 200
          ? { done: true, value: `${screen}@${stillMs}` }
          : { done: false },
      fallback: ({ reason }) => `fallback:${reason}`,
    })
    expect(stillOut).toBe('ready@200')

    let errReads = 0
    const recovered = await pollScreenUntil<string>({
      read: async () => {
        if (++errReads === 1) throw new Error('transient')
        return errReads === 2 ? 'ok' : null
      },
      timeoutMs: 500,
      intervalMs: 50,
      clockMode: 'steps',
      ignoreReadErrors: true,
      sleep: instantSleep,
      check: ({ screen }) =>
        screen === 'ok' ? { done: true, value: 'hit' } : { done: false },
      fallback: ({ reason }) => `fb:${reason}`,
    })
    expect(recovered).toBe('hit')

    const nullStop = await pollScreenUntil<string>({
      read: async () => null,
      timeoutMs: 500,
      intervalMs: 50,
      sleep: instantSleep,
      check: () => ({ done: false }),
      fallback: ({ reason }) => reason,
    })
    expect(nullStop).toBe('null')

    let cancelled = false
    const cancelRes = await pollUntil<string>({
      timeoutMs: 500,
      intervalMs: 50,
      delayFirst: true,
      sleep: async () => {
        cancelled = true
      },
      isCancelled: () => cancelled,
      step: () => ({ done: false }),
      fallback: (reason) => reason,
    })
    expect(cancelRes).toBe('cancelled')

    const retryScreens = ['dirty', 'dirty', 'clean']
    let rIdx = 0
    let acts = 0
    const retryRes = await retryScreenAction({
      initialScreen: retryScreens[rIdx++],
      hasInitialScreen: true,
      read: async () =>
        retryScreens[Math.min(rIdx++, retryScreens.length - 1)]!,
      needsAction: (_s, p) => p.cleanText === 'dirty',
      act: async () => {
        acts++
      },
      maxAttempts: 4,
      settleMs: 10,
      sleep: instantSleep,
    })
    expect(retryRes).toEqual({ screen: 'clean', acted: true, attempts: 2 })
    expect(acts).toBe(2)
  })
})
