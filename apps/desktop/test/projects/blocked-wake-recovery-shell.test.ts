import { afterEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { startIsolatedHerdrCore } from '../../../../test/support/isolated-herdr.ts'
import { HerdrClient } from '../../src/main/herdr/client.ts'
import { deliverManagedTerminalText } from '../../src/main/herdr/terminal-lifecycle/index.ts'
import { GitWorktreeService } from '../../src/main/herdr/worktree-service.ts'
import { setMainLocale } from '../../src/main/i18n.ts'
import { ProjectMemoryService } from '../../src/main/projects/memory-service.ts'
import { ProjectOrchestrator } from '../../src/main/projects/orchestrator.ts'
import { ProjectRpcAuthService } from '../../src/main/projects/rpc-auth.ts'
import type { ProjectRuntimeHerdrHost } from '../../src/main/projects/runtime-helpers.ts'
import { ProjectSleepPolicy } from '../../src/main/projects/sleep-policy.ts'
import { ProjectStore } from '../../src/main/projects/store.ts'
import { ProjectV3Harness } from '../../src/main/projects/v3-harness.ts'
import type {
  WakeTimerDriver,
  WakeTimerHandle,
} from '../../src/main/projects/wake-scheduler.ts'
import { applyLocalePreference } from '../../src/renderer/i18n.tsx'
import {
  findRetryableHumanPrompt,
  ProjectTurnStatusBar,
} from '../../src/renderer/projects/project-turn-status-bar.tsx'
import type {
  HerdrDisconnectedInfo,
  HerdrForeground,
  HerdrSnapshot,
  HerdrTerminal,
} from '../../src/shared/herdr.ts'
import {
  PROJECT_LABEL_KEY,
  PROJECT_ROLE_LABEL_KEY,
  PROJECT_THREAD_LABEL_KEY,
  type ProjectMessage,
  type ProjectTurnStatus,
  STARTUP_BLOCKED_RECOVERING_REASON,
} from '../../src/shared/projects.ts'

const CODEX_TRUST_DIALOG = [
  '  Folder access',
  '  /tmp/untrusted-worktree',
  '',
  '  Trust this folder? Codex can read, edit, and run files here, subject to your permission settings.',
  '',
  '› 1. Trust and continue',
  '  2. Back to Agent Command Center',
  '',
  '  enter continue · esc back · ⌃c quit',
].join('\n')

const CODEX_READY_COMPOSER = [
  '  OpenAI Codex',
  '› Ask Codex to do anything',
  '  gpt-5.4 default · /tmp/untrusted-worktree',
  '  ← for agents · ? for shortcuts',
].join('\n')

const MANUAL_RESEND_RE = /then send again|再重新发送/i
const AUTO_RECOVER_RE = /automatically once ready|就绪后会自动发送消息/i

const HC_BIN = Bun.which('hc')
const CODEX_BIN = Bun.which('codex')

const cleanups: Array<() => Promise<void> | void> = []
const tempDirs: string[] = []

afterEach(async () => {
  setMainLocale('en')
  applyLocalePreference('en', undefined, false)
  while (cleanups.length > 0) await cleanups.pop()!()
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function createControlledClock() {
  let currentMs = 1_750_000_000_000
  let seq = 1
  const queue = new Map<number, { at: number; cb: () => void }>()
  const tickMicrotasks = async () => {
    for (let i = 0; i < 6; i++) {
      await new Promise((r) => setTimeout(r, 0))
    }
  }
  const driver: WakeTimerDriver = {
    setTimeout(cb, delayMs) {
      const id = seq++
      queue.set(id, { at: currentMs + Math.max(0, delayMs), cb })
      return id as unknown as WakeTimerHandle
    },
    clearTimeout(handle) {
      queue.delete(handle as unknown as number)
    },
  }
  return {
    now: () => currentMs,
    driver,
    activeTimers: () => queue.size,
    async advance(ms: number) {
      const end = currentMs + ms
      while (true) {
        let pick: [number, { at: number; cb: () => void }] | null = null
        for (const pair of queue.entries()) {
          if (pair[1].at <= end && (!pick || pair[1].at < pick[1].at)) {
            pick = pair
          }
        }
        if (!pick) break
        queue.delete(pick[0])
        currentMs = pick[1].at
        pick[1].cb()
        await tickMicrotasks()
      }
      currentMs = end
      await tickMicrotasks()
    },
    flush: tickMicrotasks,
  }
}

async function waitUntil(
  check: () => boolean | Promise<boolean>,
  label: string,
  timeoutMs = 15_000,
  stepMs = 100,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await check()) return
    await Bun.sleep(stepMs)
  }
  if (!(await check())) {
    throw new Error(`Timed out after ${timeoutMs}ms waiting for: ${label}`)
  }
}

function renderBannerHtml(
  locale: 'en' | 'zh-Hans',
  target: string,
  promptText: string,
  status: ProjectTurnStatus | null,
): { html: string; retryPrompt: string | null } {
  applyLocalePreference(locale, undefined, false)
  const msgs: ProjectMessage[] = [
    {
      id: 'msg_human_1',
      projectSlug: 'demo',
      target,
      author: { kind: 'human' },
      content: promptText,
      timestamp: 1,
    },
  ]
  const retryPrompt = findRetryableHumanPrompt(target, msgs, status)
  const html = renderToStaticMarkup(
    createElement(ProjectTurnStatusBar, {
      target,
      turnStatus: status,
      onRetry: retryPrompt ? () => {} : undefined,
      onOpenSession: () => {},
    }),
  )
  return { html, retryPrompt }
}

function assertAutoRecoveringBanner(
  locale: 'en' | 'zh-Hans',
  target: string,
  promptText: string,
  status: ProjectTurnStatus | null,
): void {
  expect(status?.phase).toBe('error')
  expect(status?.reason).toBe(STARTUP_BLOCKED_RECOVERING_REASON)
  expect(status?.error).toMatch(AUTO_RECOVER_RE)
  expect(status?.error).not.toMatch(MANUAL_RESEND_RE)
  const { html, retryPrompt } = renderBannerHtml(
    locale,
    target,
    promptText,
    status,
  )
  expect(retryPrompt).toBeNull()
  expect(html).toContain('data-project-turn-error="true"')
  expect(html).not.toContain('data-project-turn-retry="true"')
  expect(html).toContain('data-project-turn-open-session="true"')
}

function assertManualResendBanner(
  locale: 'en' | 'zh-Hans',
  target: string,
  promptText: string,
  status: ProjectTurnStatus | null,
): void {
  expect(status?.phase).toBe('error')
  expect(status?.reason).toBe('user_message')
  expect(status?.error).toMatch(MANUAL_RESEND_RE)
  expect(status?.error).not.toMatch(AUTO_RECOVER_RE)
  const { html, retryPrompt } = renderBannerHtml(
    locale,
    target,
    promptText,
    status,
  )
  expect(retryPrompt).toBe(promptText)
  expect(html).toContain('data-project-turn-error="true"')
  expect(html).toContain('data-project-turn-retry="true"')
  expect(html).toContain('data-project-turn-open-session="true"')
}

function buildMockTerminal(
  address: string,
  opts: {
    slug: string
    threadId: string
    cwd: string
    pid: number | null
    argv: string[]
    engine: string | null
    foreground: HerdrForeground | null
    state?: string
    status?: HerdrTerminal['status']
  },
): HerdrTerminal {
  return {
    address,
    machine: null,
    engine: opts.engine,
    name: `${opts.slug}-${opts.threadId}`,
    title: 'Worker',
    labels: {
      [PROJECT_LABEL_KEY]: opts.slug,
      [PROJECT_ROLE_LABEL_KEY]: 'thread',
      [PROJECT_THREAD_LABEL_KEY]: opts.threadId,
    },
    argv: opts.argv,
    cwd: opts.cwd,
    state: opts.state ?? 'live',
    created_ms: 1_750_000_000_000,
    finished_ms: opts.state === 'finished' ? 1_750_000_001_000 : null,
    pid: opts.pid,
    parent: null,
    cols: 120,
    rows: 40,
    keep: true,
    reason: opts.state === 'finished' ? 'exited' : null,
    exit_code: opts.state === 'finished' ? 0 : null,
    signal: null,
    turn: 0,
    reported: true,
    status: opts.status ?? null,
    status_ms: null,
    records: {},
    foreground: opts.foreground,
    first_message: null,
    template: null,
    identity: 'ghostty',
  }
}

function unusedCallback(): Promise<never> {
  return Promise.reject(new Error('unused'))
}

function createV3HarnessForTest(params: {
  agentDir: string
  home: string
  herdr: ProjectRuntimeHerdrHost
  now: () => number
  isDisposed: () => boolean
  idPrefix: string
  v3Options: ConstructorParameters<typeof ProjectV3Harness>[0]['v3Options']
}) {
  const store = new ProjectStore({ agentDir: params.agentDir, now: params.now })
  const memoryService = new ProjectMemoryService({ store, now: params.now })
  const rpcAuth = new ProjectRpcAuthService({
    agentDir: params.agentDir,
    now: params.now,
  })
  const sleepPolicy = new ProjectSleepPolicy({
    store,
    herdrClient: params.herdr.client,
    now: params.now,
  })
  const orchestrator = new ProjectOrchestrator({
    store,
    launcher: {} as never,
    herdrClient: params.herdr.client,
    sleepPolicy,
    now: params.now,
  })
  let seq = 1
  const harness = new ProjectV3Harness({
    store,
    memoryService,
    rpcAuth,
    herdr: params.herdr,
    sleepPolicy,
    getOrchestrator: () => orchestrator,
    mintAndFlushToken: async () => `tok_${params.idPrefix}`,
    getRemoteApiBaseUrl: () => null,
    isDisposed: params.isDisposed,
    emit: () => {},
    reportBackgroundError: () => {},
    idGenerator: () => `${params.idPrefix}${seq++}`,
    now: params.now,
    launchMain: unusedCallback,
    spawnThread: unusedCallback,
    proposeThreads: unusedCallback,
    resolveThread: unusedCallback,
    v3Options: params.v3Options,
  })
  return { store, sleepPolicy, harness, nextSeq: () => seq++ }
}

async function setupShellAbandonHarness() {
  const root = mkdtempSync(join(tmpdir(), 'vela-bwr-shell-'))
  tempDirs.push(root)
  const home = join(root, 'home')
  const agentDir = join(root, 'vela')
  mkdirSync(home, { recursive: true })
  const clock = createControlledClock()
  const worktreeService = new GitWorktreeService({ home })

  const termMap = new Map<string, HerdrTerminal>()
  const screenMap = new Map<string, string>()
  const disconnectedMap: Record<string, HerdrDisconnectedInfo> = {}
  const sentPrompts: Array<{ address: string; text: string }> = []
  let disposed = false

  const snapshotOf = (): HerdrSnapshot => ({
    connection: 'connected',
    socketPath: '/tmp/bwr-shell.sock',
    version: '0.1.23',
    coreName: 'local',
    features: [],
    terminals: [...termMap.values()],
    machines: [],
    docs: {},
    templates: [],
    herdrAppAvailable: false,
    sessionTitles: {},
    ...(Object.keys(disconnectedMap).length > 0
      ? { disconnected: { ...disconnectedMap } }
      : {}),
  })

  const client = {
    getSnapshot: snapshotOf,
    get: async (addr: string) => {
      const t = termMap.get(addr)
      if (!t) throw Object.assign(new Error('not found'), { kind: 'not_found' })
      return t
    },
    run: unusedCallback,
    label: unusedCallback,
    readScreen: async (addr: string) => ({
      text: screenMap.get(addr) ?? '',
      complete: true,
      how: 'live',
      why: null,
    }),
    send: async (addr: string, text: string) => {
      sentPrompts.push({ address: addr, text })
      const t = termMap.get(addr)
      if (t) t.status = { state: 'working', app: 'codex' }
      return { turn: 1, started: true, status: 'working' }
    },
    keys: async () => ({ turn: 0, status: null }),
  }

  const herdr: ProjectRuntimeHerdrHost = {
    terminalLifecycle: {
      deliverText: (input) =>
        deliverManagedTerminalText({ ...input, retryDelaysMs: [] }),
    } as never,
    client,
    worktreeService,
    subscribeSnapshot: () => () => {},
  }

  // Use the production default 10-minute recovery timeout (never shorten it!)
  const { store, sleepPolicy, harness, nextSeq } = createV3HarnessForTest({
    agentDir,
    home,
    herdr,
    now: clock.now,
    isDisposed: () => disposed,
    idPrefix: 's',
    v3Options: {
      mcpServer: { enabled: false },
      wakeScheduler: { timers: clock.driver, unstartedWakeGraceMs: 0 },
      blockedWakeRecovery: {
        pollIntervalMs: 1_000,
        timers: clock.driver,
      },
    },
  })

  cleanups.push(async () => {
    disposed = true
    await harness.dispose()
    sleepPolicy.dispose()
  })

  const project = await store.createProject({
    name: 'Demo',
    slug: 'demo',
    repos: [],
  })
  const threadId = 'thr_codex_worker'
  const addr = 't1'
  const setTerm = (
    opts: Pick<
      Parameters<typeof buildMockTerminal>[1],
      'pid' | 'argv' | 'engine' | 'foreground' | 'state' | 'status'
    >,
  ) => {
    termMap.set(
      addr,
      buildMockTerminal(addr, {
        slug: project.slug,
        threadId,
        cwd: home,
        ...opts,
      }),
    )
  }
  setTerm({
    pid: 4001,
    argv: ['codex', '--no-daemon'],
    engine: 'codex',
    foreground: null,
  })
  await store.upsertThread(project.slug, {
    id: threadId,
    title: 'Codex worker',
    status: 'working',
    origin: 'manual',
    engine: 'codex',
    machine: null,
    terminalAddress: addr,
    pinned: false,
    createdAt: clock.now(),
    updatedAt: clock.now(),
  })

  const target = { role: 'thread' as const, threadId }
  const enqueuePrompt = async (prompt: string) => {
    await harness.wakeScheduler.enqueueUserMessageWake({
      projectSlug: project.slug,
      target,
      messageId: `m_${nextSeq()}`,
      content: prompt,
      timestamp: clock.now(),
    })
    await clock.flush()
  }

  return {
    clock,
    harness,
    slug: project.slug,
    threadId,
    target,
    addr,
    home,
    termMap,
    screenMap,
    disconnectedMap,
    sentPrompts,
    setTerm,
    enqueuePrompt,
    emitSnapshot: () => harness.observeSnapshot(snapshotOf()),
    getStatus: () => harness.wakeScheduler.getTurnStatus(project.slug, target),
  }
}

describe('BlockedWakeRecoveryManager live bare-shell abandonment', () => {
  test('abandons recovery immediately when SIGKILL drops Codex to a live bare shell ($ / %) in both en and zh-Hans well before the 10-minute default timeout', async () => {
    for (const locale of ['en', 'zh-Hans'] as const) {
      setMainLocale(locale)
      const fx = await setupShellAbandonHarness()
      fx.screenMap.set(fx.addr, CODEX_TRUST_DIALOG)

      await fx.enqueuePrompt('Verify worktree diff')
      expect(fx.sentPrompts).toHaveLength(0)
      expect(fx.harness.blockedWakeRecovery.pendingCount()).toBe(1)
      assertAutoRecoveringBanner(
        locale,
        fx.threadId,
        'Verify worktree diff',
        fx.getStatus(),
      )

      // 1. Real hc --keep intermediate `lost` frame (signal: 9, pid: null) does not falsely deliver.
      const term = fx.termMap.get(fx.addr)!
      term.pid = null
      term.reason = 'signaled'
      term.signal = 9
      fx.emitSnapshot()
      await fx.clock.advance(1_000)
      expect(fx.sentPrompts).toHaveLength(0)

      // 2. hc --keep respawns a bare interactive shell while keeping terminal state === 'live'.
      fx.termMap.set(
        fx.addr,
        buildMockTerminal(fx.addr, {
          slug: fx.slug,
          threadId: fx.threadId,
          cwd: fx.home,
          pid: 4099,
          argv: ['/bin/sh'],
          engine: 'sh',
          foreground: {
            pid: 4099,
            name: 'sh',
            argv: ['/bin/sh'],
            cwd: fx.home,
          },
        }),
      )
      fx.screenMap.set(fx.addr, '$ ')
      fx.emitSnapshot()
      await fx.clock.flush()

      expect(fx.harness.blockedWakeRecovery.pendingCount()).toBe(0)
      expect(fx.harness.blockedWakeRecovery.pendingTimerCount()).toBe(0)
      expect(fx.clock.activeTimers()).toBe(0)
      expect(fx.sentPrompts).toHaveLength(0)
      assertManualResendBanner(
        locale,
        fx.threadId,
        'Verify worktree diff',
        fx.getStatus(),
      )
    }
  })

  test('abandons when an adopted shell-hosted agent exits to bare shell (with or without snapshot.disconnected overlay) and for custom prompts without trailing $/%%', async () => {
    // Case A: snapshot.disconnected overlay restores term.engine = 'codex' while foreground is host zsh
    const fxA = await setupShellAbandonHarness()
    fxA.termMap.set(
      fxA.addr,
      buildMockTerminal(fxA.addr, {
        slug: fxA.slug,
        threadId: fxA.threadId,
        cwd: fxA.home,
        pid: 500,
        argv: ['/bin/zsh', '-l'],
        engine: 'codex',
        foreground: {
          pid: 800,
          name: 'codex',
          argv: ['codex'],
          cwd: fxA.home,
        },
      }),
    )
    fxA.screenMap.set(fxA.addr, CODEX_TRUST_DIALOG)
    await fxA.enqueuePrompt('Run checks')
    expect(fxA.harness.blockedWakeRecovery.pendingCount()).toBe(1)

    fxA.termMap.get(fxA.addr)!.foreground = {
      pid: 500,
      name: 'zsh',
      argv: ['-zsh'],
      cwd: fxA.home,
    }
    fxA.screenMap.set(fxA.addr, 'Killed: 9\ndev@mac repo % ')
    fxA.disconnectedMap[fxA.addr] = {
      agent: 'codex',
      reason: 'Killed: 9',
      detectedAtMs: fxA.clock.now(),
    }
    fxA.emitSnapshot()
    await fxA.clock.flush()
    expect(fxA.harness.blockedWakeRecovery.pendingCount()).toBe(0)
    assertManualResendBanner('en', fxA.threadId, 'Run checks', fxA.getStatus())

    // Case B: adopted shell without snapshot.disconnected overlay (engine still 'codex' from overlay/stale metadata)
    const fxB = await setupShellAbandonHarness()
    fxB.termMap.set(
      fxB.addr,
      buildMockTerminal(fxB.addr, {
        slug: fxB.slug,
        threadId: fxB.threadId,
        cwd: fxB.home,
        pid: 500,
        argv: ['/bin/zsh', '-l'],
        engine: 'codex',
        foreground: {
          pid: 800,
          name: 'codex',
          argv: ['codex'],
          cwd: fxB.home,
        },
      }),
    )
    fxB.screenMap.set(fxB.addr, CODEX_TRUST_DIALOG)
    await fxB.enqueuePrompt('Check status')
    expect(fxB.harness.blockedWakeRecovery.pendingCount()).toBe(1)

    fxB.termMap.get(fxB.addr)!.foreground = {
      pid: 500,
      name: 'zsh',
      argv: ['-zsh'],
      cwd: fxB.home,
    }
    fxB.screenMap.set(fxB.addr, 'dev@mac repo % ')
    fxB.emitSnapshot()
    await fxB.clock.flush()
    expect(fxB.harness.blockedWakeRecovery.pendingCount()).toBe(0)
    assertManualResendBanner(
      'en',
      fxB.threadId,
      'Check status',
      fxB.getStatus(),
    )

    // Case C: custom shell prompt (no trailing $/%/❯) after hc --keep respawn abandons after sustained shell polls
    const fxC = await setupShellAbandonHarness()
    fxC.screenMap.set(fxC.addr, CODEX_TRUST_DIALOG)
    await fxC.enqueuePrompt('Custom prompt check')
    fxC.termMap.set(
      fxC.addr,
      buildMockTerminal(fxC.addr, {
        slug: fxC.slug,
        threadId: fxC.threadId,
        cwd: fxC.home,
        pid: 4200,
        argv: ['/bin/zsh', '-l'],
        engine: 'zsh',
        foreground: {
          pid: 4200,
          name: 'zsh',
          argv: ['/bin/zsh', '-l'],
          cwd: fxC.home,
        },
      }),
    )
    fxC.screenMap.set(fxC.addr, 'dev ~/repo ready')
    fxC.emitSnapshot()
    await fxC.clock.flush()
    // First non-prompt frame waits one poll interval before confirming sustained bare shell.
    expect(fxC.harness.blockedWakeRecovery.pendingCount()).toBe(1)
    await fxC.clock.advance(1_000)
    expect(fxC.harness.blockedWakeRecovery.pendingCount()).toBe(0)
    assertManualResendBanner(
      'en',
      fxC.threadId,
      'Custom prompt check',
      fxC.getStatus(),
    )
  })

  test('never falsely abandons on transient blank/redraw frames, stale shell foreground while dialog is open, child subshells, or non-interactive shell wrappers, and preserves live confirmation recovery + Ctrl-C/close abandonment', async () => {
    const fx = await setupShellAbandonHarness()
    fx.screenMap.set(fx.addr, CODEX_TRUST_DIALOG)
    await fx.enqueuePrompt('Deliver after trust')
    expect(fx.harness.blockedWakeRecovery.pendingCount()).toBe(1)

    // 1. Transient blank/redraw frame while Codex is alive must NOT abandon.
    fx.screenMap.set(fx.addr, '')
    await fx.clock.advance(2_000)
    expect(fx.harness.blockedWakeRecovery.pendingCount()).toBe(1)
    expect(fx.getStatus()?.reason).toBe(STARTUP_BLOCKED_RECOVERING_REASON)

    // 2. Agent child subshell (`fg.pid !== term.pid`, `zsh -c ...`) must NOT abandon.
    fx.termMap.get(fx.addr)!.foreground = {
      pid: 9999,
      name: 'zsh',
      argv: ['zsh', '-c', 'git status'],
      cwd: fx.home,
    }
    fx.screenMap.set(fx.addr, '$ ')
    fx.emitSnapshot()
    await fx.clock.advance(2_000)
    expect(fx.harness.blockedWakeRecovery.pendingCount()).toBe(1)

    // 3. Non-interactive wrapper (`fg.argv` includes `-lic` or script file) must NOT abandon.
    for (const fgArgv of [
      ['zsh', '-lic', 'codex'],
      ['/bin/sh', '/tmp/wrapper.sh'],
    ]) {
      fx.termMap.get(fx.addr)!.foreground = {
        pid: 4001,
        name: 'zsh',
        argv: fgArgv,
        cwd: fx.home,
      }
      fx.emitSnapshot()
      await fx.clock.advance(2_000)
      expect(fx.harness.blockedWakeRecovery.pendingCount()).toBe(1)
    }

    // 4. Stale host shell foreground while Trust dialog is STILL visible must NOT abandon.
    fx.setTerm({
      pid: 4001,
      argv: ['/bin/zsh', '-l'],
      engine: 'codex',
      foreground: { pid: 4001, name: 'zsh', argv: ['-zsh'], cwd: fx.home },
    })
    fx.screenMap.set(fx.addr, CODEX_TRUST_DIALOG)
    fx.emitSnapshot()
    await fx.clock.advance(3_000)
    expect(fx.harness.blockedWakeRecovery.pendingCount()).toBe(1)

    // 5. Single transient blank redraw frame with stale host shell foreground must NOT abandon.
    fx.screenMap.set(fx.addr, '   \n  ')
    await fx.clock.advance(1_000)
    expect(fx.harness.blockedWakeRecovery.pendingCount()).toBe(1)

    // 6. User answers Trust in Terminal -> Codex draws ready composer -> stashed wake delivers once!
    fx.setTerm({
      pid: 4001,
      argv: ['codex', '--no-daemon'],
      engine: 'codex',
      foreground: {
        pid: 4001,
        name: 'codex',
        argv: ['codex', '--no-daemon'],
        cwd: fx.home,
      },
    })
    fx.screenMap.set(fx.addr, CODEX_READY_COMPOSER)
    fx.emitSnapshot()
    await fx.clock.advance(1_000)
    expect(fx.sentPrompts).toHaveLength(1)
    expect(fx.sentPrompts[0]!.text).toContain('Deliver after trust')
    expect(fx.harness.blockedWakeRecovery.pendingCount()).toBe(0)
    expect(fx.getStatus()?.phase).toBe('working')

    // 7. Closing / removing terminal still restores manual-resend wording + Retry.
    await fx.harness.wakeScheduler.recordToolTurnClose(fx.slug, fx.target, {
      kind: 'no_reply_needed',
      reason: 'nothing_to_add',
    })
    fx.termMap.get(fx.addr)!.status = null
    fx.screenMap.set(fx.addr, CODEX_TRUST_DIALOG)
    await fx.enqueuePrompt('Close terminal test')
    expect(fx.harness.blockedWakeRecovery.pendingCount()).toBe(1)
    fx.termMap.delete(fx.addr)
    fx.emitSnapshot()
    expect(fx.harness.blockedWakeRecovery.pendingCount()).toBe(0)
    assertManualResendBanner(
      'en',
      fx.threadId,
      'Close terminal test',
      fx.getStatus(),
    )
  })
})

function buildMockResponsesSse(replyText: string): Response {
  const msgItem = {
    type: 'message',
    id: 'msg_live_bwr',
    role: 'assistant',
    phase: 'final_answer',
    status: 'completed',
    content: [{ type: 'output_text', text: replyText, annotations: [] }],
  }
  const doneResp = {
    id: 'resp_live_bwr',
    object: 'response',
    created_at: Math.floor(Date.now() / 1000),
    model: 'gpt-5.4',
    status: 'completed',
    output: [msgItem],
    usage: { input_tokens: 10, output_tokens: 10, total_tokens: 20 },
  }
  const sseChunks = [
    [
      'response.created',
      { response: { ...doneResp, status: 'in_progress', output: [] } },
    ],
    [
      'response.output_item.added',
      {
        output_index: 0,
        item: { ...msgItem, status: 'in_progress', content: [] },
      },
    ],
    [
      'response.output_text.delta',
      {
        output_index: 0,
        content_index: 0,
        item_id: msgItem.id,
        delta: replyText,
      },
    ],
    ['response.output_item.done', { output_index: 0, item: msgItem }],
    ['response.completed', { response: doneResp }],
  ] as const
  return new Response(
    sseChunks
      .map(
        ([type, payload], sequence_number) =>
          `event: ${type}\ndata: ${JSON.stringify({ type, ...payload, sequence_number })}\n\n`,
      )
      .join(''),
    { headers: { 'content-type': 'text/event-stream' } },
  )
}

describe('Isolated real hc + real codex live bare-shell recovery abandonment', () => {
  test.skipIf(!HC_BIN || !CODEX_BIN)(
    'abandons startup-blocked recovery when real Codex is SIGKILLed to a live $ shell (en & zh-Hans), preserves Ctrl-C/close abandonment, and delivers once when Trust is answered',
    async () => {
      const isoHc = await startIsolatedHerdrCore({
        prefix: 'bwr-codex-',
        explicitSocket: true,
        createdAt: import.meta.path,
        envForRoot: ({ root }) => {
          // Configure isolated herdr-core BEFORE server start so --keep recovers to POSIX /bin/sh ($ prompt).
          const hcCfgDir = join(root, 'cfg', 'herdr-core')
          mkdirSync(hcCfgDir, { recursive: true })
          writeFileSync(
            join(hcCfgDir, 'config.toml'),
            'notes = false\nshell = ["/bin/sh"]\n',
            'utf8',
          )
          return {}
        },
      })
      if (!isoHc) return

      const codexHome = join(isoHc.home, '.codex')
      mkdirSync(codexHome, { recursive: true })
      const receivedBodies: string[] = []
      const server = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        async fetch(req) {
          if (req.method === 'POST') {
            receivedBodies.push(await req.text())
            return buildMockResponsesSse('LIVE_CODEX_OK')
          }
          return new Response('not found', { status: 404 })
        },
      })

      writeFileSync(
        join(codexHome, 'config.toml'),
        `model = "gpt-5.4"
model_provider = "local_verify"
check_for_update_on_startup = false
[features]
plugins = false
[analytics]
enabled = false
[model_providers.local_verify]
name = "Local verification"
base_url = "http://127.0.0.1:${server.port}/v1"
wire_api = "responses"
`,
        'utf8',
      )

      const agentDir = join(isoHc.root, 'vela')
      const clientEnv: Record<string, string | undefined> = {
        ...isoHc.env,
        VELA_HERDR_SOCKET: isoHc.socketPath,
        HC_SOCKET: isoHc.socketPath,
        CODEX_HOME: codexHome,
        TERM: 'xterm-256color',
        NO_PROXY: '127.0.0.1,localhost',
        no_proxy: '127.0.0.1,localhost',
      }

      let client: HerdrClient | null = null
      let harness: ProjectV3Harness | null = null
      let sleepPolicy: ProjectSleepPolicy | null = null
      let disposed = false

      try {
        client = new HerdrClient({
          socketPath: isoHc.socketPath,
          env: clientEnv,
        })
        client.start()
        await waitUntil(
          () => client!.getSnapshot().connection === 'connected',
          'isolated herdr-core connected',
          10_000,
          50,
        )
        expect(client.getSnapshot().socketPath).toBe(isoHc.socketPath)

        const worktreeService = new GitWorktreeService({ home: isoHc.home })
        const sentWakeTexts: Array<{ terminal: string; text: string }> = []
        const rawSend = client.send.bind(client)
        const trackedClient = Object.assign(Object.create(client), {
          send: async (
            terminal: string,
            text: string,
            opts?: Parameters<HerdrClient['send']>[2],
          ) => {
            sentWakeTexts.push({ terminal, text })
            return await rawSend(terminal, text, opts)
          },
        }) as HerdrClient
        const herdrHost: ProjectRuntimeHerdrHost = {
          terminalLifecycle: {
            deliverText: (input) =>
              deliverManagedTerminalText({ ...input, retryDelaysMs: [] }),
          } as never,
          client: trackedClient,
          worktreeService,
          subscribeSnapshot: (listener) => client!.subscribe(listener),
        }
        // Production default 10-minute recovery timeout (do NOT shorten!).
        const created = createV3HarnessForTest({
          agentDir,
          home: isoHc.home,
          herdr: herdrHost,
          now: Date.now,
          isDisposed: () => disposed,
          idPrefix: 'live',
          v3Options: { mcpServer: { enabled: false } },
        })
        const { store } = created
        sleepPolicy = created.sleepPolicy
        harness = created.harness
        const unsub = client.subscribe((snap) => harness!.observeSnapshot(snap))
        cleanups.push(unsub)

        const project = await store.createProject({
          name: 'Live Recovery',
          slug: 'live-rec',
          repos: [],
        })

        const spawnUntrustedCodexThread = async (threadId: string) => {
          const wt = join(isoHc.root, `wt-${threadId}`)
          mkdirSync(wt, { recursive: true })
          execFileSync('git', ['init', '-b', 'main'], {
            cwd: wt,
            env: isoHc.env,
          })
          const term = await client!.run({
            argv: ['codex', '--no-daemon'],
            cwd: wt,
            env: {
              HOME: isoHc.home,
              CODEX_HOME: codexHome,
              TERM: 'xterm-256color',
              PS1: '$ ',
              NO_PROXY: '127.0.0.1,localhost',
            },
            keep: true,
            labels: {
              [PROJECT_LABEL_KEY]: project.slug,
              [PROJECT_ROLE_LABEL_KEY]: 'thread',
              [PROJECT_THREAD_LABEL_KEY]: threadId,
            },
          })
          await store.upsertThread(project.slug, {
            id: threadId,
            title: `Worker ${threadId}`,
            status: 'working',
            origin: 'manual',
            engine: 'codex',
            machine: null,
            terminalAddress: term.address,
            pinned: false,
            createdAt: Date.now(),
            updatedAt: Date.now(),
          })
          await waitUntil(async () => {
            const scr = await client!.readScreen(term.address)
            return /trust this folder/i.test(scr.text)
          }, `Codex Trust this folder dialog for ${threadId}`)
          return term
        }

        // 1. SIGKILL real Codex on Trust dialog -> pane stays live at $ shell -> abandons within seconds in EN & zh-Hans
        for (const locale of ['en', 'zh-Hans'] as const) {
          setMainLocale(locale)
          const threadId = `thr_sigkill_${locale.replace('-', '_')}`
          const target = { role: 'thread' as const, threadId }
          const term = await spawnUntrustedCodexThread(threadId)
          const prompt = `SIGKILL_MARKER_${locale}`

          await harness.wakeScheduler.enqueueUserMessageWake({
            projectSlug: project.slug,
            target,
            messageId: `msg_${threadId}`,
            content: prompt,
            timestamp: Date.now(),
          })
          await waitUntil(
            () =>
              harness!.blockedWakeRecovery.pendingCount() === 1 &&
              harness!.wakeScheduler.getTurnStatus(project.slug, target)
                ?.reason === STARTUP_BLOCKED_RECOVERING_REASON,
            `${locale} startup_blocked_recovering armed`,
            10_000,
          )
          assertAutoRecoveringBanner(
            locale,
            threadId,
            prompt,
            harness.wakeScheduler.getTurnStatus(project.slug, target),
          )

          const liveBeforeKill = await client.get(term.address)
          const codexPid = liveBeforeKill.foreground?.pid ?? liveBeforeKill.pid
          expect(codexPid).toBeNumber()
          process.kill(codexPid!, 'SIGKILL')

          // Must abandon well before default 10-minute timeout while terminal pane remains live at a shell prompt.
          await waitUntil(
            () =>
              harness!.blockedWakeRecovery.pendingCount() === 0 &&
              harness!.wakeScheduler.getTurnStatus(project.slug, target)
                ?.reason === 'user_message',
            `${locale} recovery abandoned after SIGKILL to live shell`,
            10_000,
          )
          const afterTerm = await client.get(term.address)
          expect(afterTerm.state).toBe('live')
          const afterScreen = await client.readScreen(term.address)
          expect(afterScreen.text).toMatch(/\$/)
          expect(afterScreen.text).not.toMatch(/trust this folder/i)
          assertManualResendBanner(
            locale,
            threadId,
            prompt,
            harness.wakeScheduler.getTurnStatus(project.slug, target),
          )
          expect(receivedBodies.join('\n')).not.toContain(prompt)
          await client.kill(term.address).catch(() => {})
        }

        // 2. Ctrl-C finishing terminal & closing terminal still restore manual-resend wording + Retry
        setMainLocale('en')
        {
          const threadId = 'thr_ctrlc'
          const target = { role: 'thread' as const, threadId }
          const term = await spawnUntrustedCodexThread(threadId)
          await harness.wakeScheduler.enqueueUserMessageWake({
            projectSlug: project.slug,
            target,
            messageId: 'msg_ctrlc',
            content: 'CTRLC_MARKER',
            timestamp: Date.now(),
          })
          await waitUntil(
            () =>
              harness!.wakeScheduler.getTurnStatus(project.slug, target)
                ?.reason === STARTUP_BLOCKED_RECOVERING_REASON,
            'ctrl-c armed',
          )
          await client.keys(term.address, ['ctrl+c'])
          await waitUntil(
            () =>
              harness!.blockedWakeRecovery.pendingCount() === 0 &&
              harness!.wakeScheduler.getTurnStatus(project.slug, target)
                ?.reason === 'user_message',
            'ctrl-c abandoned',
            10_000,
          )
          assertManualResendBanner(
            'en',
            threadId,
            'CTRLC_MARKER',
            harness.wakeScheduler.getTurnStatus(project.slug, target),
          )
        }

        {
          const threadId = 'thr_close'
          const target = { role: 'thread' as const, threadId }
          const term = await spawnUntrustedCodexThread(threadId)
          await harness.wakeScheduler.enqueueUserMessageWake({
            projectSlug: project.slug,
            target,
            messageId: 'msg_close',
            content: 'CLOSE_MARKER',
            timestamp: Date.now(),
          })
          await waitUntil(
            () =>
              harness!.wakeScheduler.getTurnStatus(project.slug, target)
                ?.reason === STARTUP_BLOCKED_RECOVERING_REASON,
            'close terminal armed',
          )
          await client.kill(term.address)
          await client.rm(term.address).catch(() => {})
          await waitUntil(
            () =>
              harness!.blockedWakeRecovery.pendingCount() === 0 &&
              harness!.wakeScheduler.getTurnStatus(project.slug, target)
                ?.reason === 'user_message',
            'close terminal abandoned',
            10_000,
          )
          assertManualResendBanner(
            'en',
            threadId,
            'CLOSE_MARKER',
            harness.wakeScheduler.getTurnStatus(project.slug, target),
          )
        }

        // 3. Answering Trust confirmation while Codex is alive delivers stashed wake ONCE and clears Turn failed
        {
          const threadId = 'thr_accept'
          const target = { role: 'thread' as const, threadId }
          const term = await spawnUntrustedCodexThread(threadId)
          const marker = 'ACCEPT_TRUST_MARKER_1428'
          await harness.wakeScheduler.enqueueUserMessageWake({
            projectSlug: project.slug,
            target,
            messageId: 'msg_accept',
            content: marker,
            timestamp: Date.now(),
          })
          await waitUntil(
            () =>
              harness!.blockedWakeRecovery.pendingCount() === 1 &&
              harness!.wakeScheduler.getTurnStatus(project.slug, target)
                ?.reason === STARTUP_BLOCKED_RECOVERING_REASON,
            'accept trust armed',
          )
          assertAutoRecoveringBanner(
            'en',
            threadId,
            marker,
            harness.wakeScheduler.getTurnStatus(project.slug, target),
          )

          await client.keys(term.address, ['enter'])
          await waitUntil(
            () => receivedBodies.some((b) => b.includes(marker)),
            'stashed wake delivered to real Codex after Trust accepted',
            20_000,
          )
          expect(harness.blockedWakeRecovery.pendingCount()).toBe(0)
          expect(harness.blockedWakeRecovery.pendingTimerCount()).toBe(0)
          // Assert the stashed wake itself was delivered to herdr-core exactly once (ignoring any subsequent turn_unclosed_nudge).
          const markerSends = sentWakeTexts.filter((s) =>
            s.text.includes(marker),
          )
          expect(markerSends).toHaveLength(1)
          const firstReqWithMarker = receivedBodies.find((b) =>
            b.includes(marker),
          )!
          expect(firstReqWithMarker.split(marker).length - 1).toBe(1)
          const finalStatus = harness.wakeScheduler.getTurnStatus(
            project.slug,
            target,
          )
          expect(finalStatus?.phase).not.toBe('error')
          await client.kill(term.address).catch(() => {})
        }
      } finally {
        disposed = true
        await harness?.dispose()
        sleepPolicy?.dispose()
        client?.stop()
        await server.stop(true)
        await isoHc.stop()
        expect(existsSync(isoHc.socketPath)).toBe(false)
      }
    },
    90_000,
  )
})
