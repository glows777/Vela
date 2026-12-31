import { afterEach, describe, expect, test } from 'bun:test'
import { HerdrClient } from '../src/main/herdr/client.ts'
import {
  CODEX_OPEN_ELSEWHERE_CODE,
  HerdrCodexOpenElsewhereError,
  isCodexHeldElsewhere,
} from '../src/main/herdr/codex-takeover.ts'
import { deliverTerminalPrompt } from '../src/main/herdr/commands.ts'
import {
  parseTranscript,
  toIndexedLines,
} from '../src/main/herdr/parsers/index.ts'
import {
  inspectTerminalScreen,
  screenComposerHolds,
} from '../src/main/herdr/screen-state/index.ts'
import {
  HerdrAgentStartupBlockedError,
  markTerminalAgentStarted,
  PI_DROPPED_MESSAGE,
} from '../src/main/herdr/startup-readiness.ts'
import { HerdrPromptNotSubmittedError } from '../src/main/herdr/submit-guard.ts'
import { setMainLocale } from '../src/main/i18n.ts'
import { normalizeUserTurnDisplay } from '../src/shared/display-projection/plain-preview.ts'
import {
  PLAIN_MARK,
  plainPrompt,
  stripPlainMark,
} from '../src/shared/herdr-plain-prompt.ts'
import {
  FakeHerdrCore,
  makeTerminalRecord,
  waitFor,
} from './herdr-fake-core.ts'

const activeCores: FakeHerdrCore[] = []
const activeClients: HerdrClient[] = []

afterEach(async () => {
  setMainLocale('en')
  while (activeClients.length > 0) activeClients.pop()?.stop()
  while (activeCores.length > 0) await activeCores.pop()?.close()
})

const DECODER = new TextDecoder()
const instantSleep = async () => {}

const HELD_SCREEN = [
  '› first from the tui',
  '',
  '• answer 1',
  '',
  '🔒  This conversation is open in another app                                      r to retry',
  '    Close it there and press R to continue here.',
  '',
  '  GPT-6.3 Astra default · ~/proj · first from the tui',
].join('\n')

const HELD_NARROW = [
  '• answer 1',
  '',
  '🔒  This conversation is open in',
  '    another app',
  '    Close it there and press R to',
  '    continue here.',
].join('\n')

const CODEX_FREE_SCREEN = [
  '› first from the tui',
  '',
  '• answer 1',
  '',
  '› Ask Codex to do anything',
  '',
  '  gpt-5.4 high · 100% left',
].join('\n')

const GOAL_PROMPT_WIDE = [
  '• answer 3',
  '',
  '  Worked for 1s • 1  Resume paused goal?',
  '                     Goal: write a haiku in a.txt',
  '',
  '                   › 1. Resume goal   Mark it active and continue when idle',
  '                     2. Leave paused  Keep it paused; use /goal resume later',
  '',
  '                     enter select · esc back',
  '',
  '────────────────────────────────────────────────────────────',
  '› Ask Codex to do anything',
  '────────────────────────────────────────────────────────────',
  '  gpt-5.4 high · 100% left',
].join('\n')

const GOAL_PROMPT_CLOSED = [
  '• answer 3',
  '',
  '  Worked for 1s • 1:02 PM',
  '',
  '────────────────────────────────────────────────────────────',
  '› Ask Codex to do anything',
  '────────────────────────────────────────────────────────────',
  '  gpt-5.4 high · 100% left',
].join('\n')

