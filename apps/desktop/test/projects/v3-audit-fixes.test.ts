import { afterEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHerdrRuntime } from '../../src/main/herdr/runtime.ts'
import { GitWorktreeService } from '../../src/main/herdr/worktree-service.ts'
import {
  createDesktopProjectsWiring,
  type DesktopProjectsWiring,
} from '../../src/main/projects/desktop-wiring.ts'
import { readProjectTurnState } from '../../src/main/projects/mcp-handlers.ts'
import { parseGitRemoteOwnerRepo } from '../../src/main/projects/mcp-resource-handlers.ts'
import {
  formatWakeContextHeader,
  ProjectPresenceTracker,
} from '../../src/main/projects/presence.ts'
import {
  ProjectRuntime,
  type ProjectRuntimeHerdrHost,
} from '../../src/main/projects/runtime.ts'
import { projectTurnStateLocation } from '../../src/main/projects/session-bundle.ts'
import type {
  HerdrRunInput,
  HerdrSnapshot,
  HerdrTerminal,
} from '../../src/shared/herdr.ts'
import {
  FakeHerdrCore,
  makeTerminalRecord,
  waitFor,
} from '../herdr-fake-core.ts'

const tempDirs: string[] = []
const cleanupFns: Array<() => Promise<void> | void> = []

