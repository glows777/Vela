import { describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { startIsolatedHerdrCore } from '../../../test/support/isolated-herdr.ts'
import { clientEnv } from '../../../test/support/loopback.ts'
import { ensurePiTelemetryExtensionFile } from '../src/main/herdr/adapters/pi/telemetry-extension.ts'
import { getHerdrApproval } from '../src/main/herdr/approval-service.ts'
import { HerdrClient } from '../src/main/herdr/client.ts'
import {
  dispatchHerdrRequest,
  HerdrAttachRegistry,
  type HerdrIpcSender,
} from '../src/main/herdr/ipc-dispatch.ts'
import { SeenTracker } from '../src/main/herdr/labels.ts'
import type { SessionBinding } from '../src/main/herdr/parsers/types.ts'
import {
  type HerdrPermissionClient,
  HerdrPermissionService,
  inspectTerminalPermissionState,
  permissionTierFromArgv,
} from '../src/main/herdr/permission-service.ts'
import { DEFAULT_HERDR_SETTINGS } from '../src/main/herdr/preferences.ts'
import { resolveHerdrSocket } from '../src/main/herdr/socket.ts'
import type {
  HerdrSnapshot,
  HerdrTerminal,
  HerdrTranscriptSearchHit,
} from '../src/shared/herdr.ts'
import {
  makeSnapshot as makeBaseSnapshot,
  makeTerminal as makeBaseTerminal,
} from './support/fixtures.ts'

function makeTerminal(overrides: Partial<HerdrTerminal> = {}): HerdrTerminal {
  return makeBaseTerminal({
    title: 'Claude',
    cwd: '/workspace/vela',
    pid: 100,
    rows: 36,
    turn: 2,
    status_ms: 1_700_000_050_000,
    foreground: {
      pid: 101,
      name: 'claude',
      argv: ['claude'],
      cwd: '/workspace/vela',
    },
    ...overrides,
  })
}

function makeSnapshot(terminals: HerdrTerminal[]): HerdrSnapshot {
  return makeBaseSnapshot(terminals, {
    socketPath: '/tmp/fake.sock',
    version: '0.1.23',
    features: [],
  })
}

async function waitFor<T>(
  predicate: () =>
    | Promise<T | false | null | undefined>
    | T
    | false
    | null
    | undefined,
  label: string,
  timeoutMs = 15_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await predicate()
    if (value) return value
    await Bun.sleep(40)
  }
  throw new Error(`Timed out waiting for: ${label}`)
}

