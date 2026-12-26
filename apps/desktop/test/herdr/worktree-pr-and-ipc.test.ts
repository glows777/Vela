import { afterEach, describe, expect, test } from 'bun:test'
import { execFileSync, spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  dispatchHerdrRequest,
  HerdrAttachRegistry,
  type HerdrIpcSender,
} from '../../src/main/herdr/ipc-dispatch.ts'
import { SeenTracker } from '../../src/main/herdr/labels.ts'
import {
  type HerdrLaunchClient,
  launchHerdrTerminal,
} from '../../src/main/herdr/launch.ts'
import { resolveHerdrSocket } from '../../src/main/herdr/socket.ts'
import {
  parseGhPrListOutput,
  rollupCiState,
  type WorktreeCommandExec,
  WorktreePrService,
} from '../../src/main/herdr/worktree-pr.ts'
import { GitWorktreeService } from '../../src/main/herdr/worktree-service.ts'
import type {
  HerdrAppDoc,
  HerdrExecOptions,
  HerdrExecResult,
  HerdrRunInput,
  HerdrTerminal,
} from '../../src/shared/herdr.ts'

const tempDirs: string[] = []
const disposables: Array<{ dispose(): void }> = []

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const item of disposables.splice(0)) item.dispose()
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

const TEST_HOME = '/tmp/vela-wt-launch-home'
const TEST_ENV: Record<string, string | undefined> = {
  XDG_RUNTIME_DIR: '/tmp/vela-wt-launch-run',
}
const DEFAULT_TEST_SOCKET = (() => {
  const res = resolveHerdrSocket({ home: TEST_HOME, env: TEST_ENV })
  if (res.kind !== 'socket') throw new Error('expected default socket')
  return res.path
})()

const GIT_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Vela Test',
  GIT_AUTHOR_EMAIL: 'test@vela.local',
  GIT_COMMITTER_NAME: 'Vela Test',
  GIT_COMMITTER_EMAIL: 'test@vela.local',
  GIT_TERMINAL_PROMPT: '0',
}

function makeTerminal(
  address: string,
  overrides: Partial<HerdrTerminal> = {},
): HerdrTerminal {
  const slash = address.indexOf('/')
  return {
    address,
    machine: slash > 0 ? address.slice(0, slash) : null,
    engine: 'claude',
    name: null,
    title: '',
    labels: {},
    argv: ['claude'],
    cwd: '/work/vela',
    state: 'live',
    created_ms: 1_700_000_000_000,
    finished_ms: null,
    pid: 1000,
    parent: null,
    cols: 120,
    rows: 40,
    keep: true,
    reason: null,
    exit_code: null,
    signal: null,
    turn: 0,
    reported: false,
    status: { state: 'idle', app: 'claude' },
    status_ms: null,
    records: {},
    foreground: null,
    first_message: null,
    template: null,
    identity: `id-${address}`,
    ...overrides,
  }
}

function makeFakeLaunchClient(
  opts: {
    docs?: Record<string, HerdrAppDoc>
    machineExec?: (execOpts: HerdrExecOptions) => Promise<HerdrExecResult>
  } = {},
) {
  const runCalls: HerdrRunInput[] = []
  const snapshot = {
    connection: 'connected' as const,
    socketPath: DEFAULT_TEST_SOCKET,
    docs: opts.docs ?? ({} as Record<string, HerdrAppDoc>),
    terminals: [] as HerdrTerminal[],
    templates: [],
    herdrAppAvailable: true,
  }
  const client: HerdrLaunchClient = {
    getSnapshot: () => snapshot,
    label: async (terminal, labels) => makeTerminal(terminal, { labels }),
    get: async (terminal) => makeTerminal(terminal),
    run: async (input) => {
      runCalls.push(input)
      const addr = input.on ? `${input.on}/t-wt` : 't-wt'
      return makeTerminal(addr, {
        argv: input.argv ?? [],
        cwd: input.cwd ?? '',
        labels: input.labels ?? {},
      })
    },
    ...(opts.machineExec ? { machineExec: opts.machineExec } : {}),
  }
  return { client, runCalls }
}