describe('Slice 2: G8 PlainPrompt shell-hijack protection & PlainMark transcript stripping', () => {
  test('plainPrompt matches Alma reference table and stays idempotent', () => {
    const cases: Array<[string, string, string]> = [
      [
        'lines under number',
        '!766\n\n文本\n文本',
        `${PLAIN_MARK}!766\n\n文本\n文本`,
      ],
      ['number alone', '!766', `${PLAIN_MARK}!766`],
      ['Chinese after bang', '!重要：先看日志', `${PLAIN_MARK}!重要：先看日志`],
      [
        'multiline word',
        '!important\nread this',
        `${PLAIN_MARK}!important\nread this`,
      ],
      ['only bangs', '!!!', `${PLAIN_MARK}!!!`],
      ['single bang', '!', `${PLAIN_MARK}!`],
      ['leading whitespace', '  \n!766 a', `${PLAIN_MARK}!766 a`],
      ['markdown image', '![shot](a.png)', '![shot](a.png)'],
      ['1-line command', '!git status', '!git status'],
      ['1-line command space', '! ls -la', '! ls -la'],
      ['1-line double-bang', '!!npm test', '!!npm test'],
      ['1-line path', '!./run.sh', '!./run.sh'],
      ['1-line trailing LF', '!git status\n', '!git status\n'],
      ['multiline dollar cell', '$ a\nb', `${PLAIN_MARK}$ a\nb`],
      ['1-line dollar cell', '$ 1+1', '$ 1+1'],
      ['price across lines', '$5\nfor two', '$5\nfor two'],
      ['env var across lines', '$HOME\nis where', '$HOME\nis where'],
      ['bang mid-text', 'hi !766\nx', 'hi !766\nx'],
      ['slash command', '/compact', '/compact'],
      ['empty', '', ''],
    ]
    for (const [label, input, expected] of cases) {
      const actual = plainPrompt(input)
      expect(actual, label).toBe(expected)
      expect(plainPrompt(actual), `${label} idempotent`).toBe(expected)
    }
  })

  test('stripPlainMark cleans user messages across Claude, Codex, pi, Agy, and user turn projection', () => {
    const wire = plainPrompt('!766\n第一行\n第二行')
    expect(wire).toBe(`${PLAIN_MARK}!766\n第一行\n第二行`)
    expect(stripPlainMark(wire)).toBe('!766\n第一行\n第二行')
    expect(stripPlainMark(`${PLAIN_MARK}hello`)).toBe(`${PLAIN_MARK}hello`)
    expect(normalizeUserTurnDisplay(wire).displayText).toBe(
      '!766\n第一行\n第二行',
    )

    const claudeStuck = '────\n❯ !766 第一行 第二行\n────\n  ? for shortcuts'
    expect(screenComposerHolds(claudeStuck, wire, 'claude')).toBe(true)

    const checks = [
      parseTranscript(
        'claude',
        toIndexedLines(
          JSON.stringify({
            type: 'user',
            uuid: 'u1',
            timestamp: '2026-12-29T00:00:00Z',
            message: { role: 'user', content: wire },
          }),
        ),
        's-claude',
      ),
      parseTranscript(
        'codex',
        toIndexedLines(
          JSON.stringify({
            type: 'response_item',
            timestamp: '2026-12-29T00:00:00Z',
            payload: {
              type: 'message',
              role: 'user',
              content: [{ type: 'input_text', text: wire }],
            },
          }),
        ),
        's-codex',
      ),
      parseTranscript(
        'pi',
        toIndexedLines(
          JSON.stringify({
            type: 'message',
            id: 'm1',
            timestamp: '2026-12-29T00:00:00Z',
            message: { role: 'user', content: [{ type: 'text', text: wire }] },
          }),
        ),
        's-pi',
      ),
      parseTranscript(
        'agy',
        toIndexedLines(
          JSON.stringify({
            type: 'USER_INPUT',
            status: 'DONE',
            step_index: 1,
            content: `<USER_REQUEST>\n${wire}\n</USER_REQUEST>`,
          }),
        ),
        's-agy',
      ),
    ]
    for (const parsed of checks) {
      expect(parsed.messages[0]?.text).toBe('!766\n第一行\n第二行')
    }
  })
})

