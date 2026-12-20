import { describe, expect, test } from 'bun:test'
import type { RuntimeEvent, VelaRuntime } from '@glows777/vela'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type {
  TranscriptExecResult,
  TranscriptIO,
} from '../src/main/herdr/parsers/types.ts'
import { HerdrTranscriptService } from '../src/main/herdr/transcript-service.ts'
import { loadVelaRpcState } from '../src/main/herdr/vela-remote.ts'
import { isStandaloneVelaChangeEvent } from '../src/main/runtime-events.ts'
import {
  fetchLocalVelaSessionMessages,
  listLocalVelaCandidates,
} from '../src/main/runtime-listing.ts'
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

  test('preserves loaded earlier pages across live vela-rpc refreshes, handles reset/divergence, and stops redundant local working polls', async () => {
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
      // 1. Local working vela-rpc loads initial 40 messages and MUST NOT run redundant working polls.
      const localInit = await service.getTranscript('t-local-paged', true)
      expect(localInit.messages).toHaveLength(40)
      expect(localInit.messages[0]?.id).toBe('m41')
      expect(localInit.hasEarlier).toBe(true)
      const callsAfterInit = localFetchCalls
      await Bun.sleep(110)
      expect(localFetchCalls).toBe(callsAfterInit)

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

      localOverrideRecent = null
      const rewindEarlier = await service.loadEarlier('t-local-paged')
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
  test('fetchLocalVelaSessionMessages, listLocalVelaCandidates eligibility filter, and isStandaloneVelaChangeEvent work end-to-end', async () => {
    const inspectCalls: Array<{
      id: string
      opts?: { includeEntries?: boolean }
    }> = []
    const summaryCalls: unknown[] = []
    const listCalls: unknown[] = []
    const mkRec = (id: string, overrides: Record<string, unknown> = {}) => ({
      id,
      driver: 'vela',
      projectId: null,
      kind: 'chat',
      archived: false,
      location: { environment: 'local', cwd: '/repo/demo' },
      ...overrides,
    })
    const mkSum = (
      id: string,
      updatedAt: string,
      extra: Record<string, unknown> = {},
    ) => ({
      id,
      firstMessage: `First ${id}`,
      updatedAt,
      messageCount: 2,
      ...extra,
    })
    const fakeRuntime = {
      sessions: {
        get: async () => ({
          id: 'local-1',
          projectId: null,
          createdAt: '2026-12-18T00:00:00Z',
        }),
        messages: async () => ({
          messages: [
            {
              id: 'm1',
              sessionId: 'local-1',
              runId: null,
              seq: 1,
              kind: 'message',
              role: 'user',
              text: 'Hello local',
              content: [{ type: 'text', text: 'Hello local' }],
              createdAt: '2026-12-18T00:00:01Z',
            },
          ],
        }),
        inspect: async (id: string, opts?: { includeEntries?: boolean }) => {
          inspectCalls.push({ id, opts })
          return {
            modelInfo: { ref: 'anthropic/claude-sonnet-4-5' },
            thinkingLevel: 'medium',
          }
        },
        list: async (opts: unknown) => {
          listCalls.push(opts)
          return [
            mkRec('s-chat-ok'),
            mkRec('s-work-ok', { kind: 'work', location: null }),
            mkRec('s-lark-dm'),
            mkRec('s-claude-ext', { driver: 'claude' }),
            mkRec('s-docker', {
              location: { environment: 'docker', cwd: '/repo/demo' },
            }),
            mkRec('s-orphan-hub', { kind: 'hub' }),
          ]
        },
        listSummaries: async (opts: unknown) => {
          summaryCalls.push(opts)
          return [
            mkSum('s-work-ok', '2026-12-18T01:00:00Z', {
              firstMessage: 'Older eligible work session',
            }),
            mkSum('s-lark-dm', '2026-12-18T06:00:00Z', { name: 'Lark DM' }),
            mkSum('s-claude-ext', '2026-12-18T05:00:00Z', {
              name: 'External Claude',
            }),
            mkSum('s-docker', '2026-12-18T04:00:00Z', {
              name: 'Docker Session',
            }),
            mkSum('s-orphan-hub', '2026-12-18T03:30:00Z', {
              name: 'Orphan Hub',
            }),
            mkSum('s-archived', '2026-12-18T03:00:00Z', {
              name: 'Archived',
              archived: true,
            }),
            mkSum('s-chat-ok', '2026-12-18T02:00:00Z', {
              name: 'Newest eligible chat',
            }),
          ]
        },
      },
      bindings: {
        list: async () => [
          {
            id: 'b-lark-dm',
            channel: 'lark',
            sessionId: 's-lark-dm',
            externalId: 'oc_dm_1',
            enabled: true,
          },
        ],
      },
      events: { list: async () => [] },
      settings: { get: async () => ({ lark: { enabled: false } }) },
    } as unknown as VelaRuntime

    const page = await fetchLocalVelaSessionMessages(
      fakeRuntime,
      { sessionId: 'local-1', recent: true, limit: 20 },
      { getForMessage: () => undefined },
    )
    expect(inspectCalls).toEqual([
      { id: 'local-1', opts: { includeEntries: false } },
    ])
    expect(page.model).toBe('anthropic/claude-sonnet-4-5')
    expect(page.effort).toBe('medium')
    expect(page.messages.map((m) => m.text)).toEqual(['Hello local'])

    const candidates = await listLocalVelaCandidates(
      fakeRuntime,
      '  /repo/demo  ',
      10,
    )
    expect(summaryCalls).toEqual([
      { projectId: null, cwd: '/repo/demo', excludeChannels: true },
    ])
    expect(listCalls).toEqual([{ projectId: null, includeArchived: false }])
    expect(candidates).toEqual([
      {
        engine: 'vela',
        sessionId: 's-chat-ok',
        path: 's-chat-ok',
        title: 'Newest eligible chat',
        updatedAtMs: Date.parse('2026-12-18T02:00:00Z'),
      },
      {
        engine: 'vela',
        sessionId: 's-work-ok',
        path: 's-work-ok',
        title: 'Older eligible work session',
        updatedAtMs: Date.parse('2026-12-18T01:00:00Z'),
      },
    ])

    const baseEvt = {
      seq: 1,
      sessionId: 'local-1',
      timestamp: '2026-12-18T00:00:00Z',
    }
    expect(
      isStandaloneVelaChangeEvent({
        ...baseEvt,
        projectId: null,
        type: 'run_finished',
        runId: 'r1',
        status: 'completed',
      } as RuntimeEvent),
    ).toBe(true)
    expect(
      isStandaloneVelaChangeEvent({
        ...baseEvt,
        projectId: 'proj-1',
        type: 'run_finished',
        runId: 'r1',
        status: 'completed',
      } as RuntimeEvent),
    ).toBe(false)
    expect(
      isStandaloneVelaChangeEvent({
        ...baseEvt,
        projectId: null,
        type: 'notify',
        level: 'info',
        message: '[dream] Consolidated 2 memories',
      } as RuntimeEvent),
    ).toBe(true)
    expect(
      isStandaloneVelaChangeEvent({
        ...baseEvt,
        projectId: 'proj-1',
        type: 'notify',
        level: 'info',
        message: '[dream] Project notice',
      } as RuntimeEvent),
    ).toBe(false)
    expect(
      isStandaloneVelaChangeEvent({
        ...baseEvt,
        projectId: null,
        type: 'run_started',
        runId: 'r1',
        trigger: 'user',
      } as RuntimeEvent),
    ).toBe(false)
  })

  test('fetchLocalVelaSessionMessages merges post-reset durable notices, enforces 50-notice cap, derives contextUsage, and skips notices on backward paging', async () => {
    const eventsCalls: unknown[] = []
    const allEvents: RuntimeEvent[] = [
      {
        seq: 1,
        sessionId: 'local-notice',
        projectId: null,
        timestamp: '2026-12-18T00:00:01.000Z',
        type: 'notify',
        level: 'info',
        message: 'Stale before reset',
      },
      {
        seq: 2,
        sessionId: 'local-notice',
        projectId: null,
        timestamp: '2026-12-18T00:00:02.000Z',
        type: 'session_reset',
      },
      {
        seq: 3,
        sessionId: 'local-notice',
        projectId: null,
        timestamp: '2026-12-18T00:00:03.000Z',
        type: 'notify',
        level: 'info',
        message: 'Stale before branch nav',
      },
      {
        seq: 4,
        sessionId: 'local-notice',
        projectId: null,
        timestamp: '2026-12-18T00:00:04.000Z',
        type: 'branch_changed',
        navigation: true,
      },
      {
        seq: 9,
        sessionId: 'local-notice',
        projectId: null,
        timestamp: '2026-12-18T00:00:10.000Z',
        type: 'notify',
        level: 'info',
        message: '[dream] Starting memory consolidation...',
      },
      {
        seq: 10,
        sessionId: 'local-notice',
        projectId: null,
        timestamp: '2026-12-18T00:00:10.000Z',
        type: 'notify',
        level: 'info',
        message: '[memory] 2 memories\n   [fact] Project rules',
      },
      {
        seq: 11,
        sessionId: 'local-notice',
        projectId: null,
        timestamp: '2026-12-18T00:00:11.000Z',
        type: 'branch_changed',
        navigation: false,
      },
      {
        seq: 12,
        sessionId: 'local-notice',
        projectId: null,
        timestamp: '2026-12-18T00:00:12.000Z',
        type: 'notify',
        level: 'info',
        message: '   \n  ',
      },
      {
        seq: 13,
        sessionId: 'local-notice',
        projectId: null,
        timestamp: '2026-12-18T00:00:15.000Z',
        type: 'notify',
        level: 'info',
        message: '[tasks] No background tasks running',
      },
    ]

    let usage: { tokens: number; contextWindow: number; percent: number } = {
      tokens: 113_420,
      contextWindow: 200_000,
      percent: 57,
    }
    const fakeRuntime = {
      sessions: {
        get: async () => ({
          id: 'local-notice',
          projectId: null,
          createdAt: '2026-12-18T00:00:00.000Z',
        }),
        messages: async () => ({
          messages: [
            {
              id: 'm1',
              sessionId: 'local-notice',
              runId: null,
              seq: 5,
              kind: 'message',
              role: 'user',
              text: 'Hello',
              content: [{ type: 'text', text: 'Hello' }],
              createdAt: '2026-12-18T00:00:05.000Z',
            },
            {
              id: 'm2',
              sessionId: 'local-notice',
              runId: 'r1',
              seq: 6,
              kind: 'message',
              role: 'assistant',
              text: 'Hi there',
              content: [{ type: 'text', text: 'Hi there' }],
              createdAt: '2026-12-18T00:00:12.000Z',
            },
          ],
        }),
        inspect: async () => ({
          modelInfo: { ref: 'anthropic/claude-sonnet-4-5' },
          thinkingLevel: 'high',
          usage,
        }),
      },
      events: {
        list: async (opts: {
          types?: readonly string[]
          order?: 'asc' | 'desc'
          limit?: number
        }) => {
          eventsCalls.push(opts)
          const filtered = opts.types
            ? allEvents.filter((e) => opts.types!.includes(e.type))
            : [...allEvents]
          const sorted =
            opts.order === 'desc' ? [...filtered].reverse() : filtered
          return opts.limit !== undefined ? sorted.slice(0, opts.limit) : sorted
        },
      },
      bindings: { list: async () => [] },
      settings: { get: async () => ({ lark: { enabled: false } }) },
    } as unknown as VelaRuntime

    const page = await fetchLocalVelaSessionMessages(
      fakeRuntime,
      { sessionId: 'local-notice', recent: true, limit: 20 },
      { getForMessage: () => undefined },
    )
    expect(page.contextUsage).toEqual({
      usedTokens: 113_420,
      maxTokens: 200_000,
      percent: 57,
    })
    expect(
      page.messages.map((m) => ({ id: m.id, role: m.role, text: m.text })),
    ).toEqual([
      { id: 'm1', role: 'user', text: 'Hello' },
      {
        id: 'notify:9',
        role: 'system',
        text: '[dream] Starting memory consolidation...',
      },
      {
        id: 'notify:10',
        role: 'system',
        text: '[memory] 2 memories\n   [fact] Project rules',
      },
      { id: 'm2', role: 'assistant', text: 'Hi there' },
      {
        id: 'notify:13',
        role: 'system',
        text: '[tasks] No background tasks running',
      },
    ])

    // Zero tokens omits contextUsage; unknown contextWindow keeps maxTokens/percent null.
    usage = { tokens: 0, contextWindow: 200_000, percent: 0 }
    const zeroUsage = await fetchLocalVelaSessionMessages(
      fakeRuntime,
      { sessionId: 'local-notice', recent: true, limit: 20 },
      { getForMessage: () => undefined },
    )
    expect(zeroUsage.contextUsage).toBeUndefined()

    usage = {
      tokens: 42_000,
      contextWindow: 0,
      percent: 50,
    }
    const unknownWindow = await fetchLocalVelaSessionMessages(
      fakeRuntime,
      { sessionId: 'local-notice', recent: true, limit: 20 },
      { getForMessage: () => undefined },
    )
    expect(unknownWindow.contextUsage).toEqual({
      usedTokens: 42_000,
      maxTokens: null,
      percent: null,
    })

    usage = {
      tokens: 240_000,
      contextWindow: 200_000,
      percent: 120,
    }
    const clampedUsage = await fetchLocalVelaSessionMessages(
      fakeRuntime,
      { sessionId: 'local-notice', recent: true, limit: 20 },
      { getForMessage: () => undefined },
    )
    expect(clampedUsage.contextUsage).toEqual({
      usedTokens: 240_000,
      maxTokens: 200_000,
      percent: 100,
    })

    // When prevCursor is set (older history exists), exclude pre-window notices older than messages[0].createdAt.
    const pagedRuntime = {
      ...fakeRuntime,
      sessions: {
        ...fakeRuntime.sessions,
        messages: async (opts: { before?: string }) =>
          opts.before
            ? {
                messages: [
                  {
                    id: 'm9',
                    sessionId: 'local-notice',
                    runId: null,
                    seq: 9,
                    kind: 'message',
                    role: 'user',
                    text: 'Older history before window',
                    content: [
                      { type: 'text', text: 'Older history before window' },
                    ],
                    createdAt: '2026-12-18T00:00:05.000Z',
                  },
                ],
              }
            : {
                prevCursor: '9',
                messages: [
                  {
                    id: 'm10',
                    sessionId: 'local-notice',
                    runId: null,
                    seq: 10,
                    kind: 'message',
                    role: 'user',
                    text: 'Window start',
                    content: [{ type: 'text', text: 'Window start' }],
                    createdAt: '2026-12-18T00:00:11.000Z',
                  },
                  {
                    id: 'm11',
                    sessionId: 'local-notice',
                    runId: 'r2',
                    seq: 11,
                    kind: 'message',
                    role: 'assistant',
                    text: 'Window reply',
                    content: [{ type: 'text', text: 'Window reply' }],
                    createdAt: '2026-12-18T00:00:13.000Z',
                  },
                ],
              },
      },
    } as unknown as VelaRuntime
    const pagedRecent = await fetchLocalVelaSessionMessages(
      pagedRuntime,
      { sessionId: 'local-notice', recent: true, limit: 2 },
      { getForMessage: () => undefined },
    )
    expect(pagedRecent.prevCursor).toBe('10')
    expect(pagedRecent.messages.map((m) => m.id)).toEqual([
      'm10',
      'm11',
      'notify:13',
    ])

    // Backward paging (`before`) skips durable notice scan.
    const callsBefore = eventsCalls.length
    const olderPage = await fetchLocalVelaSessionMessages(
      fakeRuntime,
      { sessionId: 'local-notice', before: '6', limit: 20 },
      { getForMessage: () => undefined },
    )
    expect(
      eventsCalls
        .slice(callsBefore)
        .some((c) => (c as { types?: string[] }).types?.includes('notify')),
    ).toBe(false)
    expect(olderPage.messages.every((m) => !m.id.startsWith('notify:'))).toBe(
      true,
    )

    // Cap at 50 most recent notices in ascending seq order.
    const manyEvents: RuntimeEvent[] = Array.from({ length: 65 }, (_, idx) => ({
      seq: idx + 1,
      sessionId: 'local-notice',
      projectId: null,
      timestamp: `2026-12-18T00:01:${String(idx % 60).padStart(2, '0')}.000Z`,
      type: 'notify',
      level: 'info',
      message: `Notice #${idx + 1}`,
    }))
    const cappedRuntime = {
      ...fakeRuntime,
      sessions: {
        ...fakeRuntime.sessions,
        messages: async () => ({ messages: [] }),
      },
      events: {
        list: async (opts: {
          types?: readonly string[]
          order?: 'asc' | 'desc'
          limit?: number
        }) => {
          const filtered = opts.types
            ? manyEvents.filter((e) => opts.types!.includes(e.type))
            : [...manyEvents]
          const sorted =
            opts.order === 'desc' ? [...filtered].reverse() : filtered
          return opts.limit !== undefined ? sorted.slice(0, opts.limit) : sorted
        },
      },
    } as unknown as VelaRuntime
    const cappedPage = await fetchLocalVelaSessionMessages(
      cappedRuntime,
      { sessionId: 'local-notice', recent: true, limit: 20 },
      { getForMessage: () => undefined },
    )
    expect(cappedPage.messages).toHaveLength(50)
    expect(cappedPage.messages[0]?.id).toBe('notify:16')
    expect(cappedPage.messages.at(-1)?.id).toBe('notify:65')
  })

  test('fetchLocalVelaSessionMessages propagates events.list failures loudly so loadVelaRpcState preserves cached notices and sets error', async () => {
    const failingRuntime = {
      sessions: {
        get: async () => ({
          id: 'local-err',
          projectId: null,
          createdAt: '2026-12-18T00:00:00.000Z',
        }),
        messages: async () => ({
          messages: [
            {
              id: 'm1',
              sessionId: 'local-err',
              runId: null,
              seq: 1,
              kind: 'message',
              role: 'user',
              text: 'Hello',
              content: [{ type: 'text', text: 'Hello' }],
              createdAt: '2026-12-18T00:00:05.000Z',
            },
          ],
        }),
        inspect: async () => ({
          modelInfo: { ref: 'anthropic/claude-sonnet-4-5' },
          thinkingLevel: 'medium',
        }),
      },
      events: {
        list: async (opts: { types?: readonly string[] }) => {
          if (opts.types?.includes('notify')) {
            throw new Error('daemon events RPC unavailable')
          }
          return []
        },
      },
      bindings: { list: async () => [] },
      settings: { get: async () => ({ lark: { enabled: false } }) },
    } as unknown as VelaRuntime

    await expect(
      fetchLocalVelaSessionMessages(
        failingRuntime,
        { sessionId: 'local-err', recent: true, limit: 20 },
        { getForMessage: () => undefined },
      ),
    ).rejects.toThrow('daemon events RPC unavailable')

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
      fetchVelaMessages: (input) =>
        fetchLocalVelaSessionMessages(failingRuntime, input, {
          getForMessage: () => undefined,
        }),
    })
    expect(res.state.error).toBe('daemon events RPC unavailable')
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
