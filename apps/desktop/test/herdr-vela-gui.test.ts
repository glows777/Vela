import { describe, expect, test } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type {
  TranscriptExecResult,
  TranscriptIO,
} from '../src/main/herdr/parsers/types.ts'
import { HerdrTranscriptService } from '../src/main/herdr/transcript-service.ts'
import { loadVelaRpcState } from '../src/main/herdr/vela-remote.ts'
import { MessageView } from '../src/renderer/components/message.tsx'
import { HerdrBindBanner } from '../src/renderer/herdr/herdr-bind-banner.tsx'
import { HERDR_HOME_TARGETS } from '../src/renderer/home/home.tsx'
import type { Message } from '../src/shared/bridge.ts'
import {
  HERDR_GUI_LAUNCH_LABEL,
  type HerdrSnapshot,
  type HerdrTerminal,
  type HerdrTranscriptState,
} from '../src/shared/herdr.ts'

function makeHerdrTerminal(
  overrides: Partial<HerdrTerminal> = {},
): HerdrTerminal {
  return {
    address: 't1',
    machine: null,
    engine: 'vela',
    name: null,
    title: 'vela',
    labels: {},
    argv: ['vela'],
    cwd: '/workspace/app',
    state: 'live',
    created_ms: 1000,
    finished_ms: null,
    pid: 100,
    parent: null,
    cols: 80,
    rows: 24,
    keep: true,
    reason: null,
    exit_code: null,
    signal: null,
    turn: 0,
    reported: true,
    status: { app: 'vela', state: 'idle' },
    status_ms: 1000,
    records: {},
    foreground: {
      pid: 101,
      name: 'vela',
      argv: ['vela'],
      cwd: '/workspace/app',
    },
    first_message: null,
    template: null,
    identity: 'id-1',
    ...overrides,
  }
}

