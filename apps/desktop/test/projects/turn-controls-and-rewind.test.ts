import { afterEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { GitWorktreeService } from '../../src/main/herdr/worktree-service.ts'
import { readProjectTurnState } from '../../src/main/projects/mcp-tools.ts'
import { physicalPath } from '../../src/main/projects/paths.ts'
import {
  ProjectRuntime,
  type ProjectRuntimeEvent,
  type ProjectRuntimeHerdrHost,
} from '../../src/main/projects/runtime.ts'
import { projectTurnStateLocation } from '../../src/main/projects/session-bundle.ts'
import { extractHumanWakeMessageIds } from '../../src/main/projects/v3-rewind.ts'
import {
  applyProjectResponseRewrite,
  normalizeRemoteProjectBridgeEvent,
} from '../../src/main/remote-hosts/event-normalizer.ts'
import type {
  HerdrRewindInfo,
  HerdrRewindInput,
  HerdrRewindPreview,
  HerdrRewindResult,
  HerdrRunInput,
  HerdrSnapshot,
  HerdrTerminal,
} from '../../src/shared/herdr.ts'
import {
  PROJECT_LABEL_KEY,
  PROJECT_THREAD_LABEL_KEY,
} from '../../src/shared/projects.ts'
import { readProjectSessionToken } from './test-token-helper.ts'

const tempDirs = new Set<string>()
const teardowns: Array<() => Promise<void> | void> = []

function makeScratchPath(tag: string): string {
  const created = mkdtempSync(join(tmpdir(), tag))
  tempDirs.add(created)
  return created
}

function createScratchGitRepo(name = 'turn-ctrl-repo'): string {
  const dir = makeScratchPath(`vela-${name}-`)
  writeFileSync(join(dir, 'README.md'), '# turn controls\n')
  const gitSteps = [
    ['init', '-q', '-b', 'main'],
    ['config', 'user.email', 'test@example.com'],
    ['config', 'user.name', 'Test User'],
    ['add', 'README.md'],
    ['commit', '-q', '-m', 'init'],
  ]
  for (const args of gitSteps) {
    execFileSync('git', args, { cwd: dir })
  }
  return physicalPath(dir)
}

async function pollUntil(
  check: () => boolean,
  description: string,
  budgetMs = 3_000,
): Promise<void> {
  const end = Date.now() + budgetMs
  for (;;) {
    if (check()) return
    if (Date.now() >= end) {
      throw new Error(`Exceeded ${budgetMs}ms waiting for: ${description}`)
    }
    await Bun.sleep(15)
  }
}

type McpCallOutcome = {
  result?: {
    content?: Array<{ type: string; text: string }>
    isError?: boolean
  }
  error?: { code: number; message: string }
}

async function invokeProjectMcp(
  url: string,
  token: string,
  toolName: string,
  toolArgs: Record<string, unknown>,
): Promise<McpCallOutcome> {
  const payload = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: toolName, arguments: toolArgs },
  })
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: payload,
  })
  return (await response.json()) as McpCallOutcome
}

type HarnessSendHook = (
  terminal: string,
  text: string,
  cur: HerdrTerminal | undefined,
  sendOpts?: { force?: boolean },
) => Promise<{ turn: number; started: boolean; status: string } | undefined>