describe('Slice 2: G5 Codex open-elsewhere, G6 goal popup, G7 pi 1.12, and G11-Claude signingIn', () => {
  test('isCodexHeldElsewhere detects active lock banners and ignores conversation quotes & <hc> notes', () => {
    expect(isCodexHeldElsewhere(HELD_SCREEN)).toBe(true)
    expect(isCodexHeldElsewhere(HELD_NARROW)).toBe(true)
    expect(isCodexHeldElsewhere(HELD_SCREEN.replaceAll('\n', '\r\n'))).toBe(
      true,
    )
    expect(isCodexHeldElsewhere(CODEX_FREE_SCREEN)).toBe(false)
    expect(
      isCodexHeldElsewhere(
        '• Codex shows:\n  🔒 This conversation is open in another app\n  Close it there and press R to continue here.\n\n› Ask Codex to do anything\n  gpt-5.4 high · 100% left',
      ),
    ).toBe(false)
    expect(
      isCodexHeldElsewhere(
        '<hc from="t2">\n🔒 This conversation is open in another app\nClose it there and press R to continue here.\n</hc>',
      ),
    ).toBe(false)
    expect(
      isCodexHeldElsewhere(
        '🔒  This thread was archived\n    Press U to unarchive this thread and continue here.',
      ),
    ).toBe(false)
  })

  test('isCodexGoalPromptOpen detects wide/narrow/overlapping paused-goal popups and skips active turns', () => {
    const narrow =
      '•\n    Resume paused goal?\n    Goal: write a haiku\n  › 1. Resume goal\n    2. Leave paused\n    enter select · esc back\n────\n› Ask Codex to do anything\n────'
    const overlapping =
      '                Resume paused goal?\n› Ask Codex to  Goal: Keep improving.\n              › 1. Resume goal   Mark it active\n                2. Leave paused  Keep it paused\n                enter select · esc back'
    const quoted =
      '• Codex asks:\n  Resume paused goal?\n  1. Resume goal\n  2. Leave paused\n› Ask Codex to do anything'
    const working =
      '  Resume paused goal?\n  › 1. Resume goal\n    2. Leave paused\n• Working (12s • esc to interrupt)\n› Ask Codex to do anything'

    expect(
      inspectTerminalScreen({ screen: GOAL_PROMPT_WIDE, engine: 'codex' }).facts
        .codexGoalPromptOpen,
    ).toBe(true)
    expect(
      inspectTerminalScreen({ screen: narrow, engine: 'codex' }).facts
        .codexGoalPromptOpen,
    ).toBe(true)
    expect(
      inspectTerminalScreen({ screen: overlapping, engine: 'codex' }).facts
        .codexGoalPromptOpen,
    ).toBe(true)
    expect(
      inspectTerminalScreen({ screen: GOAL_PROMPT_WIDE }).facts.blockedOrModal,
    ).toBe(true)
    expect(
      inspectTerminalScreen({ screen: GOAL_PROMPT_CLOSED, engine: 'codex' })
        .facts.codexGoalPromptOpen,
    ).toBe(false)
    expect(
      inspectTerminalScreen({ screen: quoted, engine: 'codex' }).facts
        .codexGoalPromptOpen,
    ).toBe(false)
    expect(
      inspectTerminalScreen({ screen: working, engine: 'codex' }).facts
        .codexGoalPromptOpen,
    ).toBe(false)
  })

  test('isClaudeSigningIn guards all 3 Claude sign-in steps without false positives on conversation prose', () => {
    const step1 =
      ' Claude Code subscription.\n\n Select login method:\n\n ❯ 1. Claude account\n   2. Anthropic Console\n   3. 3rd-party platform'
    const step2 =
      " Browser didn't open?\nhttps://claude.com/oauth/authorize?code=true\n\n Paste code here if prompted > \n\n Esc to cancel"
    const step3 =
      ' Logged in as a@b.example\n Login successful. Press Enter to continue…\n\n'

    for (const s of [step1, step2, step3]) {
      const f = inspectTerminalScreen({ screen: s, engine: 'claude' }).facts
      expect(f.claudeSigningIn).toBe(true)
      expect(f.waitsOnPerson).toBe(true)
      expect(f.blockedOrModal).toBe(true)
    }
    const rule = '─'.repeat(50)
    for (const phrase of [
      'Select login method:\n  1. Claude account',
      'Paste code here if prompted >',
      'Press Enter to continue…',
    ]) {
      const inConversation = `⏺ Docs:\n\n  ${phrase}\n\n${rule}\n❯ \n${rule}\n  ? for shortcuts\n`
      const f = inspectTerminalScreen({
        screen: inConversation,
        engine: 'claude',
      }).facts
      expect(f.claudeSigningIn).toBe(false)
      expect(f.waitsOnPerson).toBe(false)
    }
  })

  test('pi 1.12 spinner rule border, [paste #N] detection, and Agy esc-to-cancel idle/swarm box safety', () => {
    const piSpinnerBox =
      ' hi\n── ⠋ Retrying (1/3) in 2s... (escape to cancel) ──────\nfix the build\n────────────────────────\n~/w'
    expect(
      inspectTerminalScreen({ screen: piSpinnerBox, engine: 'pi' }).facts
        .composer?.text ?? null,
    ).toBe('fix the build')
    expect(
      inspectTerminalScreen({
        screen: ' ── ⠋ said in passing\n────────────────────────\n~/w',
        engine: 'pi',
      }).facts.composer?.text ?? null,
    ).toBeNull()

    const piPaste1 =
      'hi\n────────────────────────\n[paste #1 +40 lines]\n────────────────────────\n~/w'
    const piPaste2 =
      'hi\n────────────────────────\n[paste #2 1234 chars]\n────────────────────────\n~/w'
    expect(screenComposerHolds(piPaste1, 'line\n'.repeat(40), 'pi')).toBe(true)
    expect(screenComposerHolds(piPaste2, 'line\n'.repeat(40), 'pi')).toBe(true)

    const agyFalseBlocked = [
      '1. First decision item',
      '2. Second decision item',
      '────────────────────────────────────────────────────────────',
      '> ',
      '────────────────────────────────────────────────────────────',
      '  ● Swarm(Cards)  coordinator: working · 9 posts',
      '  ● Agent(worker: ui)  Running command · 1m06s',
      '  ↓ 1 more',
      '────────────────────────────────────────────────────────────',
      'esc to cancel                                     accept-edits · Gemini Neon · xhigh',
    ].join('\n')
    const agyFalseFacts = inspectTerminalScreen({
      screen: agyFalseBlocked,
      engine: 'agy',
    }).facts
    expect(agyFalseFacts.agyInputBoxVisible).toBe(true)
    expect(agyFalseFacts.pickerOpen).toBe(false)
    expect(agyFalseFacts.waitsOnPerson).toBe(false)
    expect(agyFalseFacts.blockedOrModal).toBe(false)

    const agyWrappedQuestion = [
      'Question 1/1: Which database would you like to use?',
      '',
      '> 1. (Recommended) PostgreSQL - A powerful, open-source database',
      'on structured data.',
      '  2. SQLite - A lightweight embedded database.',
      '  3. Write-in...',
      '',
      '  ↑/↓ Navigate · enter Select · esc Skip',
      'esc to cancel                                     auto · Gemini 4 Neon · high',
    ].join('\n')
    const agyWrappedFacts = inspectTerminalScreen({
      screen: agyWrappedQuestion,
      engine: 'agy',
    }).facts
    expect(agyWrappedFacts.agyInputBoxVisible).toBe(false)
    expect(agyWrappedFacts.waitsOnPerson).toBe(true)
    expect(agyWrappedFacts.blockedOrModal).toBe(true)
  })
})