function makeFakeClient(
  initialTerminals: HerdrTerminal[],
  onExec?: (opts: {
    on?: string
    argv?: string[]
    timeout?: number
  }) => TranscriptExecResult | Promise<TranscriptExecResult>,
) {
  const terminals = initialTerminals
  const listeners = new Set<(snapshot: HerdrSnapshot) => void>()
  const snapshotOf = (): HerdrSnapshot => ({
    connection: 'connected',
    socketPath: '/tmp/fake.sock',
    version: '0.1.23',
    coreName: 'default',
    features: [],
    terminals,
    machines: [],
    docs: {},
    templates: [],
    herdrAppAvailable: false,
    sessionTitles: {},
  })
  return {
    client: {
      getSnapshot: snapshotOf,
      subscribe(listener: (snapshot: HerdrSnapshot) => void) {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
      async fileRead() {
        throw new Error('unexpected fileRead')
      },
      async machineExec(opts: {
        on?: string
        argv?: string[]
        timeout?: number
      }) {
        const res = onExec
          ? await onExec(opts)
          : { code: 1, stdout: '', stderr: 'stubbed' }
        return {
          stdout: res.stdout,
          stderr: res.stderr,
          stdoutBytes: Buffer.from(res.stdout, 'utf8'),
          stderrBytes: Buffer.from(res.stderr, 'utf8'),
          stdoutBase64: Buffer.from(res.stdout, 'utf8').toString('base64'),
          stderrBase64: Buffer.from(res.stderr, 'utf8').toString('base64'),
          code: res.code,
          signal: null,
          truncated: res.truncated ?? false,
          timed_out: res.timedOut ?? false,
          ms: 1,
        }
      },
    },
  }
}

describe('HerdrTranscriptService Vela local/remote integration', () => {
  test('propagates local model/effort, refreshes on notifyVelaSessionChanged, folds cross-page remote tool results on loadEarlier, and validates manual binds', async () => {
    const localTerm = makeHerdrTerminal({
      address: 't-local-vela',
      machine: null,
      labels: { 'vela.session': 'vela:id:sess-local' },
    })
    const remoteTerm = makeHerdrTerminal({
      address: 'box/t-remote-vela',
      machine: 'box',
      labels: {
        'vela.session': 'vela:id:sess-remote',
        [HERDR_GUI_LAUNCH_LABEL]: '1',
      },
    })
    const remoteUnbound = makeHerdrTerminal({
      address: 'box/t-remote-unbound',
      machine: 'box',
      labels: {},
    })

    const mkRow = (
      id: string,
      seq: number,
      role: 'user' | 'assistant' | 'tool',
      text: string,
      content: unknown,
      sessionId = 'sess-remote',
    ) => ({
      id,
      sessionId,
      runId: role === 'user' ? null : 'run-1',
      seq,
      kind: 'message',
      role,
      text,
      content,
      createdAt: `2026-12-18T00:00:0${seq}Z`,
    })
    let localVersion = 1
    let remoteReady = false
    const { client } = makeFakeClient(
      [localTerm, remoteTerm, remoteUnbound],
      ({ on, argv }) => {
        expect(on).toBe('box')
        if (argv?.[2] === 'read' && argv[3] === 'sess-remote') {
          if (!remoteReady) {
            return {
              code: 1,
              stdout: '',
              stderr: 'Session sess-remote not found',
            }
          }
          const session = {
            id: 'sess-remote',
            title: 'Remote session',
            model: 'openai/gpt-5',
            thinkingLevel: 'high',
            usage: {
              tokens: 64_000,
              contextWindow: 200_000,
              percent: 32,
            },
          }
          if (argv.includes('--before')) {
            return {
              code: 0,
              stdout: JSON.stringify({
                session,
                messages: [
                  mkRow('rm-1', 4, 'assistant', 'Running remote check', [
                    { type: 'text', text: 'Running remote check' },
                    {
                      type: 'tool_call',
                      toolCallId: 'tc-cross-page',
                      toolName: 'bash',
                      input: { command: 'bun test' },
                    },
                  ]),
                ],
              }),
              stderr: '',
            }
          }
          // Page 1 starts with a leading role: 'tool' row whose assistant tool_call is on Page 2.
          return {
            code: 0,
            stdout: JSON.stringify({
              session,
              prevCursor: '5',
              messages: [
                mkRow('rm-tool-5', 5, 'tool', '', [
                  {
                    type: 'tool_result',
                    toolCallId: 'tc-cross-page',
                    output: { type: 'text', value: 'cross-page output ok' },
                  },
                ]),
                mkRow('rm-2', 6, 'assistant', 'Latest remote turn', [
                  { type: 'text', text: 'Latest remote turn' },
                ]),
              ],
            }),
            stderr: '',
          }
        }
        if (argv?.[2] === 'read' && argv[3] === 'sess-manual') {
          return {
            code: 0,
            stdout: JSON.stringify({
              session: { id: 'sess-manual', title: 'Manual remote' },
              messages: [
                mkRow(
                  'mm-1',
                  1,
                  'user',
                  'Bound manually',
                  [{ type: 'text', text: 'Bound manually' }],
                  'sess-manual',
                ),
              ],
            }),
            stderr: '',
          }
        }
        return { code: 2, stdout: '', stderr: 'Unknown option --recent' }
      },
    )

    const service = new HerdrTranscriptService({
      client,
      homeDir: '/Users/dev',
      pendingPollMs: 25,
      fetchVelaMessages: async (input) => {
        const msgs: Message[] = [
          {
            id: `lm-${localVersion}`,
            sessionId: input.sessionId,
            role: 'assistant',
            text: `Local reply v${localVersion}`,
            createdAt: '2026-12-18T00:00:00Z',
          },
        ]
        return {
          messages: msgs,
          model: 'anthropic/claude-opus-4-5',
          effort: 'high',
          contextUsage: {
            usedTokens: 48_000,
            maxTokens: 200_000,
            percent: 24,
          },
        }
      },
      listLocalVelaCandidates: async () => [
        {
          engine: 'vela',
          sessionId: 'sess-local',
          path: 'sess-local',
          title: 'Local candidate',
        },
      ],
    })

    const updates: HerdrTranscriptState<Message>[] = []
    service.onUpdate((state) => updates.push(state))

    // Local vela-rpc propagates model/effort/contextUsage and refreshes promptly on notifyVelaSessionChanged.
    const localInit = await service.getTranscript('t-local-vela', true)
    expect(localInit.model).toBe('anthropic/claude-opus-4-5')
    expect(localInit.effort).toBe('high')
    expect(localInit.contextUsage).toEqual({
      usedTokens: 48_000,
      maxTokens: 200_000,
      percent: 24,
    })
    expect(localInit.messages.map((m) => m.text)).toEqual(['Local reply v1'])

    localVersion = 2
    service.notifyVelaSessionChanged('other-session')
    await Bun.sleep(40)
    expect(updates.filter((u) => u.terminal === 't-local-vela')).toHaveLength(0)

    service.notifyVelaSessionChanged('sess-local')
    await Bun.sleep(210)
    expect(
      updates
        .filter((u) => u.terminal === 't-local-vela')
        .at(-1)
        ?.messages.map((m) => m.text),
    ).toEqual(['Local reply v2'])

    // Remote vela-rpc treats tagged missing session as empty, polls until materialized, and folds cross-page tools on loadEarlier.
    const remoteInit = await service.getTranscript('box/t-remote-vela', true)
    expect(remoteInit.binding).toEqual({
      kind: 'vela-rpc',
      engine: 'vela',
      sessionId: 'sess-remote',
      source: 'label',
    })
    expect(remoteInit.error).toBeUndefined()
    expect(remoteInit.messages).toEqual([])

    remoteReady = true
    await Bun.sleep(70)
    const remoteLoaded = updates
      .filter((u) => u.terminal === 'box/t-remote-vela')
      .at(-1)
    expect(remoteLoaded?.model).toBe('openai/gpt-5')
    expect(remoteLoaded?.effort).toBe('high')
    expect(remoteLoaded?.contextUsage).toEqual({
      usedTokens: 64_000,
      maxTokens: 200_000,
      percent: 32,
    })
    expect(remoteLoaded?.sessionTitle).toBe('Remote session')
    expect(remoteLoaded?.hasEarlier).toBe(true)
    expect(remoteLoaded?.messages.map((m) => m.text)).toEqual([
      'Latest remote turn',
    ])

    const remoteEarlier = await service.loadEarlier('box/t-remote-vela')
    expect(remoteEarlier.hasEarlier).toBe(false)
    expect(remoteEarlier.contextUsage).toEqual({
      usedTokens: 64_000,
      maxTokens: 200_000,
      percent: 32,
    })
    expect(remoteEarlier.messages.map((m) => m.text)).toEqual([
      'Running remote check',
      'Latest remote turn',
    ])
    expect(remoteEarlier.messages[0]?.tools).toEqual([
      {
        id: 'tc-cross-page',
        name: 'bash',
        input: { command: 'bun test' },
        status: 'done',
        output: 'cross-page output ok',
      },
    ])

    // Manual bind enforces strict Vela session IDs and matching/empty path.
    for (const badId of ['--agent-dir', '--help', '-x', 'sess.1']) {
      await expect(
        service.bindTranscript('box/t-remote-unbound', badId, ''),
      ).rejects.toThrow(TypeError)
    }
    await expect(
      service.bindTranscript(
        'box/t-remote-unbound',
        'sess-manual',
        '/etc/passwd',
      ),
    ).rejects.toThrow(/Invalid transcript path for vela/)

    const manuallyBound = await service.bindTranscript(
      'box/t-remote-unbound',
      'sess-manual',
      'sess-manual',
    )
    expect(manuallyBound.binding).toEqual({
      kind: 'vela-rpc',
      engine: 'vela',
      sessionId: 'sess-manual',
      source: 'manual',
    })
    expect(manuallyBound.messages.map((m) => m.text)).toEqual([
      'Bound manually',
    ])
    const manuallyBoundEmptyPath = await service.bindTranscript(
      'box/t-remote-unbound',
      'sess-manual',
      '',
    )
    expect(manuallyBoundEmptyPath.binding.kind).toBe('vela-rpc')

    expect(await service.listCandidates('t-local-vela')).toEqual([
      {
        engine: 'vela',
        sessionId: 'sess-local',
        path: 'sess-local',
        title: 'Local candidate',
      },
    ])

    service.dispose()
  })

  test('remote vela-rpc surfaces RPC not_found and daemon ENOENT as errors without spinning startup polls', async () => {
    const tRpc = makeHerdrTerminal({
      address: 'box/t-rpc-err',
      machine: 'box',
      labels: { 'vela.session': 'vela:id:sess-rpc' },
    })
    const tDaemon = makeHerdrTerminal({
      address: 'box/t-daemon-err',
      machine: 'box',
      labels: { 'vela.session': 'vela:id:sess-daemon' },
    })

    let rpcCalls = 0
    let daemonCalls = 0
    const { client } = makeFakeClient([tRpc, tDaemon], async ({ argv }) => {
      if (argv?.[3] === 'sess-rpc') {
        rpcCalls += 1
        throw Object.assign(new Error('machine "box" not found'), {
          kind: 'not_found',
        })
      }
      daemonCalls += 1
      return {
        code: 1,
        stdout: '',
        stderr:
          'Error: ENOENT: no such file or directory, connect /home/u/.vela/vela-ipc.sock',
      }
    })

    const service = new HerdrTranscriptService({
      client,
      homeDir: '/Users/dev',
      pendingPollMs: 20,
    })

    const rpcState = await service.getTranscript('box/t-rpc-err', true)
    expect(rpcState.error).toContain('machine "box" not found')

    const daemonState = await service.getTranscript('box/t-daemon-err', true)
    expect(daemonState.error).toContain('ENOENT: no such file or directory')

    // Because state.error is populated, startup polling must NOT spin.
    await Bun.sleep(75)
    expect(rpcCalls).toBe(1)
    expect(daemonCalls).toBe(1)
    service.dispose()
  })

  test('preserves loaded earlier pages across live vela-rpc refreshes, handles reset/divergence, and runs throttled local working polls', async () => {
    const waitUntil = async (
      predicate: () => boolean,
      label: string,
      timeoutMs = 1500,
    ) => {
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        if (predicate()) return
        await Bun.sleep(10)
      }
      throw new Error(`Timed out waiting for: ${label}`)
    }

    const mkLocalMsg = (n: number, prefix = 'm'): Message => ({
      id: `${prefix}${n}`,
      sessionId: 'sess-local-paged',
      role: n % 2 === 1 ? 'user' : 'assistant',
      text: `msg-${prefix}${n}`,
      createdAt: `2026-12-20T00:${String(Math.floor(n / 60)).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}Z`,
    })

    const mkRemoteRow = (
      n: number,
      extra?: {
        id?: string
        role?: 'user' | 'assistant' | 'tool'
        content?: unknown
      },
    ) => ({
      id: extra?.id ?? `rm${n}`,
      sessionId: 'sess-remote-paged',
      runId: 'run-1',
      seq: n,
      kind: 'message',
      role: extra?.role ?? (n % 2 === 1 ? 'user' : 'assistant'),
      text: extra?.role === 'tool' ? '' : `remote-${n}`,
      content: extra?.content ?? [{ type: 'text', text: `remote-${n}` }],
      createdAt: `2026-12-20T01:${String(Math.floor(n / 60)).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}Z`,
    })

    const localTerm = makeHerdrTerminal({
      address: 't-local-paged',
      machine: null,
      status: { state: 'working', app: 'vela' },
      labels: { 'vela.session': 'vela:id:sess-local-paged' },
    })
    const remoteTerm = makeHerdrTerminal({
      address: 'box/t-remote-paged',
      machine: 'box',
      status: { state: 'working', app: 'vela' },
      labels: { 'vela.session': 'vela:id:sess-remote-paged' },
    })

    let localAll: Message[] = Array.from({ length: 80 }, (_, i) =>
      mkLocalMsg(i + 1),
    )
    let localOverrideRecent: {
      messages: Message[]
      prevCursor?: string
    } | null = null
    const localBeforeCursors: string[] = []
    let localFetchCalls = 0
    let remoteCount = 80
    let remotePollAfterEarlier = 0
    let remoteEarlierDone = false

    const { client } = makeFakeClient([localTerm, remoteTerm], ({ argv }) => {
      if (argv?.[2] !== 'read' || argv[3] !== 'sess-remote-paged') {
        return { code: 1, stdout: '', stderr: 'unexpected command' }
      }
      if (argv.includes('--before')) {
        const rows = Array.from({ length: 40 }, (_, i) => {
          const n = i + 1
          if (n === 40) {
            return mkRemoteRow(40, {
              role: 'assistant',
              content: [
                { type: 'text', text: 'remote-40' },
                {
                  type: 'tool_call',
                  toolCallId: 'tc-40',
                  toolName: 'bash',
                  input: { command: 'echo 40' },
                },
              ],
            })
          }
          return mkRemoteRow(n)
        })
        return {
          code: 0,
          stdout: JSON.stringify({
            session: { id: 'sess-remote-paged', model: 'openai/gpt-5' },
            messages: rows,
          }),
          stderr: '',
        }
      }
      if (remoteEarlierDone) remotePollAfterEarlier += 1
      const start = remoteCount - 39
      const rows = []
      if (start === 41) {
        rows.push(
          mkRemoteRow(40, {
            id: 'rm-tool-40',
            role: 'tool',
            content: [
              {
                type: 'tool_result',
                toolCallId: 'tc-40',
                output: { type: 'text', value: 'tool-40-ok' },
              },
            ],
          }),
        )
      } else if (start === 42) {
        rows.push(
          mkRemoteRow(41, {
            id: 'rm-tool-41',
            role: 'tool',
            content: [
              {
                type: 'tool_result',
                toolCallId: 'tc-41',
                output: { type: 'text', value: 'tool-41-ok' },
              },
            ],
          }),
        )
      }
      for (let n = start; n <= remoteCount; n += 1) {
        if (n === 41) {
          rows.push(
            mkRemoteRow(41, {
              role: 'assistant',
              content: [
                { type: 'text', text: 'remote-41' },
                {
                  type: 'tool_call',
                  toolCallId: 'tc-41',
                  toolName: 'bash',
                  input: { command: 'echo 41' },
                },
              ],
            }),
          )
        } else {
          rows.push(mkRemoteRow(n))
        }
      }
      return {
        code: 0,
        stdout: JSON.stringify({
          session: { id: 'sess-remote-paged', model: 'openai/gpt-5' },
          prevCursor: String(start),
          messages: rows,
        }),
        stderr: '',
      }
    })

    const service = new HerdrTranscriptService({
      client,
      homeDir: '/Users/dev',
      remoteWorkingPollMs: 35,
      fetchVelaMessages: async (input) => {
        localFetchCalls += 1
        if (input.before !== undefined) {
          localBeforeCursors.push(input.before)
          const beforeNum = Number(input.before)
          const older = localAll.slice(0, Math.max(0, beforeNum - 1))
          return { messages: older }
        }
        if (localOverrideRecent) {
          return {
            messages: [...localOverrideRecent.messages],
            ...(localOverrideRecent.prevCursor
              ? { prevCursor: localOverrideRecent.prevCursor }
              : {}),
          }
        }
        if (localAll.length <= 40) {
          return { messages: [...localAll] }
        }
        const start = localAll.length - 40
        return {
          messages: localAll.slice(start),
          prevCursor: String(start + 1),
        }
      },
    })

    const updates: HerdrTranscriptState<Message>[] = []
    service.onUpdate((state) => updates.push(state))

    try {
      // 1. Local working vela-rpc loads initial 40 messages and runs throttled working SQLite refresh.
      const localInit = await service.getTranscript('t-local-paged', true)
      expect(localInit.messages).toHaveLength(40)
      expect(localInit.messages[0]?.id).toBe('m41')
      expect(localInit.hasEarlier).toBe(true)
      const callsAfterInit = localFetchCalls
      await Bun.sleep(110)
      expect(localFetchCalls).toBeGreaterThan(callsAfterInit)

      // 2. loadEarlier loads m1..m40 -> 80 messages, hasEarlier = false.
      const localLoadedAll = await service.loadEarlier('t-local-paged')
      expect(localLoadedAll.messages).toHaveLength(80)
      expect(localLoadedAll.messages[0]?.id).toBe('m1')
      expect(localLoadedAll.hasEarlier).toBe(false)

      // 3. Live notifyVelaSessionChanged appends m81 while preserving m1..m40 and hasEarlier = false.
      localAll = [...localAll, mkLocalMsg(81)]
      service.notifyVelaSessionChanged('sess-local-paged')
      await waitUntil(
        () =>
          updates
            .filter((u) => u.terminal === 't-local-paged')
            .at(-1)
            ?.messages.at(-1)?.id === 'm81',
        'local m81 live refresh',
      )
      const localAfterLive = updates
        .filter((u) => u.terminal === 't-local-paged')
        .at(-1)!
      expect(localAfterLive.messages).toHaveLength(81)
      expect(localAfterLive.messages[0]?.id).toBe('m1')
      expect(localAfterLive.messages.at(-1)?.id).toBe('m81')
      expect(localAfterLive.hasEarlier).toBe(false)

      // 4. Disjoint branch switch / session_reset cleanly replaces cached history and prevCursor.
      localAll = Array.from({ length: 50 }, (_, i) => mkLocalMsg(i + 1, 'b'))
      service.notifyVelaSessionChanged('sess-local-paged')
      await waitUntil(
        () =>
          updates
            .filter((u) => u.terminal === 't-local-paged')
            .at(-1)
            ?.messages.at(-1)?.id === 'b50',
        'disjoint branch refresh',
      )
      const localAfterBranch = updates
        .filter((u) => u.terminal === 't-local-paged')
        .at(-1)!
      expect(localAfterBranch.messages).toHaveLength(40)
      expect(localAfterBranch.messages[0]?.id).toBe('b11')
      expect(localAfterBranch.hasEarlier).toBe(true)

      localAll = [mkLocalMsg(1, 'r')]
      service.notifyVelaSessionChanged('sess-local-paged')
      await waitUntil(
        () =>
          updates
            .filter((u) => u.terminal === 't-local-paged')
            .at(-1)
            ?.messages.at(-1)?.id === 'r1',
        'session_reset refresh',
      )
      const localAfterReset = updates
        .filter((u) => u.terminal === 't-local-paged')
        .at(-1)!
      expect(localAfterReset.messages.map((m) => m.id)).toEqual(['r1'])
      expect(localAfterReset.hasEarlier).toBe(false)

      // 4b. Rewind (/tree) with interior-only overlap and a leading stale non-notice failure row
      //     must replace cleanly with the rewound tail and its older prevCursor (never resurrect failed-run1).
      const rewindAll = Array.from({ length: 160 }, (_, i) =>
        mkLocalMsg(i + 1, 'rw'),
      )
      localAll = rewindAll
      const staleFailure: Message = {
        id: 'failed-run1',
        sessionId: 'sess-local-paged',
        role: 'assistant',
        text: 'Task failed: transient error',
        createdAt: rewindAll[80]!.createdAt,
      }
      localOverrideRecent = {
        messages: [staleFailure, ...rewindAll.slice(80, 160)],
        prevCursor: '81',
      }
      service.notifyVelaSessionChanged('sess-local-paged')
      await waitUntil(
        () =>
          updates
            .filter((u) => u.terminal === 't-local-paged')
            .at(-1)
            ?.messages.at(-1)?.id === 'rw160',
        'pre-rewind tail with leading failure row',
      )
      // Rewind to rw120: branch_changed clears failed-run1 and fresh tail starts earlier at rw41.
      localOverrideRecent = {
        messages: rewindAll.slice(40, 120),
        prevCursor: '41',
      }
      service.notifyVelaSessionChanged('sess-local-paged')
      await waitUntil(
        () =>
          updates
            .filter((u) => u.terminal === 't-local-paged')
            .at(-1)
            ?.messages.at(-1)?.id === 'rw120',
        'rewound tail rw41..rw120',
      )
      const localAfterRewind = updates
        .filter((u) => u.terminal === 't-local-paged')
        .at(-1)!
      expect(localAfterRewind.messages).toHaveLength(80)
      expect(localAfterRewind.messages[0]?.id).toBe('rw41')
      expect(localAfterRewind.messages.at(-1)?.id).toBe('rw120')
      expect(localAfterRewind.hasEarlier).toBe(true)

      const rewindEarlier = await service.loadEarlier('t-local-paged')
      localOverrideRecent = null
      expect(localBeforeCursors.at(-1)).toBe('41')
      expect(rewindEarlier.messages).toHaveLength(120)
      expect(rewindEarlier.messages[0]?.id).toBe('rw1')
      expect(rewindEarlier.hasEarlier).toBe(false)

      // 5. Remote working vela-rpc KEEPS throttled working poll, preserves loaded earlier pages,
      //    and folds cross-page tail tool results into cached prefix without mutating prior snapshots.
      const remoteInit = await service.getTranscript('box/t-remote-paged', true)
      expect(remoteInit.messages).toHaveLength(40)
      expect(remoteInit.messages[0]?.id).toBe('rm41')
      expect(remoteInit.hasEarlier).toBe(true)

      const remoteLoadedAll = await service.loadEarlier('box/t-remote-paged')
      expect(remoteLoadedAll.messages).toHaveLength(80)
      expect(remoteLoadedAll.messages[0]?.id).toBe('rm1')
      expect(remoteLoadedAll.messages[39]?.tools?.[0]?.output).toBe(
        'tool-40-ok',
      )
      expect(remoteLoadedAll.messages[40]?.tools?.[0]?.status).toBe('pending')
      expect(remoteLoadedAll.hasEarlier).toBe(false)

      const prevRm41Ref = remoteLoadedAll.messages[40]
      remoteCount = 81
      remoteEarlierDone = true
      await waitUntil(
        () =>
          remotePollAfterEarlier > 0 &&
          updates
            .filter((u) => u.terminal === 'box/t-remote-paged')
            .at(-1)
            ?.messages.at(-1)?.id === 'rm81',
        'remote working poll with rm81',
      )
      const remoteAfterPoll = updates
        .filter((u) => u.terminal === 'box/t-remote-paged')
        .at(-1)!
      expect(remoteAfterPoll.messages).toHaveLength(81)
      expect(remoteAfterPoll.messages[0]?.id).toBe('rm1')
      expect(remoteAfterPoll.messages.at(-1)?.id).toBe('rm81')
      expect(remoteAfterPoll.messages[40]?.tools?.[0]).toMatchObject({
        id: 'tc-41',
        status: 'done',
        output: 'tool-41-ok',
      })
      expect(prevRm41Ref?.tools?.[0]?.status).toBe('pending')
      expect(remoteAfterPoll.hasEarlier).toBe(false)
    } finally {
      service.dispose()
    }
  })

  test('merges concurrent in-flight loadEarlier with live vela-rpc refresh in both completion orders without dropping pages', async () => {
    const waitUntil = async (
      predicate: () => boolean,
      label: string,
      timeoutMs = 1500,
    ) => {
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        if (predicate()) return
        await Bun.sleep(10)
      }
      throw new Error(`Timed out waiting for: ${label}`)
    }

    const mkMsg = (sessionId: string, n: number, prefix = 'm'): Message => ({
      id: `${prefix}${n}`,
      sessionId,
      role: n % 2 === 1 ? 'user' : 'assistant',
      text: `${prefix}${n}`,
      createdAt: `2026-12-20T02:${String(Math.floor(n / 60)).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}Z`,
    })

    const termA = makeHerdrTerminal({
      address: 't-race-a',
      machine: null,
      status: { state: 'working', app: 'vela' },
      labels: { 'vela.session': 'vela:id:sess-race-a' },
    })
    const termB = makeHerdrTerminal({
      address: 't-race-b',
      machine: null,
      status: { state: 'working', app: 'vela' },
      labels: { 'vela.session': 'vela:id:sess-race-b' },
    })
    const termReset = makeHerdrTerminal({
      address: 't-race-reset',
      machine: null,
      status: { state: 'working', app: 'vela' },
      labels: { 'vela.session': 'vela:id:sess-race-reset' },
    })
    const termRetry = makeHerdrTerminal({
      address: 't-race-retry',
      machine: null,
      status: { state: 'working', app: 'vela' },
      labels: { 'vela.session': 'vela:id:sess-race-retry' },
    })

    const { client } = makeFakeClient(
      [termA, termB, termReset, termRetry],
      () => ({
        code: 1,
        stdout: '',
        stderr: 'unused',
      }),
    )

    let aTail = Array.from({ length: 40 }, (_, i) =>
      mkMsg('sess-race-a', i + 41),
    )
    let aPrevCursor: string | undefined = '41'
    let releaseAEarlier: (() => void) | null = null
    let aEarlierCalls = 0

    let bTail = Array.from({ length: 40 }, (_, i) =>
      mkMsg('sess-race-b', i + 41),
    )
    let bPrevCursor: string | undefined = '41'
    let gateBRecent = false
    let releaseBRecent: (() => void) | null = null

    let resetTail = Array.from({ length: 40 }, (_, i) =>
      mkMsg('sess-race-reset', i + 41),
    )
    let resetPrevCursor: string | undefined = '41'
    let releaseResetEarlier: (() => void) | null = null
    let retryEarlierCalls = 0
    let failRetryOnce = true

    const service = new HerdrTranscriptService({
      client,
      homeDir: '/Users/dev',
      fetchVelaMessages: async (input) => {
        if (input.sessionId === 'sess-race-a') {
          if (input.before === '41') {
            aEarlierCalls += 1
            await new Promise<void>((resolve) => {
              releaseAEarlier = resolve
            })
            return {
              messages: Array.from({ length: 40 }, (_, i) =>
                mkMsg('sess-race-a', i + 1),
              ),
            }
          }
          return { messages: [...aTail], prevCursor: aPrevCursor }
        }
        if (input.sessionId === 'sess-race-b') {
          if (input.before === '41') {
            return {
              messages: Array.from({ length: 40 }, (_, i) =>
                mkMsg('sess-race-b', i + 1),
              ),
            }
          }
          if (gateBRecent) {
            gateBRecent = false
            await new Promise<void>((resolve) => {
              releaseBRecent = resolve
            })
          }
          return { messages: [...bTail], prevCursor: bPrevCursor }
        }
        if (input.sessionId === 'sess-race-reset') {
          if (input.before === '41') {
            await new Promise<void>((resolve) => {
              releaseResetEarlier = resolve
            })
            return {
              messages: Array.from({ length: 40 }, (_, i) =>
                mkMsg('sess-race-reset', i + 1),
              ),
            }
          }
          return { messages: [...resetTail], prevCursor: resetPrevCursor }
        }
        if (input.sessionId === 'sess-race-retry') {
          if (input.before === '41') {
            retryEarlierCalls += 1
            if (failRetryOnce) {
              failRetryOnce = false
              throw new Error('transient daemon timeout')
            }
            return {
              messages: Array.from({ length: 40 }, (_, i) =>
                mkMsg('sess-race-retry', i + 1),
              ),
            }
          }
          return {
            messages: Array.from({ length: 40 }, (_, i) =>
              mkMsg('sess-race-retry', i + 41),
            ),
            prevCursor: '41',
          }
        }
        throw new Error(`unexpected sessionId: ${input.sessionId}`)
      },
    })

    const updates: HerdrTranscriptState<Message>[] = []
    service.onUpdate((state) => updates.push(state))

    try {
      // Order A: refreshWatched resolves WHILE loadEarlier is in-flight (also dedups concurrent loadEarlier).
      const initA = await service.getTranscript('t-race-a', true)
      expect(initA.messages).toHaveLength(40)
      expect(initA.hasEarlier).toBe(true)

      const earlierA1 = service.loadEarlier('t-race-a')
      const earlierA2 = service.loadEarlier('t-race-a')
      await waitUntil(() => releaseAEarlier !== null, 'gated loadEarlier A')
      expect(aEarlierCalls).toBe(1)

      aTail = [...aTail.slice(1), mkMsg('sess-race-a', 81)]
      aPrevCursor = '42'
      service.notifyVelaSessionChanged('sess-race-a')
      await waitUntil(
        () =>
          updates
            .filter((u) => u.terminal === 't-race-a')
            .at(-1)
            ?.messages.at(-1)?.id === 'm81',
        'concurrent refresh A with m81',
      )
      // Live refresh preserved m41..m81 with hasEarlier still true until earlier page completes.
      const midA = updates.filter((u) => u.terminal === 't-race-a').at(-1)!
      expect(midA.messages).toHaveLength(41)
      expect(midA.hasEarlier).toBe(true)

      releaseAEarlier!()
      const [resA1, resA2] = await Promise.all([earlierA1, earlierA2])
      expect(resA1.messages).toHaveLength(81)
      expect(resA1.messages[0]?.id).toBe('m1')
      expect(resA1.messages.at(-1)?.id).toBe('m81')
      expect(resA1.hasEarlier).toBe(false)
      expect(resA2).toEqual(resA1)

      // Order B: loadEarlier finishes WHILE refreshWatched is already in-flight.
      const initB = await service.getTranscript('t-race-b', true)
      expect(initB.messages).toHaveLength(40)

      bTail = [...bTail.slice(1), mkMsg('sess-race-b', 81)]
      bPrevCursor = '42'
      gateBRecent = true
      service.notifyVelaSessionChanged('sess-race-b')
      await waitUntil(() => releaseBRecent !== null, 'gated refresh B')

      const loadedB = await service.loadEarlier('t-race-b')
      expect(loadedB.messages).toHaveLength(80)
      expect(loadedB.hasEarlier).toBe(false)

      releaseBRecent!()
      await waitUntil(
        () =>
          updates
            .filter((u) => u.terminal === 't-race-b')
            .at(-1)
            ?.messages.at(-1)?.id === 'm81',
        'in-flight refresh B resolves after loadEarlier',
      )
      const finalB = updates.filter((u) => u.terminal === 't-race-b').at(-1)!
      expect(finalB.messages).toHaveLength(81)
      expect(finalB.messages[0]?.id).toBe('m1')
      expect(finalB.messages.at(-1)?.id).toBe('m81')
      expect(finalB.hasEarlier).toBe(false)

      // Guard: session_reset during in-flight loadEarlier MUST NOT prepend stale pre-reset pages.
      await service.getTranscript('t-race-reset', true)
      const staleResetEarlier = service.loadEarlier('t-race-reset')
      await waitUntil(
        () => releaseResetEarlier !== null,
        'gated reset loadEarlier',
      )
      resetTail = [mkMsg('sess-race-reset', 1, 'fresh')]
      resetPrevCursor = undefined
      service.notifyVelaSessionChanged('sess-race-reset')
      await waitUntil(
        () =>
          updates
            .filter((u) => u.terminal === 't-race-reset')
            .at(-1)
            ?.messages.at(-1)?.id === 'fresh1',
        'session reset during in-flight loadEarlier',
      )
      releaseResetEarlier!()
      const resReset = await staleResetEarlier
      expect(resReset.messages.map((m) => m.id)).toEqual(['fresh1'])
      expect(resReset.hasEarlier).toBe(false)

      // Guard: failed loadEarlier cleans up inFlightVelaEarlier so a subsequent retry succeeds cleanly.
      const initRetry = await service.getTranscript('t-race-retry', true)
      expect(initRetry.messages).toHaveLength(40)
      const failedRetry = await service.loadEarlier('t-race-retry')
      expect(failedRetry.error).toBe('transient daemon timeout')
      expect(failedRetry.messages).toHaveLength(40)
      expect(failedRetry.hasEarlier).toBe(true)

      const succeededRetry = await service.loadEarlier('t-race-retry')
      expect(retryEarlierCalls).toBe(2)
      expect(succeededRetry.error).toBeUndefined()
      expect(succeededRetry.messages).toHaveLength(80)
      expect(succeededRetry.messages[0]?.id).toBe('m1')
      expect(succeededRetry.hasEarlier).toBe(false)
    } finally {
      service.dispose()
    }
  })
})

