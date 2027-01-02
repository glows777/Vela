import { describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import { GitWorktreeService } from '../../src/main/herdr/worktree-service.ts'
import { ProjectChannelStore } from '../../src/main/projects/channel-store.ts'
import {
  type ProjectMcpServerHandle,
  startProjectMcpServer,
} from '../../src/main/projects/mcp-server.ts'
import {
  listMcpToolsForRole,
  MCP_TOOL_SCHEMAS,
  parseMcpToolArgs,
} from '../../src/main/projects/mcp-tools.ts'
import { ProjectMemoryService } from '../../src/main/projects/memory-service.ts'
import { registerProjectsDomain } from '../../src/main/projects/router-domain.ts'
import { ProjectRpcAuthService } from '../../src/main/projects/rpc-auth.ts'
import {
  ProjectRuntime,
  type ProjectRuntimeEvent,
  type ProjectRuntimeHerdrHost,
} from '../../src/main/projects/runtime.ts'
import { ProjectStore } from '../../src/main/projects/store.ts'
import { createHostServiceRouter } from '../../src/main/protocol-router/index.ts'
import type { RemoteHostBridgeClient } from '../../src/main/remote-hosts/bridge-client.ts'
import { createHostAwareProjectsRouter } from '../../src/main/remote-hosts/projects-router.ts'
import type { RemoteHostRegistry } from '../../src/main/remote-hosts/registry.ts'
import type {
  HerdrRunInput,
  HerdrSnapshot,
  HerdrTerminal,
} from '../../src/shared/herdr.ts'
import {
  PROJECT_DECISION_MAX_OPTIONS,
  PROJECT_DECISION_MAX_QUESTIONS,
  type ProjectDecisionPrompt,
} from '../../src/shared/projects.ts'
import {
  createProjectsTestScope,
  initProjectGitRepo,
  postProjectMcpRaw,
} from './projects-test-helpers.ts'

const { dirs, callbacks: cleanups } = createProjectsTestScope()

const SAMPLE_DECISIONS_MCP = [
  {
    id: '1',
    question: 'Which surface layout should we ship?',
    options: [
      { key: '1A', label: 'Paper & Ink Mono cards', recommended: true },
      { key: '1B', label: 'Compact dense table' },
    ],
  },
  {
    id: '2',
    question: 'Which platforms should receive live notifications?',
    options: [
      { key: '2A', label: 'Desktop' },
      { key: '2B', label: 'iOS 26', recommended: true },
      { key: '2C', label: 'Webhook' },
    ],
    multi_select: true,
  },
] as const

const SAMPLE_DECISIONS: ProjectDecisionPrompt[] = SAMPLE_DECISIONS_MCP.map(
  (item) => ({
    id: item.id,
    question: item.question,
    options: item.options.map((opt) => ({ ...opt })),
    ...('multi_select' in item ? { multiSelect: item.multi_select } : {}),
  }),
)

function createMockRuntimeHerdrHost() {
  const terminals = new Map<string, HerdrTerminal>()
  const snapshotListeners = new Set<(snap: HerdrSnapshot) => void>()
  const sentDeliveries: Array<{ address: string; text: string }> = []
  let seq = 0

  const makeSnap = (): HerdrSnapshot => ({
    connection: 'connected',
    socketPath: '/tmp/herdr-decisions-test.sock',
    version: '1.0.0',
    terminals: [...terminals.values()],
    docs: { '': { spaces: [] } },
    machines: [],
    templates: [],
    herdrAppAvailable: false,
  })

  const emitSnapshot = () => {
    const snap = makeSnap()
    for (const listener of [...snapshotListeners]) listener(snap)
  }

  const herdr: ProjectRuntimeHerdrHost = {
    client: {
      getSnapshot: makeSnap,
      async run(input: HerdrRunInput) {
        const address = `local/proj-dec-${++seq}`
        const term: HerdrTerminal = {
          address,
          name: input.name ?? address,
          title: input.title ?? address,
          machine: input.machine ?? null,
          cwd: input.cwd ?? '/tmp',
          argv: [input.cmd, ...(input.args ?? [])],
          state: 'live',
          labels: { ...(input.labels ?? {}) },
          turn: 1,
          status: { state: 'idle', msg: 'Ready' },
        }
        terminals.set(address, term)
        emitSnapshot()
        return { address, pid: 20_000 + seq }
      },
      async send(address: string, text: string) {
        sentDeliveries.push({ address, text })
        const term = terminals.get(address)
        if (term) {
          term.turn += 1
          term.status = { state: 'working', msg: 'Handling decision reply' }
          emitSnapshot()
        }
        return { ok: true, turn: term?.turn ?? 1, status: 'working' }
      },
      async get(address: string) {
        return terminals.get(address) ?? null
      },
      async kill(address: string) {
        terminals.delete(address)
        emitSnapshot()
        return { ok: true }
      },
    },
    worktreeService: new GitWorktreeService(),
    subscribeSnapshot(listener) {
      snapshotListeners.add(listener)
      return () => snapshotListeners.delete(listener)
    },
  }

  return { herdr, terminals, sentDeliveries, emitSnapshot }
}

describe('Projects v3 structured 80/20 decision cards (MCP, ChannelStore, Runtime & Multi-host)', () => {
  test('MCP post_message keeps static tool list, validates decisions strictly, and normalizes multi_select -> multiSelect', async () => {
    const mainToolsA = listMcpToolsForRole('main')
    const mainToolsB = listMcpToolsForRole('main')
    expect(mainToolsA.length).toBe(21)
    expect(mainToolsA).toEqual(mainToolsB)
    const postMessageDesc = mainToolsA.find((t) => t.name === 'post_message')
    expect(postMessageDesc).toBeDefined()
    const props = (
      postMessageDesc!.inputSchema as { properties?: Record<string, unknown> }
    ).properties
    expect(props?.decisions).toBeDefined()

    // Valid snake_case multi_select passes Zod schema
    const parsed = parseMcpToolArgs('post_message', {
      target: 'channel',
      content: 'Please pick your preferred options:',
      decisions: SAMPLE_DECISIONS_MCP,
    })
    expect(parsed.decisions?.length).toBe(2)
    expect(parsed.decisions?.[1]?.multi_select).toBe(true)

    // Rejects invalid bounds & duplicates loudly
    expect(() =>
      parseMcpToolArgs('post_message', {
        target: 'channel',
        content: 'Too few options',
        decisions: [
          {
            id: '1',
            question: 'Only one option?',
            options: [{ key: '1A', label: 'Only' }],
          },
        ],
      }),
    ).toThrow()

    expect(() =>
      parseMcpToolArgs('post_message', {
        target: 'channel',
        content: 'Too many options',
        decisions: [
          {
            id: '1',
            question: 'Seven options?',
            options: Array.from(
              { length: PROJECT_DECISION_MAX_OPTIONS + 1 },
              (_, i) => ({ key: `1${i}`, label: `Option ${i}` }),
            ),
          },
        ],
      }),
    ).toThrow()

    expect(() =>
      parseMcpToolArgs('post_message', {
        target: 'channel',
        content: 'Too many questions',
        decisions: Array.from(
          { length: PROJECT_DECISION_MAX_QUESTIONS + 1 },
          (_, i) => ({
            id: `${i + 1}`,
            question: `Question ${i + 1}?`,
            options: [
              { key: `${i + 1}A`, label: 'A' },
              { key: `${i + 1}B`, label: 'B' },
            ],
          }),
        ),
      }),
    ).toThrow()

    expect(() =>
      parseMcpToolArgs('post_message', {
        target: 'channel',
        content: 'Duplicate option keys',
        decisions: [
          {
            id: '1',
            question: 'Dup keys?',
            options: [
              { key: '1A', label: 'First' },
              { key: '1A', label: 'Second' },
            ],
          },
        ],
      }),
    ).toThrow()

    expect(() =>
      parseMcpToolArgs('post_message', {
        target: 'channel',
        content: 'Duplicate decision IDs',
        decisions: [
          {
            id: 'dup',
            question: 'Q1?',
            options: [
              { key: '1A', label: 'A' },
              { key: '1B', label: 'B' },
            ],
          },
          {
            id: 'dup',
            question: 'Q2?',
            options: [
              { key: '2A', label: 'A' },
              { key: '2B', label: 'B' },
            ],
          },
        ],
      }),
    ).toThrow()

    expect(() =>
      MCP_TOOL_SCHEMAS.post_message.parse({
        target: 'channel',
        content: 'CamelCase multiSelect rejected in strict MCP input',
        decisions: [
          {
            id: '1',
            question: 'Q1?',
            options: [
              { key: '1A', label: 'A' },
              { key: '1B', label: 'B' },
            ],
            multiSelect: true,
          },
        ],
      }),
    ).toThrow()

    // Live HTTP MCP server end-to-end persistence + channel-only guard
    const agentDir = dirs.makeTempDir('vela-mcp-dec-')
    const store = new ProjectStore({ agentDir })
    const channelStore = new ProjectChannelStore({ store })
    const memoryService = new ProjectMemoryService({ store })
    const rpcAuth = new ProjectRpcAuthService({
      persistPath: join(agentDir, 'projects-mcp-tokens.json'),
    })
    cleanups.push(() => rpcAuth.close())

    const project = await store.createProject({ name: 'Decision MCP' })
    const mainToken = rpcAuth.mintToken({
      projectId: project.id,
      projectSlug: project.slug,
      threadId: 'main_1',
      role: 'main',
    }).token
    const threadToken = rpcAuth.mintToken({
      projectId: project.id,
      projectSlug: project.slug,
      threadId: 'thr_1',
      role: 'thread',
    }).token

    const server: ProjectMcpServerHandle = await startProjectMcpServer({
      rpcAuth,
      ports: { store, channelStore, memoryService },
    })
    cleanups.push(() => server.close())

    // Coordinator posting decisions to channel succeeds and normalizes multi_select -> multiSelect
    const okRes = await postProjectMcpRaw(
      server.url,
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'post_message',
          arguments: {
            target: 'channel',
            content: 'Two quick 80/20 forks:',
            decisions: SAMPLE_DECISIONS_MCP,
          },
        },
      },
      `Bearer ${mainToken}`,
    )
    expect(okRes.httpStatus).toBe(200)
    expect(okRes.json.result?.isError).toBe(false)
    const msg = okRes.payload?.message as {
      id: string
      decisions?: ProjectDecisionPrompt[]
    }
    expect(msg.decisions).toEqual(SAMPLE_DECISIONS)

    // Persisted JSONL round-trips cleanly
    const readBack = await channelStore.readMessages(project.slug, 'channel')
    expect(readBack.messages).toHaveLength(1)
    expect(readBack.messages[0]?.decisions).toEqual(SAMPLE_DECISIONS)

    // Worker thread posting decisions (non-channel target) fails loudly with JSON-RPC invalid params
    const threadRes = await postProjectMcpRaw(
      server.url,
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'post_message',
          arguments: {
            content: 'Should not allow decisions in thread log',
            decisions: SAMPLE_DECISIONS_MCP,
          },
        },
      },
      `Bearer ${threadToken}`,
    )
    expect(threadRes.json.error?.message).toContain('target="channel"')
  })

  async function createDecisionRuntimeFixture() {
    const agentDir = dirs.makeTempDir('vela-dec-rt-')
    const repoDir = initProjectGitRepo(dirs, 'vela-dec-repo-')
    const { herdr, terminals, sentDeliveries, emitSnapshot } =
      createMockRuntimeHerdrHost()
    let clock = Date.UTC(2027, 0, 2, 12, 0, 0)

    const runtime = new ProjectRuntime({
      herdr,
      paths: { agentDir },
      now: () => ++clock,
      v3Options: { mcpServer: { enabled: false } },
    })
    cleanups.push(() => runtime.dispose())
    await runtime.start()

    const project = await runtime.createProject({
      name: 'Decision Runtime',
      repos: [
        {
          id: 'core',
          path: repoDir,
          machine: null,
          defaultBranch: 'main',
        },
      ],
    })
    const launched = await runtime.launchMain(project.slug)
    const router = createHostServiceRouter()
    const domainHandle = registerProjectsDomain(router, runtime)
    cleanups.push(() => domainHandle.dispose())
    return {
      runtime,
      project,
      launched,
      router,
      terminals,
      sentDeliveries,
      emitSnapshot,
    }
  }

  test('submitProjectDecision validates strictly, rejects concurrent double-submit idempotently, posts verbatim human reply, emits events, and wakes Coordinator', async () => {
    const { runtime, project, launched, router, sentDeliveries } =
      await createDecisionRuntimeFixture()

    const events: ProjectRuntimeEvent[] = []
    const unsub = runtime.subscribe((ev) => events.push(ev))
    cleanups.push(unsub)

    const decisionMsg = await runtime.channelStore.appendMessage(project.slug, {
      target: 'channel',
      author: { kind: 'coordinator', threadId: launched.threadId },
      content: 'Approve these two forks before I proceed:',
      decisions: SAMPLE_DECISIONS,
    })

    // Invalid inputs fail loudly without mutating disk or waking Coordinator
    const invalidCases = [
      {
        messageId: 'msg_missing',
        selections: [{ decisionId: '1', optionKeys: ['1A'] }],
        expected: 'not found',
      },
      {
        messageId: decisionMsg.id,
        selections: [{ decisionId: 'unknown', optionKeys: ['1A'] }],
        expected: 'Unknown decisionId',
      },
      {
        messageId: decisionMsg.id,
        selections: [{ decisionId: '1', optionKeys: ['1A'] }],
        expected: 'Missing selection for decision "2"',
      },
      {
        messageId: decisionMsg.id,
        selections: [
          { decisionId: '1', optionKeys: ['1A', '1B'] },
          { decisionId: '2', optionKeys: ['2A'] },
        ],
        expected: 'Single-select decision "1" requires exactly 1 option',
      },
      {
        messageId: decisionMsg.id,
        selections: [
          { decisionId: '1', optionKeys: ['1Z'] },
          { decisionId: '2', optionKeys: ['2A'] },
        ],
        expected: 'Unknown option key "1Z"',
      },
    ]
    for (const c of invalidCases) {
      await expect(
        router.dispatch(
          'projects',
          {
            method: 'submitProjectDecision',
            projectSlug: project.slug,
            messageId: c.messageId,
            selections: c.selections,
          },
          { caller: 'bridge' },
        ),
      ).rejects.toThrow(c.expected)
    }
    expect(sentDeliveries).toHaveLength(0)

    // Concurrent double submission: strictly one succeeds, one fails cleanly, zero duplicate replies
    const validReq = {
      method: 'submitProjectDecision',
      projectSlug: project.slug,
      messageId: decisionMsg.id,
      selections: [
        { decisionId: '1', optionKeys: ['1A'] },
        { decisionId: '2', optionKeys: ['2A', '2B'] },
      ],
    }
    const [first, second] = await Promise.allSettled([
      router.dispatch('projects', validReq, { caller: 'bridge' }),
      router.dispatch('projects', validReq, { caller: 'bridge' }),
    ])
    const fulfilled = [first, second].filter((r) => r.status === 'fulfilled')
    const rejected = [first, second].filter((r) => r.status === 'rejected')
    expect(fulfilled).toHaveLength(1)
    expect(rejected).toHaveLength(1)
    expect(String((rejected[0] as PromiseRejectedResult).reason)).toContain(
      'already been resolved',
    )

    const result = (
      fulfilled[0] as PromiseFulfilledResult<{
        projectSlug: string
        message: {
          id: string
          decisionResolution?: {
            selections: Record<string, string[]>
            replyMessageId?: string
            resolvedAt: number
          }
        }
        replyMessage: {
          id: string
          author: { kind: string }
          content: string
          quotedMessageId?: string
        }
      }>
    ).value

    expect(result.projectSlug).toBe(project.slug)
    expect(result.message.id).toBe(decisionMsg.id)
    expect(result.message.decisionResolution?.selections).toEqual({
      '1': ['1A'],
      '2': ['2A', '2B'],
    })
    expect(result.message.decisionResolution?.replyMessageId).toBe(
      result.replyMessage.id,
    )
    expect(result.replyMessage.author.kind).toBe('human')
    expect(result.replyMessage.quotedMessageId).toBe(decisionMsg.id)
    expect(result.replyMessage.content).toBe(
      '1A (Paper & Ink Mono cards)\n2A (Desktop), 2B (iOS 26)',
    )

    // Channel log has strictly 2 messages (settled original + single human reply)
    const log = await runtime.channelStore.readMessages(project.slug, 'channel')
    expect(log.messages).toHaveLength(2)
    expect(log.messages[0]?.decisionResolution?.replyMessageId).toBe(
      log.messages[1]?.id,
    )
    expect(log.messages[1]?.quotedMessageId).toBe(decisionMsg.id)

    // Live project_message_appended events emitted for both settled original & reply
    const appended = events.filter(
      (
        e,
      ): e is Extract<
        ProjectRuntimeEvent,
        { type: 'project_message_appended' }
      > => e.type === 'project_message_appended',
    )
    expect(appended.map((e) => e.message.id)).toEqual([
      decisionMsg.id,
      result.replyMessage.id,
    ])

    // Coordinator was woken with the verbatim choice text
    expect(sentDeliveries).toHaveLength(1)
    expect(sentDeliveries[0]?.address).toBe(launched.terminal.address)
    expect(sentDeliveries[0]?.text).toContain('1A (Paper & Ink Mono cards)')
    expect(sentDeliveries[0]?.text).toContain('2A (Desktop), 2B (iOS 26)')
  })

  test('HostAwareProjectsRouter routes submitProjectDecision by project host (local vs remote)', async () => {
    const localCalls: unknown[] = []
    const remoteCalls: Array<{ scope: string; payload: unknown }> = []

    const fakeRemoteClient = {
      isConnected: () => true,
      getStatus: () => ({ state: 'connected' }),
      on: () => () => {},
      async request(scope: string, payload: unknown) {
        remoteCalls.push({ scope, payload })
        return { ok: true, remote: true }
      },
    } as unknown as RemoteHostBridgeClient

    const fakeRegistry = {
      hasHost: (id: string) => id === 'mac-studio',
      listSummaries: () => [
        {
          id: 'mac-studio',
          name: 'Mac Studio',
          baseUrl: 'https://mac.ts.net',
          status: { state: 'connected' },
        },
      ],
      getSummary: (id: string) =>
        id === 'mac-studio'
          ? {
              id: 'mac-studio',
              name: 'Mac Studio',
              baseUrl: 'https://mac.ts.net',
              status: { state: 'connected' },
            }
          : undefined,
      getClient: (id: string) =>
        id === 'mac-studio' ? fakeRemoteClient : undefined,
      subscribe: () => () => {},
    } as unknown as RemoteHostRegistry

    const hostRouter = createHostAwareProjectsRouter({
      registry: fakeRegistry,
      dispatchLocalRequest: async (req) => {
        localCalls.push(req)
        return { ok: true, local: true }
      },
    })
    cleanups.push(() => hostRouter.dispose())

    await hostRouter.dispatchRequest({
      method: 'submitProjectDecision',
      projectSlug: 'vela-core',
      messageId: 'msg_1',
      selections: [{ decisionId: '1', optionKeys: ['1A'] }],
    })
    expect(localCalls).toHaveLength(1)
    expect(remoteCalls).toHaveLength(0)

    await hostRouter.dispatchRequest({
      method: 'submitProjectDecision',
      hostId: 'mac-studio',
      projectSlug: 'vela-core',
      messageId: 'msg_2',
      selections: [{ decisionId: '1', optionKeys: ['1B'] }],
    })
    expect(remoteCalls).toHaveLength(1)
    expect(remoteCalls[0]).toEqual({
      scope: 'projects',
      payload: {
        method: 'submitProjectDecision',
        projectSlug: 'vela-core',
        messageId: 'msg_2',
        selections: [{ decisionId: '1', optionKeys: ['1B'] }],
      },
    })
  })

  test('info RPC returns unresolved pendingDecisions older than the default 50-message page window', async () => {
    const { runtime, project, launched, router } =
      await createDecisionRuntimeFixture()

    const oldDecision = await runtime.channelStore.appendMessage(project.slug, {
      target: 'channel',
      author: { kind: 'coordinator', threadId: launched.threadId },
      content: 'Old unresolved decision:',
      decisions: SAMPLE_DECISIONS,
    })

    for (let i = 0; i < 60; i++) {
      await runtime.channelStore.appendMessage(project.slug, {
        target: 'channel',
        author: { kind: 'coordinator', threadId: launched.threadId },
        content: `Follow-up status message #${i + 1}`,
      })
    }

    const latestPage = await runtime.channelStore.readMessages(
      project.slug,
      'channel',
    )
    expect(latestPage.messages).toHaveLength(50)
    expect(latestPage.hasMore).toBe(true)
    expect(latestPage.messages.some((m) => m.id === oldDecision.id)).toBe(false)

    const infoBefore = (await router.dispatch(
      'projects',
      { method: 'info', projectSlug: project.slug },
      { caller: 'bridge' },
    )) as { pendingDecisions?: Array<{ id: string }> }
    expect(infoBefore.pendingDecisions?.map((m) => m.id)).toEqual([
      oldDecision.id,
    ])

    const listBefore = (await router.dispatch(
      'projects',
      { method: 'listMessages', projectSlug: project.slug, target: 'channel' },
      { caller: 'bridge' },
    )) as {
      messages: Array<{ id: string }>
      pendingDecisionMessages?: Array<{ id: string }>
    }
    expect(listBefore.messages).toHaveLength(50)
    expect(listBefore.messages.some((m) => m.id === oldDecision.id)).toBe(false)
    expect(listBefore.pendingDecisionMessages?.map((m) => m.id)).toEqual([
      oldDecision.id,
    ])

    await router.dispatch(
      'projects',
      {
        method: 'submitProjectDecision',
        projectSlug: project.slug,
        messageId: oldDecision.id,
        selections: [
          { decisionId: '1', optionKeys: ['1A'] },
          { decisionId: '2', optionKeys: ['2B'] },
        ],
      },
      { caller: 'bridge' },
    )

    const infoAfter = (await router.dispatch(
      'projects',
      { method: 'info', projectSlug: project.slug },
      { caller: 'bridge' },
    )) as { pendingDecisions?: Array<{ id: string }> }
    expect(infoAfter.pendingDecisions).toEqual([])
    const listAfter = (await router.dispatch(
      'projects',
      { method: 'listMessages', projectSlug: project.slug, target: 'channel' },
      { caller: 'bridge' },
    )) as { pendingDecisionMessages?: Array<{ id: string }> }
    expect(listAfter.pendingDecisionMessages).toEqual([])
  })

  test('Rewind clears decisionResolution when reply message is truncated so user can re-submit', async () => {
    const { runtime, project, launched, router } =
      await createDecisionRuntimeFixture()

    const decisionMsg = await runtime.channelStore.appendMessage(project.slug, {
      target: 'channel',
      author: { kind: 'coordinator', threadId: launched.threadId },
      content: 'Pick direction:',
      decisions: SAMPLE_DECISIONS,
    })

    const first = (await router.dispatch(
      'projects',
      {
        method: 'submitProjectDecision',
        projectSlug: project.slug,
        messageId: decisionMsg.id,
        selections: [
          { decisionId: '1', optionKeys: ['1A'] },
          { decisionId: '2', optionKeys: ['2A'] },
        ],
      },
      { caller: 'bridge' },
    )) as { replyMessage: { id: string } }

    const truncated = await runtime.channelStore.truncateBeforeMessage(
      project.slug,
      'channel',
      first.replyMessage.id,
    )
    expect(truncated.remainingMessages).toHaveLength(1)
    expect(truncated.remainingMessages[0]?.decisionResolution).toBeUndefined()
    expect(
      (await runtime.listPendingDecisions(project.slug)).map((m) => m.id),
    ).toEqual([decisionMsg.id])

    const second = (await router.dispatch(
      'projects',
      {
        method: 'submitProjectDecision',
        projectSlug: project.slug,
        messageId: decisionMsg.id,
        selections: [
          { decisionId: '1', optionKeys: ['1B'] },
          { decisionId: '2', optionKeys: ['2B'] },
        ],
      },
      { caller: 'bridge' },
    )) as {
      message: {
        decisionResolution?: { selections: Record<string, string[]> }
      }
    }
    expect(second.message.decisionResolution?.selections).toEqual({
      '1': ['1B'],
      '2': ['2B'],
    })
  })

  test('submitProjectDecision enforces blocked, paused, and working (inFlight === null) turn-control guards', async () => {
    const {
      runtime,
      project,
      launched,
      router,
      terminals,
      sentDeliveries,
      emitSnapshot,
    } = await createDecisionRuntimeFixture()

    const decisionMsg = await runtime.channelStore.appendMessage(project.slug, {
      target: 'channel',
      author: { kind: 'coordinator', threadId: launched.threadId },
      content: 'Approve forks:',
      decisions: SAMPLE_DECISIONS,
    })

    const mainTerm = terminals.get(launched.project.mainTerminalAddress!)!
    const validSelections = [
      { decisionId: '1', optionKeys: ['1A'] },
      { decisionId: '2', optionKeys: ['2B'] },
    ]
    const submitDecisionRpc = () =>
      router.dispatch(
        'projects',
        {
          method: 'submitProjectDecision',
          projectSlug: project.slug,
          messageId: decisionMsg.id,
          selections: validSelections,
        },
        { caller: 'bridge' },
      )

    // 1. Coordinator blocked on approval -> fails loudly without persisting resolution
    mainTerm.status = { state: 'blocked', msg: 'Waiting on tool approval' }
    emitSnapshot()
    await expect(submitDecisionRpc()).rejects.toThrow('pending approval')
    expect(sentDeliveries).toHaveLength(0)
    expect(
      (await runtime.listPendingDecisions(project.slug)).map((m) => m.id),
    ).toEqual([decisionMsg.id])

    // 2. Coordinator queue paused -> fails loudly without persisting resolution
    mainTerm.status = { state: 'working', msg: 'Busy' }
    emitSnapshot()
    await router.dispatch(
      'projects',
      {
        method: 'sendMessage',
        projectSlug: project.slug,
        target: 'channel',
        content: 'Queued follow-up',
      },
      { caller: 'bridge' },
    )
    await router.dispatch(
      'projects',
      { method: 'stopTurn', projectSlug: project.slug, target: 'channel' },
      { caller: 'bridge' },
    )
    mainTerm.status = { state: 'idle', msg: 'Ready' }
    emitSnapshot()
    await expect(submitDecisionRpc()).rejects.toThrow('paused')
    expect(sentDeliveries).toHaveLength(0)
    expect(
      (await runtime.listPendingDecisions(project.slug)).map((m) => m.id),
    ).toEqual([decisionMsg.id])

    // Clear paused queue cleanly
    await router.dispatch(
      'projects',
      {
        method: 'cancelQueuedMessage',
        projectSlug: project.slug,
        target: 'channel',
      },
      { caller: 'bridge' },
    )

    // 3. Coordinator working with inFlight === null -> resolves and defers drain until idle
    mainTerm.status = { state: 'working', msg: 'Running direct terminal task' }
    emitSnapshot()
    await submitDecisionRpc()
    expect(sentDeliveries).toHaveLength(0)

    // Returning to idle drains the deferred decision wake cleanly
    mainTerm.status = { state: 'idle', msg: 'Ready' }
    emitSnapshot()
    const deadline = Date.now() + 2_000
    while (sentDeliveries.length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10))
    }
    expect(sentDeliveries).toHaveLength(1)
    expect(sentDeliveries[0]?.text).toContain('1A (Paper & Ink Mono cards)')
  })

  test('prototype-pollution keys, control chars, and non-channel decisions are rejected at every boundary', async () => {
    for (const badId of ['__proto__', 'constructor', 'prototype']) {
      expect(() =>
        parseMcpToolArgs('post_message', {
          target: 'channel',
          content: 'Bad id',
          decisions: [
            {
              id: badId,
              question: 'Pick one?',
              options: [
                { key: '1A', label: 'A' },
                { key: '1B', label: 'B' },
              ],
            },
          ],
        }),
      ).toThrow()
    }
    expect(() =>
      parseMcpToolArgs('post_message', {
        target: 'channel',
        content: 'Control char in question',
        decisions: [
          {
            id: '1',
            question: 'Bad\u0007question?',
            options: [
              { key: '1A', label: 'A' },
              { key: '1B', label: 'B' },
            ],
          },
        ],
      }),
    ).toThrow()

    const { runtime, project } = await createDecisionRuntimeFixture()
    await expect(
      runtime.channelStore.appendMessage(project.slug, {
        target: 'thr_worker_1',
        author: { kind: 'thread', threadId: 'thr_worker_1' },
        content: 'Thread decisions rejected',
        decisions: SAMPLE_DECISIONS,
      }),
    ).rejects.toThrow('target="channel"')
  })
})