describe('WorktreePrService parsing, CI rollup, throttling, TTL cache, and backoff', () => {
  test('rollupCiState and parseGhPrListOutput normalize CheckRun/StatusContext and prioritize OPEN > MERGED > CLOSED', () => {
    expect(rollupCiState([])).toBe('none')
    expect(rollupCiState(null)).toBe('none')
    expect(
      rollupCiState([
        { status: 'COMPLETED', conclusion: 'SUCCESS' },
        { status: 'COMPLETED', conclusion: 'SKIPPED' },
        { state: 'SUCCESS' },
      ]),
    ).toBe('passing')
    expect(
      rollupCiState([
        { status: 'COMPLETED', conclusion: 'SUCCESS' },
        { status: 'IN_PROGRESS', conclusion: '' },
      ]),
    ).toBe('pending')
    expect(
      rollupCiState([
        { status: 'IN_PROGRESS', conclusion: '' },
        { status: 'COMPLETED', conclusion: 'FAILURE' },
      ]),
    ).toBe('failing')
    expect(rollupCiState([{ state: 'ERROR' }])).toBe('failing')

    const parsed = parseGhPrListOutput(
      JSON.stringify([
        {
          number: 10,
          url: 'https://github.com/glows777/Vela/pull/10',
          title: 'Old closed',
          state: 'CLOSED',
          isDraft: false,
          headRefName: 'feat/b1',
          baseRefName: 'main',
          statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'FAILURE' }],
        },
        {
          number: 12,
          url: 'https://github.com/glows777/Vela/pull/12',
          title: 'Active draft',
          state: 'OPEN',
          isDraft: true,
          headRefName: 'feat/b1',
          baseRefName: 'main',
          statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'SUCCESS' }],
        },
        {
          number: 99,
          url: 'https://github.com/glows777/Vela/pull/99',
          title: 'Different branch',
          state: 'OPEN',
          isDraft: false,
          headRefName: 'feat/other',
          baseRefName: 'main',
          statusCheckRollup: [],
        },
      ]),
      'feat/b1',
    )
    expect(parsed).toEqual({
      number: 12,
      url: 'https://github.com/glows777/Vela/pull/12',
      title: 'Active draft',
      state: 'OPEN',
      isDraft: true,
      ci: 'passing',
      headRefName: 'feat/b1',
      baseRefName: 'main',
    })
    expect(() => parseGhPrListOutput('{not-json', 'feat/b1')).toThrow(
      /Failed to parse gh pr list/,
    )
  })

  test('enforces bounded concurrency, single-flight dedup, TTL cache, and backoff for gh_unavailable and rate_limited', async () => {
    let clock = 10_000
    let active = 0
    let maxActive = 0
    let execCount = 0

    const exec: WorktreeCommandExec = async (input) => {
      execCount++
      active++
      maxActive = Math.max(maxActive, active)
      await Bun.sleep(15)
      active--
      const headIdx = input.argv.indexOf('--head')
      const branch = headIdx >= 0 ? input.argv[headIdx + 1]! : 'unknown'
      return {
        stdout: JSON.stringify([
          {
            number: 100 + execCount,
            url: `https://github.com/glows777/Vela/pull/${100 + execCount}`,
            title: `PR for ${branch}`,
            state: 'OPEN',
            isDraft: false,
            headRefName: branch,
            baseRefName: 'main',
            statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'SUCCESS' }],
          },
        ]),
        stderr: '',
        code: 0,
        timedOut: false,
      }
    }

    const prSvc = new WorktreePrService({
      exec,
      maxConcurrency: 2,
      openTtlMs: 5_000,
      now: () => clock,
    })
    disposables.push(prSvc)

    // 1. Bounded concurrency across 5 distinct branches -> peak concurrency <= 2.
    await Promise.all(
      ['b1', 'b2', 'b3', 'b4', 'b5'].map((branch) =>
        prSvc.getPrStatus(
          { repoPath: '/repo', branch },
          { machine: null, repoRoot: '/repo', branch },
        ),
      ),
    )
    expect(maxActive).toBeLessThanOrEqual(2)
    expect(execCount).toBe(5)

    // 2. TTL cache hit -> zero additional gh calls.
    const cached = await prSvc.getPrStatus(
      { repoPath: '/repo', branch: 'b1' },
      { machine: null, repoRoot: '/repo', branch: 'b1' },
    )
    expect(cached.cached).toBe(true)
    expect(cached.pr?.ci).toBe('passing')
    expect(execCount).toBe(5)

    // 3. Single-flight deduplication after TTL expiry -> 3 concurrent calls trigger only 1 gh call.
    clock += 6_000
    const sameFlight = await Promise.all([
      prSvc.getPrStatus(
        { repoPath: '/repo', branch: 'b1' },
        { machine: null, repoRoot: '/repo', branch: 'b1' },
      ),
      prSvc.getPrStatus(
        { repoPath: '/repo', branch: 'b1' },
        { machine: null, repoRoot: '/repo', branch: 'b1' },
      ),
      prSvc.getPrStatus(
        { repoPath: '/repo', branch: 'b1' },
        { machine: null, repoRoot: '/repo', branch: 'b1' },
      ),
    ])
    expect(execCount).toBe(6)
    expect(sameFlight[0]!.pr?.number).toBe(sameFlight[2]!.pr?.number)

    // 4. Exponential backoff on rate limit prevents hammering `gh`.
    let rlCalls = 0
    const rlSvc = new WorktreePrService({
      exec: async () => {
        rlCalls++
        return {
          stdout: '',
          stderr: 'HTTP 403: API rate limit exceeded',
          code: 1,
          timedOut: false,
        }
      },
      rateLimitBaseBackoffMs: 1_000,
      rateLimitMaxBackoffMs: 8_000,
      now: () => clock,
    })
    disposables.push(rlSvc)

    const r1 = await rlSvc.getPrStatus(
      { repoPath: '/repo', branch: 'feat/rl' },
      { machine: 'mbp', repoRoot: '/repo', branch: 'feat/rl' },
    )
    expect(r1.available).toBe(false)
    expect(r1.reason).toBe('rate_limited')
    expect(r1.cached).toBe(false)
    expect(rlCalls).toBe(1)

    // Within 1s backoff window, even refresh: true does not hit gh.
    clock += 500
    const r2 = await rlSvc.getPrStatus(
      { repoPath: '/repo', branch: 'feat/rl2', refresh: true },
      { machine: 'mbp', repoRoot: '/repo', branch: 'feat/rl2' },
    )
    expect(r2.available).toBe(false)
    expect(r2.reason).toBe('rate_limited')
    expect(r2.cached).toBe(true)
    expect(rlCalls).toBe(1)

    // After 1st backoff expires, 2nd rate limit backs off for 2s (exponential).
    clock += 600
    await rlSvc.getPrStatus(
      { repoPath: '/repo', branch: 'feat/rl2' },
      { machine: 'mbp', repoRoot: '/repo', branch: 'feat/rl2' },
    )
    expect(rlCalls).toBe(2)
    clock += 1_500
    const r3 = await rlSvc.getPrStatus(
      { repoPath: '/repo', branch: 'feat/rl3' },
      { machine: 'mbp', repoRoot: '/repo', branch: 'feat/rl3' },
    )
    expect(r3.cached).toBe(true)
    expect(rlCalls).toBe(2)

    // 5. Missing `gh` binary (`ENOENT`) triggers `gh_unavailable` backoff.
    let missingCalls = 0
    const missingSvc = new WorktreePrService({
      exec: async () => {
        missingCalls++
        return {
          stdout: '',
          stderr: 'spawn gh ENOENT',
          code: null,
          timedOut: false,
          spawnErrorCode: 'ENOENT',
        }
      },
      unavailableBackoffMs: 10_000,
      now: () => clock,
    })
    disposables.push(missingSvc)
    const m1 = await missingSvc.getPrStatus(
      { repoPath: '/repo', branch: 'feat/x' },
      { machine: null, repoRoot: '/repo', branch: 'feat/x' },
    )
    expect(m1.available).toBe(false)
    expect(m1.reason).toBe('gh_unavailable')
    const m2 = await missingSvc.getPrStatus(
      { repoPath: '/repo', branch: 'feat/y' },
      { machine: null, repoRoot: '/repo', branch: 'feat/y' },
    )
    expect(m2.cached).toBe(true)
    expect(missingCalls).toBe(1)

    // 6. Thrown remote RPC spawn error (`No such file or directory`) triggers `gh_unavailable` backoff without throwing.
    let remoteThrowCalls = 0
    const remoteMissingSvc = new WorktreePrService({
      exec: async () => {
        remoteThrowCalls++
        throw new Error('exec "gh": No such file or directory')
      },
      unavailableBackoffMs: 10_000,
      now: () => clock,
    })
    disposables.push(remoteMissingSvc)
    const rm1 = await remoteMissingSvc.getPrStatus(
      { repoPath: '/srv/repo', branch: 'feat/r1' },
      { machine: 'mbp', repoRoot: '/srv/repo', branch: 'feat/r1' },
    )
    expect(rm1.available).toBe(false)
    expect(rm1.reason).toBe('gh_unavailable')
    const rm2 = await remoteMissingSvc.getPrStatus(
      { repoPath: '/srv/repo', branch: 'feat/r2' },
      { machine: 'mbp', repoRoot: '/srv/repo', branch: 'feat/r2' },
    )
    expect(rm2.cached).toBe(true)
    expect(remoteThrowCalls).toBe(1)

    // 7. dispose() rejects queued waiters without invoking exec and prevents post-disposal cache mutation.
    let releaseFirst!: () => void
    let disposedExecCalls = 0
    const disposeSvc = new WorktreePrService({
      exec: async () => {
        disposedExecCalls++
        await new Promise<void>((resolve) => {
          releaseFirst = resolve
        })
        return {
          stdout: JSON.stringify([
            {
              number: 55,
              url: 'https://github.com/glows777/Vela/pull/55',
              title: 'Late',
              state: 'OPEN',
              isDraft: false,
              headRefName: 'feat/d1',
              baseRefName: 'main',
              statusCheckRollup: [],
            },
          ]),
          stderr: '',
          code: 0,
          timedOut: false,
        }
      },
      maxConcurrency: 1,
      now: () => clock,
    })
    const p1 = disposeSvc
      .getPrStatus(
        { repoPath: '/repo', branch: 'feat/d1' },
        { machine: null, repoRoot: '/repo', branch: 'feat/d1' },
      )
      .then(
        () => 'resolved',
        (error: unknown) =>
          error instanceof Error ? error.message : String(error),
      )
    const p2 = disposeSvc
      .getPrStatus(
        { repoPath: '/repo', branch: 'feat/d2' },
        { machine: null, repoRoot: '/repo', branch: 'feat/d2' },
      )
      .then(
        () => 'resolved',
        (error: unknown) =>
          error instanceof Error ? error.message : String(error),
      )
    const p3 = disposeSvc
      .getPrStatus(
        { repoPath: '/repo', branch: 'feat/d3' },
        { machine: null, repoRoot: '/repo', branch: 'feat/d3' },
      )
      .then(
        () => 'resolved',
        (error: unknown) =>
          error instanceof Error ? error.message : String(error),
      )
    disposeSvc.dispose()
    expect(await Promise.all([p2, p3])).toEqual([
      'WorktreePrService is disposed',
      'WorktreePrService is disposed',
    ])
    releaseFirst()
    expect(await p1).toBe('WorktreePrService is disposed')
    expect(disposedExecCalls).toBe(1)

    // 8. Real `gh` non-GitHub remote stderr mentioning `gh auth login` classifies as `not_github`
    //    (repo-scoped) and NEVER poisons subsequent GitHub repos on the same machine as `unauthenticated`.
    const mixedSvc = new WorktreePrService({
      exec: async (input) => {
        if (input.cwd === '/scratch/local-only') {
          return {
            stdout: '',
            stderr:
              'none of the git remotes configured for this repository point to a known GitHub host. To tell gh about a new GitHub host, please use `gh auth login`',
            code: 1,
            timedOut: false,
          }
        }
        return {
          stdout: JSON.stringify([
            {
              number: 1241,
              url: 'https://github.com/glows777/Vela/pull/1241',
              title: 'Slice B1',
              state: 'OPEN',
              isDraft: true,
              headRefName: 'projects-v2/b1',
              baseRefName: 'main',
              statusCheckRollup: [
                { status: 'COMPLETED', conclusion: 'SUCCESS' },
              ],
            },
          ]),
          stderr: '',
          code: 0,
          timedOut: false,
        }
      },
      now: () => clock,
    })
    disposables.push(mixedSvc)
    const nonGh = await mixedSvc.getPrStatus(
      { repoPath: '/scratch/local-only', branch: 'main' },
      { machine: null, repoRoot: '/scratch/local-only', branch: 'main' },
    )
    expect(nonGh.available).toBe(false)
    expect(nonGh.reason).toBe('not_github')

    const realGh = await mixedSvc.getPrStatus(
      { repoPath: '/repos/Vela', branch: 'projects-v2/b1' },
      { machine: null, repoRoot: '/repos/Vela', branch: 'projects-v2/b1' },
    )
    expect(realGh.available).toBe(true)
    expect(realGh.pr?.number).toBe(1241)
    expect(realGh.pr?.ci).toBe('passing')

    // 9. Queued callers recheck backoff inside withSlot so a rate limit on call #1 prevents queued #2/#3 from calling gh.
    let queuedRlExecs = 0
    const queuedRlSvc = new WorktreePrService({
      exec: async () => {
        queuedRlExecs++
        await Bun.sleep(10)
        return {
          stdout: '',
          stderr: 'HTTP 429: secondary rate limit exceeded',
          code: 1,
          timedOut: false,
        }
      },
      maxConcurrency: 1,
      rateLimitBaseBackoffMs: 5_000,
      now: () => clock,
    })
    disposables.push(queuedRlSvc)
    const [q1, q2, q3] = await Promise.all([
      queuedRlSvc.getPrStatus(
        { repoPath: '/repos/Vela', branch: 'feat/q1' },
        { machine: null, repoRoot: '/repos/Vela', branch: 'feat/q1' },
      ),
      queuedRlSvc.getPrStatus(
        { repoPath: '/repos/Vela', branch: 'feat/q2' },
        { machine: null, repoRoot: '/repos/Vela', branch: 'feat/q2' },
      ),
      queuedRlSvc.getPrStatus(
        { repoPath: '/repos/Vela', branch: 'feat/q3' },
        { machine: null, repoRoot: '/repos/Vela', branch: 'feat/q3' },
      ),
    ])
    expect(queuedRlExecs).toBe(1)
    expect(q1.reason).toBe('rate_limited')
    expect(q1.cached).toBe(false)
    expect(q2.reason).toBe('rate_limited')
    expect(q2.cached).toBe(true)
    expect(q3.reason).toBe('rate_limited')
    expect(q3.cached).toBe(true)
  })
})