describe('Slice 2: end-to-end FakeHerdrCore multi-engine delivery hardening', () => {
  test('G4 recovers false/stale blocked on Agy & Claude with force:true, while refusing real dialogs and G11 sign-in', async () => {
    let agyScreen =
      '1. Approve\n2. Edit\n────────────────────\n> \n────────────────────\nesc to cancel   Gemini 4 Neon · high'
    let claudeScreen =
      '● Answered.\n────────────────────\n❯ \n────────────────────\n  ? for shortcuts'

    const sendCalls: Array<{ terminal: string; text: string; force: boolean }> =
      []
    const core = new FakeHerdrCore({
      features: ['automatic_input'],
      attachAutomaticInput: true,
      onRpc: (call) => {
        if (call.method === 'terminal.read') {
          const addr = String(call.params.terminal)
          return {
            text: addr === 't-agy' ? agyScreen : claudeScreen,
            complete: true,
            how: 'screen',
            why: null,
          }
        }
        if (call.method === 'terminal.send') {
          const addr = String(call.params.terminal)
          const text = String(call.params.text)
          const force = call.params.force === true
          sendCalls.push({ terminal: addr, text, force })
          if (!force) throw new Error(`${addr} is blocked (permission)`)
          return { turn: 2, started: true, status: 'working' }
        }
        return undefined
      },
    })
    activeCores.push(core)
    core.terminals.set(
      't-agy',
      makeTerminalRecord('t-agy', {
        turn: 1,
        argv: ['agy'],
        status: { state: 'blocked', kind: 'permission', app: 'antigravity' },
        foreground: { pid: 401, name: 'agy', argv: ['agy'], cwd: '/repo' },
      }),
    )
    core.terminals.set(
      't-claude',
      makeTerminalRecord('t-claude', {
        turn: 1,
        argv: ['claude'],
        status: { state: 'blocked', kind: 'permission', app: 'claude-code' },
        foreground: {
          pid: 402,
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

    const agyRes = await deliverTerminalPrompt(
      client,
      't-agy',
      '!1A\nproceed with option A',
      { sleep: instantSleep },
    )
    expect(agyRes.started).toBe(true)
    expect(sendCalls.slice(-2)).toEqual([
      {
        terminal: 't-agy',
        text: `${PLAIN_MARK}!1A\nproceed with option A`,
        force: false,
      },
      {
        terminal: 't-agy',
        text: `${PLAIN_MARK}!1A\nproceed with option A`,
        force: true,
      },
    ])

    const claudeRes = await deliverTerminalPrompt(
      client,
      't-claude',
      'continue now',
      { sleep: instantSleep },
    )
    expect(claudeRes.started).toBe(true)
    expect(sendCalls.slice(-2)).toEqual([
      { terminal: 't-claude', text: 'continue now', force: false },
      { terminal: 't-claude', text: 'continue now', force: true },
    ])

    agyScreen =
      'Question 1/1: Pick color?\n> 1. Red\n  2. Blue\n  ↑/↓ Navigate · enter Select · esc Skip\nesc to cancel'
    const beforeRefusal = sendCalls.length
    await expect(
      deliverTerminalPrompt(client, 't-agy', 'Red', { sleep: instantSleep }),
    ).rejects.toThrow(/is blocked/i)
    expect(sendCalls.slice(beforeRefusal)).toEqual([
      { terminal: 't-agy', text: 'Red', force: false },
    ])

    claudeScreen = ' Select login method:\n ❯ 1. Claude account\n   2. Console'
    setMainLocale('zh-Hans')
    const beforeSignIn = sendCalls.length
    await expect(
      deliverTerminalPrompt(client, 't-claude', 'my secret prompt', {
        sleep: instantSleep,
      }),
    ).rejects.toThrow(/正在终端等待登录验证/)
    expect(sendCalls.length).toBe(beforeSignIn)
  })

  test('G5 & G6: Codex open-elsewhere presses r (or throws localized open_elsewhere with 0 prompt bytes) and dismisses paused-goal popup with single Esc', async () => {
    let codexScreen = HELD_SCREEN
    let releaseAfterR = false
    let openGoalAfterR = false
    const sentTexts: string[] = []

    const core = new FakeHerdrCore({
      features: ['automatic_input'],
      attachAutomaticInput: true,
      onRpc: (call) => {
        if (call.method === 'terminal.read') {
          return { text: codexScreen, complete: true, how: 'screen', why: null }
        }
        if (call.method === 'terminal.send') {
          sentTexts.push(String(call.params.text))
          return { turn: 2, started: true, status: 'working' }
        }
        return undefined
      },
    })
    activeCores.push(core)
    core.terminals.set(
      't-codex',
      makeTerminalRecord('t-codex', {
        turn: 1,
        argv: ['codex'],
        status: { state: 'idle', app: 'codex' },
        foreground: { pid: 501, name: 'codex', argv: ['codex'], cwd: '/repo' },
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
        const key = DECODER.decode(item.payload)
        if (key === 'r' && releaseAfterR) {
          codexScreen = openGoalAfterR ? GOAL_PROMPT_WIDE : CODEX_FREE_SCREEN
        } else if (key === '\x1b' && codexScreen === GOAL_PROMPT_WIDE) {
          codexScreen = GOAL_PROMPT_CLOSED
        }
      }
      return origPush(...items)
    }

    let caught: unknown
    try {
      await deliverTerminalPrompt(client, 't-codex', 'fork or quit? fq', {
        sleep: instantSleep,
        codexTakeoverTimeoutMs: 600,
        codexTakeoverPollMs: 200,
      })
    } catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(HerdrCodexOpenElsewhereError)
    expect((caught as HerdrCodexOpenElsewhereError).code).toBe(
      CODEX_OPEN_ELSEWHERE_CODE,
    )
    expect(sentTexts).toEqual([])
    expect(
      core.acceptedViewerInput.map((i) => DECODER.decode(i.payload)),
    ).toEqual(['r'])

    core.acceptedViewerInput.length = 0
    codexScreen = HELD_SCREEN
    releaseAfterR = true
    openGoalAfterR = true
    await deliverTerminalPrompt(client, 't-codex', 'fix the bug', {
      sleep: instantSleep,
      codexTakeoverTimeoutMs: 600,
      codexTakeoverPollMs: 200,
      codexGoalPollMs: 0,
    })
    expect(
      core.acceptedViewerInput.map((i) => DECODER.decode(i.payload)),
    ).toEqual(['r', '\x1b'])
    expect(sentTexts).toEqual(['fix the bug'])
  })

  test('G7: closes open pi picker before normal prompt, guards Agy startup trust dialog, settles pi startup, and recovers pi retry/drop', async () => {
    const piPicker =
      'Select model\n→ anthropic/claude-sonnet-4-5\n  openai/gpt-5\nEnter to select · Ctrl+S to set as default · Escape/Ctrl+C to cancel\n────────────────────\n~/repo'
    const piIdle =
      ' ▀▀█  v1.12.0\nAssistant ready.\n────────────────────\n\n────────────────────\n~/repo'

    let piScreen = piPicker
    let agyScreen = 'Booting Antigravity...'
    let agyReads = 0
    let agyShowTrust = false
    let dropClock = 50_000
    let dropCount = 1
    const retryEnd = 50_450
    let piTalk: string[] = []
    const sent: Array<{ terminal: string; text: string }> = []

    const core = new FakeHerdrCore({
      features: ['automatic_input'],
      attachAutomaticInput: true,
      onRpc: (call) => {
        if (call.method === 'terminal.read') {
          const addr = String(call.params.terminal)
          if (addr === 't-pi') {
            return { text: piScreen, complete: true, how: 'screen', why: null }
          }
          if (addr === 't-pi-old') {
            const topRule =
              dropClock < retryEnd
                ? '── ⠋ Retrying (1/3) in 2s... (escape to cancel) ──────'
                : '────────────────────────────────────────'
            return {
              text: [
                ' pi v0.70.2',
                ...piTalk,
                topRule,
                '',
                '────────────────────────────────────────',
                '~/repo',
              ].join('\n'),
              complete: true,
              how: 'screen',
              why: null,
            }
          }
          if (addr === 't-pi-drop') {
            return {
              text: 'Earlier answer.\n────────────────────\n\n────────────────────\n~/repo',
              complete: true,
              how: 'screen',
              why: null,
            }
          }
          agyReads += 1
          if (agyShowTrust) {
            agyScreen =
              'Do you trust the contents of this folder?\n> 1. Yes, I trust this folder\n  2. No, exit\n  ↑/↓ Navigate · enter Select\nesc to cancel'
          } else if (agyReads >= 3) {
            agyScreen =
              'Welcome\n────────────────────\n> \n────────────────────\n? for shortcuts'
          }
          return { text: agyScreen, complete: true, how: 'screen', why: null }
        }
        if (call.method === 'terminal.send') {
          const addr = String(call.params.terminal)
          const text = String(call.params.text)
          sent.push({ terminal: addr, text })
          if (addr === 't-pi-old') {
            if (dropCount > 0 || dropClock < retryEnd) {
              if (dropCount > 0) dropCount -= 1
            } else {
              piTalk = [...piTalk, ` ${text}`]
            }
            return { turn: 1, started: false, status: 'idle' }
          }
          if (addr === 't-pi-drop') {
            return { turn: 1, started: false, status: 'idle' }
          }
          return { turn: 1, started: true, status: 'working' }
        }
        return undefined
      },
    })
    activeCores.push(core)
    for (const [addr, engine, pid, turn] of [
      ['t-pi', 'pi', 601, 1],
      ['t-agy', 'agy', 602, 0],
      ['t-pi-old', 'pi', 603, 1],
      ['t-pi-drop', 'pi', 604, 1],
    ] as const) {
      core.terminals.set(
        addr,
        makeTerminalRecord(addr, {
          turn,
          argv: [engine],
          status: {
            state: 'idle',
            app: engine === 'agy' ? 'antigravity' : 'pi',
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

    let escSentToPi = 0
    const origPush = core.acceptedViewerInput.push.bind(
      core.acceptedViewerInput,
    )
    core.acceptedViewerInput.push = (...items) => {
      for (const item of items) {
        if (
          item.terminal === 't-pi' &&
          DECODER.decode(item.payload) === '\x1b'
        ) {
          escSentToPi += 1
          if (escSentToPi >= 2) piScreen = piIdle
        }
      }
      return origPush(...items)
    }

    // 1. Left-open pi picker auto-closes via Esc before sending normal prompt.
    await deliverTerminalPrompt(client, 't-pi', 'summarize src/', {
      sleep: instantSleep,
      piPickerSettleMs: 0,
    })
    expect(escSentToPi).toBe(2)
    expect(sent).toEqual([{ terminal: 't-pi', text: 'summarize src/' }])

    // 2. Freshly started Agy showing Trust Folder dialog aborts on 2 consecutive reads with 0 sends!
    agyShowTrust = true
    markTerminalAgentStarted('t-agy', 10_000)
    await expect(
      deliverTerminalPrompt(client, 't-agy', 'hello agy', {
        now: () => 10_100,
        sleep: instantSleep,
        pollMs: 10,
      }),
    ).rejects.toBeInstanceOf(HerdrAgentStartupBlockedError)
    expect(sent).toHaveLength(1)

    // 3. Freshly started Agy without dialog waits until inputBoxShows, then sends once!
    agyShowTrust = false
    agyReads = 0
    agyScreen = 'Booting Antigravity...'
    markTerminalAgentStarted('t-agy', 20_000)
    let clock = 20_000
    await deliverTerminalPrompt(client, 't-agy', 'hello ready agy', {
      now: () => clock,
      sleep: async (ms) => {
        clock += ms
      },
      pollMs: 50,
    })
    expect(agyReads).toBeGreaterThanOrEqual(3)
    expect(sent.at(-1)).toEqual({ terminal: 't-agy', text: 'hello ready agy' })

    // 4. Freshly started pi waits for composer box to stay still for 800ms before sending!
    let piStartupReads = 0
    let piStartClock = 30_000
    piScreen = 'Loading extensions...'
    markTerminalAgentStarted('t-pi', 30_000)
    const prevOnRpc = core.onRpc!
    core.onRpc = (call, conn) => {
      if (call.method === 'terminal.read' && call.params.terminal === 't-pi') {
        piStartupReads += 1
        piScreen = piStartupReads < 3 ? `Loading ${piStartupReads}...` : piIdle
        return { text: piScreen, complete: true, how: 'screen', why: null }
      }
      return prevOnRpc(call, conn)
    }
    await deliverTerminalPrompt(client, 't-pi', 'first pi message', {
      now: () => piStartClock,
      sleep: async (ms) => {
        piStartClock += ms
      },
      pollMs: 200,
      piStillMs: 800,
    })
    expect(piStartClock - 30_000).toBeGreaterThanOrEqual(1_200)
    expect(sent.at(-1)).toEqual({ terminal: 't-pi', text: 'first pi message' })
    core.onRpc = prevOnRpc

    // 5. Old pi (<0.78) dropping message during Retrying (1/3) waits out retry and resends once.
    sent.length = 0
    await deliverTerminalPrompt(client, 't-pi-old', 'recover after retry', {
      now: () => dropClock,
      sleep: async (ms) => {
        dropClock += ms
      },
      pollMs: 150,
      piDropWindowMs: 300,
      piDropPollMs: 150,
    })
    expect(sent).toEqual([
      { terminal: 't-pi-old', text: 'recover after retry' },
      { terminal: 't-pi-old', text: 'recover after retry' },
    ])
    expect(dropClock).toBeGreaterThanOrEqual(retryEnd)

    // 6. Unknown pi leaving screen untouched with started: false throws PI_DROPPED_MESSAGE.
    await expect(
      deliverTerminalPrompt(client, 't-pi-drop', 'vanished message', {
        sleep: instantSleep,
        piDropWindowMs: 20,
        piDropPollMs: 10,
      }),
    ).rejects.toThrow(PI_DROPPED_MESSAGE)
    await expect(
      deliverTerminalPrompt(client, 't-pi-drop', 'vanished message', {
        sleep: instantSleep,
        piDropWindowMs: 20,
        piDropPollMs: 10,
      }),
    ).rejects.toBeInstanceOf(HerdrPromptNotSubmittedError)
  })

  test('5-engine startup readiness: claude, codex, and vela wait for composer box and preserve modal/overlay handoff', async () => {
    let claudeReads = 0
    let claudeMode: 'boot' | 'trust' | 'signing-in' = 'boot'
    let codexReads = 0
    let codexMode: 'splash' | 'goal-popup' = 'splash'
    let velaReads = 0
    const sent: Array<{ terminal: string; text: string }> = []
    let codexEscSent = false

    const claudeReady = [
      'Claude Code v2.1',
      '────────────────────',
      '❯ ',
      '────────────────────',
    ].join('\n')
    const claudeTrust = [
      'Do you trust the files in this folder?',
      '❯ 1. Yes, I trust this folder',
      '  2. No, exit',
      'Enter to confirm · Esc to cancel',
    ].join('\n')
    const claudeSignIn = [
      'Welcome to Claude Code',
      'Select login method:',
      '❯ 1. Claude account with subscription',
      '  2. Anthropic Console account',
    ].join('\n')
    const codexSplash = '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏ Starting Codex...\n'
    const velaIdle = [
      'Vela v0.14.0',
      '────────────────────',
      '',
      '────────────────────',
      '~/repo',
    ].join('\n')

    const core = new FakeHerdrCore({
      onRpc: (call) => {
        if (call.method === 'terminal.read') {
          const addr = String(call.params.terminal)
          if (addr === 't-claude') {
            claudeReads += 1
            const text =
              claudeMode === 'trust'
                ? claudeTrust
                : claudeMode === 'signing-in'
                  ? claudeSignIn
                  : claudeReads >= 3
                    ? claudeReady
                    : 'Initializing Claude Code...'
            return { text, complete: true, how: 'screen', why: null }
          }
          if (addr === 't-codex') {
            codexReads += 1
            const text =
              codexMode === 'goal-popup'
                ? codexEscSent
                  ? CODEX_FREE_SCREEN
                  : GOAL_PROMPT_WIDE
                : codexReads >= 3
                  ? CODEX_FREE_SCREEN
                  : codexSplash
            return { text, complete: true, how: 'screen', why: null }
          }
          if (addr === 't-vela') {
            velaReads += 1
            const text = velaReads >= 3 ? velaIdle : 'Loading Vela...'
            return { text, complete: true, how: 'screen', why: null }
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
    for (const [addr, engine, pid] of [
      ['t-claude', 'claude', 701],
      ['t-codex', 'codex', 702],
      ['t-vela', 'vela', 703],
    ] as const) {
      core.terminals.set(
        addr,
        makeTerminalRecord(addr, {
          turn: 0,
          argv: [engine],
          status: { state: 'idle', app: engine },
          foreground: { pid, name: engine, argv: [engine], cwd: '/repo' },
        }),
      )
    }
    await core.listen()
    const client = new HerdrClient({ socketPath: core.socketPath })
    activeClients.push(client)
    client.start()
    await waitFor(() => client.getSnapshot().terminals.length === 3)

    const origPush = core.acceptedViewerInput.push.bind(
      core.acceptedViewerInput,
    )
    core.acceptedViewerInput.push = (...items) => {
      for (const item of items) {
        if (
          item.terminal === 't-codex' &&
          DECODER.decode(item.payload) === '\x1b'
        ) {
          codexEscSent = true
        }
      }
      return origPush(...items)
    }

    // 1. Fresh Claude waits for `❯` input box before sending.
    let clock = 50_000
    markTerminalAgentStarted('t-claude', clock)
    await deliverTerminalPrompt(client, 't-claude', 'hello claude', {
      now: () => clock,
      sleep: async (ms) => {
        clock += ms
      },
      pollMs: 50,
    })
    expect(claudeReads).toBeGreaterThanOrEqual(3)
    expect(sent.at(-1)).toEqual({ terminal: 't-claude', text: 'hello claude' })

    // 2. Fresh Claude showing Trust Folder dialog aborts with HerdrAgentStartupBlockedError (0 sends).
    const sendsBeforeTrust = sent.length
    claudeMode = 'trust'
    markTerminalAgentStarted('t-claude', clock)
    await expect(
      deliverTerminalPrompt(client, 't-claude', 'blocked claude', {
        now: () => clock,
        sleep: instantSleep,
        pollMs: 10,
      }),
    ).rejects.toBeInstanceOf(HerdrAgentStartupBlockedError)
    expect(sent).toHaveLength(sendsBeforeTrust)

    // 3. Fresh Claude showing sign-in screen passes through startup wait into G11 sign-in guard (never waits 15s).
    claudeMode = 'signing-in'
    claudeReads = 0
    markTerminalAgentStarted('t-claude', clock)
    await expect(
      deliverTerminalPrompt(client, 't-claude', 'needs sign in', {
        now: () => clock,
        sleep: instantSleep,
        pollMs: 10,
      }),
    ).rejects.toThrow(/sign/i)
    expect(claudeReads).toBeLessThanOrEqual(2)
    expect(sent).toHaveLength(sendsBeforeTrust)

    // 4. Fresh Codex waits past Braille splash until `›` composer box appears.
    markTerminalAgentStarted('t-codex', clock)
    await deliverTerminalPrompt(client, 't-codex', 'hello codex', {
      now: () => clock,
      sleep: async (ms) => {
        clock += ms
      },
      pollMs: 50,
    })
    expect(codexReads).toBeGreaterThanOrEqual(3)
    expect(sent.at(-1)).toEqual({ terminal: 't-codex', text: 'hello codex' })

    // 5. Fresh Codex paused-goal popup passes straight into Step 3 Esc dismissal + send.
    codexMode = 'goal-popup'
    codexReads = 0
    codexEscSent = false
    markTerminalAgentStarted('t-codex', clock)
    await deliverTerminalPrompt(client, 't-codex', 'after goal dismiss', {
      now: () => clock,
      sleep: instantSleep,
      pollMs: 10,
      codexGoalPollMs: 10,
    })
    expect(codexEscSent).toBe(true)
    expect(sent.at(-1)).toEqual({
      terminal: 't-codex',
      text: 'after goal dismiss',
    })

    // 6. Fresh Vela waits for pi-TUI composer box + stillness before sending.
    const velaStart = clock
    markTerminalAgentStarted('t-vela', clock)
    await deliverTerminalPrompt(client, 't-vela', 'hello vela', {
      now: () => clock,
      sleep: async (ms) => {
        clock += ms
      },
      pollMs: 200,
      piStillMs: 800,
    })
    expect(velaReads).toBeGreaterThanOrEqual(3)
    expect(clock - velaStart).toBeGreaterThanOrEqual(1_200)
    expect(sent.at(-1)).toEqual({ terminal: 't-vela', text: 'hello vela' })
  })
})