function createTurnControlHarness(
  home: string,
  agentDir: string,
  opts?: { onSend?: HarnessSendHook; rewindSupported?: boolean },
) {
  let seq = 1
  const runInputsByAddr = new Map<string, HerdrRunInput>()
  const terminals = new Map<string, HerdrTerminal>()
  const snapshotListeners = new Set<(s: HerdrSnapshot) => void>()
  const keysSent: Array<{ terminal: string; keys: string[] }> = []
  const attachWrites: Array<{ terminal: string; data: string }> = []
  const rewindCalls: HerdrRewindInput[] = []
  const sent: Array<{
    terminal: string
    text: string
    turnStateAtSend: { closed?: boolean; wakeId?: string | null } | null
  }> = []
  const interrupts: Array<{
    terminal: string
    turnStateAtInterrupt: {
      closed?: boolean
      wakeId?: string | null
      reason?: string | null
    } | null
  }> = []

  // Simulate discovered session transcript user turns keyed by terminal address.
  const sessionTurnsByAddr = new Map<
    string,
    Array<{ id: string; text: string; time: string }>
  >()

  const getSnapshot = (): HerdrSnapshot => ({
    connection: 'connected',
    socketPath: join(home, 'herdr.sock'),
    version: '0.1.23',
    coreName: 'local',
    features: [],
    machines: [],
    docs: { '': { spaces: [] } },
    templates: [],
    herdrAppAvailable: false,
    sessionTitles: {},
    terminals: [...terminals.values()],
  })

  const emitSnapshot = () => {
    const snap = getSnapshot()
    for (const listener of [...snapshotListeners]) listener(snap)
  }

  const updateTerminal = (address: string, patch: Partial<HerdrTerminal>) => {
    const cur = terminals.get(address)
    if (!cur) return
    terminals.set(address, { ...cur, ...patch })
    emitSnapshot()
  }

  const readTurnStateForAddr = async (address: string) => {
    const term = terminals.get(address)
    const slug = term?.labels[PROJECT_LABEL_KEY]
    const threadId = term?.labels[PROJECT_THREAD_LABEL_KEY]
    if (!slug || !threadId) return null
    const loc = projectTurnStateLocation(agentDir, slug, threadId)
    return await readProjectTurnState(loc.filePath, loc.rootBoundary).catch(
      () => null,
    )
  }

  const rewindService = {
    async listRewindPoints(terminalAddress: string): Promise<HerdrRewindInfo> {
      const term = terminals.get(terminalAddress)
      if (!term || opts?.rewindSupported === false) {
        return {
          supported: false,
          reason: 'unsupported_agent',
          canRestoreConversation: false,
          canRestoreCode: false,
          points: [],
        }
      }
      const turns = sessionTurnsByAddr.get(terminalAddress) ?? []
      return {
        supported: true,
        agent: term.engine ?? 'claude',
        canRestoreConversation: true,
        canRestoreCode: false,
        points: turns.map((pt) => ({
          id: pt.id,
          text: pt.text,
          time: pt.time,
          canRestoreCode: false,
          modes: ['conversation'],
        })),
      }
    },
    async previewRewind(): Promise<HerdrRewindPreview> {
      return {
        available: false,
        filesChanged: 0,
        insertions: 0,
        deletions: 0,
        files: [],
      }
    },
    async executeRewind(input: HerdrRewindInput): Promise<HerdrRewindResult> {
      rewindCalls.push(input)
      const term = terminals.get(input.terminal)
      if (!term) {
        return { ok: false, code: 'terminal_not_found', message: 'Gone' }
      }
      if (term.state === 'live' && term.status?.state === 'working') {
        return { ok: false, code: 'agent_busy', message: 'Agent is busy' }
      }
      const turns = sessionTurnsByAddr.get(input.terminal) ?? []
      const idx = turns.findIndex((pt) => pt.id === input.messageId)
      if (idx < 0) {
        return { ok: false, code: 'message_not_found', message: 'Not found' }
      }
      const targetTurn = turns[idx]!
      sessionTurnsByAddr.set(input.terminal, turns.slice(0, idx))
      return {
        ok: true,
        mode: input.mode,
        terminal: term,
        text: targetTurn.text,
        filesChanged: 0,
      }
    },
    async rewindForResend() {
      return {
        ok: false as const,
        code: 'unsupported_agent' as const,
        rewound: false,
        message: 'unused',
      }
    },
  }

  const herdr: ProjectRuntimeHerdrHost = {
    worktreeService: new GitWorktreeService({ home }),
    rewindService,
    client: {
      getSnapshot,
      async get(address: string) {
        const found = terminals.get(address)
        if (!found) throw new Error(`Terminal not found: ${address}`)
        return found
      },
      async run(input: HerdrRunInput) {
        const addr = input.on ? `${input.on}/p${seq++}` : `p${seq++}`
        runInputsByAddr.set(addr, input)
        const term: HerdrTerminal = {
          address: addr,
          machine: input.on ?? null,
          engine: input.argv[0] ?? 'claude',
          name: addr,
          title: input.labels?.['herdr.title'] ?? addr,
          labels: { ...(input.labels ?? {}) },
          argv: [...input.argv],
          cwd: input.cwd ?? home,
          state: 'live',
          created_ms: Date.now(),
          finished_ms: null,
          pid: 9000 + seq,
          parent: null,
          cols: 120,
          rows: 36,
          keep: true,
          reason: null,
          exit_code: null,
          signal: null,
          turn: 0,
          reported: true,
          status: { state: 'idle', app: input.argv[0] ?? 'claude' },
          status_ms: Date.now(),
          records: {},
          foreground: null,
          first_message: null,
          template: null,
          identity: `id-${addr}`,
        }
        terminals.set(addr, term)
        sessionTurnsByAddr.set(addr, [])
        emitSnapshot()
        return term
      },
      async label(address: string, labels: Record<string, string>) {
        const cur = terminals.get(address)
        if (!cur) throw new Error(`Missing terminal ${address}`)
        const updated = { ...cur, labels: { ...cur.labels, ...labels } }
        terminals.set(address, updated)
        emitSnapshot()
        return updated
      },
      async send(
        address: string,
        text: string,
        sendOpts?: { force?: boolean },
      ) {
        const cur = terminals.get(address)
        const custom = await opts?.onSend?.(address, text, cur, sendOpts)
        const turnStateAtSend = await readTurnStateForAddr(address)
        sent.push({ terminal: address, text, turnStateAtSend })
        const list = sessionTurnsByAddr.get(address) ?? []
        list.push({
          id: `sess_pt_${list.length + 1}`,
          text,
          time: new Date().toISOString(),
        })
        sessionTurnsByAddr.set(address, list)
        if (custom) return custom
        if (cur) {
          const alreadyWorking = cur.status?.state === 'working'
          const nextTurn = alreadyWorking ? cur.turn : cur.turn + 1
          terminals.set(address, {
            ...cur,
            turn: nextTurn,
            status: { ...cur.status, state: 'working' },
            status_ms: Date.now(),
          })
          emitSnapshot()
          return {
            turn: nextTurn,
            started: !alreadyWorking,
            status: 'working',
          }
        }
        return { turn: 1, started: true, status: 'working' }
      },
      async keys(address: string, keys: string[]) {
        keysSent.push({ terminal: address, keys })
        return { ok: true }
      },
      async attach(attachOpts) {
        const term = terminals.get(attachOpts.terminal)!
        return {
          terminal: term,
          automaticInput: false,
          write(data: string) {
            attachWrites.push({ terminal: attachOpts.terminal, data })
          },
          resize() {},
          async close() {},
        }
      },
      async interrupt(address: string) {
        const turnStateAtInterrupt = await readTurnStateForAddr(address)
        interrupts.push({ terminal: address, turnStateAtInterrupt })
        const cur = terminals.get(address)
        if (cur && cur.state === 'live') {
          terminals.set(address, {
            ...cur,
            status: { ...cur.status, state: 'idle' },
            status_ms: Date.now(),
          })
          emitSnapshot()
        }
        return { outcome: 'interrupted', key: 'ctrl+c' }
      },
      async kill(address: string) {
        if (!terminals.has(address))
          throw new Error(`Missing terminal ${address}`)
        updateTerminal(address, {
          state: 'finished',
          exit_code: 0,
          finished_ms: Date.now(),
        })
        return terminals.get(address)!
      },
      async rm(address: string) {
        terminals.delete(address)
        emitSnapshot()
      },
    },
    subscribeSnapshot(listener) {
      snapshotListeners.add(listener)
      return () => snapshotListeners.delete(listener)
    },
  }

  return {
    herdr,
    sent,
    interrupts,
    keysSent,
    attachWrites,
    rewindCalls,
    terminals,
    runInputsByAddr,
    sessionTurnsByAddr,
    updateTerminal,
  }
}