describe('launch.ts remote worktree, worktreeBaseRef, and vela.project/background Herdr.app bypass', () => {
  test('bypasses Herdr.app whenever vela.project label is present or background is true while keeping herdr-core run args', async () => {
    const docs: Record<string, HerdrAppDoc> = {
      '': {
        machine: null,
        version: 1,
        spaces: [{ id: 'sp-1', name: 'vela', folder: '/work/vela', tabs: [] }],
      },
    }

    // 1. `vela.project` label bypasses Herdr.app and preserves project labels on client.run.
    const cProject = makeFakeLaunchClient({ docs })
    let herdrAppCalled = false
    await launchHerdrTerminal(
      cProject.client,
      {
        argv: ['claude', '--', 'Coordinate tasks'],
        cwd: '/work/vela',
        keep: true,
        labels: {
          'vela.project': 'proj-alpha',
          'vela.role': 'worker',
        },
      },
      {
        home: TEST_HOME,
        env: TEST_ENV,
        binaryPath: '/opt/herdr-app',
        runHerdrAppCommand: async () => {
          herdrAppCalled = true
          return { stdout: JSON.stringify({ terminal: 't99' }), stderr: '' }
        },
      },
    )
    expect(herdrAppCalled).toBe(false)
    expect(cProject.runCalls).toHaveLength(1)
    expect(cProject.runCalls[0]!.labels?.['vela.project']).toBe('proj-alpha')
    expect(cProject.runCalls[0]!.labels?.['vela.role']).toBe('worker')
    expect(cProject.runCalls[0]!.labels?.['herdr.space']).toBeUndefined()
    expect(cProject.runCalls[0]!.keep).toBe(true)

    // 2. `background: true` bypasses Herdr.app, omits `herdr.space` auto-tag, and strips `background` before client.run.
    const cBg = makeFakeLaunchClient({ docs })
    await launchHerdrTerminal(
      cBg.client,
      {
        argv: ['codex', '--', 'Run silently'],
        cwd: '/work/vela',
        background: true,
        keep: true,
      },
      {
        home: TEST_HOME,
        env: TEST_ENV,
        binaryPath: '/opt/herdr-app',
        runHerdrAppCommand: async () => {
          herdrAppCalled = true
          return { stdout: JSON.stringify({ terminal: 't98' }), stderr: '' }
        },
      },
    )
    expect(herdrAppCalled).toBe(false)
    expect(cBg.runCalls).toHaveLength(1)
    expect('background' in cBg.runCalls[0]!).toBe(false)
    expect(cBg.runCalls[0]!.labels?.['herdr.space']).toBeUndefined()
  })

  test('supports remote worktree launch with worktreeBaseRef and .vela/worktree-setup.sh over machineExec', async () => {
    const root = makeTempDir('vela-launch-remote-wt-')
    const repoDir = join(root, 'remote-repo')
    const remoteHome = join(root, 'remote-home')
    mkdirSync(repoDir, { recursive: true })
    mkdirSync(remoteHome, { recursive: true })

    execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, env: GIT_ENV })
    mkdirSync(join(repoDir, '.vela'), { recursive: true })
    writeFileSync(
      join(repoDir, '.vela', 'worktree-setup.sh'),
      '#!/bin/sh\necho "bootstrapped:$VELA_WORKTREE_BASE_REF" > .boot\n',
    )
    writeFileSync(join(repoDir, 'base.txt'), 'main\n')
    execFileSync('git', ['add', '.'], { cwd: repoDir, env: GIT_ENV })
    execFileSync('git', ['commit', '-m', 'init'], {
      cwd: repoDir,
      env: GIT_ENV,
    })
    execFileSync('git', ['checkout', '-b', 'release/2.0'], {
      cwd: repoDir,
      env: GIT_ENV,
    })
    writeFileSync(join(repoDir, 'rel.txt'), '2.0\n')
    execFileSync('git', ['add', 'rel.txt'], { cwd: repoDir, env: GIT_ENV })
    execFileSync('git', ['commit', '-m', 'release 2.0'], {
      cwd: repoDir,
      env: GIT_ENV,
    })
    execFileSync('git', ['checkout', 'main'], { cwd: repoDir, env: GIT_ENV })

    const machineExec = async (
      opts: HerdrExecOptions,
    ): Promise<HerdrExecResult> => {
      const argv = opts.argv ?? []
      const res = spawnSync(argv[0]!, argv.slice(1), {
        cwd: opts.cwd || remoteHome,
        env: { ...GIT_ENV, HOME: remoteHome, ...(opts.env ?? {}) },
        encoding: 'utf8',
      })
      const stdout = res.stdout ?? ''
      const stderr = res.stderr ?? ''
      return {
        stdout,
        stderr,
        stdoutBytes: Buffer.from(stdout, 'utf8'),
        stderrBytes: Buffer.from(stderr, 'utf8'),
        stdoutBase64: Buffer.from(stdout, 'utf8').toString('base64'),
        stderrBase64: Buffer.from(stderr, 'utf8').toString('base64'),
        code: res.status,
        signal: null,
        truncated: false,
        timed_out: false,
        ms: 5,
      }
    }

    const { client, runCalls } = makeFakeLaunchClient({ machineExec })
    const launched = await launchHerdrTerminal(
      client,
      {
        argv: ['claude', '--', 'Implement feature'],
        on: 'mbp',
        cwd: repoDir,
        worktree: true,
        worktreeBaseRef: 'release/2.0',
        background: true,
        keep: true,
      },
      { home: TEST_HOME, env: TEST_ENV },
    )

    expect(launched.address).toBe('mbp/t-wt')
    expect(runCalls).toHaveLength(1)
    const call = runCalls[0]!
    expect(call.on).toBe('mbp')
    expect(
      call.cwd?.startsWith(join(remoteHome, '.vela', 'herdr-worktrees')),
    ).toBe(true)
    expect(call.labels?.['git.branch']).toMatch(/^herdr\/claude-/)
    expect('worktree' in call).toBe(false)
    expect('worktreeBaseRef' in call).toBe(false)
    expect('background' in call).toBe(false)
    expect(existsSync(join(call.cwd!, 'rel.txt'))).toBe(true)
    expect(readFileSync(join(call.cwd!, '.boot'), 'utf8').trim()).toBe(
      'bootstrapped:release/2.0',
    )
  })
})

