import { afterEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createBridgeServer } from '../../src/bridge/server.ts'
import { HerdrNotificationController } from '../../src/main/herdr/notifications.ts'
import { HerdrSleepService } from '../../src/main/herdr/sleep-service.ts'
import { GitWorktreeService } from '../../src/main/herdr/worktree-service.ts'
import { shouldPresentProjectHudAlert } from '../../src/main/projects/desktop-wiring.ts'
import { physicalPath } from '../../src/main/projects/paths.ts'
import {
  ProjectRuntime,
  type ProjectRuntimeEvent,
  type ProjectRuntimeHerdrHost,
} from '../../src/main/projects/runtime.ts'
import { projectTurnStateLocation } from '../../src/main/projects/session-bundle.ts'
import type {
  HerdrRunInput,
  HerdrSleepState,
  HerdrSnapshot,
  HerdrTerminal,
} from '../../src/shared/herdr.ts'
import {
  PROJECT_LABEL_KEY,
  PROJECT_ROLE_LABEL_KEY,
} from '../../src/shared/projects.ts'
import { FakeHerdrCore } from '../herdr-fake-core.ts'
import { readProjectSessionToken } from './test-token-helper.ts'

const scratchDirs: string[] = []
const cleanupCallbacks: Array<() => Promise<void> | void> = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  scratchDirs.push(dir)
  return dir
}

function initGitRepo(name = 'v3-harness-repo'): string {
  const dir = makeTempDir(`vela-${name}-`)
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], {
    cwd: dir,
  })
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir })
  writeFileSync(join(dir, 'README.md'), '# v3 harness\n')
  execFileSync('git', ['add', 'README.md'], { cwd: dir })
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir })
  return physicalPath(dir)
}

async function waitUntil(
  predicate: () => boolean,
  label: string,
  timeoutMs = 3_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await Bun.sleep(15)
  }
  if (!predicate()) {
    throw new Error(`Timed out waiting for: ${label}`)
  }
}

async function callMcp(
  url: string,
  token: string,
  method: string,
  params: Record<string, unknown>,
  id = 1,
): Promise<{
  status: number
  json: {
    result?: {
      content?: Array<{ type: string; text: string }>
      isError?: boolean
      _meta?: { terminateTurn?: boolean }
      tools?: Array<{ name: string }>
      serverInfo?: { name: string }
    }
    error?: { code: number; message: string }
  }
}> {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  })
  const json = (await res.json()) as {
    result?: {
      content?: Array<{ type: string; text: string }>
      isError?: boolean
      _meta?: { terminateTurn?: boolean }
      tools?: Array<{ name: string }>
      serverInfo?: { name: string }
    }
    error?: { code: number; message: string }
  }
  return { status: res.status, json }
}

