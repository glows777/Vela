import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type BridgeServer, createBridgeServer } from '../src/bridge/server.ts'
import { RemoteHostBridgeClient } from '../src/main/remote-hosts/bridge-client.ts'
import { createRemoteHerdrProxy } from '../src/main/remote-hosts/herdr-proxy.ts'
import type { RemoteHostRegistry } from '../src/main/remote-hosts/registry.ts'
import { TranscriptRefetchGuard } from '../src/renderer/conversation-chrome/transcript-refetch-guard.ts'
import type { Message } from '../src/shared/bridge-messages.ts'
import type {
  HerdrSnapshot,
  HerdrTranscriptState,
} from '../src/shared/herdr.ts'
import {
  FakeHerdrCore,
  makeTerminalRecord,
  waitFor,
} from './herdr-fake-core.ts'
import { cleanupTrackedTempDirs } from './support/fixtures.ts'

const activeClients: RemoteHostBridgeClient[] = []
const activeBridges: BridgeServer[] = []
const activeCores: FakeHerdrCore[] = []
const tempDirs: string[] = []

afterEach(async () => {
  for (const c of activeClients.splice(0)) c.dispose()
  for (const b of activeBridges.splice(0)) await b.dispose()
  for (const core of activeCores.splice(0)) await core.close()
  cleanupTrackedTempDirs(tempDirs)
})