describe('Permission tier inspection, switching, Ask default & live pi toggle', () => {
  test('defaults to Ask (bypassPermissionsByDefault === false) and accurately inspects argv/labels/transcripts across engines', () => {
    expect(DEFAULT_HERDR_SETTINGS.bypassPermissionsByDefault).toBe(false)

    // Argv parsing ignores flags after `--`.
    expect(
      permissionTierFromArgv('claude', [
        'claude',
        '--',
        '--dangerously-skip-permissions',
      ]),
    ).toBeNull()
    expect(
      permissionTierFromArgv('claude', [
        'claude',
        '--dangerously-skip-permissions',
      ]),
    ).toBe('bypass')
    expect(
      permissionTierFromArgv('claude', ['claude', '--permission-mode=auto']),
    ).toBe('auto')
    expect(permissionTierFromArgv('codex', ['codex', '--yolo'])).toBe('bypass')
    expect(
      permissionTierFromArgv('codex', ['codex', '-c', 'approval_policy=never']),
    ).toBe('bypass')
    expect(permissionTierFromArgv('agy', ['agy', '--mode', 'auto'])).toBe(
      'bypass',
    )

    // pi with telemetry extension -> live_label; bare pi without extension -> restart_resume.
    const piManaged = inspectTerminalPermissionState(
      makeTerminal({
        engine: 'pi',
        argv: ['pi', '-e', '/tmp/vela-pi-telemetry.mjs'],
        foreground: {
          pid: 2,
          name: 'pi',
          argv: ['pi', '-e', '/tmp/vela-pi-telemetry.mjs'],
          cwd: '/w',
        },
        labels: { 'vela.permission_mode': 'ask' },
      }),
    )
    expect(piManaged).toMatchObject({
      supported: true,
      tier: 'ask',
      source: 'label',
      switchMechanism: 'live_label',
      canSwitch: true,
    })

    const piBare = inspectTerminalPermissionState(
      makeTerminal({
        engine: 'pi',
        argv: ['pi'],
        foreground: { pid: 2, name: 'pi', argv: ['pi'], cwd: '/w' },
        labels: {},
      }),
    )
    expect(piBare).toMatchObject({
      supported: true,
      tier: 'bypass',
      source: 'default',
      switchMechanism: 'restart_resume',
      canSwitch: true,
    })

    // Vela is honest unsupported (never silently faked).
    const velaState = inspectTerminalPermissionState(
      makeTerminal({
        engine: 'vela',
        argv: ['vela'],
        foreground: { pid: 2, name: 'vela', argv: ['vela'], cwd: '/w' },
      }),
    )
    expect(velaState).toMatchObject({
      supported: false,
      switchMechanism: 'unsupported',
      canSwitch: false,
    })
  })

  test('HerdrPermissionService switches pi live via label, restarts claude/codex with resume or fresh turn-0 relaunch, and rejects blocked/busy/unbound/vela', async () => {
    const terminals = new Map<string, HerdrTerminal>()
    const labelCalls: Array<{
      address: string
      labels: Record<string, string>
    }> = []
    const killed: string[] = []
    const removed: string[] = []
    const ran: Array<{ argv: string[]; labels?: Record<string, string> }> = []
    let nextId = 100

    const client: HerdrPermissionClient = {
      getSnapshot: () => makeSnapshot([...terminals.values()]),
      get: async (addr) => {
        const t = terminals.get(addr)
        if (!t) throw new Error('missing')
        return t
      },
      label: async (addr, labels) => {
        labelCalls.push({ address: addr, labels })
        const cur = terminals.get(addr)!
        const next = { ...cur, labels: { ...cur.labels, ...labels } }
        terminals.set(addr, next)
        return next
      },
      kill: async (addr) => {
        killed.push(addr)
        return terminals.get(addr)!
      },
      rm: async (addr) => {
        removed.push(addr)
        terminals.delete(addr)
      },
      run: async (input) => {
        ran.push({ argv: [...input.argv], labels: input.labels })
        const addr = `t-${++nextId}`
        const created = makeTerminal({
          address: addr,
          argv: [...input.argv],
          labels: input.labels ?? {},
          foreground: {
            pid: nextId,
            name: input.argv[0] ?? 'claude',
            argv: [...input.argv],
            cwd: input.cwd ?? '/workspace/vela',
          },
        })
        terminals.set(addr, created)
        return created
      },
    }

    const bindings = new Map<string, SessionBinding>()
    const metaCounts = new Map<string, number>()

    const svc = new HerdrPermissionService({
      client,
      resolveActiveBinding: async (addr) => {
        const b = bindings.get(addr)
        return b ? { binding: b } : null
      },
      getCachedTranscriptMeta: (addr) => ({
        messageCount: metaCounts.get(addr) ?? 0,
      }),
      launchOptions: {
        home: '/tmp/vela-perm-test-home',
        env: { VELA_HERDR_SOCKET: '/tmp/non-default.sock' },
        idGenerator: () => '99999999-2222-4333-8444-555555555555',
      },
    })

    // 1. pi live_label switch: Ask -> Bypass -> Ask without restart!
    terminals.set(
      't-pi',
      makeTerminal({
        address: 't-pi',
        engine: 'pi',
        argv: ['pi', '-e', '/tmp/vela-pi-telemetry.mjs'],
        foreground: {
          pid: 10,
          name: 'pi',
          argv: ['pi', '-e', '/tmp/vela-pi-telemetry.mjs'],
          cwd: '/w',
        },
        labels: { 'vela.permission_mode': 'ask' },
      }),
    )
    const piToBypass = await svc.setPermissionMode({
      terminal: 't-pi',
      tier: 'bypass',
    })
    expect(piToBypass.ok).toBe(true)
    if (piToBypass.ok) {
      expect(piToBypass.appliedVia).toBe('live_label')
      expect(piToBypass.restarted).toBe(false)
      expect(piToBypass.terminal.labels['vela.permission_mode']).toBe('bypass')
    }
    expect(labelCalls.at(-1)?.labels).toEqual({
      'vela.permission_mode': 'bypass',
    })

    // 2. Claude with bound session -> restart_resume with --dangerously-skip-permissions + --resume!
    terminals.set(
      't-claude',
      makeTerminal({
        address: 't-claude',
        engine: 'claude',
        argv: ['claude'],
        turn: 3,
      }),
    )
    bindings.set('t-claude', {
      kind: 'file',
      engine: 'claude',
      path: '/tmp/claude.jsonl',
      sessionId: '11111111-2222-4333-8444-555555555555',
    })
    metaCounts.set('t-claude', 4)
    const claudeBypass = await svc.setPermissionMode({
      terminal: 't-claude',
      tier: 'bypass',
    })
    expect(claudeBypass.ok).toBe(true)
    if (claudeBypass.ok) {
      expect(claudeBypass.appliedVia).toBe('restart_resume')
      expect(claudeBypass.restarted).toBe(true)
      expect(claudeBypass.terminal.argv).toContain(
        '--dangerously-skip-permissions',
      )
      expect(claudeBypass.terminal.argv).toContain('--resume')
      expect(claudeBypass.terminal.argv).toContain(
        '11111111-2222-4333-8444-555555555555',
      )
    }
    expect(killed).toContain('t-claude')
    expect(removed).toContain('t-claude')

    // 3. Untouched turn-0 pre-first-message tab relaunches cleanly even without a session binding!
    terminals.set(
      't-fresh',
      makeTerminal({
        address: 't-fresh',
        engine: 'codex',
        argv: ['codex', '--no-daemon'],
        foreground: {
          pid: 20,
          name: 'codex',
          argv: ['codex', '--no-daemon'],
          cwd: '/w',
        },
        turn: 0,
        first_message: null,
      }),
    )
    metaCounts.set('t-fresh', 0)
    const freshSwitch = await svc.setPermissionMode({
      terminal: 't-fresh',
      tier: 'bypass',
    })
    expect(freshSwitch.ok).toBe(true)
    if (freshSwitch.ok) {
      expect(freshSwitch.restarted).toBe(true)
      expect(freshSwitch.terminal.argv).toContain(
        '--dangerously-bypass-approvals-and-sandbox',
      )
    }

    // 4. Rejects blocked, busy, unbound non-empty, and vela honestly.
    terminals.set(
      't-blocked',
      makeTerminal({
        address: 't-blocked',
        engine: 'claude',
        status: { state: 'blocked', app: 'claude-code' },
      }),
    )
    expect(
      await svc.setPermissionMode({ terminal: 't-blocked', tier: 'bypass' }),
    ).toMatchObject({ ok: false, code: 'blocked' })

    terminals.set(
      't-busy',
      makeTerminal({
        address: 't-busy',
        engine: 'claude',
        status: { state: 'working', app: 'claude-code' },
      }),
    )
    expect(
      await svc.setPermissionMode({ terminal: 't-busy', tier: 'bypass' }),
    ).toMatchObject({ ok: false, code: 'busy' })

    terminals.set(
      't-unbound',
      makeTerminal({
        address: 't-unbound',
        engine: 'claude',
        turn: 4,
      }),
    )
    metaCounts.set('t-unbound', 4)
    expect(
      await svc.setPermissionMode({ terminal: 't-unbound', tier: 'bypass' }),
    ).toMatchObject({ ok: false, code: 'no_session' })

    terminals.set(
      't-vela',
      makeTerminal({
        address: 't-vela',
        engine: 'vela',
        argv: ['vela'],
        foreground: { pid: 30, name: 'vela', argv: ['vela'], cwd: '/w' },
      }),
    )
    expect(
      await svc.setPermissionMode({ terminal: 't-vela', tier: 'bypass' }),
    ).toMatchObject({ ok: false, code: 'unsupported' })

    svc.dispose()
  })

  const piBin = Bun.which('pi')
  const hcBin = Bun.which('hc')

  test.skipIf(!piBin || !hcBin)(
    'real isolated hc + real pi toggles Ask -> Bypass -> Ask live via HerdrPermissionService without restarting pi',
    async () => {
      const isoHc = await startIsolatedHerdrCore({
        prefix: 'c4-pi-',
        explicitSocket: false,
        baseEnv: clientEnv(''),
        createdAt: import.meta.path,
      })
      if (!isoHc) return

      const { root, home, env: hcEnv } = isoHc
      let server: ReturnType<typeof Bun.serve> | null = null
      let client: HerdrClient | null = null
      const activeTerminals: string[] = []

      try {
        const workDir = join(root, 'w')
        mkdirSync(workDir, { recursive: true })

        const m1 = join(workDir, 'step1-ask.txt')
        const m2 = join(workDir, 'step2-bypass.txt')
        const m3 = join(workDir, 'step3-ask-again.txt')

        let callIdx = 0
        const commands = [
          `printf STEP1 > ${m1}`,
          `printf STEP2 > ${m2}`,
          `printf STEP3 > ${m3}`,
        ]
        server = Bun.serve({
          hostname: '127.0.0.1',
          port: 0,
          async fetch(req) {
            if (req.method !== 'POST') return Response.json({ data: [] })
            const body = await req.text()
            // Respond with a tool_use on each fresh user prompt turn; finish after tool_result!
            const parsed = JSON.parse(body) as {
              messages?: Array<{ role?: string; content?: unknown }>
            }
            const lastMsg = parsed.messages?.at(-1)
            const hasToolResult =
              Array.isArray(lastMsg?.content) &&
              lastMsg.content.some(
                (b: { type?: string }) => b?.type === 'tool_result',
              )
            const nextCmd = hasToolResult ? undefined : commands[callIdx++]
            const message = {
              type: 'message',
              id: `msg_${crypto.randomUUID()}`,
              role: 'assistant',
              model: 'mock',
              content: [],
              stop_reason: null,
              stop_sequence: null,
              usage: { input_tokens: 30, output_tokens: 0 },
            }
            const events = !nextCmd
              ? [
                  { type: 'message_start', message },
                  {
                    type: 'content_block_start',
                    index: 0,
                    content_block: { type: 'text', text: '' },
                  },
                  {
                    type: 'content_block_delta',
                    index: 0,
                    delta: { type: 'text_delta', text: 'Turn complete.' },
                  },
                  { type: 'content_block_stop', index: 0 },
                  {
                    type: 'message_delta',
                    delta: { stop_reason: 'end_turn', stop_sequence: null },
                    usage: { output_tokens: 6 },
                  },
                  { type: 'message_stop' },
                ]
              : [
                  { type: 'message_start', message },
                  {
                    type: 'content_block_start',
                    index: 0,
                    content_block: { type: 'text', text: '' },
                  },
                  {
                    type: 'content_block_delta',
                    index: 0,
                    delta: { type: 'text_delta', text: 'Executing bash...' },
                  },
                  { type: 'content_block_stop', index: 0 },
                  {
                    type: 'content_block_start',
                    index: 1,
                    content_block: {
                      type: 'tool_use',
                      id: `toolu_c4_${callIdx}`,
                      name: 'bash',
                      input: {},
                    },
                  },
                  {
                    type: 'content_block_delta',
                    index: 1,
                    delta: {
                      type: 'input_json_delta',
                      partial_json: JSON.stringify({ command: nextCmd }),
                    },
                  },
                  { type: 'content_block_stop', index: 1 },
                  {
                    type: 'message_delta',
                    delta: { stop_reason: 'tool_use', stop_sequence: null },
                    usage: { output_tokens: 12 },
                  },
                  { type: 'message_stop' },
                ]
            return new Response(
              events
                .map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`)
                .join(''),
              { headers: { 'Content-Type': 'text/event-stream' } },
            )
          },
        })

        const extPath = ensurePiTelemetryExtensionFile({
          dir: join(root, 'ext'),
        })
        expect(extPath).not.toBeNull()

        const agentDir = join(home, '.pi', 'agent')
        mkdirSync(agentDir, { recursive: true })
        writeFileSync(
          join(agentDir, 'models.json'),
          JSON.stringify({
            providers: {
              local: {
                baseUrl: `http://127.0.0.1:${server.port}`,
                api: 'anthropic-messages',
                apiKey: 'loopback',
                models: [{ id: 'mock', name: 'Mock' }],
              },
            },
          }),
        )
        writeFileSync(
          join(agentDir, 'settings.json'),
          JSON.stringify({
            defaultProvider: 'local',
            defaultModel: 'mock',
            retry: { enabled: false },
          }),
        )

        const sockRes = resolveHerdrSocket({ env: hcEnv, home })
        expect(sockRes.kind).toBe('socket')
        const socketPath = sockRes.kind === 'socket' ? sockRes.path : ''
        expect(socketPath).toBe(isoHc.socketPath)

        client = new HerdrClient({ socketPath, env: hcEnv, home })
        client.start()
        const hcClient = client
        await waitFor(
          () => hcClient.getSnapshot().connection === 'connected',
          'HerdrClient connected',
        )

        const permService = new HerdrPermissionService({ client: hcClient })

        // Fresh pi launched with Ask default (`vela.permission_mode: 'ask'`).
        const term = await hcClient.run({
          argv: [piBin!, '--no-extensions', '--offline', '-e', extPath!],
          cwd: workDir,
          env: {
            ...clientEnv(home),
            PI_CODING_AGENT_DIR: agentDir,
            PI_SKIP_VERSION_CHECK: '1',
          },
          labels: { 'vela.permission_mode': 'ask' },
          size: { cols: 100, rows: 30 },
        })
        activeTerminals.push(term.address)
        const originalPid = term.pid

        await waitFor(
          () =>
            hcClient
              .getSnapshot()
              .terminals.find((t) => t.address === term.address)?.labels[
              'vela.phase'
            ] === 'idle',
          'pi booted idle',
        )

        // Verify initial permission state is Ask + live_label.
        const initialState = await permService.getPermissionState(term.address)
        expect(initialState).toMatchObject({
          supported: true,
          tier: 'ask',
          switchMechanism: 'live_label',
          canSwitch: true,
        })

        // Turn 1 (Ask): MUST trigger interactive C2 approval card!
        await hcClient.send(term.address, 'Run step 1')
        await waitFor(
          () =>
            hcClient
              .getSnapshot()
              .terminals.find((t) => t.address === term.address)?.status
              ?.state === 'blocked',
          'Turn 1 blocked in Ask mode',
        )
        const approval1 = await waitFor(async () => {
          const a = await getHerdrApproval(hcClient, term.address)
          return a?.parsed.screen.includes('Allow once') ? a : null
        }, 'Turn 1 Allow once prompt')
        expect(approval1.statusKind).toBe('permission')
        expect(existsSync(m1)).toBe(false)

        // Choose "Allow once" (Enter) -> executes step 1 and settles.
        await hcClient.keys(term.address, ['enter'])
        await waitFor(() => existsSync(m1), 'step1 marker written')
        expect(readFileSync(m1, 'utf8')).toBe('STEP1')
        await waitFor(
          () =>
            hcClient
              .getSnapshot()
              .terminals.find((t) => t.address === term.address)?.labels[
              'vela.phase'
            ] === 'done',
          'Turn 1 settled',
        )

        // LIVE TOGGLE Ask -> Bypass via HerdrPermissionService (same PID, zero restart!).
        const toBypass = await permService.setPermissionMode({
          terminal: term.address,
          tier: 'bypass',
        })
        expect(toBypass.ok).toBe(true)
        if (toBypass.ok) {
          expect(toBypass.appliedVia).toBe('live_label')
          expect(toBypass.restarted).toBe(false)
          expect(toBypass.terminal.pid).toBe(originalPid)
        }

        // Turn 2 (Bypass): MUST run cleanly without blocking!
        let sawBlockedOnTurn2 = false
        const unsub = hcClient.subscribe((snap) => {
          const live = snap.terminals.find((t) => t.address === term.address)
          if (live?.status?.state === 'blocked') sawBlockedOnTurn2 = true
        })
        try {
          await hcClient.send(term.address, 'Run step 2')
          await waitFor(() => existsSync(m2), 'step2 marker written in Bypass')
          expect(readFileSync(m2, 'utf8')).toBe('STEP2')
          await waitFor(
            () =>
              hcClient
                .getSnapshot()
                .terminals.find((t) => t.address === term.address)?.labels[
                'vela.phase'
              ] === 'done' &&
              hcClient
                .getSnapshot()
                .terminals.find((t) => t.address === term.address)?.status
                ?.state !== 'working',
            'Turn 2 settled cleanly',
          )
          expect(sawBlockedOnTurn2).toBe(false)
        } finally {
          unsub()
        }

        // LIVE TOGGLE BACK Bypass -> Ask via HerdrPermissionService (still same PID!).
        const backToAsk = await permService.setPermissionMode({
          terminal: term.address,
          tier: 'ask',
        })
        expect(backToAsk.ok).toBe(true)
        if (backToAsk.ok) {
          expect(backToAsk.appliedVia).toBe('live_label')
          expect(backToAsk.restarted).toBe(false)
          expect(backToAsk.terminal.pid).toBe(originalPid)
        }

        // Turn 3 (Ask again): MUST trigger interactive approval card again!
        await hcClient.send(term.address, 'Run step 3')
        await waitFor(
          () =>
            hcClient
              .getSnapshot()
              .terminals.find((t) => t.address === term.address)?.status
              ?.state === 'blocked',
          'Turn 3 blocked after toggling back to Ask',
        )
        expect(existsSync(m3)).toBe(false)
        await hcClient.keys(term.address, ['enter'])
        await waitFor(() => existsSync(m3), 'step3 marker written')
        expect(readFileSync(m3, 'utf8')).toBe('STEP3')

        permService.dispose()
      } finally {
        for (const addr of activeTerminals) {
          await client?.kill(addr).catch(() => {})
        }
        client?.stop()
        server?.stop(true)
        await isoHc.stop()
      }
    },
    45_000,
  )

  test('IPC dispatch enforces Zod v4 validation on searchTranscripts, getPermissionState, and setPermissionMode', async () => {
    const t1 = makeTerminal({
      address: 't1',
      engine: 'pi',
      argv: ['pi', '-e', '/tmp/vela-pi-telemetry.mjs'],
      labels: { 'vela.permission_mode': 'ask' },
    })
    const fakeClient = {
      getSnapshot: () => makeSnapshot([t1]),
    } as unknown as HerdrClient
    const seen = new SeenTracker<HerdrTerminal>(async () => t1)
    const registry = new HerdrAttachRegistry()
    const sender: HerdrIpcSender = {
      id: 7,
      isDestroyed: () => false,
      sendEvent: () => {},
    }

    const searchHits: HerdrTranscriptSearchHit[] = [
      {
        terminal: 't1',
        title: 'Pi Chat',
        engine: 'pi',
        machine: null,
        workspace: 'vela',
        snippet: 'matched query text',
        role: 'assistant',
        live: true,
        updatedAt: 1000,
      },
    ]
    const extras = {
      transcriptSearchService: {
        search: async () => ({
          query: 'matched',
          hits: searchHits,
          truncated: false,
          scanningCount: 0,
        }),
      },
      permissionService: {
        getPermissionState: async () => inspectTerminalPermissionState(t1),
        setPermissionMode: async () => ({
          ok: true as const,
          tier: 'bypass' as const,
          appliedVia: 'live_label' as const,
          terminal: { ...t1, labels: { 'vela.permission_mode': 'bypass' } },
          restarted: false,
        }),
      },
    }

    const validSearch = await dispatchHerdrRequest(
      fakeClient,
      seen,
      registry,
      sender,
      { method: 'searchTranscripts', input: { query: 'matched', limit: 10 } },
      undefined,
      extras,
    )
    expect((validSearch as { hits: unknown[] }).hits).toHaveLength(1)

    const validPerm = await dispatchHerdrRequest(
      fakeClient,
      seen,
      registry,
      sender,
      {
        method: 'setPermissionMode',
        input: { terminal: 't1', tier: 'bypass' },
      },
      undefined,
      extras,
    )
    expect((validPerm as { ok: boolean; tier: string }).tier).toBe('bypass')

    // Invalid tier / empty query / control chars MUST fail loudly with TypeError.
    await expect(
      dispatchHerdrRequest(
        fakeClient,
        seen,
        registry,
        sender,
        { method: 'searchTranscripts', input: { query: '   ' } },
        undefined,
        extras,
      ),
    ).rejects.toThrow(TypeError)

    await expect(
      dispatchHerdrRequest(
        fakeClient,
        seen,
        registry,
        sender,
        {
          method: 'setPermissionMode',
          input: { terminal: 't1', tier: 'superadmin' },
        },
        undefined,
        extras,
      ),
    ).rejects.toThrow(TypeError)

    await expect(
      dispatchHerdrRequest(
        fakeClient,
        seen,
        registry,
        sender,
        { method: 'getPermissionState', terminal: 'bad\nterm' },
        undefined,
        extras,
      ),
    ).rejects.toThrow(TypeError)
  })
})