afterEach(async () => {
  for (const fn of teardowns.splice(0).reverse()) {
    await fn()
  }
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true })
  }
  tempDirs.clear()
})

async function setupTurnControlProject(opts: {
  prefix: string
  name: string
  slug: string
  coordinatorEngine: 'agy' | 'claude' | 'codex'
  onSend?: HarnessSendHook
}) {
  const home = makeScratchPath(`vela-${opts.prefix}-home-`)
  const agentDir = join(home, '.vela')
  const repo = createScratchGitRepo(`${opts.prefix}-repo`)
  const harness = createTurnControlHarness(home, agentDir, {
    onSend: opts.onSend,
  })
  const events: ProjectRuntimeEvent[] = []
  const errors: Error[] = []
  const runtime = new ProjectRuntime({
    herdr: harness.herdr,
    paths: { agentDir },
    launchOptions: { home },
    v3Options: { mcpServer: { port: 0 } },
    onError: (e) => errors.push(e),
  })
  teardowns.push(() => runtime.dispose())
  runtime.subscribe((ev) => events.push(ev))
  await runtime.start()
  const proj = await runtime.createProject({
    name: opts.name,
    slug: opts.slug,
    repos: [{ id: 'r1', path: repo, machine: null, defaultBranch: 'main' }],
    engineDefaults: {
      coordinator: { engine: opts.coordinatorEngine },
      defaultThread: { engine: 'codex' },
    },
  })
  return { home, agentDir, repo, harness, events, errors, runtime, proj }
}

async function startInitialCoordinatorTurn(params: {
  runtime: ProjectRuntime
  harness: ReturnType<typeof createTurnControlHarness>
  agentDir: string
  slug: string
  prompt: string
}) {
  const sentMsg = await params.runtime.sendChannelMessage(
    params.slug,
    params.prompt,
  )
  await pollUntil(() => params.harness.sent.length === 1, 'turn 1 sent')
  const mainAddr = params.harness.sent[0]!.terminal
  const runInput = params.harness.runInputsByAddr.get(mainAddr)
  const mainTok = readProjectSessionToken({
    env: runInput?.env,
    argv: runInput?.argv,
    agentDir: params.agentDir,
  })!
  return { sentMsg, mainAddr, mainTok }
}

