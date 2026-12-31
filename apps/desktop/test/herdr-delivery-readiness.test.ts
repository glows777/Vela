import { afterEach, describe, expect, test } from 'bun:test'
import { HerdrClient } from '../src/main/herdr/client.ts'
import { deliverTerminalPrompt } from '../src/main/herdr/commands.ts'
import { inspectTerminalScreen } from '../src/main/herdr/screen-state/index.ts'
import {
  HerdrAgentStartupBlockedError,
  markTerminalAgentStarted,
} from '../src/main/herdr/startup-readiness.ts'
import {
  FakeHerdrCore,
  makeTerminalRecord,
  waitFor,
} from './herdr-fake-core.ts'

const activeCores: FakeHerdrCore[] = []
const activeClients: HerdrClient[] = []

afterEach(async () => {
  while (activeClients.length > 0) activeClients.pop()?.stop()
  while (activeCores.length > 0) await activeCores.pop()?.close()
})

const DECODER = new TextDecoder()
const instantSleep = async () => {}

describe('Slice 2 Round 2 regressions: startup marker preservation, screen modals, and pi tracker edge cases', () => {
  test('1. preserves fresh-start readiness across repeated sends into an unanswered Agy Trust Folder dialog (both explicit mark and created_ms fallback)', async () => {
    const trustScreen = [
      'Do you trust the contents of this folder?',
      '> 1. Yes, I trust this folder',
      '  2. No, exit',
      '  ↑/↓ Navigate · enter Select',
      'esc to cancel',
    ].join('\n')
    const readyScreen = [
      'Welcome to Antigravity',
      '────────────────────',
      '> ',
      '────────────────────',
      '? for shortcuts',
    ].join('\n')

    let agyMarkedScreen = trustScreen
    let agyCreatedScreen = trustScreen
    const sent: Array<{ terminal: string; text: string }> = []

    const core = new FakeHerdrCore({
      features: ['automatic_input'],
      attachAutomaticInput: true,
      onRpc: (call) => {
        if (call.method === 'terminal.read') {
          const addr = String(call.params.terminal)
          return {
            text: addr === 't-agy-marked' ? agyMarkedScreen : agyCreatedScreen,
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
    core.terminals.set(
      't-agy-marked',
      makeTerminalRecord('t-agy-marked', {
        turn: 0,
        created_ms: 1_000,
        argv: ['agy'],
        status: { state: 'idle', app: 'antigravity' },
        foreground: { pid: 701, name: 'agy', argv: ['agy'], cwd: '/repo' },
      }),
    )
    core.terminals.set(
      't-agy-created',
      makeTerminalRecord('t-agy-created', {
        turn: 0,
        created_ms: 10_000,
        argv: ['agy'],
        status: { state: 'idle', app: 'antigravity' },
        foreground: { pid: 702, name: 'agy', argv: ['agy'], cwd: '/repo2' },
      }),
    )
    await core.listen()
    const client = new HerdrClient({ socketPath: core.socketPath })
    activeClients.push(client)
    client.start()
    await waitFor(() => client.getSnapshot().terminals.length === 2)

    // Case A: markTerminalAgentStarted — 1st, 2nd, and >15s-later 3rd send all block until trust dialog closes.
    markTerminalAgentStarted('t-agy-marked', 10_000)
    for (const ts of [10_100, 10_400, 35_000]) {
      await expect(
        deliverTerminalPrompt(client, 't-agy-marked', 'keep draft safe', {
          now: () => ts,
          sleep: instantSleep,
          pollMs: 10,
        }),
      ).rejects.toBeInstanceOf(HerdrAgentStartupBlockedError)
    }
    expect(sent).toEqual([])

    // Once Trust Folder is accepted and input box appears, send succeeds and consumes the marker.
    agyMarkedScreen = readyScreen
    await deliverTerminalPrompt(client, 't-agy-marked', 'keep draft safe', {
      now: () => 35_500,
      sleep: instantSleep,
      pollMs: 10,
    })
    expect(sent).toEqual([
      { terminal: 't-agy-marked', text: 'keep draft safe' },
    ])

    // Case B: created_ms + turn === 0 fallback (without markTerminalAgentStarted) also stays armed across retries.
    for (const ts of [10_200, 10_500, 30_000]) {
      await expect(
        deliverTerminalPrompt(client, 't-agy-created', 'second draft', {
          now: () => ts,
          sleep: instantSleep,
          pollMs: 10,
        }),
      ).rejects.toBeInstanceOf(HerdrAgentStartupBlockedError)
    }
    expect(sent).toHaveLength(1)

    agyCreatedScreen = readyScreen
    await deliverTerminalPrompt(client, 't-agy-created', 'second draft', {
      now: () => 30_500,
      sleep: instantSleep,
      pollMs: 10,
    })
    expect(sent).toHaveLength(2)
  })

  test('2. avoids pi empty-composer false picker detection, blocks indented numbered/checkbox questions without "to", and supports 16-row Agy boxes', async () => {
    const piProseAndSpinner = [
      'Assistant: Press Enter to confirm or Esc to cancel.',
      '── ⠋ Working... (esc to cancel) ──────────────────────',
      '',
      '──────────────────────────────────────────────────────',
      '~/repo (main)',
      '0.0%/200k   claude-sonnet-4-5 • medium',
    ].join('\n')
    const piProseFacts = inspectTerminalScreen({
      screen: piProseAndSpinner,
      engine: 'pi',
    }).facts
    expect(piProseFacts.pickerOpen).toBe(false)
    expect(piProseFacts.piDismissiblePickerOpen).toBe(false)
    expect(piProseFacts.waitsOnPerson).toBe(false)
    expect(piProseFacts.blockedOrModal).toBe(false)
    expect(piProseFacts.composer?.text ?? null).toBe('')

    // Numbered question with 5-space indented descriptions and `space Toggle · enter Submit` (cursor on 1st or 2nd, plus checkboxes).
    const indentedQuestionCursor1 = [
      'Question 1/1: Which database?',
      '> 1. PostgreSQL',
      '     Relational DB',
      '  2. SQLite',
      '     Embedded DB',
      'space Toggle · enter Submit',
    ].join('\n')
    const indentedQuestionCursor2 = [
      'Question 1/1: Which database?',
      '  1. PostgreSQL',
      '     Relational DB',
      '> 2. SQLite',
      '     Embedded DB',
      'space Toggle · enter Submit',
    ].join('\n')
    const checkboxMultiSelect = [
      'Select features:',
      '❯ [x] 1. Auth',
      '         OAuth2 + JWT',
      '  [ ] 2. Billing',
      'space Toggle · enter Accept',
    ].join('\n')
    for (const q of [
      indentedQuestionCursor1,
      indentedQuestionCursor2,
      checkboxMultiSelect,
    ]) {
      const qFacts = inspectTerminalScreen({ screen: q, engine: 'pi' }).facts
      expect(qFacts.waitsOnPerson).toBe(true)
      expect(qFacts.blockedOrModal).toBe(true)
      expect(qFacts.piDismissiblePickerOpen).toBe(false)
    }

    // Pi approval dialog must NOT be treated as a dismissible model picker.
    const piApproval = [
      '  Allow write to /tmp/x?',
      '  → Yes',
      '    No',
      '',
      '  ↑↓ navigate  enter select  escape cancel',
    ].join('\n')
    const piApprovalFacts = inspectTerminalScreen({
      screen: piApproval,
      engine: 'pi',
    }).facts
    expect(piApprovalFacts.waitsOnPerson).toBe(true)
    expect(piApprovalFacts.piDismissiblePickerOpen).toBe(false)

    // Agy live input box with 14 inner rows (span 15 <= 16) above `esc to cancel` is recognized as a live input box.
    const tallAgyBox = [
      '────────────────────────────────────────',
      '> line 1',
      ...Array.from({ length: 13 }, (_, i) => `  line ${i + 2}`),
      '────────────────────────────────────────',
      'esc to cancel   Gemini 4 Neon · high',
    ].join('\n')
    const tallAgyFacts = inspectTerminalScreen({
      screen: tallAgyBox,
      engine: 'agy',
    }).facts
    expect(tallAgyFacts.agyInputBoxVisible).toBe(true)
    expect(tallAgyFacts.pickerOpen).toBe(false)
    expect(tallAgyFacts.blockedOrModal).toBe(false)

    // Verify FakeHerdrCore sends 0 Esc bytes on piProseAndSpinner / piApproval and G4 refuses force:true on indentedQuestionCursor1.
    let currentPiScreen = piProseAndSpinner
    const sendCalls: Array<{ terminal: string; force: boolean }> = []
    const core = new FakeHerdrCore({
      features: ['automatic_input'],
      attachAutomaticInput: true,
      onRpc: (call) => {
        if (call.method === 'terminal.read') {
          const addr = String(call.params.terminal)
          return {
            text: addr === 't-pi' ? currentPiScreen : indentedQuestionCursor1,
            complete: true,
            how: 'screen',
            why: null,
          }
        }
        if (call.method === 'terminal.send') {
          const addr = String(call.params.terminal)
          const force = call.params.force === true
          sendCalls.push({ terminal: addr, force })
          if (addr === 't-claude' && !force) {
            throw new Error('t-claude is blocked (question)')
          }
          return { turn: 2, started: true, status: 'working' }
        }
        return undefined
      },
    })
    activeCores.push(core)
    core.terminals.set(
      't-pi',
      makeTerminalRecord('t-pi', {
        turn: 1,
        argv: ['pi'],
        status: { state: 'idle', app: 'pi' },
        foreground: { pid: 711, name: 'pi', argv: ['pi'], cwd: '/repo' },
      }),
    )
    core.terminals.set(
      't-claude',
      makeTerminalRecord('t-claude', {
        turn: 1,
        argv: ['claude'],
        status: { state: 'blocked', kind: 'question', app: 'claude-code' },
        foreground: {
          pid: 712,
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
    await waitFor(() => client.getSnapshot().terminals.length === 2)

    await deliverTerminalPrompt(client, 't-pi', 'next step', {
      sleep: instantSleep,
    })
    expect(core.acceptedViewerInput).toHaveLength(0)

    currentPiScreen = piApproval
    await deliverTerminalPrompt(client, 't-pi', 'do not esc approval', {
      sleep: instantSleep,
    })
    expect(
      core.acceptedViewerInput.filter(
        (i) => DECODER.decode(i.payload) === '\x1b',
      ),
    ).toHaveLength(0)

    await expect(
      deliverTerminalPrompt(client, 't-claude', 'PostgreSQL', {
        sleep: instantSleep,
      }),
    ).rejects.toThrow(/is blocked/i)
    expect(sendCalls.filter((c) => c.terminal === 't-claude')).toEqual([
      { terminal: 't-claude', force: false },
    ])
  })

  test('3. refreshes pi preScreen after draft clear, skips checkPiPromptLanded on mid-turn Steer, and treats >25-line scrolled talk rows as landed', async () => {
    const makeOldPiScreen = (talk: string[], draft = '') =>
      [
        ...talk,
        '────────────────────────────────────────',
        draft,
        '────────────────────────────────────────',
        '~/repo',
      ].join('\n')

    let draftPiScreen = makeOldPiScreen([' pi v0.70.2'], 'fix build')
    let scrollPiScreen = makeOldPiScreen([' pi v0.70.2', ' Earlier answer.'])
    const steerWorkingScreen = makeOldPiScreen([
      ' Running long bash command...',
    ])
    const sent: Array<{ terminal: string; text: string }> = []

    const core = new FakeHerdrCore({
      features: ['automatic_input'],
      attachAutomaticInput: true,
      onRpc: (call) => {
        if (call.method === 'terminal.read') {
          const addr = String(call.params.terminal)
          const text =
            addr === 't-pi-draft'
              ? draftPiScreen
              : addr === 't-pi-scroll'
                ? scrollPiScreen
                : steerWorkingScreen
          return { text, complete: true, how: 'screen', why: null }
        }
        if (call.method === 'terminal.send') {
          const addr = String(call.params.terminal)
          const text = String(call.params.text)
          sent.push({ terminal: addr, text })
          if (addr === 't-pi-draft') {
            draftPiScreen = makeOldPiScreen([' pi v0.70.2', ` ${text}`], '')
            return { turn: 2, started: false, status: 'idle' }
          }
          if (addr === 't-pi-scroll') {
            // Simulate >25-line reply scrolling both header and user prompt off `lines: 0`.
            scrollPiScreen = makeOldPiScreen(
              Array.from({ length: 26 }, (_, i) => ` Fast output line ${i}`),
              '',
            )
            return { turn: 2, started: false, status: 'idle' }
          }
          return { turn: 2, started: false, status: 'working' }
        }
        return undefined
      },
    })
    activeCores.push(core)
    for (const [addr, pid, state] of [
      ['t-pi-draft', 721, 'idle'],
      ['t-pi-scroll', 722, 'idle'],
      ['t-pi-steer', 723, 'working'],
    ] as const) {
      core.terminals.set(
        addr,
        makeTerminalRecord(addr, {
          turn: 1,
          argv: ['pi'],
          status: { state, app: 'pi' },
          foreground: { pid, name: 'pi', argv: ['pi'], cwd: '/repo' },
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
          item.terminal === 't-pi-draft' &&
          DECODER.decode(item.payload) === '\x15\x0b'
        ) {
          draftPiScreen = makeOldPiScreen([' pi v0.70.2'], '')
        }
      }
      return origPush(...items)
    }

    // 3A: Matching stale draft `"fix build"` cleared before sending `"fix build now"` sends ONCE (not twice).
    await deliverTerminalPrompt(client, 't-pi-draft', 'fix build now', {
      sleep: instantSleep,
      clearDraftSettleMs: 0,
      piDropWindowMs: 30,
      piDropPollMs: 10,
    })
    expect(sent.filter((s) => s.terminal === 't-pi-draft')).toEqual([
      { terminal: 't-pi-draft', text: 'fix build now' },
    ])

    // 3B: Mid-turn Steer (`skipEnsureSubmitted: true`) skips `checkPiPromptLanded` cleanly (0ms drop wait, no throw).
    let steerSleptMs = 0
    const steerRes = await deliverTerminalPrompt(
      client,
      't-pi-steer',
      'steer mid-turn',
      {
        skipEnsureSubmitted: true,
        clearDraft: false,
        sleep: async (ms) => {
          steerSleptMs += ms
        },
      },
    )
    expect(steerRes.status).toBe('working')
    expect(steerSleptMs).toBe(0)
    expect(sent.filter((s) => s.terminal === 't-pi-steer')).toEqual([
      { terminal: 't-pi-steer', text: 'steer mid-turn' },
    ])

    // 3C: >25-line fast-scrolling reply scrolling user prompt off `lines: 0` counts as landed and sends ONCE.
    await deliverTerminalPrompt(
      client,
      't-pi-scroll',
      'trigger long fast output',
      {
        sleep: instantSleep,
        piDropWindowMs: 30,
        piDropPollMs: 10,
      },
    )
    expect(sent.filter((s) => s.terminal === 't-pi-scroll')).toEqual([
      { terminal: 't-pi-scroll', text: 'trigger long fast output' },
    ])
  })
})