describe('Local runtime Vela helpers and UI surfaces', () => {
  test('loadVelaRpcState preserves cached notices and sets error when fetcher fails', async () => {
    const terminal = makeHerdrTerminal({
      address: 't-local-err',
      machine: null,
      labels: { 'vela.session': 'vela:id:local-err' },
    })
    const binding = {
      kind: 'vela-rpc' as const,
      engine: 'vela' as const,
      sessionId: 'local-err',
      source: 'label' as const,
    }
    const cachedState: HerdrTranscriptState<Message> = {
      terminal: terminal.address,
      binding,
      messages: [
        {
          id: 'm1',
          sessionId: 'local-err',
          role: 'user',
          text: 'Hello',
          createdAt: '2026-12-18T00:00:05.000Z',
        },
        {
          id: 'notify:9',
          sessionId: 'local-err',
          role: 'system',
          text: '[dream] Previously surfaced notice',
          createdAt: '2026-12-18T00:00:06.000Z',
        },
      ],
      model: 'anthropic/claude-sonnet-4-5',
      effort: 'medium',
      hasEarlier: false,
      totalLines: 2,
    }
    const localIo: TranscriptIO = {
      homeDir: '/Users/dev',
      isLocal: (on) => on === null,
      readLines: async () => {
        throw new Error('unexpected readLines')
      },
      readLocalFile: async () => null,
      exec: async () => {
        throw new Error('unexpected exec')
      },
    }

    const res = await loadVelaRpcState({
      address: terminal.address,
      terminal,
      binding,
      io: localIo,
      cachedState,
      fetchVelaMessages: async () => {
        throw new Error('local vela.db reader unavailable')
      },
    })
    expect(res.state.error).toBe('local vela.db reader unavailable')
    expect(res.state.messages).toEqual(cachedState.messages)
    expect(res.state.model).toBe('anthropic/claude-sonnet-4-5')
    expect(res.state.effort).toBe('medium')
  })

  test('MessageView renders multiline system notices with whitespace-pre-wrap break-words', () => {
    const html = renderToStaticMarkup(
      createElement(MessageView, {
        message: {
          id: 'notify:42',
          sessionId: 'sess-1',
          role: 'system',
          text: '[memory] 1 memory\n   [fact] Keep tokens clean',
          createdAt: '2026-12-18T00:00:10.000Z',
        },
      }),
    )
    expect(html).toContain('data-role="system"')
    expect(html).toContain('whitespace-pre-wrap')
    expect(html).toContain('break-words')
    expect(html).toContain('[memory] 1 memory\n   [fact] Keep tokens clean')
  })

  test('Home exposes Vela · Herdr target and HerdrBindBanner renders for unbound vela terminals', () => {
    expect(HERDR_HOME_TARGETS).toContainEqual({
      value: 'herdr:vela',
      agent: 'vela',
      label: 'Vela · Herdr',
      displayName: 'Vela',
      placeholder: 'Start a Vela CLI session…',
    })

    const html = renderToStaticMarkup(
      createElement(HerdrBindBanner, {
        engine: 'vela',
        listCandidates: async () => [],
        onBind: async () => {},
      }),
    )
    expect(html).toContain('Bind transcript')
    expect(html).toContain('vela')
  })
})
