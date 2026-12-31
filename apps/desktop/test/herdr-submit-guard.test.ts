import { afterEach, describe, expect, test } from 'bun:test'
import { HerdrClient } from '../src/main/herdr/client.ts'
import {
  HerdrCodexOpenElsewhereError,
  isCodexHeldElsewhere,
} from '../src/main/herdr/codex-takeover.ts'
import { deliverTerminalPrompt } from '../src/main/herdr/commands.ts'
import { FRAME_AUTOMATIC_INPUT } from '../src/main/herdr/framing.ts'
import {
  dispatchHerdrRequest,
  HerdrAttachRegistry,
  type HerdrIpcSender,
} from '../src/main/herdr/ipc-dispatch.ts'
import { SeenTracker } from '../src/main/herdr/labels.ts'
import {
  closeClaudeLimitMenu,
  isClaudeLimitMenuOpen,
} from '../src/main/herdr/limit-menu.ts'
import {
  type HerdrQueueClient,
  HerdrQueueService,
} from '../src/main/herdr/queue-service.ts'
import {
  inspectTerminalScreen,
  screenComposerHolds,
} from '../src/main/herdr/screen-state/index.ts'
import {
  BRACKETED_PASTE_END,
  BRACKETED_PASTE_START,
  clearDraftBytes,
  deliverHardenedPrompt,
  ensureSubmitted,
  HerdrPromptNotSubmittedError,
  hasSlashArg,
  isSingleLineSlashCommand,
  isSlashCommand,
  NOT_SUBMITTED_MESSAGE,
  resolvePromptDeliveryMode,
} from '../src/main/herdr/submit-guard.ts'
import type {
  HerdrAttachHandle,
  HerdrSnapshot,
  HerdrTerminal,
} from '../src/shared/herdr.ts'
import {
  FakeHerdrCore,
  makeTerminalRecord,
  waitFor,
} from './herdr-fake-core.ts'

const activeCores: FakeHerdrCore[] = []
const activeClients: HerdrClient[] = []
const activeQueues: HerdrQueueService[] = []

afterEach(async () => {
  while (activeQueues.length > 0) activeQueues.pop()?.dispose()
  while (activeClients.length > 0) activeClients.pop()?.stop()
  while (activeCores.length > 0) await activeCores.pop()?.close()
})

const DECODER = new TextDecoder()
const instantSleep = async () => {}

function claudeScreen(body: string, footer = '? for shortcuts'): string {
  return [
    '● Done.',
    '────────────────────────────────────────',
    `❯\u00a0${body}`,
    '────────────────────────────────────────',
    `  ${footer}`,
  ].join('\n')
}

function codexScreen(
  body: string,
  footer = '  gpt-5.4 high · 100% left',
): string {
  return ['• Ready.', '', `› ${body}`, '', footer].join('\n')
}

function piScreen(body: string, extraFooter: string[] = []): string {
  return [
    'Assistant finished.',
    '────────────────────────────────────────',
    body,
    '────────────────────────────────────────',
    ...extraFooter,
    '~/repo (main)',
    '0.0%/200k   (anthropic) claude-sonnet-4-5 • medium',
  ].join('\n')
}

function grokScreen(body: string): string {
  return [
    '╭──────────────────────────────────────╮',
    `│ ❯ ${body} │`,
    '╰──────────────────────────────────────╯',
    '  ? for shortcuts',
  ].join('\n')
}

