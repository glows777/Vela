import { describe, expect, test } from 'bun:test'
import {
  type HerdrRewindResendHost,
  runHerdrRewindForResend,
} from '../src/main/herdr/rewind-resend.ts'
import { ensureSubmitted } from '../src/main/herdr/submit-guard.ts'
import { makeTerminal as makeBaseTerminal } from './support/fixtures.ts'

function piSpinnerScreen(draft: string): string {
  return [
    '── ⠋ Working... ────────────────────────────────',
    draft,
    '────────────────────────────────────────────────',
    '~/repo',
    '0.0%/200k   (anthropic) claude-sonnet-4-5 • medium',
  ].join('\n')
}

describe('P3-2 & P3-3: pi spinner Enter suppression and rewind-resend screen-state confirmation', () => {
  test('ensureSubmitted suppresses extra Enter while pi spinner is active', async () => {
    let enterPresses = 0
    const res = await ensureSubmitted(
      {
        readScreen: async () => piSpinnerScreen('deploy now'),
        pressEnter: async () => {
          enterPresses++
        },
        sleep: async () => {},
      },
      'deploy now',
      {
        engine: 'pi',
        settleMs: 10,
        tries: 3,
        watchMs: 10,
        pollMs: 5,
      },
    )
    expect(enterPresses).toBe(0)
    expect(res).toEqual({ retried: false, attempts: 0 })
  })

  test('rewind-resend fails loudly when stopWorkingTerminal times out instead of rewinding a busy agent', async () => {
    const busyTerminal = makeBaseTerminal({
      address: 't-busy',
      cwd: '/tmp/repo',
      state: 'live',
      engine: 'claude',
      argv: ['claude'],
      status: { app: 'claude', state: 'working' },
    })
    let rewindCalled = false
    const host: HerdrRewindResendHost = {
      client: {
        getSnapshot: () => ({ terminals: [busyTerminal] }),
        send: async () => ({ turn: 1, started: true, status: 'working' }),
        interrupt: async () => ({ outcome: 'sent', key: 'ctrl+c' }),
        put: async () => ({ path: '', bytes: 0 }),
        readScreen: async () => ({
          text: 'esc to interrupt\n',
          cols: 80,
          rows: 24,
        }),
      },
      supportedEngines: new Set(['claude']),
      resolveBinding: async () => ({
        kind: 'file',
        engine: 'claude',
        sessionId: 'sess-1',
        path: '/tmp/sess-1.jsonl',
        source: 'label',
      }),
      executeConversationRewind: async () => {
        rewindCalled = true
        return {
          ok: true,
          terminal: busyTerminal,
          mode: 'conversation',
          text: 'old',
        }
      },
      sleep: async (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 5))),
      stopWaitTimeoutMs: 25,
      resendInitialSettleMs: 900,
      resendReadyTimeoutMs: 500,
    }

    const result = await runHerdrRewindForResend(host, {
      terminal: 't-busy',
      messageId: 'm1',
      text: 'retry prompt',
      stopIfWorking: true,
    })

    expect(rewindCalled).toBe(false)
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.rewound).toBe(false)
      expect(result.code).toBe('agent_busy')
    }
  })

  test('rewind-resend confirms settled screen state via classifyTerminalScreen without a blind 900ms sleep', async () => {
    const readyTerminal = makeBaseTerminal({
      address: 't-ready',
      cwd: '/tmp/repo',
      state: 'live',
      engine: 'claude',
      argv: ['claude'],
      status: { app: 'claude', state: 'idle' },
    })
    const sleeps: number[] = []
    const sentTexts: string[] = []
    let screenReads = 0
    const claudeReadyScreen = [
      '────────────────────────────────────────',
      '❯ ',
      '────────────────────────────────────────',
      '? for shortcuts',
    ].join('\n')

    const host: HerdrRewindResendHost = {
      client: {
        getSnapshot: () => ({ terminals: [readyTerminal] }),
        send: async (_addr, text) => {
          sentTexts.push(text)
          return { turn: 2, started: true, status: 'working' }
        },
        interrupt: async () => ({ outcome: 'sent', key: 'ctrl+c' }),
        put: async () => ({ path: '', bytes: 0 }),
        readScreen: async () => {
          screenReads++
          return { text: claudeReadyScreen, cols: 80, rows: 24 }
        },
      },
      supportedEngines: new Set(['claude']),
      resolveBinding: async () => ({
        kind: 'file',
        engine: 'claude',
        sessionId: 'sess-2',
        path: '/tmp/sess-2.jsonl',
        source: 'label',
      }),
      executeConversationRewind: async () => ({
        ok: true,
        terminal: readyTerminal,
        mode: 'conversation',
        text: 'old',
      }),
      sleep: async (ms) => {
        sleeps.push(ms)
      },
      stopWaitTimeoutMs: 500,
      resendInitialSettleMs: 900,
      resendReadyTimeoutMs: 1_000,
    }

    const result = await runHerdrRewindForResend(host, {
      terminal: 't-ready',
      messageId: 'm1',
      text: 'retry prompt',
    })

    expect(result.ok).toBe(true)
    expect(sentTexts).toEqual(['retry prompt'])
    expect(screenReads).toBeGreaterThan(0)
    expect(sleeps).not.toContain(900)
  })

  test('rewind-resend fails loudly when a newly booted terminal never leaves booting state before timeout', async () => {
    const bootingTerminal = makeBaseTerminal({
      address: 't-booting',
      cwd: '/tmp/repo',
      state: 'live',
      engine: 'codex',
      argv: ['codex'],
      status: null,
    })
    let sendCount = 0
    const host: HerdrRewindResendHost = {
      client: {
        getSnapshot: () => ({ terminals: [bootingTerminal] }),
        send: async () => {
          sendCount++
          return { turn: 1, started: true, status: 'working' }
        },
        interrupt: async () => ({ outcome: 'sent', key: 'ctrl+c' }),
        put: async () => ({ path: '', bytes: 0 }),
        readScreen: async () => ({ text: '', cols: 80, rows: 24 }),
      },
      supportedEngines: new Set(['codex']),
      resolveBinding: async () => ({
        kind: 'file',
        engine: 'codex',
        sessionId: 'sess-boot',
        path: '/tmp/sess-boot.jsonl',
        source: 'label',
      }),
      executeConversationRewind: async () => ({
        ok: true,
        terminal: bootingTerminal,
        replacedTerminal: 't-old',
        mode: 'conversation',
        text: 'old',
      }),
      sleep: async (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 5))),
      stopWaitTimeoutMs: 50,
      resendInitialSettleMs: 0,
      resendReadyTimeoutMs: 30,
    }

    const res = await runHerdrRewindForResend(host, {
      terminal: 't-booting',
      messageId: 'm1',
      text: 'retry after boot',
    })
    expect(sendCount).toBe(0)
    expect(res.ok).toBe(false)
    if (!res.ok) {
      expect(res.code).toBe('send_failed')
      expect(res.message).toContain('booting')
    }
  })
})
