import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createBridgeServer } from '../../src/bridge/server.ts'
import {
  FakeHerdrCore,
  makeTerminalRecord,
  waitFor,
} from '../herdr-fake-core.ts'
import { openProjectsBridgeWs } from './bridge-projects-helper.ts'

const scratchDirs: string[] = []
const cleanupFns: Array<() => Promise<void> | void> = []

function makeShortTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  scratchDirs.push(dir)
  return dir
}

afterEach(async () => {
  for (const fn of cleanupFns.splice(0).reverse()) await fn()
  for (const dir of scratchDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('Headless Mobile Bridge ProjectRuntime PID lock (Slice F2)', () => {
  test('headless enableProjects starts ProjectRuntime without projects.sock and respects single-controller PID lock cleanly', async () => {
    const root = makeShortTempDir('vp-f2-lock-')
    const agentDir = join(root, 'a')
    const core = new FakeHerdrCore()
    cleanupFns.push(() => core.close())
    await core.listen()

    // Bridge #1 owns the single-controller PID lock (no legacy projects.sock / controller token file)
    const bridge1 = await createBridgeServer({
      host: '127.0.0.1',
      port: 0,
      serverName: 'Headless Primary',
      configOptions: { configPath: join(root, 'bridge1.json') },
      herdrOptions: { socketPath: core.socketPath, home: root },
      userDataDir: root,
      velaAgentDir: agentDir,
      enableProjects: true,
      heartbeatIntervalMs: 0,
    })
    cleanupFns.push(() => bridge1.dispose())
    expect(bridge1.isProjectsEnabled()).toBe(true)
    expect(bridge1.projectRuntime).not.toBeNull()
    expect(existsSync(join(agentDir, 'projects.sock'))).toBe(false)
    expect(existsSync(join(agentDir, '.projects-controller.token'))).toBe(false)

    const ws1 = await openProjectsBridgeWs(bridge1, cleanupFns)
    const created = await ws1.request('projects', {
      method: 'createProject',
      name: 'Headless Project',
      slug: 'headless',
    })
    expect(created.ok).toBe(true)

    // Retired POST /v1/projects/rpc returns 404 while POST /v1/projects/mcp enforces auth (401 without Bearer)
    const deadRpcRes = await fetch(`${bridge1.baseUrl}/v1/projects/rpc`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ method: 'listProjects' }),
    })
    expect(deadRpcRes.status).toBe(404)
    const unauthMcpRes = await fetch(`${bridge1.baseUrl}/v1/projects/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    })
    expect(unauthMcpRes.status).toBe(401)

    // Bridge #2 pointing at the SAME agentDir MUST NOT steal the live PID lock!
    const lockErrors: string[] = []
    const bridge2 = await createBridgeServer({
      host: '127.0.0.1',
      port: 0,
      serverName: 'Headless Secondary',
      configOptions: { configPath: join(root, 'bridge2.json') },
      herdrOptions: { socketPath: core.socketPath, home: root },
      userDataDir: root,
      velaAgentDir: agentDir,
      enableProjects: true,
      heartbeatIntervalMs: 0,
      onError: (ctx, err) => {
        if (ctx === 'projects:lock') {
          lockErrors.push(err instanceof Error ? err.message : String(err))
        }
      },
    })
    cleanupFns.push(() => bridge2.dispose())

    expect(lockErrors.length).toBe(1)
    expect(lockErrors[0]).toContain('Another live Vela Projects controller')
    expect(bridge2.isProjectsEnabled()).toBe(false)
    expect(bridge2.projectRuntime).toBeNull()

    const ws2 = await openProjectsBridgeWs(bridge2, cleanupFns)
    const deniedProjects = await ws2.request('projects', {
      method: 'listProjects',
    })
    expect(deniedProjects.ok).toBe(false)
    if (!deniedProjects.ok) {
      expect(deniedProjects.error.code).toBe('not_configured')
    }
    await ws2.close()
    await bridge2.dispose()

    // Disposing Bridge #1 releases the PID lock cleanly so Bridge #3 can acquire it
    await ws1.close()
    await bridge1.dispose()

    const bridge3 = await createBridgeServer({
      host: '127.0.0.1',
      port: 0,
      serverName: 'Headless Takeover',
      configOptions: { configPath: join(root, 'bridge3.json') },
      herdrOptions: { socketPath: core.socketPath, home: root },
      userDataDir: root,
      velaAgentDir: agentDir,
      enableProjects: true,
      heartbeatIntervalMs: 0,
    })
    cleanupFns.push(() => bridge3.dispose())
    expect(bridge3.isProjectsEnabled()).toBe(true)

    const ws3 = await openProjectsBridgeWs(bridge3, cleanupFns)
    const listedAfterTakeover = await ws3.request('projects', {
      method: 'listProjects',
    })
    expect(listedAfterTakeover.ok).toBe(true)
    expect(
      (listedAfterTakeover.data as Array<{ slug: string }>).map((p) => p.slug),
    ).toEqual(['headless'])
    await ws3.close()
  })

  test('headless approval adapter preserves transcript alignment (readPendingCalls) for scrolled Claude AskUserQuestion prompts', async () => {
    const root = makeShortTempDir('vp-f2-ask-')
    const agentDir = join(root, 'a')
    const core = new FakeHerdrCore()
    cleanupFns.push(() => core.close())
    core.terminals.set(
      't-ask',
      makeTerminalRecord('t-ask', {
        engine: 'claude',
        cwd: root,
        turn: 4,
        status: { state: 'done', app: 'claude-code' },
        foreground: { pid: 500, name: 'claude', argv: ['claude'], cwd: root },
        labels: {
          'vela.project': 'ask-proj',
          'vela.role': 'thread',
          'vela.thread': 'thr_ask',
          'vela.session': 'claude:id:sess-ask-1',
        },
      }),
    )
    await core.listen()

    const bridge = await createBridgeServer({
      host: '127.0.0.1',
      port: 0,
      serverName: 'Headless Ask Alignment',
      configOptions: { configPath: join(root, 'bridge.json') },
      herdrOptions: { socketPath: core.socketPath, home: root },
      userDataDir: root,
      velaAgentDir: agentDir,
      enableProjects: true,
      heartbeatIntervalMs: 0,
    })
    cleanupFns.push(() => bridge.dispose())

    await waitFor(
      () => bridge.runtime.client.getSnapshot().connection === 'connected',
      3000,
      'bridge connected to fake hc',
    )

    // Seed project + thread backed by t-ask
    await bridge.projectRuntime!.createProject({
      name: 'Ask Alignment',
      slug: 'ask-proj',
    })
    await bridge.projectRuntime!.store.upsertThread('ask-proj', {
      id: 'thr_ask',
      title: 'Scrolled Ask Thread',
      terminalAddress: 't-ask',
      machine: null,
      engine: 'claude',
      status: 'working',
      pinned: false,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    })

    // Partially scrolled screen without hint row — requires readPendingCalls transcript alignment
    bridge.runtime.client.readScreen = async () => ({
      text: 'Which database adapter should we use?\n1. SQLite',
      complete: true,
      how: 'screen',
      why: null,
    })
    bridge.runtime.transcriptService.getTranscript = async (address) => ({
      terminal: address,
      binding: {
        kind: 'file',
        engine: 'claude',
        sessionId: 'sess-ask-1',
        source: 'label',
      },
      messages: [
        {
          id: 'm1',
          sessionId: 'sess-ask-1',
          role: 'assistant',
          text: '',
          createdAt: new Date().toISOString(),
          tools: [
            {
              id: 'tu-ask-1',
              name: 'AskUserQuestion',
              status: 'pending',
              input: {
                questions: [
                  {
                    header: 'Storage',
                    question: 'Which database adapter should we use?',
                    options: [
                      { label: 'SQLite', description: 'Zero-config local DB' },
                      {
                        label: 'Postgres',
                        description: 'Production cluster',
                      },
                    ],
                  },
                ],
              },
            },
          ],
        },
      ],
      hasEarlier: false,
      totalLines: 1,
    })

    const ws = await openProjectsBridgeWs(bridge, cleanupFns)
    const approvalRes = await ws.request('projects', {
      method: 'getApproval',
      projectSlug: 'ask-proj',
      threadId: 'thr_ask',
      probeUnreported: true,
    })
    expect(approvalRes.ok).toBe(true)
    expect(approvalRes.data).not.toBeNull()
    const approval = approvalRes.data as {
      version: number
      promptFingerprint: string
      snapshot: {
        unreported?: boolean
        statusKind: string
        promptKey?: string
        parsed: {
          mode: string
          fromCall?: boolean
          header?: string
          title: string
          options?: Array<{ label: string; detail?: string }>
        }
      }
    }
    expect(approval.snapshot.unreported).toBe(true)
    expect(approval.snapshot.statusKind).toBe('question')
    expect(approval.snapshot.parsed.fromCall).toBe(true)
    expect(approval.snapshot.parsed.header).toBe('Storage')
    expect(approval.snapshot.parsed.options?.map((o) => o.label)).toEqual([
      'SQLite',
      'Postgres',
      'Type something.',
      'Chat about this',
    ])
    expect(approval.snapshot.parsed.options?.[1]?.detail).toBe(
      'Production cluster',
    )

    const resolveRes = await ws.request('projects', {
      method: 'resolveApproval',
      projectSlug: 'ask-proj',
      threadId: 'thr_ask',
      expectedVersion: approval.version,
      promptFingerprint: approval.promptFingerprint,
      expectedForegroundPid: 500,
      expectedTurn: 4,
      expectedPromptKey: approval.snapshot.promptKey,
      allowUnreported: true,
      action: { kind: 'select', optionIndex: 1 },
    })
    expect(resolveRes.ok).toBe(true)
    await ws.close()
  })
})
