import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { openDatabase } from '../../../src/db/index.ts'
import type { ExtensionAPI } from '../../../src/driver/extensions/types.ts'
import { startCallbackServer } from '../../../src/providers/auth/oauth/callback-server.ts'
import { RuntimeWebhookReceiver } from '../../../src/runtime/webhooks/event-receiver.ts'
import { createRuntime } from '../../../src/runtime-sdk.ts'
import { openGuestHttpsRouter } from '../../../src/shared/docker-guest-https-router.ts'
import { silentLogger } from '../../../src/shared/logger.ts'
import {
  createFauxModel,
  fauxHang,
  fauxToolCall,
} from '../../../src/testing/core/index.ts'
import {
  createCleanupTracker,
  waitFor,
} from '../../support/runtime-fixtures.ts'

const tracker = createCleanupTracker('vela-http-abort-')
afterEach(() => tracker.run())

describe('P3-6: Core HTTP nosniff headers and aborted discoveredTools prompt-cache guard', () => {
  test('oauth callback-server, webhook event-receiver, and docker guest router emit X-Content-Type-Options: nosniff', async () => {
    const abort = new AbortController()
    const callback = await startCallbackServer({
      providerName: 'TestProvider',
      host: '127.0.0.1',
      port: 0,
      path: '/oauth/callback',
      complete: async () => 'ok',
      signal: abort.signal,
    })
    tracker.add(() => callback.close())

    const cbRes = await fetch(
      `${callback.redirectUri.replace('/oauth/callback', '/missing')}`,
    )
    expect(cbRes.status).toBe(404)
    expect(cbRes.headers.get('x-content-type-options')).toBe('nosniff')

    const receiver = new RuntimeWebhookReceiver(
      { port: 0, generic: { secret: 'test-secret-1234', source: 'ci' } },
      () => {},
      silentLogger,
    )
    await receiver.start()
    tracker.add(() => receiver.stop())

    const whRes = await fetch(
      `http://127.0.0.1:${receiver.port}/events/generic`,
      {
        method: 'GET',
      },
    )
    expect(whRes.status).toBe(405)
    expect(whRes.headers.get('x-content-type-options')).toBe('nosniff')

    // Sibling local HTTP server: docker-guest-https-router
    const router = await openGuestHttpsRouter({ url: 'http://127.0.0.1:1' }, [])
    tracker.add(() => router.close())
    const routerRes = await fetch(`${router.url}/`)
    expect(routerRes.status).toBe(403)
    expect(routerRes.headers.get('x-content-type-options')).toBe('nosniff')
  })

  test('runtime-adapter skips committing uncommitted discoveredTools when controller.signal is aborted', async () => {
    const root = tracker.tempDir('vela-abort-tools-')
    const agentDir = join(root, 'agent')
    const projDir = join(root, 'proj')
    mkdirSync(agentDir, { recursive: true })
    mkdirSync(projDir, { recursive: true })

    let interceptedToolSearch = false
    let runtimeRef: ReturnType<typeof createRuntime> | null = null

    const model = createFauxModel({
      responses: [
        fauxToolCall('tool_search', { query: 'custom_deferred' }),
        () => fauxHang('should not proceed after abort'),
      ],
    })

    function deferredExt(api: ExtensionAPI) {
      api.registerTool({
        name: 'custom_deferred_tool',
        description: 'Deferred test tool for abort prompt cache check',
        exposure: 'deferred',
        inputSchema: z.object({}),
        execute: async () => 'ok',
      })
      api.on('tool_result', async (ev) => {
        if (ev.toolName === 'tool_search') {
          interceptedToolSearch = true
          void runtimeRef?.stop('s-abort-tools')
          await Bun.sleep(20)
        }
      })
    }

    const db = openDatabase({ path: join(root, 'vela.db') })
    const runtime = createRuntime({
      agentDir,
      db,
      defaultModel: model,
      extensions: [deferredExt],
      mcp: false,
      trustOverride: () => true,
    })
    runtimeRef = runtime
    tracker.add(async () => {
      await runtime.dispose()
      db.close()
    })

    let finishedStatus: string | undefined
    const unsub = runtime.events.subscribe((ev) => {
      if (ev.type === 'run_finished' && ev.sessionId === 's-abort-tools') {
        finishedStatus = ev.status
      }
    })
    tracker.add(() => unsub())

    await runtime.ready()
    await runtime.sessions.create({
      id: 's-abort-tools',
      kind: 'work',
      location: { environment: 'local', cwd: projDir },
    })
    await runtime.prompt('s-abort-tools', {
      text: 'find deferred tool then abort',
    })
    await waitFor(
      () => interceptedToolSearch,
      'tool_result interception during tool_search',
    )
    await runtime.waitForIdle('s-abort-tools')

    expect(finishedStatus).toBe('stopped')
    const row = db.get<{ discovered_tools_json: string | null }>(
      'SELECT discovered_tools_json FROM sessions WHERE id = ?',
      's-abort-tools',
    )
    expect(row?.discovered_tools_json ?? null).toBeNull()
  })
})