describe('Herdr Worktree IPC contract and dispatch', () => {
  test('dispatches listWorktreeBranches, inspectWorktree, removeWorktree, getWorktreePrStatus and enforces Zod input bounds', async () => {
    const root = makeTempDir('vela-wt-ipc-')
    const repoDir = join(root, 'repo')
    const homeDir = join(root, 'home')
    mkdirSync(repoDir, { recursive: true })
    mkdirSync(homeDir, { recursive: true })
    execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, env: GIT_ENV })
    writeFileSync(join(repoDir, 'a.txt'), 'a\n')
    execFileSync('git', ['add', 'a.txt'], { cwd: repoDir, env: GIT_ENV })
    execFileSync('git', ['commit', '-m', 'init'], {
      cwd: repoDir,
      env: GIT_ENV,
    })

    const worktreeService = new GitWorktreeService({
      home: homeDir,
      landedCachePath: join(homeDir, '.vela', 'landed.json'),
    })
    disposables.push(worktreeService)

    const created = await worktreeService.createWorktree({
      machine: null,
      repoPath: repoDir,
      branchName: 'feat/ipc-test',
      idSuffix: 'ipc1',
    })

    const fakeClient = {
      getSnapshot: () => ({
        connection: 'connected',
        socketPath: DEFAULT_TEST_SOCKET,
        version: '0.1.23',
        coreName: 'local',
        features: [],
        terminals: [],
        machines: [],
        docs: {},
        templates: [],
        herdrAppAvailable: false,
        sessionTitles: {},
      }),
      run: async (input: HerdrRunInput) =>
        makeTerminal('t-launched', {
          cwd: input.cwd ?? '',
          labels: input.labels ?? {},
        }),
    }
    const sender: HerdrIpcSender = {
      id: 1,
      isDestroyed: () => false,
      sendEvent: () => {},
    }
    const registry = new HerdrAttachRegistry()
    const seenTracker = new SeenTracker<HerdrTerminal>(async () =>
      makeTerminal('t1'),
    )
    const dispatch = (request: unknown) =>
      dispatchHerdrRequest(
        fakeClient as never,
        seenTracker,
        registry,
        sender,
        request,
        undefined,
        {
          worktreeService,
          launchOptions: { home: homeDir, env: TEST_ENV, worktreeService },
        },
      )

    const branches = (await dispatch({
      method: 'listWorktreeBranches',
      input: { repoPath: repoDir },
    })) as { defaultBranch: string | null; worktrees: unknown[] }
    expect(branches.defaultBranch).toBe('main')
    expect(branches.worktrees).toHaveLength(2)

    const inspected = (await dispatch({
      method: 'inspectWorktree',
      input: { worktreePath: created.worktreePath },
    })) as { isWorktree: boolean; landed: boolean; safeToRemove: boolean }
    expect(inspected.isWorktree).toBe(true)
    expect(inspected.landed).toBe(true)
    expect(inspected.safeToRemove).toBe(true)

    const prStatus = (await dispatch({
      method: 'getWorktreePrStatus',
      input: { repoPath: repoDir, branch: 'feat/ipc-test' },
    })) as { available: boolean; branch: string | null }
    expect(prStatus.branch).toBe('feat/ipc-test')
    // Local repo has no GitHub remote -> clean structured unavailable result (never crashes).
    expect(prStatus.available).toBe(false)

    const removed = (await dispatch({
      method: 'removeWorktree',
      input: {
        worktreePath: created.worktreePath,
        deleteBranch: true,
      },
    })) as { removed: boolean; branchDeleted: boolean }
    expect(removed.removed).toBe(true)
    expect(removed.branchDeleted).toBe(true)

    // Zod validation rejects malicious inputs loudly.
    await expect(
      dispatch({
        method: 'inspectWorktree',
        input: { machine: '--evil', worktreePath: repoDir },
      }),
    ).rejects.toThrow(TypeError)
    await expect(
      dispatch({
        method: 'getWorktreePrStatus',
        input: { repoPath: repoDir, branch: '--inject' },
      }),
    ).rejects.toThrow(TypeError)
    await expect(
      dispatch({
        method: 'launchAgent',
        intent: {
          agent: 'claude',
          folder: repoDir,
          worktree: true,
          worktreeBaseRef: 'bad..ref',
        },
      }),
    ).rejects.toThrow(TypeError)
  })
})