function createV3HarnessHost(
  home: string,
  agentDir: string,
  opts?: {
    isMainWindowFocused?: () => boolean
    withSleepService?: boolean
    readScreen?: (
      terminal: string,
    ) => Promise<{ text: string; lines?: number; cols?: number }>
    onSend?: (
      terminal: string,
      text: string,
      cur: HerdrTerminal | undefined,
    ) => { turn: number; started: boolean; status: string } | undefined
  },
) {
  let seq = 1
  const terminals = new Map<string, HerdrTerminal>()
  const snapshotListeners = new Set<(s: HerdrSnapshot) => void>()
  const sent: Array<{
    terminal: string
    text: string
    turnStateAtSend: { closed?: boolean; wakeId?: string | null } | null
  }> = []
  const runInputsByAddr = new Map<string, HerdrRunInput>()
  let sleepingMap: Record<string, HerdrSleepState> = {}
  const worktreeService = new GitWorktreeService({ home })

  const buildSnapshot = (): HerdrSnapshot => ({
    connection: 'connected',
    socketPath: '/tmp/v3-harness-hc.sock',
    version: '0.1.23',
    coreName: 'local',
    features: [],
    terminals: [...terminals.values()],
    machines: [],
    docs: {},
    templates: [],
    herdrAppAvailable: false,
    sessionTitles: {},
    ...(Object.keys(sleepingMap).length > 0 ? { sleeping: sleepingMap } : {}),
  })

  const emitSnapshot = () => {
    const snap = buildSnapshot()
    for (const listener of snapshotListeners) listener(snap)
  }

  const client: ProjectRuntimeHerdrHost['client'] = {
    getSnapshot: buildSnapshot,
    async run(input: HerdrRunInput): Promise<HerdrTerminal> {
      const address = `t${seq++}`
      const term: HerdrTerminal = {
        address,
        machine: input.on ?? null,
        engine: input.argv?.[0] ?? 'claude',
        name: input.name ?? null,
        title: input.name ?? '',
        labels: { ...(input.labels ?? {}) },
        argv: [...(input.argv ?? [])],
        cwd: input.cwd ?? '',
        state: 'live',
        created_ms: Date.now(),
        finished_ms: null,
        pid: 7100 + seq,
        parent: null,
        cols: 120,
        rows: 40,
        keep: input.keep === true,
        reason: null,
        exit_code: null,
        signal: null,
        turn: 0,
        reported: false,
        status: { state: 'idle' },
        status_ms: Date.now(),
        records: {},
        foreground: null,
        first_message: null,
        template: null,
        identity: '',
      }
      terminals.set(address, term)
      runInputsByAddr.set(address, input)
      emitSnapshot()
      return term
    },
    async get(address: string) {
      const found = terminals.get(address)
      if (!found) throw new Error(`Terminal not found: ${address}`)
      return found
    },
    async label(address: string, labels: Record<string, string>) {
      const cur = terminals.get(address)
      if (!cur) throw new Error(`Terminal not found: ${address}`)
      const updated = { ...cur, labels: { ...cur.labels, ...labels } }
      terminals.set(address, updated)
      emitSnapshot()
      return updated
    },
    async send(terminal: string, text: string) {
      const cur = terminals.get(terminal)
      let turnStateAtSend: { closed?: boolean; wakeId?: string | null } | null =
        null
      const slug = cur?.labels[PROJECT_LABEL_KEY]
      const threadId = cur?.labels['vela.thread']
      if (slug && threadId) {
        const loc = projectTurnStateLocation(agentDir, slug, threadId)
        if (existsSync(loc.filePath)) {
          turnStateAtSend = JSON.parse(readFileSync(loc.filePath, 'utf8')) as {
            closed?: boolean
            wakeId?: string | null
          }
        }
      }
      sent.push({ terminal, text, turnStateAtSend })
      const override = opts?.onSend?.(terminal, text, cur)
      if (override) {
        return override
      }
      if (cur) {
        terminals.set(terminal, {
          ...cur,
          turn: cur.turn + 1,
          status: { state: 'working' },
          status_ms: Date.now(),
        })
        emitSnapshot()
      }
      return { turn: (cur?.turn ?? 0) + 1, started: true, status: 'working' }
    },
    ...(opts?.readScreen
      ? {
          async readScreen(terminal: string) {
            const screen = await opts.readScreen!(terminal)
            return {
              text: screen.text,
              complete: true,
              how: 'screen' as const,
              why: null,
            }
          },
        }
      : {}),
    async kill(address: string) {
      const cur = terminals.get(address)
      if (!cur) throw new Error(`Terminal not found: ${address}`)
      const next = { ...cur, state: 'finished', exit_code: 0 }
      terminals.set(address, next)
      emitSnapshot()
      return next
    },
    async rm(address: string) {
      terminals.delete(address)
      emitSnapshot()
    },
  }

  let sleepService: HerdrSleepService | null = null
  if (opts?.withSleepService) {
    sleepService = new HerdrSleepService({
      client: {
        getSnapshot: buildSnapshot,
        get: client.get,
        kill: async (addr: string) => {
          await client.kill!(addr)
        },
        rm: async (addr: string) => {
          await client.rm!(addr)
        },
        run: (input: HerdrRunInput) => client.run(input),
        label: (addr: string, labels: Record<string, string>) =>
          client.label(addr, labels),
        keys: async (addr: string) => {
          const cur = terminals.get(addr)
          if (cur) {
            terminals.set(addr, {
              ...cur,
              state: 'finished',
              exit_code: 0,
              finished_ms: Date.now(),
            })
            emitSnapshot()
          }
          return { ok: true }
        },
        readScreen: async () => ({ text: '', lines: 40, cols: 120 }),
        attach: async () => ({
          automaticInput: true,
          write() {},
          resize() {},
          async close() {},
        }),
        setSleeping(next: Readonly<Record<string, HerdrSleepState>>) {
          sleepingMap = { ...next }
          emitSnapshot()
        },
        setPtyHeadroom() {},
      } as never,
      launchTerminal: (input) => client.run(input),
      stateDir: join(agentDir, 'sleep-state'),
      homeDir: home,
      sweepIntervalMs: 0,
      pollMs: 5,
      quitGraceMs: 50,
      psRunner: async () => '',
    })
    cleanupCallbacks.push(() => sleepService?.dispose())
  }

  const host: ProjectRuntimeHerdrHost = {
    worktreeService,
    client,
    sleepService,
    isMainWindowFocused: opts?.isMainWindowFocused,
    approval: {
      async getApproval(address) {
        const cur = terminals.get(address)
        if (cur?.status?.state !== 'blocked') return null
        return {
          address,
          foregroundPid: cur.pid,
          turn: cur.turn,
          statusKind: 'permission',
          observedAtMs: Date.now(),
          promptKey: `pk:${cur.status.msg ?? 'approve'}`,
          parsed: {
            kind: 'permission',
            mode: 'numbered',
            title: cur.status.msg ?? 'Run dangerous migration?',
            screen: `${cur.status.msg ?? 'Run dangerous migration?'}\n1. Allow\n2. Deny`,
            options: [
              { label: 'Allow', number: '1', keys: ['1', 'enter'] },
              { label: 'Deny', number: '2', keys: ['2', 'enter'] },
            ],
          },
        }
      },
      async resolveApproval() {
        return { ok: true, via: 'automatic_input' }
      },
    },
    subscribeSnapshot(listener) {
      snapshotListeners.add(listener)
      return () => snapshotListeners.delete(listener)
    },
  }

  return {
    host,
    sleepService,
    terminals,
    sent,
    runInputsByAddr,
    updateTerminal(address: string, patch: Partial<HerdrTerminal>) {
      const cur = terminals.get(address)
      if (!cur) throw new Error(`Missing terminal ${address}`)
      terminals.set(address, { ...cur, ...patch, status_ms: Date.now() })
      emitSnapshot()
    },
    dispose() {
      worktreeService.dispose()
      snapshotListeners.clear()
    },
  }
}