afterEach(async () => {
  for (const fn of cleanupFns.splice(0).reverse()) {
    await fn()
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  tempDirs.push(dir)
  return dir
}

function initGitRepo(name: string, remoteOrigin?: string): string {
  const dir = makeTempDir(`vela-audit-repo-${name}-`)
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.email', 'test@vela.dev'], {
    cwd: dir,
    stdio: 'ignore',
  })
  execFileSync('git', ['config', 'user.name', 'Vela Test'], {
    cwd: dir,
    stdio: 'ignore',
  })
  writeFileSync(join(dir, 'README.md'), `# ${name}\n`)
  execFileSync('git', ['add', 'README.md'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' })
  if (remoteOrigin) {
    execFileSync('git', ['remote', 'add', 'origin', remoteOrigin], {
      cwd: dir,
      stdio: 'ignore',
    })
  }
  return dir
}

async function callMcpTool(
  mcpUrl: string,
  token: string,
  name: string,
  args: Record<string, unknown> = {},
): Promise<{
  httpStatus: number
  isError: boolean
  errorCode?: number
  errorMessage?: string
  payload?: Record<string, unknown>
  rawText?: string
}> {
  const res = await fetch(mcpUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  })
  const json = (await res.json()) as {
    result?: {
      isError?: boolean
      content?: Array<{ type: string; text: string }>
    }
    error?: { code: number; message: string }
  }
  const rawText = json.result?.content?.[0]?.text
  let payload: Record<string, unknown> | undefined
  if (rawText) {
    try {
      payload = JSON.parse(rawText) as Record<string, unknown>
    } catch {
      // Plain text error payload
    }
  }
  return {
    httpStatus: res.status,
    isError: Boolean(json.result?.isError || json.error),
    errorCode: json.error?.code,
    errorMessage: json.error?.message,
    payload,
    rawText,
  }
}

function readTokenFromLaunch(launched: {
  env: Record<string, string>
  argv: string[]
  sessionBundle?: {
    mcpConfigFile?: string
    claudeMcpConfigFile?: string
    agyPluginDir?: string
  }
}): string | null {
  if (launched.env.VELA_PROJECT_TOKEN) return launched.env.VELA_PROJECT_TOKEN
  const b = launched.sessionBundle
  const files = [
    b?.mcpConfigFile,
    b?.claudeMcpConfigFile,
    b?.agyPluginDir ? join(b.agyPluginDir, 'mcp_config.json') : undefined,
  ].filter((p): p is string => Boolean(p && existsSync(p)))
  for (const file of files) {
    const raw = readFileSync(file, 'utf8')
    const match = /vpt_[A-Za-z0-9_-]+/.exec(raw)
    if (match?.[0]) return match[0]
  }
  for (const arg of launched.argv) {
    const match = /vpt_[A-Za-z0-9_-]+/.exec(arg)
    if (match?.[0]) return match[0]
  }
  return null
}

function createV3FakeHost(home: string) {
  let seq = 1
  const terminals = new Map<string, HerdrTerminal>()
  const snapshotListeners = new Set<(s: HerdrSnapshot) => void>()
  const sent: Array<{ terminal: string; text: string }> = []
  let onSendHook:
    | ((address: string, text: string) => Promise<void> | void)
    | null = null
  const worktreeService = new GitWorktreeService({ home })

  const buildSnapshot = (): HerdrSnapshot => ({
    connection: 'connected',
    socketPath: '/tmp/v3-audit-hc.sock',
    version: '0.1.23',
    coreName: 'local',
    features: [],
    terminals: [...terminals.values()],
    machines: [],
    docs: {},
    templates: [],
    herdrAppAvailable: false,
    sessionTitles: {},
  })

  const emitSnapshot = () => {
    const snap = buildSnapshot()
    for (const listener of snapshotListeners) listener(snap)
  }

  const host: ProjectRuntimeHerdrHost = {
    worktreeService,
    client: {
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
          pid: 6200 + seq,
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
        emitSnapshot()
        return term
      },
      async get(address) {
        const found = terminals.get(address)
        if (!found) throw new Error(`Missing terminal ${address}`)
        return found
      },
      async label(address, labels) {
        const cur = terminals.get(address)!
        const next = { ...cur, labels: { ...cur.labels, ...labels } }
        terminals.set(address, next)
        emitSnapshot()
        return next
      },
      async send(address, text) {
        if (onSendHook) await onSendHook(address, text)
        sent.push({ terminal: address, text })
        const cur = terminals.get(address)
        if (cur) terminals.set(address, { ...cur, turn: cur.turn + 1 })
        return { ok: true }
      },
      async kill(address) {
        const cur = terminals.get(address)!
        const next: HerdrTerminal = {
          ...cur,
          state: 'finished',
          exit_code: 0,
          finished_ms: Date.now(),
        }
        terminals.set(address, next)
        emitSnapshot()
        return next
      },
      async rm(address) {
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
    host,
    terminals,
    sent,
    setOnSend(
      fn: ((address: string, text: string) => Promise<void> | void) | null,
    ) {
      onSendHook = fn
    },
    updateTerminal(address: string, patch: Partial<HerdrTerminal>) {
      const cur = terminals.get(address)!
      terminals.set(address, { ...cur, ...patch })
      emitSnapshot()
    },
    dispose() {
      worktreeService.dispose()
      snapshotListeners.clear()
    },
  }
}

function observeQueuedWakes(
  scheduler: ProjectRuntime['wakeScheduler'],
  mode: 'enqueue' | 'serialized',
) {
  const contents: string[] = []
  if (mode === 'enqueue') {
    const orig = scheduler.enqueueWake.bind(scheduler)
    scheduler.enqueueWake = async (slug, target, item) => {
      const wasBusy = scheduler.getInFlightWake(slug, target) !== null
      await orig(slug, target, item)
      if (wasBusy) contents.push(item.content)
    }
    cleanupFns.push(() => {
      Reflect.deleteProperty(scheduler, 'enqueueWake')
    })
  } else {
    const orig = scheduler.runSerializedCoordinatorDelivery.bind(scheduler)
    scheduler.runSerializedCoordinatorDelivery = async (
      slug,
      item,
      deliver,
    ) => {
      const outcome = await orig(slug, item, deliver)
      if (outcome.mode === 'queued') contents.push(item.content)
      return outcome
    }
    cleanupFns.push(() => {
      Reflect.deleteProperty(scheduler, 'runSerializedCoordinatorDelivery')
    })
  }
  return {
    count: () => contents.length,
    waitForContent: (needle: string, fromIndex = 0) =>
      waitFor(
        () => contents.slice(fromIndex).some((text) => text.includes(needle)),
        2_000,
        `queued wake containing "${needle}"`,
      ),
  }
}

describe('Projects v3 Spec Audit Fixes (#86 + #89)', () => {
  test('P1 #2: Restored MCP tools (get_project_info, library_*, register_artifact, message_*) enforce ACL, P2P turn-state, and single-flight queueing', async () => {
    const agentDir = makeTempDir('vela-p12-agent-')
    const home = makeTempDir('vela-p12-home-')
    const repo1 = initGitRepo('p12-r1', 'git@github.com:acme/alpha-api.git')
    const repo2 = initGitRepo('p12-r2', 'https://github.com/acme/alpha-ui.git')
    const linkedDir = makeTempDir('vela-p12-linked-')
    writeFileSync(join(linkedDir, 'spec.txt'), 'Spec notes')

    const harness = createV3FakeHost(home)
    cleanupFns.push(() => harness.dispose())
    const runtime = new ProjectRuntime({
      herdr: harness.host,
      paths: { agentDir, env: {} },
      launchOptions: { home, env: {} },
      sleepPolicyOptions: { sweepIntervalMs: 0 },
      routinePollIntervalMs: 0,
    })
    cleanupFns.push(() => runtime.dispose())
    await runtime.start()

    const alpha = await runtime.createProject({
      name: 'Alpha Hub',
      goal: 'Coordinate repos',
      p2pEnabled: true,
      repos: [
        {
          id: 'api',
          label: 'API',
          path: repo1,
          machine: null,
          defaultBranch: 'main',
        },
        {
          id: 'ui',
          label: 'UI',
          path: repo2,
          machine: null,
          defaultBranch: 'main',
        },
      ],
    })
    await runtime.libraryService.linkLocalFolder(alpha.slug, {
      hostPath: linkedDir,
      name: 'docs',
    })
    const beta = await runtime.createProject({
      name: 'Beta Service',
      p2pEnabled: true,
    })
    await runtime.store.grantP2PAlwaysAllow(alpha.slug, beta.slug)

    const alphaMain = await runtime.launchMain(alpha.slug)
    const betaMain = await runtime.launchMain(beta.slug)
    const alphaThread = await runtime.spawnThread(alpha.slug, {
      title: 'API Worker',
      repoId: 'api',
      runSetupScript: false,
    })
    cleanupFns.push(async () => {
      await harness.host.worktreeService
        .removeWorktree({
          machine: null,
          worktreePath: alphaThread.worktree.worktreePath,
          deleteBranch: true,
          force: true,
        })
        .catch(() => {})
    })

    const mcpUrl = runtime.getMcpServerUrl()!
    const alphaMainTok = readTokenFromLaunch(alphaMain)!
    const betaMainTok = readTokenFromLaunch(betaMain)!
    const alphaThreadTok = readTokenFromLaunch(alphaThread)!

    // 1. get_project_info works for Coordinator & Thread and exposes repo_ids + linkedFolders
    for (const tok of [alphaMainTok, alphaThreadTok]) {
      const info = await callMcpTool(mcpUrl, tok, 'get_project_info')
      expect(info.isError).toBe(false)
      expect(info.payload?.slug).toBe(alpha.slug)
      expect(info.payload?.goal).toBe('Coordinate repos')
      expect(info.payload?.activeThreadsCount).toBe(1)
      expect(
        (info.payload?.repos as Array<{ id: string }> | undefined)?.map(
          (r) => r.id,
        ),
      ).toEqual(['api', 'ui'])
      expect(
        (
          info.payload?.linkedFolders as Array<{ name: string }> | undefined
        )?.map((f) => f.name),
      ).toEqual(['docs'])
    }
    const crossInfo = await callMcpTool(
      mcpUrl,
      alphaMainTok,
      'get_project_info',
      {
        project_slug: beta.slug,
      },
    )
    expect(crossInfo.errorCode).toBe(-32003)

    // 2. register_artifact, library_list, library_read + sourcePath block
    const reg = await callMcpTool(mcpUrl, alphaThreadTok, 'register_artifact', {
      relative_path: 'reports/bench.md',
      content: '# Benchmark\n42ms\n',
    })
    expect(reg.isError).toBe(false)
    const listed = await callMcpTool(mcpUrl, alphaMainTok, 'library_list', {})
    expect(listed.isError).toBe(false)
    expect(JSON.stringify(listed.payload)).toContain('bench.md')
    const read = await callMcpTool(mcpUrl, alphaThreadTok, 'library_read', {
      path: 'Artifacts/reports/bench.md',
    })
    expect(read.isError).toBe(false)
    expect(read.payload?.content).toBe('# Benchmark\n42ms\n')

    const blockedSourcePath = await callMcpTool(
      mcpUrl,
      alphaThreadTok,
      'register_artifact',
      { relative_path: 'leak.txt', source_path: '/etc/hosts' },
    )
    expect(blockedSourcePath.errorCode).toBe(-32003)

    // 3. P2P MCP tools: Thread forbidden, sender spoofing forbidden, Coordinator serialized + turn-state.json
    for (const tool of ['message_notify', 'message_ask', 'message_reply']) {
      const denied = await callMcpTool(mcpUrl, alphaThreadTok, tool, {})
      expect(denied.errorCode, tool).toBe(-32003)
    }
    const spoofed = await callMcpTool(mcpUrl, alphaMainTok, 'message_notify', {
      from_project_slug: beta.slug,
      to_project_slug: beta.slug,
      body: 'spoof',
    })
    expect(spoofed.errorCode).toBe(-32003)

    const notifyRes = await callMcpTool(
      mcpUrl,
      alphaMainTok,
      'message_notify',
      {
        to_project_slug: beta.slug,
        body: 'Schema v3 deployed',
      },
    )
    expect(notifyRes.isError).toBe(false)
    expect(
      (notifyRes.payload?.receipt as { status?: string } | undefined)?.status,
    ).toBe('delivered')

    // Beta Main received notify AND turn-state.json is opened (`closed: false`)
    const betaSendsAfterNotify = harness.sent.filter(
      (s) => s.terminal === betaMain.terminal.address,
    )
    expect(betaSendsAfterNotify).toHaveLength(1)
    expect(betaSendsAfterNotify[0]!.text).toContain('Schema v3 deployed')
    const betaTurnLoc = projectTurnStateLocation(
      agentDir,
      beta.slug,
      betaMain.threadId,
    )
    const betaState1 = await readProjectTurnState(
      betaTurnLoc.filePath,
      betaTurnLoc.rootBoundary,
    )
    expect(betaState1?.closed).toBe(false)
    expect(betaState1?.wakeId).toBeTruthy()

    // While Beta's notify turn is still open, Alpha's `message_ask` queues cleanly (NO overlapping send!)
    const askPromise = callMcpTool(mcpUrl, alphaMainTok, 'message_ask', {
      to_project_slug: beta.slug,
      correlation_id: 'corr-v3-1',
      body: 'Can we cut the tag?',
      timeout_ms: 4_000,
    })
    await Bun.sleep(40)
    expect(
      harness.sent.filter((s) => s.terminal === betaMain.terminal.address),
    ).toHaveLength(1)

    // Beta closes Turn 1 via no_reply_needed -> queued `ask` drains immediately and instructs `message_reply`
    const closeBeta1 = await callMcpTool(
      mcpUrl,
      betaMainTok,
      'no_reply_needed',
      { reason: 'nothing_to_add' },
    )
    expect(closeBeta1.isError).toBe(false)
    await waitFor(
      () =>
        harness.sent.filter((s) => s.terminal === betaMain.terminal.address)
          .length === 2,
      2_000,
      'queued P2P ask drained into Beta Main',
    )
    const askSend = harness.sent.filter(
      (s) => s.terminal === betaMain.terminal.address,
    )[1]!
    expect(askSend.text).toContain('Can we cut the tag?')
    expect(askSend.text).toContain('message_reply')
    expect(askSend.text).not.toContain('vela project message reply')

    // Beta replies via `message_reply` MCP tool -> Alpha's `message_ask` resolves cleanly
    const replyRes = await callMcpTool(mcpUrl, betaMainTok, 'message_reply', {
      correlation_id: 'corr-v3-1',
      body: 'Green light to tag!',
    })
    expect(replyRes.isError).toBe(false)
    const askDone = await askPromise
    expect(askDone.isError).toBe(false)
    expect(askDone.payload?.receipt).toMatchObject({
      status: 'replied',
      reply: 'Green light to tag!',
    })
  })

  test('P1 #3 & P1 #5: Proposed threads without quoteMessageId use wakeScheduler + turn-state, create_thread enforces quote_message_id, resolve_thread persists summary, resolvePrRepo parses git origin', async () => {
    // Unit-check parseGitRemoteOwnerRepo formats
    expect(parseGitRemoteOwnerRepo('git@github.com:glows777/Vela.git')).toBe(
      'glows777/Vela',
    )
    expect(
      parseGitRemoteOwnerRepo('https://github.com/glows777/Vela.git'),
    ).toBe('glows777/Vela')
    expect(parseGitRemoteOwnerRepo('ssh://git@github.com/glows777/Vela')).toBe(
      'glows777/Vela',
    )
    expect(parseGitRemoteOwnerRepo('not a url')).toBeNull()
    expect(parseGitRemoteOwnerRepo('./repo')).toBeNull()
    expect(parseGitRemoteOwnerRepo('../repo')).toBeNull()
    expect(parseGitRemoteOwnerRepo('acme/..')).toBeNull()
    expect(parseGitRemoteOwnerRepo('git@github.com:../evil.git')).toBeNull()
    expect(parseGitRemoteOwnerRepo('https://github.com/acme/..')).toBeNull()

    const agentDir = makeTempDir('vela-p135-agent-')
    const home = makeTempDir('vela-p135-home-')
    const repoOrigin = initGitRepo(
      'p135-origin',
      'git@github.com:acme/vela-core.git',
    )
    const repoFallback = initGitRepo('p135-fallback')

    const harness = createV3FakeHost(home)
    cleanupFns.push(() => harness.dispose())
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
            if (req.endpoint.endsWith('/pulls/101')) {
              return {
                status: 200,
                data: {
                  state: 'open',
                  merged: false,
                  title: 'PR 101',
                  head: { sha: 'abc' },
                },
              }
            }
            return { status: 200, data: [] }
          },
        },
      },
    })
    cleanupFns.push(() => runtime.dispose())
    await runtime.start()

    const proj = await runtime.createProject({
      name: 'Contract Precision',
      repos: [
        {
          id: 'core',
          label: 'Core Repo',
          path: repoOrigin,
          machine: null,
          defaultBranch: 'main',
        },
        {
          id: 'fallback',
          label: 'acme/vela-fallback',
          path: repoFallback,
          machine: null,
          defaultBranch: 'main',
        },
      ],
    })
    const main = await runtime.launchMain(proj.slug)
    const mcpUrl = runtime.getMcpServerUrl()!
    const mainTok = readTokenFromLaunch(main)!

    // P1 #3: Proposed thread WITHOUT quoteMessageId still routes via messages.jsonl + wakeScheduler + turn-state.json
    const proposal = await runtime.proposeThreads(proj.slug, [
      {
        title: 'Unquoted Proposal',
        prompt: 'Audit remote SSH sessions thoroughly.',
        repoId: 'core',
      },
    ])
    const started = await runtime.startProposedThread(
      proj.slug,
      proposal.id,
      proposal.items[0]!.id,
      { runSetupScript: false },
    )
    const thrId = started.launched.thread.id
    cleanupFns.push(async () => {
      await harness.host.worktreeService
        .removeWorktree({
          machine: null,
          worktreePath: started.launched.worktree.worktreePath,
          deleteBranch: true,
          force: true,
        })
        .catch(() => {})
    })
    // No raw initialPrompt on argv
    expect(started.launched.argv.join(' ')).not.toContain(
      'Audit remote SSH sessions thoroughly.',
    )
    const thrMsgs = await runtime.listMessages(proj.slug, thrId)
    expect(
      thrMsgs.messages.some((m) => m.content.includes('Audit remote SSH')),
    ).toBe(true)
    const relaySend = harness.sent.find(
      (s) => s.terminal === started.launched.terminal.address,
    )
    expect(relaySend?.text).toContain('wake_reason: relay')
    const thrTurnLoc = projectTurnStateLocation(agentDir, proj.slug, thrId)
    const thrState = await readProjectTurnState(
      thrTurnLoc.filePath,
      thrTurnLoc.rootBoundary,
    )
    expect(thrState?.closed).toBe(false)

    // P1 #5: resolvePrRepo resolves `repo: "core"` (configured repo_id) via git origin -> `acme/vela-core`
    const thrTok = readTokenFromLaunch(started.launched)!
    const subCore = await callMcpTool(mcpUrl, thrTok, 'subscribe_pr_activity', {
      repo: 'core',
      pr_number: 101,
    })
    expect(subCore.isError).toBe(false)

    // Fallback to repo.label when repo has no git origin remote
    const subFallback = await callMcpTool(
      mcpUrl,
      thrTok,
      'subscribe_pr_activity',
      { repo: 'fallback', pr_number: 101 },
    )
    expect(subFallback.isError).toBe(false)
    const subs = (await runtime.listSubscriptions(proj.slug)).subscriptions
    expect(
      subs
        .filter((s): s is Extract<typeof s, { kind: 'pr' }> => s.kind === 'pr')
        .map((s) => s.repo)
        .sort(),
    ).toEqual(['acme/vela-core', 'acme/vela-fallback'])

    // P1 #5: resolve_thread persists optional `summary` into thread log
    const resolved = await callMcpTool(mcpUrl, mainTok, 'resolve_thread', {
      thread_id: thrId,
      summary: 'Shipped PR #101 and verified CI.',
    })
    expect(resolved.isError).toBe(false)
    expect(resolved.payload?.summary).toBe('Shipped PR #101 and verified CI.')
    const afterResolveMsgs = await runtime.listMessages(proj.slug, thrId)
    expect(
      afterResolveMsgs.messages.some((m) =>
        m.content.includes('[Resolved] Shipped PR #101 and verified CI.'),
      ),
    ).toBe(true)

    // P1 #5: create_thread allows omitting quote_message_id when channel has 0 human messages,
    //        and rejects with actionable error pointing to lastHumanChannelMessageId once human posts!
    const createdBeforeHuman = await callMcpTool(
      mcpUrl,
      mainTok,
      'create_thread',
      {
        title: 'Before Human',
        prompt: 'Bootstrap check',
        repo_id: 'core',
      },
    )
    expect(createdBeforeHuman.isError).toBe(false)
    const beforeHumanId = String(createdBeforeHuman.payload?.thread_id)
    const beforeHumanRec = (await runtime.listThreads(proj.slug)).find(
      (t) => t.id === beforeHumanId,
    )
    if (beforeHumanRec?.worktreePath) {
      cleanupFns.push(async () => {
        await harness.host.worktreeService
          .removeWorktree({
            machine: null,
            worktreePath: beforeHumanRec.worktreePath!,
            deleteBranch: true,
            force: true,
          })
          .catch(() => {})
      })
    }

    const humanPosted = await runtime.sendChannelMessage(
      proj.slug,
      'Please build feature X.',
    )
    const missingQuote = await callMcpTool(mcpUrl, mainTok, 'create_thread', {
      title: 'Missing Quote',
      prompt: 'Do X',
      repo_id: 'core',
    })
    expect(missingQuote.isError).toBe(true)
    expect(missingQuote.rawText).toContain(humanPosted.message.id)

    const withQuote = await callMcpTool(mcpUrl, mainTok, 'create_thread', {
      title: 'Quoted Feature X',
      prompt: 'Build feature X',
      repo_id: 'core',
      quote_message_id: humanPosted.message.id,
    })
    expect(withQuote.isError).toBe(false)
    const quotedRec = (await runtime.listThreads(proj.slug)).find(
      (t) => t.id === String(withQuote.payload?.thread_id),
    )
    if (quotedRec?.worktreePath) {
      cleanupFns.push(async () => {
        await harness.host.worktreeService
          .removeWorktree({
            machine: null,
            worktreePath: quotedRec.worktreePath!,
            deleteBranch: true,
            force: true,
          })
          .catch(() => {})
      })
    }
  })

  test('P1 #4 & P2 #8: Routines use v3 wakeScheduler + post_message / no_reply_needed on 0-trailing-text engines, and presence current_time renders ISO + local time', async () => {
    // P2 #8: presence current_time renders BOTH ISO 8601 and readable local time
    const tracker = new ProjectPresenceTracker({
      now: () => Date.parse('2026-12-29T12:34:56.789Z'),
    })
    const snap = await tracker.getPresenceSnapshot('demo')
    const header = formatWakeContextHeader(snap, 'user_message', {
      nowMs: Date.parse('2026-12-29T12:34:56.789Z'),
    })
    expect(header).toMatch(
      /current_time: 2026-12-29T12:34:56\.789Z \(local: \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} UTC[+-]\d{2}:\d{2} \([^)]+\)\)/,
    )

    // P1 #4: Live v3 routines via Desktop wiring + FakeHerdrCore (0-trailing-text transcript!)
    const rootDir = makeTempDir('vela-p14-root-')
    const agentDir = join(rootDir, 'a')
    const core = new FakeHerdrCore()
    cleanupFns.push(() => core.close())
    await core.listen()

    const herdrRuntime = createHerdrRuntime(
      { socketPath: core.socketPath, home: rootDir },
      { userDataDir: rootDir, sleepOptions: { sweepIntervalMs: 0 } },
    )
    cleanupFns.push(() => herdrRuntime.dispose())
    herdrRuntime.client.start()
    await waitFor(
      () => herdrRuntime.client.getSnapshot().connection === 'connected',
      2_000,
      'herdr connected',
    )
    // Simulate a 0-trailing-text engine: transcript ALWAYS returns 0 assistant messages
    herdrRuntime.transcriptService.getTranscript = async (address) => ({
      terminal: address,
      engine: 'claude',
      source: 'resolved',
      messages: [],
      hasMore: false,
      streaming: false,
      loading: false,
    })

    const wiring: DesktopProjectsWiring = createDesktopProjectsWiring({
      herdrRuntime,
      agentDir,
      routineTimeoutMs: 5_000,
      runtimeOptions: {
        sleepPolicyOptions: { sweepIntervalMs: 0 },
        routinePollIntervalMs: 0,
      },
    })
    cleanupFns.push(() => wiring.dispose())
    await wiring.start()

    const proj = await wiring.runtime.createProject({ name: 'V3 Routines' })
    const launchedMain = await wiring.runtime.launchMain(proj.slug)
    const liveRec = makeTerminalRecord(launchedMain.terminal.address, {
      argv: launchedMain.argv,
      cwd: launchedMain.terminal.cwd,
      labels: launchedMain.terminal.labels,
      state: 'live',
    })
    core.terminals.set(launchedMain.terminal.address, liveRec)
    core.latestConnection().sendEvent({
      method: 'event',
      params: {
        seq: ++core.seq,
        type: 'created',
        terminal: launchedMain.terminal.address,
        data: liveRec,
      },
    })
    await waitFor(
      () =>
        herdrRuntime.client
          .getSnapshot()
          .terminals.some((t) => t.address === launchedMain.terminal.address),
      2_000,
      'launchedMain visible in herdr snapshot',
    )
    const mcpUrl = wiring.runtime.getMcpServerUrl()!
    const mainTok = readTokenFromLaunch(launchedMain)!

    const routine = (await wiring.dispatchLocalRequest({
      method: 'routines',
      action: 'upsert',
      projectSlug: proj.slug,
      routine: {
        name: 'Morning Health',
        prompt: 'Inspect CI status',
        enabled: true,
        target: 'main',
        trigger: { kind: 'cron', expression: '0 8 * * *' },
      },
    })) as { id: string }

    const routineQueue = observeQueuedWakes(
      wiring.runtime.wakeScheduler,
      'enqueue',
    )

    // Put Main Coordinator into an active unclosed human turn first -> routine MUST queue!
    await wiring.runtime.sendChannelMessage(proj.slug, 'Wait for me to finish')
    const sendsBeforeRoutine = core.calls.filter(
      (c) => c.method === 'terminal.send',
    ).length
    const queuedBeforeFirst = routineQueue.count()

    const runPromise = wiring.dispatchLocalRequest({
      method: 'routines',
      action: 'runNow',
      projectSlug: proj.slug,
      routineId: routine.id,
    }) as Promise<{ status: string; silent: boolean; output?: string }>

    await routineQueue.waitForContent('Morning Health', queuedBeforeFirst)
    // Still queued behind the active human turn!
    expect(core.calls.filter((c) => c.method === 'terminal.send').length).toBe(
      sendsBeforeRoutine,
    )

    // Close human turn -> routine wake dispatches immediately with v3 MCP instructions
    await callMcpTool(mcpUrl, mainTok, 'no_reply_needed', {
      reason: 'nothing_to_add',
    })
    await waitFor(
      () =>
        core.calls.filter((c) => c.method === 'terminal.send').length ===
        sendsBeforeRoutine + 1,
      2_000,
      'queued routine wake dispatched',
    )
    const routineSendText = String(
      (
        core.calls.filter((c) => c.method === 'terminal.send').at(-1)
          ?.params as { text?: string }
      )?.text ?? '',
    )
    expect(routineSendText).toContain('wake_reason: routine')
    expect(routineSendText).toContain('post_message')
    expect(routineSendText).toContain('no_reply_needed')
    expect(routineSendText).not.toContain('(no output)')

    // Agent posts findings via `post_message` (0-trailing-text transcript stays empty!)
    const posted = await callMcpTool(mcpUrl, mainTok, 'post_message', {
      target: 'channel',
      content: '2 flaky tests detected in CI.',
      last_message: true,
    })
    expect(posted.isError).toBe(false)

    const runRes = await runPromise
    expect(runRes.status).toBe('ok')
    expect(runRes.silent).toBe(false)
    expect(runRes.output).toBe('2 flaky tests detected in CI.')

    // Second run: agent concludes quietly via no_reply_needed("nothing_to_add")
    const quietPromise = wiring.dispatchLocalRequest({
      method: 'routines',
      action: 'runNow',
      projectSlug: proj.slug,
      routineId: routine.id,
    }) as Promise<{ status: string; silent: boolean; output?: string }>
    await waitFor(
      () =>
        core.calls.filter((c) => c.method === 'terminal.send').length ===
        sendsBeforeRoutine + 2,
      2_000,
      'quiet routine wake dispatched',
    )
    await callMcpTool(mcpUrl, mainTok, 'no_reply_needed', {
      reason: 'nothing_to_add',
    })
    const quietRes = await quietPromise
    expect(quietRes.status).toBe('no_output')
    expect(quietRes.silent).toBe(true)
    expect(quietRes.output).toBeUndefined()

    // Codex P1 + P2 regressions:
    // 1) Queued Main routine refreshes baselines at dispatch so a preceding turn's `done`
    //    status never resolves the routine early.
    // 2) Two queued Main routines run in separate turns and settle independently without hanging.
    const routineB = (await wiring.dispatchLocalRequest({
      method: 'routines',
      action: 'upsert',
      projectSlug: proj.slug,
      routine: {
        name: 'Billing Audit',
        prompt: 'Inspect billing alerts',
        enabled: true,
        target: 'main',
        trigger: { kind: 'cron', expression: '0 9 * * *' },
      },
    })) as { id: string }

    // Start an active human turn on Main
    await wiring.runtime.sendChannelMessage(proj.slug, 'Preceding human turn')
    const sendsBeforeDualQueue = core.calls.filter(
      (c) => c.method === 'terminal.send',
    ).length
    const queuedBeforeDual = routineQueue.count()
    let runASettled = false
    const runAPromise = (
      wiring.dispatchLocalRequest({
        method: 'routines',
        action: 'runNow',
        projectSlug: proj.slug,
        routineId: routine.id,
      }) as Promise<{ status: string; silent: boolean; output?: string }>
    ).finally(() => {
      runASettled = true
    })
    // Wait until Routine A enters `wakeScheduler` before firing Routine B so
    // concurrent fs reads cannot invert FIFO queue order.
    await routineQueue.waitForContent('Morning Health', queuedBeforeDual)
    const runBPromise = wiring.dispatchLocalRequest({
      method: 'routines',
      action: 'runNow',
      projectSlug: proj.slug,
      routineId: routineB.id,
    }) as Promise<{ status: string; silent: boolean; output?: string }>
    await routineQueue.waitForContent('Billing Audit', queuedBeforeDual)

    // Preceding human turn finishes with a brand-new `status_ms` and `state: 'done'` BEFORE closing MCP
    core.latestConnection().sendEvent({
      method: 'event',
      params: {
        seq: ++core.seq,
        type: 'status',
        terminal: launchedMain.terminal.address,
        data: { status: { state: 'done', app: 'claude' }, status_ms: 99_001 },
      },
    })
    await waitFor(
      () =>
        herdrRuntime.client
          .getSnapshot()
          .terminals.find((t) => t.address === launchedMain.terminal.address)
          ?.status_ms === 99_001,
      2_000,
      'preceding human turn status_ms=99001 observed in snapshot',
    )
    expect(runASettled).toBe(false)

    // Close preceding human turn -> ONLY Routine A dispatches first (isolated wake), and MUST NOT resolve early on status_ms=99_001!
    await callMcpTool(mcpUrl, mainTok, 'no_reply_needed', {
      reason: 'nothing_to_add',
    })
    await waitFor(
      () =>
        core.calls.filter((c) => c.method === 'terminal.send').length ===
        sendsBeforeDualQueue + 1,
      2_000,
      'Routine A dispatched alone',
    )
    await Bun.sleep(30)
    expect(runASettled).toBe(false)
    const sendAText = String(
      (
        core.calls.filter((c) => c.method === 'terminal.send').at(-1)
          ?.params as { text?: string }
      )?.text ?? '',
    )
    expect(sendAText).toContain('Morning Health')
    expect(sendAText).not.toContain('Billing Audit')

    // Conclude Routine A via MCP -> Routine A settles with its own output, then Routine B dispatches alone!
    await callMcpTool(mcpUrl, mainTok, 'post_message', {
      target: 'channel',
      content: 'Routine A output',
      last_message: true,
    })
    const resA = await runAPromise
    expect(resA.status).toBe('ok')
    expect(resA.output).toBe('Routine A output')

    await waitFor(
      () =>
        core.calls.filter((c) => c.method === 'terminal.send').length ===
        sendsBeforeDualQueue + 2,
      2_000,
      'Routine B dispatched alone after Routine A',
    )
    const sendBText = String(
      (
        core.calls.filter((c) => c.method === 'terminal.send').at(-1)
          ?.params as { text?: string }
      )?.text ?? '',
    )
    expect(sendBText).toContain('Billing Audit')
    await callMcpTool(mcpUrl, mainTok, 'post_message', {
      target: 'channel',
      content: 'Routine B output',
      last_message: true,
    })
    const resB = await runBPromise
    expect(resB.status).toBe('ok')
    expect(resB.output).toBe('Routine B output')
  })

  test('Concurrency regressions: fast routine MCP response during deliverWake + queued P2P ask immediate rejection on grant revocation or send failure', async () => {
    const agentDir = makeTempDir('vela-conc-agent-')
    const home = makeTempDir('vela-conc-home-')
    const harness = createV3FakeHost(home)
    cleanupFns.push(() => harness.dispose())

    const runtime = new ProjectRuntime({
      herdr: harness.host,
      paths: { agentDir, env: {} },
      launchOptions: { home, env: {} },
      sleepPolicyOptions: { sweepIntervalMs: 0 },
      routinePollIntervalMs: 0,
    })
    cleanupFns.push(() => runtime.dispose())
    await runtime.start()

    const alpha = await runtime.createProject({
      name: 'Conc Alpha',
      p2pEnabled: true,
    })
    const beta = await runtime.createProject({
      name: 'Conc Beta',
      p2pEnabled: true,
    })
    await runtime.store.grantP2PAlwaysAllow(alpha.slug, beta.slug)
    const alphaMain = await runtime.launchMain(alpha.slug)
    const betaMain = await runtime.launchMain(beta.slug)
    const mcpUrl = runtime.getMcpServerUrl()!
    const alphaTok = readTokenFromLaunch(alphaMain)!
    const betaTok = readTokenFromLaunch(betaMain)!

    // 1. Fast MCP `post_message(last_message=true)` arriving DURING `herdr.client.send`
    //    (before `deliverWake` resolves!) must be captured cleanly without hanging.
    let firedDuringSend = false
    harness.setOnSend(async (addr, text) => {
      if (
        addr === alphaMain.terminal.address &&
        text.includes('wake_reason: routine') &&
        !firedDuringSend
      ) {
        firedDuringSend = true
        const posted = await callMcpTool(mcpUrl, alphaTok, 'post_message', {
          target: 'channel',
          content: 'Fast reply before send ack',
          last_message: true,
        })
        expect(posted.isError).toBe(false)
      }
    })
    const routineWake = await runtime.dispatchRoutineWake({
      projectSlug: alpha.slug,
      target: 'main',
      routineId: 'rtn_fast',
      prompt: 'Check status fast',
    })
    const fastOutcome = await routineWake.promise
    expect(firedDuringSend).toBe(true)
    expect(fastOutcome.viaMcp).toBe(true)
    expect(fastOutcome.alreadyPostedToChannel).toBe(true)
    expect(fastOutcome.output).toBe('Fast reply before send ack')
    harness.setOnSend(null)

    // 2. Queued P2P `ask` when grant is revoked before drain rejects IMMEDIATELY (not ask_timeout!)
    const p2pQueue = observeQueuedWakes(runtime.wakeScheduler, 'serialized')

    // Occupy Beta Main with an open human turn first
    await runtime.sendChannelMessage(beta.slug, 'Busy turn 1')
    const revokeStart = Date.now()
    const revokedAskPromise = callMcpTool(mcpUrl, alphaTok, 'message_ask', {
      to_project_slug: beta.slug,
      correlation_id: 'corr-revoked-queued',
      body: 'Will be revoked while queued',
      timeout_ms: 10_000,
    })
    await p2pQueue.waitForContent('Will be revoked while queued')
    await runtime.store.revokeP2PGrant(alpha.slug, beta.slug)
    await callMcpTool(mcpUrl, betaTok, 'no_reply_needed', {
      reason: 'nothing_to_add',
    })
    const revokedAskRes = await revokedAskPromise
    expect(Date.now() - revokeStart).toBeLessThan(2_000)
    expect(revokedAskRes.isError).toBe(true)
    expect(revokedAskRes.rawText).toMatch(/revoked|unauthorized/i)

    // 3. Queued P2P `ask` when queued `herdrClient.send` fails rejects IMMEDIATELY (not ask_timeout!)
    await runtime.store.grantP2PAlwaysAllow(alpha.slug, beta.slug)
    await runtime.sendChannelMessage(beta.slug, 'Busy turn 2')
    const failStart = Date.now()
    const failedAskPromise = callMcpTool(mcpUrl, alphaTok, 'message_ask', {
      to_project_slug: beta.slug,
      correlation_id: 'corr-sendfail-queued',
      body: 'Will fail on queued send',
      timeout_ms: 10_000,
    })
    await p2pQueue.waitForContent('Will fail on queued send')
    harness.setOnSend((addr) => {
      if (addr === betaMain.terminal.address) {
        throw new Error('simulated remote PTY write failure')
      }
    })
    await callMcpTool(mcpUrl, betaTok, 'no_reply_needed', {
      reason: 'nothing_to_add',
    })
    const failedAskRes = await failedAskPromise
    harness.setOnSend(null)
    expect(Date.now() - failStart).toBeLessThan(2_000)
    expect(failedAskRes.isError).toBe(true)
    expect(failedAskRes.rawText).toMatch(
      /simulated remote PTY write failure|Failed to deliver queued/i,
    )
  })
})
