import { describe, expect, test } from 'bun:test'
import type { HerdrClient } from '../src/main/herdr/client.ts'
import {
  dispatchHerdrRequest,
  HerdrAttachRegistry,
  type HerdrDispatchExtras,
  type HerdrIpcSender,
} from '../src/main/herdr/ipc-dispatch.ts'
import { SeenTracker } from '../src/main/herdr/labels.ts'
import type { HerdrTranscriptService } from '../src/main/herdr/transcript-service.ts'
import type { HerdrSnapshot, HerdrTerminal } from '../src/shared/herdr.ts'

function makeTerminal(overrides: Partial<HerdrTerminal> = {}): HerdrTerminal {
  return {
    address: 't1',
    state: 'live',
    machine: null,
    cwd: '/repo',
    argv: ['vela'],
    cols: 120,
    rows: 40,
    created_ms: 1_700_000_000_000,
    pid: 1001,
    foreground: {
      pid: 1002,
      name: 'vela',
      argv: ['vela'],
      cwd: '/repo',
    },
    labels: { 'vela.gui_launch': '1' },
    status: { state: 'idle', app: 'vela' },
    records: {},
    turn: 1,
    first_message: null,
    finished_ms: null,
    ...overrides,
  }
}

function makeHarness(terminals: HerdrTerminal[]) {
  const client = {
    getSnapshot: () =>
      ({
        connection: 'connected',
        socketPath: '/tmp/test-herdr.sock',
        docs: {},
        templates: [],
        herdrAppAvailable: false,
        sessionTitles: {},
        terminals,
      }) as unknown as HerdrSnapshot,
  } as unknown as HerdrClient
  const seen = new SeenTracker<HerdrTerminal>(async () => terminals[0]!)
  const registry = new HerdrAttachRegistry()
  const sender: HerdrIpcSender = {
    id: 1,
    isDestroyed: () => false,
    sendEvent: () => {},
  }
  return { client, seen, registry, sender }
}

describe('dispatchHerdrRequest restartTerminal IPC routing', () => {
  test('routes restartTerminal through dispatchHerdrCoreRequest, returns result, and cleans up replaced terminal state', async () => {
    const oldTerminal = makeTerminal({ address: 't1' })
    const newTerminal = makeTerminal({ address: 't2', pid: 2002 })
    const { client, seen, registry, sender } = makeHarness([oldTerminal])

    const calls: string[] = []
    const origEvict = registry.evictParked.bind(registry)
    registry.evictParked = (address: string) => {
      calls.push(`evictParked:${address}`)
      origEvict(address)
    }

    const transcriptService = {
      markTerminalClosed: (address: string) => {
        calls.push(`markTerminalClosed:${address}`)
      },
    } as unknown as HerdrTranscriptService

    const extras: HerdrDispatchExtras = {
      permissionService: {
        getPermissionState: async () => {
          throw new Error('not expected')
        },
        setPermissionMode: async () => {
          throw new Error('not expected')
        },
        restartTerminal: async (address: string) => {
          calls.push(`restartTerminal:${address}`)
          return {
            ok: true as const,
            terminal: newTerminal,
            sessionId: 'sess-restarted',
          }
        },
      },
      transportRetryService: {
        cancel: (address: string) => {
          calls.push(`retryCancel:${address}`)
        },
      } as unknown as HerdrDispatchExtras['transportRetryService'],
      snoozeService: {
        cancelOnManualInput: (address: string) => {
          calls.push(`snoozeCancel:${address}`)
        },
        forgetTerminal: (address: string) => {
          calls.push(`snoozeForget:${address}`)
        },
      } as unknown as HerdrDispatchExtras['snoozeService'],
      sleepService: {
        forgetTerminal: (address: string) => {
          calls.push(`sleepForget:${address}`)
        },
      } as unknown as HerdrDispatchExtras['sleepService'],
      disconnectedService: {
        forgetTerminal: (address: string) => {
          calls.push(`disconnectedForget:${address}`)
        },
      } as unknown as HerdrDispatchExtras['disconnectedService'],
    }

    const result = await dispatchHerdrRequest(
      client,
      seen,
      registry,
      sender,
      { method: 'restartTerminal', terminal: 't1' },
      transcriptService,
      extras,
    )

    expect(result).toEqual({
      ok: true,
      terminal: newTerminal,
      sessionId: 'sess-restarted',
    })
    expect(calls).toEqual([
      'retryCancel:t1',
      'snoozeCancel:t1',
      'restartTerminal:t1',
      'evictParked:t1',
      'sleepForget:t1',
      'snoozeForget:t1',
      'disconnectedForget:t1',
      'markTerminalClosed:t1',
    ])
  })

  test('returns structured failure when permissionService.restartTerminal is unavailable and rejects invalid terminal names', async () => {
    const t1 = makeTerminal({ address: 't1' })
    const { client, seen, registry, sender } = makeHarness([t1])

    const unavailable = await dispatchHerdrRequest(
      client,
      seen,
      registry,
      sender,
      { method: 'restartTerminal', terminal: 't1' },
    )
    expect(unavailable).toMatchObject({
      ok: false,
      code: 'failed',
    })

    await expect(
      dispatchHerdrRequest(client, seen, registry, sender, {
        method: 'restartTerminal',
        terminal: 'bad\nterm',
      }),
    ).rejects.toThrow(TypeError)
  })
})