describe('submit-guard: composer extractors, placeholders, and modal guards', () => {
  test('extracts composer boxes across Claude, Codex, pi, and Grok including wrapped lines', () => {
    expect(
      inspectTerminalScreen({
        screen: claudeScreen('fix the build\n  and tests'),
        engine: 'claude',
      }).facts.composer?.text ?? null,
    ).toBe('fix the build\nand tests')
    expect(
      inspectTerminalScreen({
        screen: codexScreen('check auth\n  regression'),
        engine: 'codex',
      }).facts.composer?.text ?? null,
    ).toBe('check auth\nregression')
    expect(
      inspectTerminalScreen({
        screen: piScreen('explain parser\nline 2'),
        engine: 'pi',
      }).facts.composer?.text ?? null,
    ).toBe('explain parser\nline 2')
    expect(
      inspectTerminalScreen({
        screen: grokScreen('run benchmarks'),
        engine: 'grok',
      }).facts.composer?.text ?? null,
    ).toBe('run benchmarks')

    // Codex `›` in scrollback followed by an assistant `•` response is NOT the active composer.
    const codexHistoryOnly = ['› old prompt', '', '• Working on it...'].join(
      '\n',
    )
    expect(
      inspectTerminalScreen({ screen: codexHistoryOnly, engine: 'codex' }).facts
        .composer,
    ).toBeNull()
  })

  test('ignores dimmed ANSI and plain-text placeholders for both draft and screenComposerHolds', () => {
    const claudePlaceholder = claudeScreen('Try "refactor auth.ts"')
    expect(
      inspectTerminalScreen({ screen: claudePlaceholder, engine: 'claude' })
        .facts.draft,
    ).toBe('')
    expect(
      screenComposerHolds(
        claudePlaceholder,
        'Try "refactor auth.ts"',
        'claude',
      ),
    ).toBe(false)

    const claudeQueuedHint = claudeScreen('Press up to edit queued messages')
    expect(
      inspectTerminalScreen({ screen: claudeQueuedHint, engine: 'claude' })
        .facts.draft,
    ).toBe('')

    const codexPlaceholder = codexScreen('Write tests for @filename')
    expect(
      inspectTerminalScreen({ screen: codexPlaceholder, engine: 'codex' }).facts
        .draft,
    ).toBe('')
    expect(
      screenComposerHolds(
        codexPlaceholder,
        'Write tests for @filename',
        'codex',
      ),
    ).toBe(false)

    const piEmptyGlyph = piScreen('❯')
    expect(
      inspectTerminalScreen({ screen: piEmptyGlyph, engine: 'pi' }).facts.draft,
    ).toBe('')

    // ANSI SGR faint / muted-gray placeholder text is treated as dimmed placeholder.
    const ansiDimClaude = [
      '────────────────────────────────────────',
      '❯ \x1b[2mhello dimmed hint\x1b[0m',
      '────────────────────────────────────────',
    ].join('\n')
    expect(
      inspectTerminalScreen({ screen: ansiDimClaude, engine: 'claude' }).facts
        .draft,
    ).toBe('')
    expect(
      screenComposerHolds(ansiDimClaude, 'hello dimmed hint', 'claude'),
    ).toBe(false)

    // Non-dimmed real user draft is detected.
    expect(
      inspectTerminalScreen({
        screen: claudeScreen('partial typing'),
        engine: 'claude',
      }).facts.draft,
    ).toBe('partial typing')
    expect(
      inspectTerminalScreen({
        screen: codexScreen('wip prompt'),
        engine: 'codex',
      }).facts.draft,
    ).toBe('wip prompt')
    expect(
      inspectTerminalScreen({
        screen: piScreen('/mo', ['  /model   Switch model']),
        engine: 'pi',
      }).facts.draft,
    ).toBe('/mo')
    expect(
      inspectTerminalScreen({
        screen: claudeScreen('ignored'),
        engine: 'agy',
      }).facts.draft,
    ).toBe('')
  })

  test('detects approval dialogs, pickers, confirm prompts, and Agy subagent bars without false positives', () => {
    const numberedApproval = [
      'Do you want to proceed?',
      '❯ 1. Yes',
      '  2. No',
      'Esc to cancel',
    ].join('\n')
    const approvalFacts = inspectTerminalScreen({
      screen: numberedApproval,
      engine: 'claude',
    }).facts
    expect(approvalFacts.waitsOnPerson).toBe(true)
    expect(approvalFacts.blockedOrModal).toBe(true)
    expect(approvalFacts.draft).toBe('')

    const piSelector = [
      'Select model',
      '→ anthropic/claude-sonnet-4-5',
      '  openai/gpt-5',
      'Enter to select · Ctrl+S to set as default · Escape/Ctrl+C to cancel',
      '────────────────────────────────────────',
      '~/repo',
    ].join('\n')
    const piSelectorFacts = inspectTerminalScreen({
      screen: piSelector,
      engine: 'pi',
    }).facts
    expect(piSelectorFacts.pickerOpen).toBe(true)
    expect(piSelectorFacts.composer).toBeNull()
    expect(piSelectorFacts.draft).toBe('')

    const agyBar = [
      ' ┃ self needs approval for Bash',
      ' ┃ ──────────────────────────────────',
      ' ┃ ● Bash(touch s5.txt)',
      ' ┃ ctrl+k approve · alt+j manage',
      '────────────────────────────────────────',
      '>',
    ].join('\n')
    expect(inspectTerminalScreen({ screen: agyBar }).facts.waitsOnPerson).toBe(
      true,
    )

    const confirmScreen = 'Overwrite file? [Y/n]'
    expect(
      inspectTerminalScreen({ screen: confirmScreen }).facts.waitsOnPerson,
    ).toBe(true)

    // Numbered prose list above an active composer is NOT blocked.
    const proseAboveBox = [
      'Steps:',
      '1. Yes it built',
      '2. No warnings',
      '────────────────────────────────────────',
      '❯ next task',
      '────────────────────────────────────────',
    ].join('\n')
    const proseFacts = inspectTerminalScreen({
      screen: proseAboveBox,
      engine: 'claude',
    }).facts
    expect(proseFacts.waitsOnPerson).toBe(false)
    expect(proseFacts.draft).toBe('next task')
  })

  test('clearDraftBytes formats single-line, multi-line, capped 12-line, and pi slash escape sequences without Ctrl+C', () => {
    expect(clearDraftBytes('hello', false)).toBe('\x15\x0b')
    expect(clearDraftBytes('/mo', true)).toBe('\x1b\x15\x0b')
    expect(clearDraftBytes('a\nb\nc', false)).toBe(
      '\x15\x0b\x7f\x0b\x15\x0b\x7f\x0b\x15\x0b',
    )
    const twentyLines = Array.from({ length: 20 }, (_, i) => `l${i}`).join('\n')
    expect(clearDraftBytes(twentyLines, false)).toBe(
      `${'\x15\x0b\x7f\x0b'.repeat(11)}\x15\x0b`,
    )
    expect(clearDraftBytes('anything', true)).not.toContain('\x03')
  })

  test('screenComposerHolds detects stuck text, wrapped CJK, scrolled tail, and [Image #N] / [Pasted Content] placeholders', () => {
    expect(
      screenComposerHolds(
        claudeScreen('fix the authentication bug'),
        'fix the authentication bug',
        'claude',
      ),
    ).toBe(true)
    expect(
      screenComposerHolds(
        claudeScreen('请帮我\n排查这个问题'),
        '请帮我排查这个问题',
        'claude',
      ),
    ).toBe(true)
    expect(
      screenComposerHolds(
        claudeScreen('[Image #1]'),
        '/tmp/uploads/shot.png',
        'claude',
      ),
    ).toBe(true)
    expect(
      screenComposerHolds(
        claudeScreen('[Pasted text #1 +42 lines]'),
        'long prompt text',
        'claude',
      ),
    ).toBe(true)
    expect(
      screenComposerHolds(
        codexScreen('[Pasted Content 1288 chars]'),
        'very long prompt text',
        'codex',
      ),
    ).toBe(true)
    expect(
      screenComposerHolds(
        codexScreen('[Pasted Content]'),
        'long prompt',
        'codex',
      ),
    ).toBe(true)

    const longPrompt = 'abcdefghijklmnopqrstuvwxyz0123456789-final-tail-segment'
    expect(
      screenComposerHolds(
        claudeScreen('final-tail-segment'),
        longPrompt,
        'claude',
      ),
    ).toBe(true)
    expect(
      screenComposerHolds(
        claudeScreen('unrelated other text'),
        'fix bug',
        'claude',
      ),
    ).toBe(false)
  })

  test('slash command classification splits claude raw vs pi pasted and keeps paths and multiline prompts safe', () => {
    expect(isSlashCommand('/compact')).toBe(true)
    expect(isSlashCommand('  /model claude-sonnet-4-6')).toBe(true)
    expect(isSlashCommand('/skill:ship-it now')).toBe(true)
    expect(isSlashCommand('/tmp/uploads/image.png')).toBe(false)
    expect(isSlashCommand('/Users/me/project')).toBe(false)

    expect(isSingleLineSlashCommand('/compact')).toBe(true)
    expect(isSingleLineSlashCommand('/compact\nsecond line')).toBe(false)
    expect(hasSlashArg('/model sonnet')).toBe(true)
    expect(hasSlashArg('/model   ')).toBe(false)

    expect(resolvePromptDeliveryMode('claude', '/compact')).toBe(
      'claude-raw-slash',
    )
    expect(resolvePromptDeliveryMode('pi', '/model sonnet')).toBe(
      'pi-pasted-slash',
    )
    expect(resolvePromptDeliveryMode('omp', '/thinking high')).toBe(
      'pi-pasted-slash',
    )
    expect(resolvePromptDeliveryMode('codex', '/compact')).toBe('standard')
    expect(resolvePromptDeliveryMode('claude', '/compact\nkeep tests')).toBe(
      'standard',
    )
    expect(resolvePromptDeliveryMode('pi', '/tmp/a.png')).toBe('standard')
  })
})