describe('Projects v3 turn cancellation (stopTurn), mid-turn steer/queue, and human message rewind', () => {
  test('Fix 1: stopTurn cancels active and nudging turns cleanly with disarmed turn-state.json and ZERO Unclosed Turn Guard re-nudges', async () => {
    const { agentDir, harness, events, errors, runtime, proj } =
      await setupTurnControlProject({
        prefix: 'stop',
        name: 'Stop Guard',
        slug: 'stop-guard',
        coordinatorEngine: 'agy',
      })

    // Start a Coordinator turn and let it fall idle once so Unclosed Turn Guard enters `nudging` (`Finishing response...`).
    await runtime.sendChannelMessage(proj.slug, 'Run long audit')
    if (errors.length > 0) throw errors[0]!
    await pollUntil(() => harness.sent.length === 1, 'initial wake sent')
    const mainAddr = harness.sent[0]!.terminal
    const mainThreadId =
      harness.terminals.get(mainAddr)!.labels[PROJECT_THREAD_LABEL_KEY]!

    harness.updateTerminal(mainAddr, {
      status: { state: 'idle', app: 'agy' },
      status_ms: Date.now(),
    })
    await pollUntil(
      () =>
        harness.sent.length === 2 &&
        harness.sent[1]!.text.includes('wake_reason: turn_unclosed_nudge'),
      'Unclosed Turn Guard enters nudging state',
    )
    expect(
      runtime.wakeScheduler.getTurnStatus(proj.slug, { role: 'coordinator' })
        ?.phase,
    ).toBe('nudging')

    // Now invoke first-class `stopTurn` while in `nudging`!
    const stopResult = await (
      runtime as unknown as {
        stopTurn: (
          slug: string,
          target?: string,
        ) => Promise<{
          stopped: boolean
          hadInFlightTurn: boolean
          interruptedTerminal: boolean
        }>
      }
    ).stopTurn(proj.slug, 'channel')

    expect(stopResult.stopped).toBe(true)
    expect(stopResult.hadInFlightTurn).toBe(true)
    expect(stopResult.interruptedTerminal).toBe(true)
    expect(harness.interrupts).toHaveLength(1)

    // `turn-state.json` MUST be disarmed BEFORE `herdr.interrupt` runs so Stop Hooks cannot block cancellation.
    expect(harness.interrupts[0]!.turnStateAtInterrupt?.closed).toBe(true)
    expect(harness.interrupts[0]!.turnStateAtInterrupt?.wakeId).toBeNull()

    const loc = projectTurnStateLocation(agentDir, proj.slug, mainThreadId)
    const persistedTurnState = await readProjectTurnState(
      loc.filePath,
      loc.rootBoundary,
    )
    expect(persistedTurnState?.closed).toBe(true)
    expect(persistedTurnState?.wakeId).toBeNull()

    // In-flight wake is cleared, turnStatus transitions cleanly to `stopped`, and subsequent idle triggers ZERO nudges.
    expect(
      runtime.wakeScheduler.getInFlightWake(proj.slug, { role: 'coordinator' }),
    ).toBeNull()
    expect(
      runtime.wakeScheduler.getTurnStatus(proj.slug, { role: 'coordinator' })
        ?.phase,
    ).toBe('stopped')
    expect(
      events.some(
        (ev) =>
          ev.type === 'project_turn_state_changed' &&
          ev.projectSlug === proj.slug &&
          ev.target === 'channel' &&
          ev.status.phase === 'stopped',
      ),
    ).toBe(true)

    // Even if another idle/done snapshot arrives afterwards, ZERO extra nudges fire.
    harness.updateTerminal(mainAddr, {
      status: { state: 'done', app: 'agy' },
      status_ms: Date.now() + 10,
    })
    await Bun.sleep(60)
    expect(harness.sent).toHaveLength(2)
  })

  test('Fix 2: mid-turn Steer injects directly with turn-state re-armed, and Queue exposes visible items with promote & cancel', async () => {
    const { agentDir, harness, runtime, proj } = await setupTurnControlProject({
      prefix: 'steer',
      name: 'Steer Queue',
      slug: 'steer-queue',
      coordinatorEngine: 'claude',
    })

    // Turn 1 starts working.
    const {
      sentMsg: first,
      mainAddr,
      mainTok,
    } = await startInitialCoordinatorTurn({
      runtime,
      harness,
      agentDir,
      slug: proj.slug,
      prompt: 'First prompt',
    })

    // 1. Queuing while running does NOT write out-of-order to messages.jsonl and exposes a visible queued item.
    const queued = await runtime.sendChannelMessage(
      proj.slug,
      'Queued follow-up to cancel',
      { deliveryMode: 'queue' } as Record<string, unknown>,
    )
    expect((queued as { delivery?: string }).delivery).toBe('queued')
    expect(harness.sent).toHaveLength(1)

    const pageWithQueue = await runtime.listMessages(proj.slug, 'channel')
    expect(pageWithQueue.messages.map((m) => m.id)).toEqual([first.message!.id])
    const queueItems = (
      pageWithQueue as {
        queue?: { items: Array<{ id: string; content: string }> }
      }
    ).queue?.items
    expect(queueItems).toHaveLength(1)
    expect(queueItems![0]!.content).toBe('Queued follow-up to cancel')

    // Cancelling the queued item removes it cleanly without touching messages.jsonl.
    const cancelled = await (
      runtime as unknown as {
        cancelQueuedMessage: (
          slug: string,
          target: string,
          itemId?: string,
        ) => Promise<{ removedCount: number }>
      }
    ).cancelQueuedMessage(proj.slug, 'channel', queueItems![0]!.id)
    expect(cancelled.removedCount).toBe(1)
    expect(
      (
        (await runtime.listMessages(proj.slug, 'channel')) as {
          queue?: { items: unknown[] }
        }
      ).queue?.items ?? [],
    ).toHaveLength(0)

    // 2. Direct mid-turn Steer persists to messages.jsonl, injects via Claude native steer CSI,
    //    resets nudgeCount/turnClosed, and keeps turn-state.json armed until agent calls post_message!
    const steered = await runtime.sendChannelMessage(
      proj.slug,
      'Pivot immediately to option B',
      { deliveryMode: 'steer' } as Record<string, unknown>,
    )
    expect((steered as { delivery?: string }).delivery).toBe('steered')
    expect(steered.message?.content).toBe('Pivot immediately to option B')
    expect(harness.sent).toHaveLength(2)
    expect(harness.sent[1]!.text).toContain(`message_id=${steered.message!.id}`)
    expect(harness.sent[1]!.text).toContain('Pivot immediately to option B')
    expect(
      harness.attachWrites.some(
        (w) => w.terminal === mainAddr && w.data === '\x1b[13;5u',
      ),
    ).toBe(true)

    const inFlightAfterSteer = runtime.wakeScheduler.getInFlightWake(
      proj.slug,
      { role: 'coordinator' },
    )
    expect(inFlightAfterSteer?.turnClosed).toBe(false)
    expect(inFlightAfterSteer?.nudgeCount).toBe(0)

    // Agent closes turn via MCP post_message -> turn closes cleanly.
    const mcpUrl = runtime.getMcpServerUrl()!
    const posted = await invokeProjectMcp(mcpUrl, mainTok, 'post_message', {
      target: 'channel',
      content: 'Pivoted to option B.',
      last_message: true,
    })
    expect(posted.result?.isError).toBe(false)
    expect(
      runtime.wakeScheduler.getInFlightWake(proj.slug, { role: 'coordinator' }),
    ).toBeNull()
  })

  test('Fix 3: human message Rewind matches exact message_id, rewinds session + truncates messages.jsonl atomically, and preserves sibling Threads', async () => {
    const { agentDir, harness, events, runtime, proj } =
      await setupTurnControlProject({
        prefix: 'rewind',
        name: 'Rewind Safety',
        slug: 'rewind-safety',
        coordinatorEngine: 'claude',
      })

    // Turn 1
    const {
      sentMsg: msg1,
      mainAddr,
      mainTok,
    } = await startInitialCoordinatorTurn({
      runtime,
      harness,
      agentDir,
      slug: proj.slug,
      prompt: 'First question',
    })
    const mcpUrl = runtime.getMcpServerUrl()!

    await invokeProjectMcp(mcpUrl, mainTok, 'post_message', {
      target: 'channel',
      content: 'First answer',
      last_message: true,
    })
    harness.updateTerminal(mainAddr, {
      status: { state: 'idle', app: 'claude' },
    })

    // Spawn a sibling Thread with its own worktree & message log!
    const spawned = await runtime.spawnThread(proj.slug, {
      title: 'Keep Me Intact',
      repoId: 'r1',
      runSetupScript: false,
    })
    teardowns.push(async () => {
      await runtime
        .cleanupThreadWorktree(proj.slug, spawned.thread.id, {
          force: true,
          deleteBranch: true,
        })
        .catch(() => {})
    })
    await runtime.sendThreadMessage(
      proj.slug,
      spawned.thread.id,
      'Thread prompt',
    )

    // Turn 2 on Main Channel
    const msg2 = await runtime.sendChannelMessage(proj.slug, 'Wrong direction')
    await pollUntil(
      () =>
        harness.sent.some(
          (s) => s.terminal === mainAddr && s.text.includes('Wrong direction'),
        ),
      'turn 2 sent',
    )
    await invokeProjectMcp(mcpUrl, mainTok, 'post_message', {
      target: 'channel',
      content: 'Reply to wrong direction',
      last_message: true,
    })
    harness.updateTerminal(mainAddr, {
      status: { state: 'idle', app: 'claude' },
    })

    // List rewind points for Main Channel -> maps both human messages cleanly and reports hasThreads=true.
    const rewindApi = runtime as unknown as {
      listRewindPoints: (
        slug: string,
        target?: string,
      ) => Promise<{
        supported: boolean
        hasThreads?: boolean
        points: Array<{ projectMessageId: string; sessionMessageId: string }>
      }>
      rewindMessage: (
        slug: string,
        target: string,
        messageId: string,
        mode?: 'both' | 'conversation' | 'code',
      ) => Promise<{
        ok: boolean
        restoredContent?: string
        removedCount?: number
      }>
    }

    const info = await rewindApi.listRewindPoints(proj.slug, 'channel')
    expect(info.supported).toBe(true)
    expect(info.hasThreads).toBe(true)
    expect(info.points.map((p) => p.projectMessageId)).toEqual([
      msg1.message!.id,
      msg2.message!.id,
    ])

    // Rewind to msg2 -> rewinds underlying session AND atomically truncates channel/messages.jsonl before msg2.
    const rewound = await rewindApi.rewindMessage(
      proj.slug,
      'channel',
      msg2.message!.id,
      'conversation',
    )
    expect(rewound.ok).toBe(true)
    expect(rewound.restoredContent).toBe('Wrong direction')
    expect(rewound.removedCount).toBe(2) // msg2 + its reply
    expect(harness.rewindCalls).toHaveLength(1)
    expect(harness.rewindCalls[0]!.messageId).toBe(
      info.points[1]!.sessionMessageId,
    )

    // Channel log now has ONLY msg1 + First answer.
    const afterChannel = await runtime.listMessages(proj.slug, 'channel')
    expect(afterChannel.messages.map((m) => m.content)).toEqual([
      'First question',
      'First answer',
    ])
    expect(
      events.some(
        (ev) =>
          (ev as { type: string }).type === 'project_messages_replaced' &&
          (ev as { projectSlug?: string }).projectSlug === proj.slug &&
          (ev as { target?: string }).target === 'channel',
      ),
    ).toBe(true)

    // Sibling Thread & its message log remain 100% untouched!
    const threadsAfter = await runtime.listThreads(proj.slug)
    expect(threadsAfter.some((t) => t.id === spawned.thread.id)).toBe(true)
    const threadMsgsAfter = await runtime.listMessages(
      proj.slug,
      spawned.thread.id,
    )
    expect(threadMsgsAfter.messages.map((m) => m.content)).toEqual([
      'Thread prompt',
    ])
  })

  test('Edge cases: stopTurn pauses queued items, blocked steer falls back to queue, agy steers via alt+m, Rewind rejects busy/missing/false-match, and remote-host rewrites preserve hostId', async () => {
    // 1. Exact message_id extractor ignores Wake Context presence headers & quoted_message blocks
    const wakeEnvelope = [
      '[Wake Context — applies to this wake turn only]',
      'last_user_message_in_channel: 1m ago (message_id: msg_prev_ignored)',
      '--- Event (type=user_message, time=2026-12-31T16:30:00Z, message_id=msg_real_target) ---',
      'quoted_message (id=msg_quoted_ignored, author=human, timestamp=2026-12-31T16:28:00Z):',
      'old quoted body',
      'Actual user request',
      '--- Event (type=relay, time=2026-12-31T16:30:01Z, message_id=msg_relay_ignored) ---',
      'relay text',
    ].join('\n')
    expect(extractHumanWakeMessageIds(wakeEnvelope)).toEqual([
      'msg_real_target',
    ])

    // 2. Remote-host response rewrite & event normalization for rewind-message, project_queue_changed, project_messages_replaced
    const rewritten = applyProjectResponseRewrite(
      'rewind-message',
      {
        ok: true,
        projectSlug: 'alpha',
        target: 'channel',
        mode: 'conversation',
        rewoundMessageId: 'msg_2',
        restoredContent: 'hello',
        removedCount: 2,
        filesChanged: 0,
        terminalAddress: 'local/main-1',
        replacedTerminal: 'local/main-0',
      },
      'mac-studio',
    ) as { terminalAddress: string; replacedTerminal: string }
    expect(rewritten.terminalAddress).toBe('bridge:mac-studio:local/main-1')
    expect(rewritten.replacedTerminal).toBe('bridge:mac-studio:local/main-0')

    const normQueue = normalizeRemoteProjectBridgeEvent(
      {
        type: 'project_queue_changed',
        projectSlug: 'alpha',
        target: 'channel',
        queue: {
          projectSlug: 'alpha',
          target: 'channel',
          items: [
            { id: 'pq_1', content: 'next', createdAt: 10, attachments: [] },
          ],
          paused: true,
          pausedReason: 'interrupted',
        },
      },
      'mac-studio',
    )
    expect(normQueue.type).toBe('project_queue_changed')
    expect(normQueue.hostId).toBe('mac-studio')

    const normReplaced = normalizeRemoteProjectBridgeEvent(
      {
        type: 'project_messages_replaced',
        projectSlug: 'alpha',
        target: 'channel',
        messages: [],
        hasMore: false,
      },
      'mac-studio',
    )
    expect(normReplaced.type).toBe('project_messages_replaced')
    expect(normReplaced.hostId).toBe('mac-studio')

    // 3. Runtime edge cases: agy alt+m mid-turn steer, blocked steer -> queue fallback,
    //    stopTurn pausing queue without auto-drain, promoteQueuedMessage, and busy/missing rewind rejections
    const { harness, runtime, proj } = await setupTurnControlProject({
      prefix: 'edge',
      name: 'Edge Cases',
      slug: 'edge-cases',
      coordinatorEngine: 'agy',
    })

    const m1 = await runtime.sendChannelMessage(proj.slug, 'Start agy turn')
    await pollUntil(() => harness.sent.length === 1, 'agy turn 1 sent')
    const mainAddr = harness.sent[0]!.terminal

    // Rewind while busy returns agent_busy honestly without mutating messages.jsonl
    const busyRewind = await runtime.rewindMessage(
      proj.slug,
      'channel',
      m1.message!.id,
      'conversation',
    )
    expect(busyRewind.ok).toBe(false)
    if (!busyRewind.ok) expect(busyRewind.code).toBe('agent_busy')

    // agy mid-turn steer dispatches alt+m
    const agySteer = await runtime.sendChannelMessage(
      proj.slug,
      'Agy steer now',
      { deliveryMode: 'steer' },
    )
    expect(agySteer.delivery).toBe('steered')
    expect(
      harness.keysSent.some(
        (k) => k.terminal === mainAddr && k.keys.includes('alt+m'),
      ),
    ).toBe(true)

    // Blocked terminal: steer falls back cleanly to queue without writing to PTY
    const sentBeforeBlocked = harness.sent.length
    harness.updateTerminal(mainAddr, {
      status: { state: 'blocked', app: 'agy', msg: 'Approve command?' },
    })
    const blockedFallback = await runtime.sendChannelMessage(
      proj.slug,
      'Hold until approved',
      { deliveryMode: 'steer' },
    )
    expect(blockedFallback.delivery).toBe('queued')
    expect(harness.sent).toHaveLength(sentBeforeBlocked)

    // stopTurn pauses the queued item and prevents auto-drain when terminal returns idle
    const stopped = await runtime.stopTurn(proj.slug, 'channel')
    expect(stopped.stopped).toBe(true)
    const afterStopPage = await runtime.listMessages(proj.slug, 'channel')
    expect(afterStopPage.queue?.paused).toBe(true)
    expect(afterStopPage.queue?.pausedReason).toBe('interrupted')
    expect(afterStopPage.queue?.items).toHaveLength(1)

    harness.updateTerminal(mainAddr, { status: { state: 'idle', app: 'agy' } })
    await Bun.sleep(60)
    expect(harness.sent).toHaveLength(sentBeforeBlocked)

    // Promoting the paused queued item delivers it cleanly
    const promoted = await runtime.promoteQueuedMessage(proj.slug, 'channel')
    expect(promoted.promoted).toBe(true)
    expect(promoted.delivery).toBe('delivered')
    await pollUntil(
      () => harness.sent.length === sentBeforeBlocked + 1,
      'promoted queued item delivered',
    )

    // Rewinding a message not in active session returns message_not_found cleanly
    await runtime.stopTurn(proj.slug, 'channel')
    harness.updateTerminal(mainAddr, { status: { state: 'idle', app: 'agy' } })
    const missingRewind = await runtime.rewindMessage(
      proj.slug,
      'channel',
      'msg_pre_handoff_gone',
      'conversation',
    )
    expect(missingRewind.ok).toBe(false)
    if (!missingRewind.ok) expect(missingRewind.code).toBe('message_not_found')

    // 4. Mid-turn steer recovers from `herdr-core` `unavailable: output has not settled`
    //    on actively working terminals (verified `working` -> `force: true`), while refusing
    //    `force: true` if the terminal transitions to `blocked` before retry.
    const forcedCalls: boolean[] = []
    let simulateUnsettled = false
    let flipBlockedOnUnsettled = false
    let codexHarnessRef: ReturnType<typeof createTurnControlHarness> | null =
      null
    const codexCtx = await setupTurnControlProject({
      prefix: 'unsettled',
      name: 'Unsettled Steer',
      slug: 'unsettled-steer',
      coordinatorEngine: 'codex',
      onSend: async (addr, _text, _cur, sendOpts) => {
        forcedCalls.push(Boolean(sendOpts?.force))
        if (simulateUnsettled && !sendOpts?.force) {
          if (flipBlockedOnUnsettled) {
            codexHarnessRef?.updateTerminal(addr, {
              status: { state: 'blocked', app: 'codex', msg: 'Approve?' },
            })
          }
          const err = Object.assign(
            new Error(`${addr} is still starting: its output has not settled`),
            { kind: 'unavailable' },
          )
          throw err
        }
        return undefined
      },
    })
    codexHarnessRef = codexCtx.harness

    await codexCtx.runtime.sendChannelMessage(
      codexCtx.proj.slug,
      'Start codex spinner turn',
    )
    await pollUntil(
      () => codexCtx.harness.sent.length === 1,
      'codex turn 1 sent',
    )

    simulateUnsettled = true
    const recoveredSteer = await codexCtx.runtime.sendChannelMessage(
      codexCtx.proj.slug,
      'Steer past live spinner',
      { deliveryMode: 'steer' },
    )
    expect(recoveredSteer.delivery).toBe('steered')
    expect(forcedCalls.slice(-2)).toEqual([false, true])

    flipBlockedOnUnsettled = true
    await expect(
      codexCtx.runtime.sendChannelMessage(
        codexCtx.proj.slug,
        'Must not force blocked dialog',
        { deliveryMode: 'steer' },
      ),
    ).rejects.toThrow('output has not settled')
    expect(forcedCalls[forcedCalls.length - 1]).toBe(false)
  })

  test('Codex review regressions: Stop cancels preparing delivery, failed queue prep preserves & pauses item with error, and untracked working -> idle drains queue automatically', async () => {
    const coordTarget = { role: 'coordinator' as const }

    // 1. Stop requested while presence snapshot preparation is awaiting cancels delivery cleanly
    const prepCtx = await setupTurnControlProject({
      prefix: 'prep-stop',
      name: 'Prep Stop',
      slug: 'prep-stop',
      coordinatorEngine: 'claude',
    })
    const { presence } = prepCtx.runtime.wakeScheduler
    const origGetPresence = presence.getPresenceSnapshot.bind(presence)
    let releasePresence: (() => void) | null = null
    let presenceCalls = 0
    presence.getPresenceSnapshot = async (slug, opts) => {
      if (++presenceCalls === 1) {
        await new Promise<void>((resolve) => {
          releasePresence = resolve
        })
      }
      return origGetPresence(slug, opts)
    }

    const pendingSend = prepCtx.runtime.sendChannelMessage(
      prepCtx.proj.slug,
      'Cancel me while preparing',
    )
    await pollUntil(() => releasePresence !== null, 'drain preparing presence')
    const stoppedPreparing = await prepCtx.runtime.stopTurn(
      prepCtx.proj.slug,
      'channel',
    )
    expect(stoppedPreparing).toMatchObject({
      stopped: true,
      hadInFlightTurn: true,
    })
    releasePresence!()
    await pendingSend
    await Bun.sleep(40)
    expect(prepCtx.harness.sent).toHaveLength(0)
    expect(
      prepCtx.runtime.wakeScheduler.getInFlightWake(
        prepCtx.proj.slug,
        coordTarget,
      ),
    ).toBeNull()
    expect(
      prepCtx.runtime.wakeScheduler.getTurnStatus(
        prepCtx.proj.slug,
        coordTarget,
      )?.phase,
    ).toBe('stopped')

    // 2. Failed preparation (`beforeDeliver` throws) on auto-drained queued human item restores & pauses with error
    const failCtx = await setupTurnControlProject({
      prefix: 'prep-fail',
      name: 'Prep Fail',
      slug: 'prep-fail',
      coordinatorEngine: 'claude',
    })
    const { mainAddr: failAddr, mainTok: failTok } =
      await startInitialCoordinatorTurn({
        runtime: failCtx.runtime,
        harness: failCtx.harness,
        agentDir: failCtx.agentDir,
        slug: failCtx.proj.slug,
        prompt: 'Turn 1 before prep failure',
      })
    expect(
      (
        await failCtx.runtime.sendChannelMessage(
          failCtx.proj.slug,
          'Preserve me when upload fails',
        )
      ).delivery,
    ).toBe('queued')
    const origAppend = failCtx.runtime.channelStore.appendMessage.bind(
      failCtx.runtime.channelStore,
    )
    let failNextHuman = true
    failCtx.runtime.channelStore.appendMessage = async (slug, input) => {
      if (failNextHuman && input.author.kind === 'human') {
        failNextHuman = false
        throw new Error('Attachment storage quota exceeded')
      }
      return origAppend(slug, input)
    }
    await invokeProjectMcp(
      failCtx.runtime.getMcpServerUrl()!,
      failTok,
      'post_message',
      { target: 'channel', content: 'Turn 1 done', last_message: true },
    )
    failCtx.harness.updateTerminal(failAddr, {
      status: { state: 'idle', app: 'claude' },
    })
    const getFailQueue = () =>
      failCtx.runtime.wakeScheduler.getQueueState(
        failCtx.proj.slug,
        coordTarget,
      )
    await pollUntil(
      () => getFailQueue().pausedReason === 'error',
      'failed queued human item restored and paused with error',
    )
    const failedQueue = getFailQueue()
    expect(failedQueue.paused).toBe(true)
    expect(failedQueue.lastError).toContain('Attachment storage quota exceeded')
    expect(failedQueue.items.map((it) => it.content)).toEqual([
      'Preserve me when upload fails',
    ])
    expect(
      failCtx.errors.some((e) =>
        e.message.includes('Attachment storage quota exceeded'),
      ),
    ).toBe(true)

    // 3. Queued message entered after tool turn-close while CLI is still `working` drains automatically on `idle`
    const idleCtx = await setupTurnControlProject({
      prefix: 'untracked-idle',
      name: 'Untracked Idle',
      slug: 'untracked-idle',
      coordinatorEngine: 'claude',
    })
    const { mainAddr: idleAddr, mainTok: idleTok } =
      await startInitialCoordinatorTurn({
        runtime: idleCtx.runtime,
        harness: idleCtx.harness,
        agentDir: idleCtx.agentDir,
        slug: idleCtx.proj.slug,
        prompt: 'Turn 1 closes MCP before CLI idles',
      })
    await invokeProjectMcp(
      idleCtx.runtime.getMcpServerUrl()!,
      idleTok,
      'post_message',
      { target: 'channel', content: 'Closing MCP early', last_message: true },
    )
    expect(
      idleCtx.runtime.wakeScheduler.getInFlightWake(
        idleCtx.proj.slug,
        coordTarget,
      ),
    ).toBeNull()
    expect(idleCtx.harness.terminals.get(idleAddr)?.status?.state).toBe(
      'working',
    )
    const queuedFinishing = await idleCtx.runtime.sendChannelMessage(
      idleCtx.proj.slug,
      'Drain me once CLI finishes',
    )
    expect(queuedFinishing.delivery).toBe('queued')
    expect(idleCtx.harness.sent).toHaveLength(1)
    idleCtx.harness.updateTerminal(idleAddr, {
      status: { state: 'idle', app: 'claude' },
      status_ms: Date.now(),
    })
    await pollUntil(
      () =>
        idleCtx.harness.sent.some((s) =>
          s.text.includes('Drain me once CLI finishes'),
        ),
      'queued human message auto-drained when untracked terminal became idle',
    )
    const afterDrain = await idleCtx.runtime.listMessages(
      idleCtx.proj.slug,
      'channel',
    )
    expect(afterDrain.queue?.items ?? []).toHaveLength(0)
    expect(
      afterDrain.messages.some(
        (m) => m.content === 'Drain me once CLI finishes',
      ),
    ).toBe(true)
  })
})
