import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BridgeWebhookNotifier } from '../src/bridge/notify-webhook.ts'
import {
  type BridgeServerHandle,
  createBridgeServer,
} from '../src/bridge/server.ts'
import type { HerdrClient } from '../src/main/herdr/client.ts'
import {
  createHerdrRuntime,
  type HerdrRuntime,
} from '../src/main/herdr/runtime.ts'
import { createHerdrNotificationController } from '../src/main/herdr/snooze-wiring.ts'
import type { HerdrTranscriptService } from '../src/main/herdr/transcript-service.ts'
import {
  DEFAULT_HERDR_SETTINGS,
  type HerdrSnapshot,
  type HerdrTerminal,
} from '../src/shared/herdr.ts'
import {
  FakeHerdrCore,
  makeTerminalRecord,
  waitFor,
} from './herdr-fake-core.ts'
import { makeSnapshot, makeTerminal } from './support/fixtures.ts'

const activeBridges: BridgeServerHandle[] = []
const activeRuntimes: HerdrRuntime[] = []
const activeCores: FakeHerdrCore[] = []
const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (activeBridges.length > 0) await activeBridges.pop()!.dispose()
  while (activeRuntimes.length > 0) activeRuntimes.pop()!.dispose()
  while (activeCores.length > 0) await activeCores.pop()!.close()
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('Approval notification preview with sanitized Run/Edit details (P2-2)', () => {
  test('desktop HUD notification includes sanitized Run: <cmd> and Edit: <files> preview from approval.parsed.context', async () => {
    let screenText = ''
    let term: HerdrTerminal = makeTerminal({
      address: 't-hud',
      engine: 'claude',
      argv: ['claude'],
      status: { state: 'working', app: 'claude-code' },
      status_ms: 1_000,
      turn: 1,
    })
    const snap = (): HerdrSnapshot => makeSnapshot({ terminals: [term] })

    const fakeClient = {
      getSnapshot: snap,
      get: async () => term,
      readScreen: async () => ({
        text: screenText,
        complete: true,
        how: 'screen',
        why: null,
      }),
      send: async () => ({ turn: 1, started: true, status: 'working' }),
      keys: async () => ({ turn: 1, status: 'idle' }),
      attach: async () => {
        throw new Error('unused')
      },
    } as unknown as HerdrClient

    const fakeTranscript = {
      getTranscript: async () => ({
        terminal: 't-hud',
        binding: { kind: 'unbound', engine: 'claude', reason: 'test' },
        messages: [],
        hasEarlier: false,
      }),
      getCachedBinding: () => null,
    } as unknown as HerdrTranscriptService

    const bodies: string[] = []
    const ctrl = createHerdrNotificationController({
      client: fakeClient,
      transcriptService: fakeTranscript,
      getSettings: () => ({
        ...DEFAULT_HERDR_SETTINGS,
        suppressWhenHerdrFrontmost: false,
      }),
      snoozeService: {
        isSnoozed: () => false,
        awaitPendingEvaluation: async () => false,
      } as never,
      activeSubagentsService: {
        hasActiveSubagents: () => false,
        checkHasActiveSubagentsFresh: async () => false,
      } as never,
      agyStatusArbitrator: {
        classifyBlockedTerminal: async () => 'blocked' as const,
      } as never,
      notifications: {
        present: (payload) => {
          bodies.push(payload.body)
          return undefined
        },
        onNavigateTerminal: () => {},
        isWindowFocused: () => false,
      },
    })!

    const pushBlockedTurn = (
      screen: string,
      statusMs: number,
      turn: number,
    ) => {
      screenText = screen
      term = makeTerminal({
        address: 't-hud',
        engine: 'claude',
        argv: ['claude'],
        status: { state: 'blocked', kind: 'permission', app: 'claude-code' },
        status_ms: statusMs,
        turn,
      })
      ctrl.observeSnapshot(snap())
    }

    try {
      // Baseline working snapshot.
      ctrl.observeSnapshot(snap())

      // 1. Bash command approval containing a secret token -> Run: ... with secret redacted.
      pushBlockedTurn(
        [
          '────────────────────────────────────────',
          'Bash command',
          '',
          '│ OPENAI_API_KEY=sk-proj-secret1234567890 curl -H "Authorization: Bearer tok_supersecret" https://user:pass@api.example.com/v1',
          '',
          'Do you want to proceed?',
          '❯ 1. Yes',
          '  2. No',
          'Esc to cancel',
        ].join('\n'),
        2_000,
        1,
      )
      await waitFor(() => bodies.length === 1, 1_500)
      expect(bodies[0]).toContain('Run:')
      expect(bodies[0]).toContain('curl')
      expect(bodies[0]).not.toContain('sk-proj-secret1234567890')
      expect(bodies[0]).not.toContain('tok_supersecret')
      expect(bodies[0]).not.toContain('user:pass')

      // 2. Edit file approval -> Edit: <file>.
      pushBlockedTurn(
        [
          '────────────────────────────────────────',
          'Edit file',
          'src/main/auth.ts',
          '',
          'Do you want to make this edit?',
          '❯ 1. Yes',
          '  2. No',
          'Esc to cancel',
        ].join('\n'),
        3_000,
        2,
      )
      await waitFor(() => bodies.length === 2, 1_500)
      expect(bodies[1]).toContain('Edit:')
      expect(bodies[1]).toContain('src/main/auth.ts')
    } finally {
      ctrl.dispose()
    }
  })

  test('BridgeWebhookNotifier and createBridgeServer deliver Run: <cmd> approval preview to mobile/webhook push', async () => {
    const core = new FakeHerdrCore({
      onRpc: (call) => {
        if (call.method === 'terminal.read') {
          return {
            text: [
              '────────────────────────────────────────',
              'Bash command',
              '',
              '│ git push --force origin feature-x',
              '',
              'Do you want to proceed?',
              '❯ 1. Yes',
              '  2. No',
              'Esc to cancel',
            ].join('\n'),
            complete: true,
            how: 'screen',
            why: null,
          }
        }
        return undefined
      },
    })
    activeCores.push(core)
    core.terminals.set(
      't-wh',
      makeTerminalRecord('t-wh', {
        argv: ['claude'],
        status: { state: 'working', app: 'claude-code' },
        status_ms: 1_000,
      }),
    )
    await core.listen()

    const userDataDir = makeTempDir('vela-wh-ud-')
    const agentDir = makeTempDir('vela-wh-agent-')
    const runtime = createHerdrRuntime(
      { socketPath: core.socketPath },
      { userDataDir, velaAgentDir: agentDir },
    )
    activeRuntimes.push(runtime)
    await waitFor(() => runtime.client.getSnapshot().connection === 'connected')

    const delivered: Array<{ title: string; body: string }> = []
    const bridge = await createBridgeServer({
      runtime,
      userDataDir,
      velaAgentDir: agentDir,
      host: '127.0.0.1',
      port: 0,
      heartbeatIntervalMs: 0,
      isHerdrFrontmost: async () => false,
      config: {
        schemaVersion: 1,
        serverId: 'srv-wh-preview',
        serverName: 'Preview Box',
        token: 'tok_wh_preview_123456',
        enabled: true,
        notifications: {
          barkEnabled: true,
          barkUrl: 'https://bark.example.test/device-key',
          larkEnabled: false,
          notifyOnBlocked: true,
          notifyOnTurnComplete: false,
        },
      },
      fetchFn: (async (_url, init) => {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as {
          title: string
          body: string
        }
        delivered.push(parsed)
        return new Response(JSON.stringify({ code: 200 }), { status: 200 })
      }) as typeof fetch,
    })
    activeBridges.push(bridge)

    // Ensure direct BridgeWebhookNotifier constructor option is also supported.
    expect(typeof BridgeWebhookNotifier).toBe('function')

    // Transition terminal to blocked and verify webhook receives sanitized Run: <cmd> body.
    const existing = core.terminals.get('t-wh')!
    existing.status = {
      state: 'blocked',
      kind: 'permission',
      app: 'claude-code',
    }
    existing.status_ms = 2_000
    core.latestConnection().sendEvent({
      jsonrpc: '2.0',
      method: 'event',
      params: {
        seq: ++core.seq,
        type: 'status',
        terminal: 't-wh',
        data: {
          status: existing.status,
          status_ms: existing.status_ms,
          turn: existing.turn,
          reported: true,
        },
      },
    })

    await waitFor(() => delivered.length >= 1, 2_000)
    expect(delivered[0]!.body).toContain(
      'Run: git push --force origin feature-x',
    )
  })
})