afterEach(async () => {
  const errors: unknown[] = []
  while (cleanupCallbacks.length > 0) {
    try {
      await cleanupCallbacks.pop()!()
    } catch (error) {
      errors.push(error)
    }
  }
  while (scratchDirs.length > 0) {
    try {
      rmSync(scratchDirs.pop()!, { recursive: true, force: true })
    } catch (error) {
      errors.push(error)
    }
  }
  if (errors.length === 1) throw errors[0]
  if (errors.length > 1) {
    throw new AggregateError(
      errors,
      'v3-runtime-harness teardown encountered multiple cleanup failures',
    )
  }
})

describe('Projects v3 Runtime Harness E2E (Slice 3)', () => {
  test('drives Channel -> auto-launch Main -> turn-state before send -> MCP create_thread verbatim quote -> thread post_message -> no_reply_needed holding_updates -> notify/focused HUD suppression', async () => {
    const agentDir = makeTempDir('vela-v3-agent-')
    const home = makeTempDir('vela-v3-home-')
    const repo = initGitRepo('v3-loop')
    let windowFocused = true
    const harness = createV3HarnessHost(home, agentDir, {
      isMainWindowFocused: () => windowFocused,
    })
    cleanupCallbacks.push(() => harness.dispose())

    const runtime = new ProjectRuntime({
      herdr: harness.host,
      paths: { agentDir, env: {} },
      launchOptions: { home, env: {} },
      sleepPolicyOptions: { sweepIntervalMs: 0 },
      routinePollIntervalMs: 0,
      v3Options: {
        presence: {
          activeWindowMs: 40,
          awayThresholdMs: 5_000,
        },
        wakeScheduler: {
          timeLimitMs: 120,
          quietWindowMs: 80,
          quietDraftPollMs: 25,
          catchUpMs: 250,
          maxUnclosedTurnNudges: 2,
        },
      },
    })
    cleanupCallbacks.push(() => runtime.dispose())
    const events: ProjectRuntimeEvent[] = []
    runtime.subscribe((ev) => events.push(ev))
    await runtime.start()

    const mcpUrl = runtime.getMcpServerUrl()
    expect(mcpUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/)

    const proj = await runtime.createProject({
      name: 'V3 Loop',
      slug: 'v3-loop',
      repos: [{ id: 'r1', path: repo, machine: null, defaultBranch: 'main' }],
    })

    // 1. Human sends first channel message BEFORE Main is launched -> auto-launches Main,
    //    writes turn-state.json (closed: false) BEFORE hc send, and delivers dynamic Wake Header!
    const sentHuman = await runtime.sendChannelMessage(
      proj.slug,
      'Please audit OAuth token rotation and check PR #42.',
    )
    expect(sentHuman.message.target).toBe('channel')
    expect(sentHuman.message.author).toEqual({ kind: 'human' })

    await waitUntil(
      () => harness.sent.length === 1,
      'Main auto-launched and received user_message wake',
    )
    const updatedProj = (await runtime.getProject(proj.slug))!
    expect(updatedProj.mainTerminalAddress).toBeTruthy()
    const mainAddr = updatedProj.mainTerminalAddress!
    const mainRun = harness.runInputsByAddr.get(mainAddr)!
    expect(mainRun.env?.VELA_PROJECT_V3).toBe('1')
    expect(mainRun.env?.VELA_PROJECT_TOKEN).toBeUndefined()
    expect(harness.sent[0]!.terminal).toBe(mainAddr)
    expect(harness.sent[0]!.turnStateAtSend?.closed).toBe(false)
    expect(harness.sent[0]!.turnStateAtSend?.wakeId).toBeTruthy()
    expect(harness.sent[0]!.text).toContain(
      '[Wake Context — applies to this wake turn only]',
    )
    expect(harness.sent[0]!.text).toContain('wake_reason: user_message')
    expect(harness.sent[0]!.text).toContain(
      'Please audit OAuth token rotation and check PR #42.',
    )

    const mainToken = readProjectSessionToken({
      env: mainRun.env,
      argv: mainRun.argv,
      agentDir,
    })!
    expect(mainToken).toMatch(/^vpt_[0-9a-f]{64}$/)

    // 2. Coordinator calls `create_thread` via live loopback MCP with `quote_message_id`
    //    -> persists `rootMessageId`, writes thread relay message, and wakes Thread with verbatim quote!
    const createRes = await callMcp(mcpUrl!, mainToken, 'tools/call', {
      name: 'create_thread',
      arguments: {
        title: 'OAuth Audit',
        prompt: 'Inspect token rotation in auth module.',
        quote_message_id: sentHuman.message.id,
        repo_id: 'r1',
      },
    })
    expect(createRes.status).toBe(200)
    expect(createRes.json.result?.isError).toBe(false)
    const createdPayload = JSON.parse(
      createRes.json.result!.content![0]!.text,
    ) as { ok: boolean; result: { id: string; rootMessageId?: string | null } }
    const threadId = createdPayload.result.id
    expect(createdPayload.result.rootMessageId).toBe(sentHuman.message.id)

    await waitUntil(
      () => harness.sent.length === 2,
      'Thread received initial relay wake with verbatim user quote',
    )
    const threadRecord = (await runtime.listThreads(proj.slug)).find(
      (t) => t.id === threadId,
    )!
    cleanupCallbacks.push(async () => {
      if (threadRecord.worktreePath) {
        await harness.host.worktreeService
          .removeWorktree({
            machine: null,
            worktreePath: threadRecord.worktreePath,
            deleteBranch: true,
            force: true,
          })
          .catch(() => {})
      }
    })
    expect(harness.sent[1]!.terminal).toBe(threadRecord.terminalAddress)
    expect(harness.sent[1]!.turnStateAtSend?.closed).toBe(false)
    expect(harness.sent[1]!.text).toContain('wake_reason: relay')
    expect(harness.sent[1]!.text).toContain(
      'Please audit OAuth token rotation and check PR #42.',
    )

    // 3. Coordinator calls `no_reply_needed(reason: 'holding_updates')` ->
    //    0 channel messages, 0 HUD notifications, marks turn closed, and arms Follow-up Wake!
    const noReplyRes = await callMcp(mcpUrl!, mainToken, 'tools/call', {
      name: 'no_reply_needed',
      arguments: { reason: 'holding_updates' },
    })
    expect(noReplyRes.status).toBe(200)
    expect(noReplyRes.json.result?._meta?.terminateTurn).toBe(true)
    expect(
      events.filter((e) => e.type === 'project_notification'),
    ).toHaveLength(0)

    // Follow-up Wake fires automatically after quiet/time limit while updates are held!
    await waitUntil(
      () =>
        harness.sent.some(
          (s) =>
            s.text.includes('quiet_wake') || s.text.includes('time_limit_wake'),
        ),
      'Follow-up quiet_wake / time_limit_wake delivered to Coordinator',
    )

    // 4. Thread calls `post_message` over live MCP -> queues while Coordinator's follow-up turn is open,
    //    then immediately wakes Coordinator with `thread_message` once Coordinator closes its follow-up turn!
    const threadRun = harness.runInputsByAddr.get(threadRecord.terminalAddress)!
    const threadToken = readProjectSessionToken({
      env: threadRun.env,
      argv: threadRun.argv,
      agentDir,
    })!
    const sentBeforeThreadPost = harness.sent.length
    const threadPost = await callMcp(mcpUrl!, threadToken, 'tools/call', {
      name: 'post_message',
      arguments: {
        content: 'Found stale token cleanup bug and fixed with unit tests.',
        last_message: true,
      },
    })
    expect(threadPost.status).toBe(200)
    expect(threadPost.json.result?._meta?.terminateTurn).toBe(true)

    // Close Coordinator's follow-up wake turn so the queued `thread_message` wake drains immediately
    const closeFollowUp = await callMcp(mcpUrl!, mainToken, 'tools/call', {
      name: 'no_reply_needed',
      arguments: { reason: 'nothing_to_add' },
    })
    expect(closeFollowUp.status).toBe(200)

    await waitUntil(
      () =>
        harness.sent
          .slice(sentBeforeThreadPost)
          .some(
            (s) =>
              s.terminal === mainAddr &&
              s.text.includes('wake_reason: thread_message') &&
              s.text.includes('Found stale token cleanup bug'),
          ),
      'Coordinator woken by thread post_message',
    )

    // 5. Coordinator posts to channel:
    //    - `notify: true` while NOT viewing channel -> emits `project_notification` HUD alert
    //    - `notify: false` -> suppresses HUD alert
    //    - `setPresenceView('channel')` + focused window -> suppresses HUD alert even with `notify: true`
    //    - unfocused window -> fires HUD alert again!
    const postNotify = await callMcp(mcpUrl!, mainToken, 'tools/call', {
      name: 'post_message',
      arguments: {
        target: 'channel',
        content: 'Audit complete — ready for review.',
        notify: true,
        last_message: true,
        attached_outputs: [
          {
            kind: 'url',
            label: 'PR #42',
            path_or_url: 'https://github.com/glows777/Vela/pull/42',
          },
        ],
      },
    })
    expect(postNotify.status).toBe(200)
    expect(postNotify.json.result?._meta?.terminateTurn).toBe(true)
    const notifsAfterFirst = events.filter(
      (e) => e.type === 'project_notification',
    )
    expect(notifsAfterFirst).toHaveLength(1)
    expect(notifsAfterFirst[0]!.notification.body).toContain(
      'Audit complete — ready for review.',
    )

    await callMcp(mcpUrl!, mainToken, 'tools/call', {
      name: 'post_message',
      arguments: {
        target: 'channel',
        content: 'Silent FYI note.',
        notify: false,
        last_message: true,
      },
    })
    expect(
      events.filter((e) => e.type === 'project_notification'),
    ).toHaveLength(1)

    await runtime.setPresenceView(proj.slug, { view: 'channel' })
    expect(runtime.isFocusedViewingChannel(proj.slug)).toBe(true)
    await callMcp(mcpUrl!, mainToken, 'tools/call', {
      name: 'post_message',
      arguments: {
        target: 'channel',
        content:
          'Still emitted for Mobile Bridge while Desktop HUD suppresses.',
        notify: true,
        last_message: true,
      },
    })
    const notifsWhileFocused = events.filter(
      (e) => e.type === 'project_notification',
    )
    expect(notifsWhileFocused).toHaveLength(2)
    // Desktop HUD presenter suppresses locally when focused on channel, while runtime event still fires for Mobile Bridge iOS!
    expect(
      shouldPresentProjectHudAlert({
        notification: notifsWhileFocused[1]!.notification,
        notificationsDisabled: false,
        isFocusedViewingChannel: (s) => runtime.isFocusedViewingChannel(s),
      }),
    ).toBe(false)

    windowFocused = false
    expect(runtime.isFocusedViewingChannel(proj.slug)).toBe(false)
    await callMcp(mcpUrl!, mainToken, 'tools/call', {
      name: 'post_message',
      arguments: {
        target: 'channel',
        content: 'Alert when window unfocused.',
        notify: true,
        last_message: true,
      },
    })
    const notifsUnfocused = events.filter(
      (e) => e.type === 'project_notification',
    )
    expect(notifsUnfocused).toHaveLength(3)
    expect(
      shouldPresentProjectHudAlert({
        notification: notifsUnfocused[2]!.notification,
        notificationsDisabled: false,
        isFocusedViewingChannel: (s) => runtime.isFocusedViewingChannel(s),
      }),
    ).toBe(true)

    const page = await runtime.listMessages(proj.slug, 'channel')
    expect(page.messages.length).toBe(5)
    expect(page.messages[1]?.attachedOutputs?.[0]?.label).toBe('PR #42')
  })

  test('EventWatcher wakes sleeping Thread directly, resolveThread clears subscriptions, Unclosed Turn Guard nudges twice then escalates, and Bridge /v1/projects/mcp enforces role ACL', async () => {
    const agentDir = makeTempDir('vela-v3-ev-agent-')
    const home = makeTempDir('vela-v3-ev-home-')
    const repo = initGitRepo('v3-events')
    const harness = createV3HarnessHost(home, agentDir, {
      withSleepService: true,
    })
    cleanupCallbacks.push(() => harness.dispose())

    let prCheckConclusion = 'IN_PROGRESS'
    const runtime = new ProjectRuntime({
      herdr: harness.host,
      paths: { agentDir, env: {} },
      launchOptions: { home, env: {} },
      sleepPolicyOptions: { sweepIntervalMs: 0 },
      routinePollIntervalMs: 0,
      v3Options: {
        eventWatcher: {
          prPollIntervalSec: 3600,
          runGhApi: async (req) => {
            if (req.endpoint.endsWith('/pulls/42')) {
              return {
                status: 200,
                data: {
                  state: 'open',
                  merged: false,
                  title: 'Projects v3',
                  head: { sha: 'abc123' },
                },
              }
            }
            if (req.endpoint.includes('/check-runs')) {
              return {
                status: 200,
                data: {
                  check_runs: [
                    {
                      name: 'CI',
                      status:
                        prCheckConclusion === 'IN_PROGRESS'
                          ? 'in_progress'
                          : 'completed',
                      conclusion:
                        prCheckConclusion === 'IN_PROGRESS'
                          ? null
                          : prCheckConclusion,
                    },
                  ],
                },
              }
            }
            return { status: 200, data: [] }
          },
        },
        wakeScheduler: {
          maxUnclosedTurnNudges: 2,
        },
      },
    })
    cleanupCallbacks.push(() => runtime.dispose())
    const events: ProjectRuntimeEvent[] = []
    runtime.subscribe((ev) => events.push(ev))
    await runtime.start()

    const proj = await runtime.createProject({
      name: 'V3 Events',
      slug: 'v3-events',
      repos: [{ id: 'r1', path: repo, machine: null, defaultBranch: 'main' }],
    })
    const main = await runtime.launchMain(proj.slug)
    const mainToken = readProjectSessionToken({
      env: main.env,
      argv: main.argv,
      agentDir,
      sessionBundle: main.sessionBundle,
    })!
    const worker = await runtime.spawnThread(proj.slug, {
      title: 'PR Watcher Worker',
      repoId: 'r1',
      runSetupScript: false,
    })
    cleanupCallbacks.push(async () => {
      await harness.host.worktreeService
        .removeWorktree({
          machine: null,
          worktreePath: worker.worktree.worktreePath,
          deleteBranch: true,
          force: true,
        })
        .catch(() => {})
    })
    const workerToken = readProjectSessionToken({
      env: worker.env,
      argv: worker.argv,
      agentDir,
      sessionBundle: worker.sessionBundle,
    })!

    // 1. Thread subscribes to PR #42 over live MCP -> emits `project_subscriptions_changed`
    const mcpUrl = runtime.getMcpServerUrl()!
    const subRes = await callMcp(mcpUrl, workerToken, 'tools/call', {
      name: 'subscribe_pr_activity',
      arguments: {
        repo: 'glows777/Vela',
        pr_number: 42,
        events: ['ci_status'],
      },
    })
    expect(subRes.status).toBe(200)
    expect(subRes.json.result?.isError).toBe(false)
    const subId = (
      JSON.parse(subRes.json.result!.content![0]!.text) as {
        subscription_id: string
      }
    ).subscription_id
    expect(
      (await runtime.listSubscriptions(proj.slug)).subscriptions,
    ).toHaveLength(1)
    expect(
      events.some(
        (e) =>
          e.type === 'project_subscriptions_changed' &&
          e.subscriptions.length === 1,
      ),
    ).toBe(true)

    // 2. Sleep the worker thread -> PR CI transitions to success -> EventWatcher wakes the sleeping
    //    worker directly with an `event` Wake (WITHOUT waking Main Coordinator!)
    await harness.host.client.label(worker.terminal.address, {
      'vela.session': 'claude:id:44444444-4444-4444-8444-444444444444',
    })
    const slept = await runtime.sleepThread(proj.slug, worker.thread.id, {
      manual: true,
    })
    expect(slept.slept).toBe(true)
    const sentBeforeEvent = harness.sent.length
    prCheckConclusion = 'success'
    await runtime.eventWatcher.pollSubscriptionNow(proj.slug, subId)

    await waitUntil(
      () =>
        harness.sent
          .slice(sentBeforeEvent)
          .some((s) => s.text.includes('wake_reason: event')),
      'Sleeping worker auto-woken by PR EventWatcher event',
    )
    const eventDeliveries = harness.sent.slice(sentBeforeEvent)
    expect(eventDeliveries).toHaveLength(1)
    expect(eventDeliveries[0]!.terminal).not.toBe(main.terminal.address)
    expect(eventDeliveries[0]!.text).toContain('glows777/Vela#42')

    // 3. Unclosed Turn Guard: woken Thread transitions working -> idle without calling post_message / no_reply_needed
    //    -> nudges twice, then escalates to Coordinator + marks thread `waiting_human` (persisting across reconcileNow)!
    const wokenWorkerAddr = eventDeliveries[0]!.terminal
    const sentBeforeGuard = harness.sent.length
    const countWorkerNudges = () =>
      harness.sent
        .slice(sentBeforeGuard)
        .filter((s) => s.terminal === wokenWorkerAddr).length

    for (let attempt = 1; attempt <= 2; attempt++) {
      harness.updateTerminal(wokenWorkerAddr, { status: { state: 'working' } })
      harness.updateTerminal(wokenWorkerAddr, { status: { state: 'idle' } })
      await waitUntil(
        () => countWorkerNudges() >= attempt,
        `Unclosed Turn Guard nudge #${attempt} delivered to woken worker`,
      )
    }
    // Simulate a prior finished terminal for the same thread still preceding the
    // woken live terminal in Herdr's snapshot (e.g., before zero-PTY reclaim).
    const wokenTerm = harness.terminals.get(wokenWorkerAddr)!
    const priorFinishedAddr = 't_prior_finished'
    const existingEntries = [...harness.terminals.entries()]
    harness.terminals.clear()
    harness.terminals.set(priorFinishedAddr, {
      ...wokenTerm,
      address: priorFinishedAddr,
      state: 'finished',
      exit_code: 0,
      turn: 0,
      status: { state: 'done' },
    })
    for (const [addr, term] of existingEntries) {
      harness.terminals.set(addr, term)
    }

    harness.updateTerminal(wokenWorkerAddr, { status: { state: 'working' } })
    harness.updateTerminal(wokenWorkerAddr, { status: { state: 'idle' } })
    await waitUntil(
      () =>
        harness.sent
          .slice(sentBeforeGuard)
          .some(
            (s) =>
              s.terminal === main.terminal.address &&
              s.text.includes('without closing wake') &&
              s.text.includes('unclosed-turn reminders'),
          ),
      'Unclosed Turn Guard escalated to Coordinator after 2 failed nudges',
    )
    expect(countWorkerNudges()).toBe(2)
    // A subsequent reconcile pass MUST preserve `waiting_human` on the woken live
    // terminal even when a prior finished terminal for the same thread precedes it.
    await runtime.reconcileNow()
    const threadAfterGuard = (await runtime.listThreads(proj.slug)).find(
      (t) => t.id === worker.thread.id,
    )!
    expect(threadAfterGuard.status).toBe('waiting_human')
    harness.terminals.delete(priorFinishedAddr)

    // 4. `resolveThread` auto-clears subscriptions and emits `project_subscriptions_changed` ([])
    await runtime.resolveThread(proj.slug, worker.thread.id)
    expect(
      (await runtime.listSubscriptions(proj.slug)).subscriptions,
    ).toHaveLength(0)

    // 5. `HerdrNotificationController` suppresses raw `done` alerts on Main while keeping `blocked`
    const hudPresented: Array<{ address: string; state: string }> = []
    const notifCtrl = new HerdrNotificationController({
      present: (payload) => {
        hudPresented.push({ address: payload.address, state: payload.state })
        return () => {}
      },
      isWindowFocused: () => false,
      isHerdrFrontmost: async () => false,
      env: {},
    })
    cleanupCallbacks.push(() => notifCtrl.dispose())
    const mainSnapBase = harness.terminals.get(main.terminal.address)!
    const makeSnap = (state: 'working' | 'done' | 'blocked', ms: number) => ({
      ...harness.host.client.getSnapshot(),
      terminals: [
        {
          ...mainSnapBase,
          labels: {
            [PROJECT_LABEL_KEY]: proj.slug,
            [PROJECT_ROLE_LABEL_KEY]: 'main',
          },
          status: { state, app: 'claude', msg: `Main ${state}` },
          status_ms: ms,
        },
      ],
    })
    notifCtrl.observeSnapshot(makeSnap('working', 100))
    notifCtrl.observeSnapshot(makeSnap('done', 200))
    notifCtrl.observeSnapshot(makeSnap('working', 300))
    notifCtrl.observeSnapshot(makeSnap('blocked', 400))
    await waitUntil(
      () => hudPresented.length > 0,
      'HUD blocked alert presented on Main',
    )
    expect(hudPresented).toEqual([
      { address: main.terminal.address, state: 'blocked' },
    ])

    // 6. Real Host Bridge `POST /v1/projects/mcp` exposes role-scoped tools via `runtime.getMcpPorts()`
    const core = new FakeHerdrCore()
    cleanupCallbacks.push(() => core.close())
    await core.listen()
    const bridge = await createBridgeServer({
      host: '127.0.0.1',
      port: 0,
      serverName: 'V3 MCP Bridge',
      projectRuntime: runtime,
      configOptions: { configPath: join(home, 'bridge.json') },
      herdrOptions: { socketPath: core.socketPath, home },
      userDataDir: home,
      heartbeatIntervalMs: 0,
    })
    cleanupCallbacks.push(() => bridge.dispose())

    const bridgeMcpUrl = `${bridge.baseUrl}/v1/projects/mcp`
    const mainTools = await callMcp(bridgeMcpUrl, mainToken, 'tools/list', {})
    expect(mainTools.status).toBe(200)
    const mainToolNames = (mainTools.json.result?.tools ?? []).map(
      (t) => t.name,
    )
    expect(mainToolNames).toContain('create_thread')
    expect(mainToolNames).toContain('propose_threads')
    expect(mainToolNames).toContain('post_message')
    expect(mainToolNames).toContain('no_reply_needed')

    const freshThreadTok = runtime.rpcAuth.mintToken({
      projectId: proj.id,
      projectSlug: proj.slug,
      threadId: worker.thread.id,
      role: 'thread',
    }).token
    const threadTools = await callMcp(
      bridgeMcpUrl,
      freshThreadTok,
      'tools/list',
      {},
    )
    expect(threadTools.status).toBe(200)
    const threadToolNames = (threadTools.json.result?.tools ?? []).map(
      (t) => t.name,
    )
    expect(threadToolNames).toContain('post_message')
    expect(threadToolNames).toContain('subscribe_pr_activity')
    expect(threadToolNames).not.toContain('create_thread')
    expect(threadToolNames).not.toContain('propose_threads')

    const unauth = await callMcp(
      bridgeMcpUrl,
      `vpt_${'0'.repeat(64)}`,
      'tools/list',
      {},
    )
    expect(unauth.status).toBe(401)
  })

  test('cold-boot agy thread waits for input box without premature nudges, and unstarted-wake watchdog recovers dropped wakes', async () => {
    const home = makeTempDir('vela-v3-agy-home-')
    const agentDir = join(home, '.vela')
    const repo = initGitRepo('v3-agy-startup')

    const agyReady =
      'Antigravity v1.6.5\n──────────\n> \n──────────\n? for shortcuts'
    const claudeReady = 'Claude Code\n──────────\n❯ \n──────────'
    const agyReadCounts = new Map<string, number>()
    let dropWorkerWake = false

    const harness = createV3HarnessHost(home, agentDir, {
      readScreen: async (addr) => {
        if (harness.terminals.get(addr)?.engine !== 'agy') {
          return { text: claudeReady }
        }
        const count = (agyReadCounts.get(addr) ?? 0) + 1
        agyReadCounts.set(addr, count)
        // Simulate agy 1.6.5 cold-boot idle / turn 0->1 BEFORE input box draws.
        if (count === 2) {
          harness.updateTerminal(addr, {
            turn: 1,
            status: { state: 'idle', app: 'antigravity' },
          })
        }
        return { text: count >= 3 ? agyReady : 'Starting language server...' }
      },
      onSend: (_addr, _text, cur) =>
        dropWorkerWake && cur?.labels[PROJECT_ROLE_LABEL_KEY] === 'thread'
          ? { turn: cur.turn, started: false, status: 'idle' }
          : undefined,
    })

    const runtime = new ProjectRuntime({
      herdr: harness.host,
      paths: { agentDir, env: {} },
      launchOptions: { home, env: {} },
      sleepPolicyOptions: { sweepIntervalMs: 0 },
      routinePollIntervalMs: 0,
      v3Options: { wakeScheduler: { unstartedWakeGraceMs: 120 } },
    })
    cleanupCallbacks.push(() => harness.dispose())
    cleanupCallbacks.push(() => runtime.dispose())
    await runtime.start()

    const proj = await runtime.createProject({
      name: 'Agy Wake Guard',
      slug: 'agy-wake-guard',
      repos: [{ id: 'r1', path: repo, machine: null, defaultBranch: 'main' }],
      engineDefaults: {
        coordinator: { engine: 'claude' },
        defaultThread: { engine: 'agy' },
      },
    })
    const main = await runtime.launchMain(proj.slug)
    const worker = await runtime.launchWorkerThread(proj.slug, {
      title: 'Cold Boot Agy Worker',
      engineOverride: { engine: 'agy' },
    })
    const workerAddr = worker.terminal.address
    const workerToken = readProjectSessionToken({
      env: worker.env,
      argv: worker.argv,
      agentDir,
    })
    const mainToken = readProjectSessionToken({
      env: main.env,
      argv: main.argv,
      agentDir,
    })
    const closeWorkerTurn = async (content: string) => {
      const res = await callMcp(
        runtime.getMcpServerUrl()!,
        workerToken,
        'tools/call',
        { name: 'post_message', arguments: { content, last_message: true } },
      )
      expect(res.status).toBe(200)
      expect(res.json.result?.isError).not.toBe(true)
      harness.updateTerminal(workerAddr, {
        status: { state: 'idle', app: 'antigravity' },
      })
      const mainRes = await callMcp(
        runtime.getMcpServerUrl()!,
        mainToken,
        'tools/call',
        {
          name: 'no_reply_needed',
          arguments: { reason: 'nothing_to_add' },
        },
      )
      expect(mainRes.status).toBe(200)
    }
    const hasSent = (terminal: string, needle: string, from = 0) =>
      harness.sent
        .slice(from)
        .some((s) => s.terminal === terminal && s.text.includes(needle))

    // 1. Cold-boot agy waits for input box (>= 3 reads) with 0 premature nudges despite boot idle/turn=1.
    await runtime.sendThreadMessage(
      proj.slug,
      worker.thread.id,
      'First cold-boot prompt',
    )
    await waitUntil(
      () => hasSent(workerAddr, 'First cold-boot prompt'),
      'Cold-boot agy prompt delivered after input box appeared',
    )
    expect(agyReadCounts.get(workerAddr)).toBeGreaterThanOrEqual(3)
    expect(hasSent(workerAddr, 'turn_unclosed_nudge')).toBe(false)
    await closeWorkerTurn('Cold boot worked!')

    // 2. Dropped wake watchdog frees slot.inFlight, escalates to Coordinator, marks waiting_human,
    //    and drains a queued follow-up message cleanly.
    dropWorkerWake = true
    const sentBeforeDrop = harness.sent.length
    await runtime.sendThreadMessage(
      proj.slug,
      worker.thread.id,
      'Dropped wake prompt',
    )
    await waitUntil(
      () => hasSent(workerAddr, 'Dropped wake prompt', sentBeforeDrop),
      'Dropped wake sent to worker',
    )
    dropWorkerWake = false
    await runtime.sendThreadMessage(
      proj.slug,
      worker.thread.id,
      'Queued follow-up recovers',
    )
    await waitUntil(
      () =>
        hasSent(
          main.terminal.address,
          'without starting a turn',
          sentBeforeDrop,
        ),
      'Watchdog escalated dropped worker wake to Coordinator',
    )
    await waitUntil(
      () => hasSent(workerAddr, 'Queued follow-up recovers', sentBeforeDrop),
      'Queued follow-up drained after watchdog freed slot.inFlight',
    )

    // 3. Standalone dropped wake rolls back turn-state.json to closed:true and marks waiting_human.
    await closeWorkerTurn('Recovered!')
    dropWorkerWake = true
    await runtime.sendThreadMessage(
      proj.slug,
      worker.thread.id,
      'Standalone drop rollback',
    )
    const turnStateLoc = projectTurnStateLocation(
      agentDir,
      proj.slug,
      worker.thread.id,
    )
    await waitUntil(() => {
      if (!existsSync(turnStateLoc.filePath)) return false
      const parsed = JSON.parse(
        readFileSync(turnStateLoc.filePath, 'utf8'),
      ) as { closed?: boolean; wakeId?: string | null }
      return parsed.closed === true && parsed.wakeId === null
    }, 'Standalone dropped wake rolled back turn-state.json to closed:true')
    await runtime.reconcileNow()
    const threadAfterStandaloneDrop = (
      await runtime.listThreads(proj.slug)
    ).find((t) => t.id === worker.thread.id)!
    expect(threadAfterStandaloneDrop.status).toBe('waiting_human')
  })
})