describe('P2-11: BridgeClient transient SendWait during reconnecting & herdr-proxy reconnect re-fetch retry', () => {
  test('bridge-client waits during reconnecting for write/send RPCs, succeeds once reconnected, and cancels on AbortSignal', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'vela-sendwait-')))
    tempDirs.push(dir)
    const core = new FakeHerdrCore()
    activeCores.push(core)
    core.terminals.set(
      't1',
      makeTerminalRecord('t1', {
        cwd: dir,
        argv: ['claude'],
        status: { state: 'idle', app: 'claude-code' },
        turn: 1,
      }),
    )
    await core.listen()

    const configPath = join(dir, 'mobile-bridge.json')
    const bridge1 = await createBridgeServer({
      host: '127.0.0.1',
      port: 0,
      serverName: 'SendWait Test',
      configOptions: { configPath },
      herdrOptions: { socketPath: core.socketPath, home: dir },
      velaAgentDir: join(dir, '.vela'),
      enableProjects: false,
    })
    activeBridges.push(bridge1)
    await waitFor(
      () => bridge1.runtime.client.getSnapshot().connection === 'connected',
      3_000,
      'bridge1 connected',
    )
    const port = bridge1.port
    const token = bridge1.getToken()

    const client = new RemoteHostBridgeClient({
      baseUrl: bridge1.baseUrl,
      token,
      reconnectBaseDelayMs: 60,
      reconnectMaxDelayMs: 120,
      random: () => 0.5,
      sendWaitMs: 3_000,
    } as never)
    activeClients.push(client)
    await client.connect()

    // Drop bridge1 so client enters 'reconnecting' state.
    await bridge1.dispose()
    activeBridges.pop()
    await waitFor(
      () => client.getStatus().state === 'reconnecting',
      3_000,
      'client enters reconnecting',
    )

    // 1. Stop/AbortSignal cancels a waiting send immediately.
    const abortCtrl = new AbortController()
    const cancelledSend = client.request(
      'herdr',
      { method: 'send', terminal: 't1', text: 'aborted during reconnect' },
      { signal: abortCtrl.signal } as never,
    )
    setTimeout(() => abortCtrl.abort(), 30)
    await expect(cancelledSend).rejects.toThrow(/abort|cancel/i)

    // 2. A send issued while reconnecting waits and succeeds once bridge2 binds the same port.
    const pendingSend = client.request('herdr', {
      method: 'send',
      terminal: 't1',
      text: 'hello after brief reconnect',
    })

    const bridge2 = await createBridgeServer({
      host: '127.0.0.1',
      port,
      serverName: 'SendWait Test',
      configOptions: { configPath },
      herdrOptions: { socketPath: core.socketPath, home: dir },
      velaAgentDir: join(dir, '.vela'),
      enableProjects: false,
    })
    activeBridges.push(bridge2)

    const sendRes = await pendingSend
    expect(sendRes).toBeDefined()
  })

  test('herdr-proxy retains reconnect re-fetch dirty flag on transient failure, retries with backoff, and emits transcript on success', async () => {
    let statusListener:
      | ((s: { state: string; error?: string }) => void)
      | undefined
    let connected = true
    let getTranscriptCalls = 0

    const fakeClient = {
      isConnected: () => connected,
      getSnapshot: () =>
        ({
          connection: 'connected',
          terminals: [],
          machines: [],
        }) as unknown as HerdrSnapshot,
      on: (event: string, fn: (...args: unknown[]) => void) => {
        if (event === 'status') {
          statusListener = fn as typeof statusListener
        }
        return () => {}
      },
      request: async (_scope: string, payload: Record<string, unknown>) => {
        if (payload.method === 'getTranscript') {
          getTranscriptCalls++
          if (getTranscriptCalls === 2) {
            throw new Error('transient reconnect blip')
          }
          return {
            terminal: String(payload.terminal),
            binding: {
              kind: 'file',
              engine: 'claude',
              sessionId: 's1',
              source: 'label',
            },
            messages: [
              {
                id: `m-${getTranscriptCalls}`,
                role: 'assistant',
                text: `synced-${getTranscriptCalls}`,
              },
            ],
            hasEarlier: false,
            totalLines: getTranscriptCalls,
          } satisfies HerdrTranscriptState<Message>
        }
        return null
      },
    }

    const summary = {
      id: 'host1',
      name: 'Host 1',
      baseUrl: 'http://127.0.0.1:4747',
      enabled: true,
      status: { state: 'connected' },
    }
    const fakeRegistry = {
      hasHost: (id: string) => id === 'host1',
      getSummary: (id: string) => (id === 'host1' ? summary : undefined),
      getClient: (id: string) => (id === 'host1' ? fakeClient : undefined),
      listSummaries: () => [summary],
      subscribe: () => () => {},
    } as unknown as RemoteHostRegistry

    const proxy = createRemoteHerdrProxy({
      registry: fakeRegistry,
      reconnectRetryBaseMs: 25,
      reconnectRetryMaxMs: 60,
    } as never)

    const emitted: HerdrTranscriptState<Message>[] = []
    proxy.subscribeTranscript((state) => emitted.push(state))

    // Start watching bridge:host1:t1 (call 1 succeeds).
    const initial = await proxy.interceptHerdrRequest(
      { id: 1, isDestroyed: () => false, sendEvent: () => {} },
      { method: 'getTranscript', terminal: 'bridge:host1:t1', watch: true },
      async () => {
        throw new Error('should not dispatch local')
      },
    )
    expect((initial as HerdrTranscriptState<Message>).terminal).toBe(
      'bridge:host1:t1',
    )

    // Disconnect then reconnect: call 2 fails transiently, backoff retries call 3 and emits transcript!
    connected = false
    statusListener?.({ state: 'reconnecting', error: 'drop' })
    connected = true
    statusListener?.({ state: 'connected' })

    await waitFor(
      () => emitted.some((s) => s.messages[0]?.text === 'synced-3'),
      2_000,
      'herdr-proxy retries getTranscript after transient reconnect failure and emits updated transcript',
    )
    expect(getTranscriptCalls).toBe(3)
    expect(emitted.at(-1)?.terminal).toBe('bridge:host1:t1')

    proxy.dispose()
  })

  test('TranscriptRefetchGuard keeps dirty flag until fetch succeeds, retries with backoff while visible, and halts when hidden/disposed', async () => {
    let attempts = 0
    const states: boolean[] = []
    const guard = new TranscriptRefetchGuard({
      baseDelayMs: 20,
      maxDelayMs: 40,
      maxAttempts: 4,
      onStateChange: (active) => states.push(active),
      runFetch: async () => {
        attempts += 1
        // First 2 attempts fail transiently; 3rd succeeds.
        return attempts >= 3
      },
    })

    guard.markHidden()
    expect(guard.isDirty()).toBe(true)
    guard.markVisible()

    await waitFor(
      () => !guard.isDirty() && attempts === 3,
      2_000,
      'TranscriptRefetchGuard clears dirty only after fetch succeeds',
    )
    expect(states.at(-1)).toBe(false)

    // Going hidden halts scheduled retries while retaining dirty=true for next visibility.
    let hiddenAttempts = 0
    const offscreenGuard = new TranscriptRefetchGuard({
      baseDelayMs: 30,
      maxDelayMs: 60,
      maxAttempts: 4,
      runFetch: async () => {
        hiddenAttempts += 1
        return false
      },
    })
    offscreenGuard.markHidden()
    offscreenGuard.markVisible()
    await waitFor(() => hiddenAttempts === 1, 1_000, 'first visible attempt')
    offscreenGuard.markHidden()
    await new Promise((r) => setTimeout(r, 90))
    expect(hiddenAttempts).toBe(1)
    expect(offscreenGuard.isDirty()).toBe(true)
    offscreenGuard.dispose()
    guard.dispose()
  })
})