describe('submit-guard: ensureSubmitted retry & failure semantics', () => {
  test('returns immediately when composer clears during settle window', async () => {
    let reads = 0
    let enters = 0
    const res = await ensureSubmitted(
      {
        readScreen: async () =>
          ++reads <= 2 ? claudeScreen('ship it') : claudeScreen(''),
        pressEnter: async () => {
          enters++
        },
        sleep: instantSleep,
      },
      'ship it',
      { engine: 'claude', settleMs: 600, pollMs: 150, watchMs: 450 },
    )
    expect(res).toEqual({ retried: false, attempts: 0 })
    expect(enters).toBe(0)
  })

  test('re-presses Enter up to 3 times and succeeds when composer clears on retry', async () => {
    let enters = 0
    const res = await ensureSubmitted(
      {
        readScreen: async () =>
          enters >= 2 ? claudeScreen('') : claudeScreen('ship it'),
        pressEnter: async () => {
          enters++
        },
        sleep: instantSleep,
      },
      'ship it',
      { engine: 'claude', settleMs: 300, pollMs: 150, watchMs: 300, tries: 3 },
    )
    expect(res).toEqual({ retried: true, attempts: 2 })
    expect(enters).toBe(2)
  })

  test('throws actionable HerdrPromptNotSubmittedError when prompt stays stuck after 3 retries', async () => {
    let enters = 0
    let caught: unknown
    try {
      await ensureSubmitted(
        {
          readScreen: async () => claudeScreen('[Image #1]'),
          pressEnter: async () => {
            enters++
          },
          sleep: instantSleep,
        },
        '/tmp/shot.png',
        { engine: 'claude', settleMs: 0, pollMs: 150, watchMs: 300, tries: 3 },
      )
    } catch (error) {
      caught = error
    }
    expect(enters).toBe(3)
    expect(caught).toBeInstanceOf(HerdrPromptNotSubmittedError)
    expect((caught as HerdrPromptNotSubmittedError).code).toBe('not_submitted')
    expect((caught as Error).message).toBe(NOT_SUBMITTED_MESSAGE)
  })

  test('never presses Enter for slash commands or when terminal becomes blocked', async () => {
    let enters = 0
    expect(
      await ensureSubmitted(
        {
          readScreen: async () => claudeScreen('/model'),
          pressEnter: async () => {
            enters++
          },
          sleep: instantSleep,
        },
        '/model',
        { engine: 'claude', settleMs: 0 },
      ),
    ).toEqual({ retried: false, attempts: 0 })
    expect(enters).toBe(0)

    let blocked = false
    const res = await ensureSubmitted(
      {
        readScreen: async () => {
          blocked = true
          return claudeScreen('hello')
        },
        isBlocked: () => blocked,
        pressEnter: async () => {
          enters++
        },
        sleep: instantSleep,
      },
      'hello',
      { engine: 'claude', settleMs: 0 },
    )
    expect(res).toEqual({ retried: false, attempts: 0 })
    expect(enters).toBe(0)
  })
})

describe('submit-guard: end-to-end FakeHerdrCore delivery wiring', () => {
  test('clears stale CLI draft, splits claude raw vs pi pasted slash commands, and retries lost Enter via AUTOMATIC_INPUT', async () => {
    let claudeCurrentScreen = claudeScreen('stale draft')
    let piCurrentScreen = piScreen('/mo', ['  /model  Switch model'])
    let claudeEnterRetries = 0
    let piExtraEnters = 0

    const core = new FakeHerdrCore({
      features: ['automatic_input', 'resize_notifications'],
      attachAutomaticInput: true,
      onRpc: (call) => {
        if (call.method === 'terminal.read') {
          const addr = String(call.params.terminal)
          if (addr === 't-claude') {
            return {
              text: claudeCurrentScreen,
              complete: true,
              how: 'screen',
              why: null,
            }
          }
          if (addr === 't-pi') {
            return {
              text: piCurrentScreen,
              complete: true,
              how: 'screen',
              why: null,
            }
          }
        }
        if (call.method === 'terminal.send') {
          const addr = String(call.params.terminal)
          const text = String(call.params.text)
          if (addr === 't-claude') {
            // Simulate lost Enter: prompt remains stuck in composer after send returns started: false.
            claudeCurrentScreen = claudeScreen(text)
            return { turn: 1, started: false, status: 'idle' }
          }
        }
        return undefined
      },
    })
    activeCores.push(core)

    core.terminals.set(
      't-claude',
      makeTerminalRecord('t-claude', {
        argv: ['claude'],
        status: { state: 'idle', app: 'claude-code' },
        foreground: {
          pid: 200,
          name: 'claude',
          argv: ['claude'],
          cwd: '/repo',
        },
      }),
    )
    core.terminals.set(
      't-pi',
      makeTerminalRecord('t-pi', {
        argv: ['pi'],
        status: { state: 'idle', app: 'pi' },
        foreground: { pid: 300, name: 'pi', argv: ['pi'], cwd: '/repo' },
      }),
    )
    await core.listen()

    const client = new HerdrClient({ socketPath: core.socketPath })
    activeClients.push(client)
    client.start()
    await waitFor(() => client.getSnapshot().connection === 'connected')

    // Intercept viewer input to simulate CLI reacting to clear bytes and retry Enter.
    const origPush = core.acceptedViewerInput.push.bind(
      core.acceptedViewerInput,
    )
    core.acceptedViewerInput.push = (...items) => {
      for (const item of items) {
        const text = DECODER.decode(item.payload)
        if (item.terminal === 't-claude') {
          if (text === '\x15\x0b') claudeCurrentScreen = claudeScreen('')
          if (text === '\r') {
            claudeEnterRetries++
            if (claudeEnterRetries >= 2) claudeCurrentScreen = claudeScreen('')
          }
        }
        if (item.terminal === 't-pi') {
          if (text === '\x15\x0b') piCurrentScreen = piScreen('')
          if (
            text.includes(
              `${BRACKETED_PASTE_START}/model sonnet${BRACKETED_PASTE_END}`,
            )
          ) {
            // Simulate pi holding `/model sonnet` until one follow-up Enter.
            piCurrentScreen = piScreen('/model sonnet')
          } else if (
            text === '\r' &&
            piCurrentScreen.includes('/model sonnet')
          ) {
            piExtraEnters++
            if (piExtraEnters >= 2) piCurrentScreen = piScreen('')
          }
        }
      }
      return origPush(...items)
    }

    // 1. Normal prompt on Claude: clears stale draft -> terminal.send -> lost Enter -> retries twice -> started: true.
    const promptRes = await deliverTerminalPrompt(
      client,
      't-claude',
      'Fix login flow',
      {
        sleep: instantSleep,
        clearDraftSettleMs: 0,
        pollMs: 5,
        watchMs: 10,
      },
    )
    expect(promptRes.started).toBe(true)
    const claudeInputs = core.acceptedViewerInput
      .filter((i) => i.terminal === 't-claude')
      .map((i) => ({ kind: i.kind, text: DECODER.decode(i.payload) }))
    expect(claudeInputs).toEqual([
      { kind: FRAME_AUTOMATIC_INPUT, text: '\x15\x0b' },
      { kind: FRAME_AUTOMATIC_INPUT, text: '\r' },
      { kind: FRAME_AUTOMATIC_INPUT, text: '\r' },
    ])
    expect(
      core.calls.filter(
        (c) => c.method === 'terminal.send' && c.params.terminal === 't-claude',
      ),
    ).toHaveLength(1)

    // 2. Single-line slash command on Claude: raw-typed (NO bracketed paste, NO terminal.send).
    const claudeSendCountBefore = core.calls.filter(
      (c) => c.method === 'terminal.send',
    ).length
    const prevInputCount = core.acceptedViewerInput.length
    await deliverTerminalPrompt(client, 't-claude', '/compact', {
      sleep: instantSleep,
      slashGapMs: 0,
    })
    expect(core.calls.filter((c) => c.method === 'terminal.send').length).toBe(
      claudeSendCountBefore,
    )
    const claudeSlashBytes = core.acceptedViewerInput
      .slice(prevInputCount)
      .map((i) => DECODER.decode(i.payload))
    expect(claudeSlashBytes).toEqual(['/compact', '\r'])
    expect(claudeSlashBytes.join('')).not.toContain(BRACKETED_PASTE_START)

    // 3. Single-line slash command with arg on pi: clears `/mo` with leading `\x1b`,
    //    sends bracketed-pasted `/model sonnet` + `\r`, and retries `\r` once when pi still holds it.
    const piPrevInputCount = core.acceptedViewerInput.length
    await deliverTerminalPrompt(client, 't-pi', '/model sonnet', {
      sleep: instantSleep,
      clearDraftSettleMs: 0,
      slashGapMs: 0,
      piSlashRetrySettleMs: 0,
    })
    const piSlashBytes = core.acceptedViewerInput
      .slice(piPrevInputCount)
      .map((i) => DECODER.decode(i.payload))
    expect(piSlashBytes).toEqual([
      '\x1b',
      '\x15\x0b',
      `${BRACKETED_PASTE_START}/model sonnet${BRACKETED_PASTE_END}`,
      '\r',
      '\r',
    ])

    // 4. Multiline prompt starting with slash stays on standard `terminal.send` (never raw-typed).
    const multiCountBefore = core.calls.filter(
      (c) => c.method === 'terminal.send',
    ).length
    claudeCurrentScreen = claudeScreen('')
    core.onRpc = (call) => {
      if (call.method === 'terminal.read') {
        return {
          text: claudeScreen(''),
          complete: true,
          how: 'screen',
          why: null,
        }
      }
      return undefined
    }
    await dispatchHerdrRequest(
      client,
      new SeenTracker<HerdrTerminal>((t, l) => client.label(t, l)),
      new HerdrAttachRegistry(),
      {
        id: 1,
        isDestroyed: () => false,
        sendEvent: () => {},
      } as HerdrIpcSender,
      { method: 'send', terminal: 't-claude', text: '/compact\nand summarize' },
    )
    expect(core.calls.filter((c) => c.method === 'terminal.send').length).toBe(
      multiCountBefore + 1,
    )

    // 5. Write-attach calls preserve live cols/rows alongside resumed: true (never 0x0).
    const attachCalls = core.calls.filter((c) => c.method === 'terminal.attach')
    expect(attachCalls.length).toBeGreaterThan(0)
    for (const call of attachCalls) {
      expect(call.params.cols).toBeGreaterThanOrEqual(1)
      expect(call.params.rows).toBeGreaterThanOrEqual(1)
      expect(call.params.resumed).toBe(true)
    }

    // 6. Single-line slash commands fail loudly without typing into an open picker
    //    even when waitsOnPerson is false (both with default clearDraft and clearDraft: false).
    const piModelPicker = [
      '╭────────────────────────────────────────╮',
      '│ Filter models:                         │',
      '│  anthropic/claude-sonnet-4-5           │',
      '│  openai/gpt-5                          │',
      '│ ↑/↓ models · ⎋ close                   │',
      '╰────────────────────────────────────────╯',
    ].join('\n')
    const claudeModelPicker = [
      'Select model',
      '  1. Default (recommended)',
      '  2. Opus',
      '↑/↓ to navigate · Esc to close',
    ].join('\n')
    const claudePickerFacts = inspectTerminalScreen({
      screen: claudeModelPicker,
    }).facts
    expect(claudePickerFacts.waitsOnPerson).toBe(false)
    expect(claudePickerFacts.pickerOpen).toBe(true)
    const piPickerFacts = inspectTerminalScreen({ screen: piModelPicker }).facts
    expect(piPickerFacts.waitsOnPerson).toBe(false)
    expect(piPickerFacts.pickerOpen).toBe(true)
    core.onRpc = (call) => {
      if (call.method === 'terminal.read') {
        const addr = String(call.params.terminal)
        return {
          text: addr === 't-pi' ? piModelPicker : claudeModelPicker,
          complete: true,
          how: 'screen',
          why: null,
        }
      }
      return undefined
    }
    const inputsBeforePicker = core.acceptedViewerInput.length
    await expect(
      deliverTerminalPrompt(client, 't-claude', '/compact', {
        sleep: instantSleep,
        slashGapMs: 0,
      }),
    ).rejects.toThrow(/open dialog or picker/i)
    await expect(
      deliverTerminalPrompt(client, 't-pi', '/thinking high', {
        clearDraft: false,
        sleep: instantSleep,
        slashGapMs: 0,
      }),
    ).rejects.toThrow(/open dialog or picker/i)
    expect(core.acceptedViewerInput.length).toBe(inputsBeforePicker)
  })

  test('HerdrQueueService restores queued item with actionable error when EnsureSubmitted fails', async () => {
    const stuckPrompt = 'please check the database migration'
    const terminal: HerdrTerminal = {
      address: 't-claude',
      machine: null,
      engine: 'claude',
      name: null,
      title: 'Claude',
      labels: {},
      argv: ['claude'],
      cwd: '/repo',
      state: 'live',
      created_ms: 1,
      finished_ms: null,
      pid: 100,
      parent: null,
      cols: 120,
      rows: 36,
      keep: false,
      reason: null,
      exit_code: null,
      signal: null,
      turn: 1,
      reported: true,
      status: { state: 'idle', app: 'claude-code' },
      status_ms: 1000,
      records: {},
      foreground: { pid: 200, name: 'claude', argv: ['claude'], cwd: '/repo' },
      first_message: null,
      template: null,
      identity: 'id-t-claude',
    }
    let screen = claudeScreen('')
    let enterPresses = 0

    const snapshot: HerdrSnapshot = {
      connection: 'connected',
      socketPath: '/tmp/fake.sock',
      version: '0.1.23',
      coreName: 'local',
      features: ['automatic_input'],
      terminals: [terminal],
      machines: [],
      docs: {},
      templates: [],
      herdrAppAvailable: false,
      sessionTitles: {},
    }

    const fakeClient: HerdrQueueClient = {
      getSnapshot: () => snapshot,
      get: async () => terminal,
      put: async (_t, name) => ({ path: `/tmp/${name}`, bytes: 1 }),
      readScreen: async () => ({
        text: screen,
        complete: true,
        how: 'screen',
        why: null,
      }),
      send: async (_t, text) => {
        screen = claudeScreen(text)
        return { turn: 1, started: false, status: 'idle' }
      },
      keys: async () => ({ turn: 1, status: 'idle' }),
      attach: async () => {
        const handle: HerdrAttachHandle = {
          terminal,
          automaticInput: true,
          resizeNotifications: false,
          write(data) {
            if (data === '\r') enterPresses++
          },
          resize() {},
          focus() {},
          ack() {},
          close: async () => {},
        }
        return handle
      },
      setQueues: () => {},
    }

    // Use a short-deadline test via deliverTerminalPrompt directly first to keep tests fast,
    // plus verify HerdrQueueService restores failed item on HerdrPromptNotSubmittedError.
    await expect(
      deliverTerminalPrompt(fakeClient, 't-claude', stuckPrompt, {
        sleep: instantSleep,
        pollMs: 5,
        watchMs: 10,
        tries: 3,
      }),
    ).rejects.toThrow(NOT_SUBMITTED_MESSAGE)
    expect(enterPresses).toBe(3)

    // Verify queue-service catches and restores item when send path rejects with HerdrPromptNotSubmittedError.
    const failingQueueClient: HerdrQueueClient = {
      ...fakeClient,
      send: async () => {
        throw new HerdrPromptNotSubmittedError()
      },
    }
    const queue = new HerdrQueueService({ client: failingQueueClient })
    activeQueues.push(queue)
    const queued = queue.enqueueMessage({
      terminal: 't-claude',
      text: stuckPrompt,
    })
    await expect(
      queue.sendQueuedNow({ terminal: 't-claude', id: queued.id }),
    ).rejects.toThrow(NOT_SUBMITTED_MESSAGE)
    const state = queue.getQueuesSnapshot()['t-claude']
    expect(state?.items.map((i) => i.text)).toEqual([stuckPrompt])
    expect(state?.paused).toBe(true)
    expect(state?.pausedReason).toBe('error')
    expect(state?.lastError).toBe(NOT_SUBMITTED_MESSAGE)
  })

  test('closeClaudeLimitMenu detects and auto-dismisses Claude usage-limit menus with Esc before continuing', async () => {
    const limitScreen = [
      'You hit your 5-hour usage limit.',
      'What do you want to do?',
      '❯ 1. Stop and wait for limit to reset',
      '  2. Switch to extra usage',
      '  3. Upgrade your plan',
      'Enter to confirm · Esc to cancel',
    ].join('\n')

    expect(isClaudeLimitMenuOpen(limitScreen)).toBe(true)
    expect(isClaudeLimitMenuOpen(claudeScreen(''))).toBe(false)

    // 1. Unit check: presses Esc until menu closes (capped at 3 attempts)
    let escCount = 0
    const closed = await closeClaudeLimitMenu(
      {
        readScreen: async () =>
          escCount >= 2 ? claudeScreen('') : limitScreen,
        sendEsc: async () => {
          escCount++
        },
        sleep: instantSleep,
      },
      limitScreen,
    )
    expect(closed).toEqual({
      screen: claudeScreen(''),
      closed: true,
      attempts: 2,
    })
    expect(escCount).toBe(2)

    // Non-limit screens are never touched
    let otherEsc = 0
    expect(
      await closeClaudeLimitMenu(
        {
          readScreen: async () => claudeScreen(''),
          sendEsc: async () => {
            otherEsc++
          },
          sleep: instantSleep,
        },
        claudeScreen(''),
      ),
    ).toEqual({
      screen: claudeScreen(''),
      closed: false,
      attempts: 0,
    })
    expect(otherEsc).toBe(0)

    // 2. End-to-end deliverTerminalPrompt dismisses limit menu before sending prompt
    let currentScreen = limitScreen
    const core = new FakeHerdrCore({
      features: ['automatic_input'],
      attachAutomaticInput: true,
      onRpc: (call) => {
        if (call.method === 'terminal.read') {
          return {
            text: currentScreen,
            complete: true,
            how: 'screen',
            why: null,
          }
        }
        if (call.method === 'terminal.keys') {
          const keys = (call.params.keys as string[]) ?? []
          if (keys.includes('esc')) {
            currentScreen = claudeScreen('')
          }
          return { turn: 1, status: 'idle' }
        }
        return undefined
      },
    })
    activeCores.push(core)
    core.terminals.set(
      't-claude-limit',
      makeTerminalRecord('t-claude-limit', {
        argv: ['claude'],
        status: { state: 'idle', app: 'claude-code' },
        foreground: {
          pid: 201,
          name: 'claude',
          argv: ['claude'],
          cwd: '/repo',
        },
      }),
    )
    await core.listen()

    const client = new HerdrClient({ socketPath: core.socketPath })
    activeClients.push(client)
    client.start()
    await waitFor(() => client.getSnapshot().connection === 'connected')

    const origPush = core.acceptedViewerInput.push.bind(
      core.acceptedViewerInput,
    )
    core.acceptedViewerInput.push = (...items) => {
      for (const item of items) {
        if (DECODER.decode(item.payload) === '\x1b') {
          currentScreen = claudeScreen('')
        }
      }
      return origPush(...items)
    }

    const res = await deliverTerminalPrompt(
      client,
      't-claude-limit',
      'continue with tests',
      {
        sleep: instantSleep,
        clearDraftSettleMs: 0,
      },
    )
    expect(res.started).toBe(true)
    const escKeyCalls = core.calls.filter(
      (c) =>
        c.method === 'terminal.keys' &&
        c.params.terminal === 't-claude-limit' &&
        Array.isArray(c.params.keys) &&
        c.params.keys.includes('esc'),
    )
    expect(escKeyCalls.length).toBeGreaterThanOrEqual(1)
    expect(
      core.calls.filter(
        (c) =>
          c.method === 'terminal.send' &&
          c.params.terminal === 't-claude-limit',
      ),
    ).toHaveLength(1)
  })

  test('detects Codex 0.180 read-only lock variants without lock emoji or with r-to-retry/f-to-fork/q-to-quit and takes over in blocked_recovery', async () => {
    const noEmojiLock = [
      '• Ready.',
      'This conversation is open in another app.',
      'Close it there and press R to continue here.',
    ].join('\n')
    const retryForkQuitLock = [
      '• Session attached elsewhere.',
      'This conversation is open in another client.',
      'Press r to retry / f to fork / q to quit',
    ].join('\n')
    const compactFooterLock = [
      'Read-only session',
      'r to retry · f to fork · q to quit',
    ].join('\n')
    const proseAbovePrompt = [
      'Note: Codex uses r to retry / f to fork / q to quit when locked.',
      '',
      '› ',
      '  gpt-5.4 high · 100% left',
    ].join('\n')

    expect(isCodexHeldElsewhere(noEmojiLock)).toBe(true)
    expect(isCodexHeldElsewhere(retryForkQuitLock)).toBe(true)
    expect(isCodexHeldElsewhere(compactFooterLock)).toBe(true)
    expect(isCodexHeldElsewhere(proseAbovePrompt)).toBe(false)

    // blocked_recovery takes over when Codex transitions to held-elsewhere right as send throws blocked.
    let screen = codexScreen('')
    const pressedKeys: string[][] = []
    let sendCalls = 0
    const term = makeTerminalRecord('t-codex-held', {
      argv: ['codex'],
      status: { state: 'idle', app: 'codex' },
      foreground: { pid: 301, name: 'codex', argv: ['codex'], cwd: '/repo' },
    }) as unknown as HerdrTerminal
    const res = await deliverHardenedPrompt(
      {
        getSnapshot: () => ({ terminals: [term] }),
        readScreen: async () => ({
          text: screen,
          complete: true,
          how: 'screen',
          why: null,
        }),
        keys: async (_addr, keys) => {
          pressedKeys.push(keys)
          if (keys.includes('r')) screen = codexScreen('')
          return { turn: 1, status: 'idle' }
        },
        send: async (_addr, _text, opts) => {
          sendCalls++
          if (sendCalls === 1 && !opts?.force) {
            screen = retryForkQuitLock
            throw Object.assign(new Error('t-codex-held is blocked'), {
              code: 'blocked',
            })
          }
          return { turn: 2, started: true, status: 'working' }
        },
      },
      't-codex-held',
      'please fork? no, just check tests',
      {
        sleep: instantSleep,
        clearDraft: false,
        codexTakeoverPollMs: 1,
        codexTakeoverTimeoutMs: 5,
      },
    )
    expect(res.started).toBe(true)
    expect(sendCalls).toBe(2)
    expect(pressedKeys).toEqual([['r']])

    // If still held after pressing 'r' in blocked_recovery, throws HerdrCodexOpenElsewhereError without pasting text.
    let sendCalls2 = 0
    screen = codexScreen('')
    await expect(
      deliverHardenedPrompt(
        {
          getSnapshot: () => ({ terminals: [term] }),
          readScreen: async () => ({
            text: screen,
            complete: true,
            how: 'screen',
            why: null,
          }),
          keys: async () => ({ turn: 1, status: 'blocked' }),
          send: async () => {
            sendCalls2++
            screen = noEmojiLock
            throw Object.assign(new Error('t-codex-held is blocked'), {
              code: 'blocked',
            })
          },
        },
        't-codex-held',
        'quit now',
        {
          sleep: instantSleep,
          clearDraft: false,
          codexTakeoverPollMs: 1,
          codexTakeoverTimeoutMs: 2,
        },
      ),
    ).rejects.toBeInstanceOf(HerdrCodexOpenElsewhereError)
    expect(sendCalls2).toBe(1)
  })
})
