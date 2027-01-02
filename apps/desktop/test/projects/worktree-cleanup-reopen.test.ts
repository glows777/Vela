import { afterEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import type { HerdrLaunchClient } from '../../src/main/herdr/launch.ts'
import { GitWorktreeService } from '../../src/main/herdr/worktree-service.ts'
import { ProjectRuntime } from '../../src/main/projects/runtime.ts'
import {
  DEFAULT_LANDED_WORKTREE_GC_GRACE_MS,
  DEFAULT_WORKTREE_GC_GRACE_MS,
} from '../../src/main/projects/worktree-gc.ts'
import type {
  HerdrRunInput,
  HerdrSnapshot,
  HerdrTerminal,
} from '../../src/shared/herdr.ts'
import {
  cleanupTrackedTempDirs,
  makeTrackedTempDir,
} from '../support/fixtures.ts'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  return makeTrackedTempDir(tempDirs, prefix, { realpath: true })
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
}

function initRepoWithOrigin(root: string): {
  originDir: string
  repoDir: string
} {
  const originDir = path.join(root, 'origin.git')
  const repoDir = path.join(root, 'demo-repo')
  mkdirSync(originDir, { recursive: true })
  mkdirSync(repoDir, { recursive: true })
  git(originDir, 'init', '--bare', '-q', '-b', 'main')
  git(repoDir, 'init', '-q', '-b', 'main')
  git(repoDir, 'config', 'user.email', 'test@vela.local')
  git(repoDir, 'config', 'user.name', 'Vela Test')
  writeFileSync(path.join(repoDir, 'README.md'), 'init\n', 'utf8')
  git(repoDir, 'add', '.')
  git(repoDir, 'commit', '-q', '-m', 'Initial commit')
  git(repoDir, 'remote', 'add', 'origin', originDir)
  git(repoDir, 'push', '-q', '-u', 'origin', 'main')
  git(repoDir, 'remote', 'set-head', 'origin', 'main')
  return { originDir, repoDir }
}

function makeFakeHerdrHost(
  worktreeService: GitWorktreeService,
  options?: { sessionId?: string },
) {
  let seq = 0
  const runs: HerdrRunInput[] = []
  const sent: Array<{ address: string; text: string }> = []
  const killed: string[] = []
  const removed: string[] = []
  const terminals: HerdrTerminal[] = []
  const listeners = new Set<(snap: HerdrSnapshot) => void>()
  const sessionId = options?.sessionId ?? '11111111-1111-1111-1111-111111111111'

  const getSnapshot = (): HerdrSnapshot => ({
    connection: 'connected',
    socketPath: '/tmp/isolated-test-s2.sock',
    machines: [],
    terminals: [...terminals],
    templates: [],
    docs: {},
    sessionTitles: {},
    herdrAppAvailable: false,
  })

  const client: HerdrLaunchClient & {
    getSnapshot(): HerdrSnapshot
    get(address: string): Promise<HerdrTerminal>
    label(
      address: string,
      labels: Record<string, string>,
    ): Promise<HerdrTerminal>
    send(address: string, text: string): Promise<void>
    kill(address: string): Promise<HerdrTerminal>
    rm(address: string): Promise<void>
  } = {
    getSnapshot,
    async run(input) {
      runs.push(input)
      const addr = input.on ? `${input.on}/t${++seq}` : `t${++seq}`
      const engine = input.argv?.[0] === 'agy' ? 'agy' : 'claude'
      const term: HerdrTerminal = {
        address: addr,
        machine: input.on ?? null,
        id: addr,
        title: input.title ?? addr,
        state: 'live',
        cwd: input.cwd ?? '',
        argv: input.argv ?? [],
        labels: {
          'vela.session': `${engine}:id:${sessionId}`,
          ...(input.labels ?? {}),
        },
        created_ms: Date.now(),
        exit_code: null,
        signal: null,
        parent: null,
        engine,
        turn: 1,
        status: { state: 'idle' },
        status_ms: Date.now(),
        foreground: null,
        records: {},
      }
      terminals.push(term)
      return term
    },
    async get(address) {
      const found = terminals.find((t) => t.address === address)
      if (!found) throw new Error(`terminal not found: ${address}`)
      return found
    },
    async label(address, labels) {
      const idx = terminals.findIndex((t) => t.address === address)
      if (idx < 0) throw new Error(`terminal not found: ${address}`)
      terminals[idx] = {
        ...terminals[idx]!,
        labels: { ...terminals[idx]!.labels, ...labels },
      }
      return terminals[idx]!
    },
    async send(address, text) {
      sent.push({ address, text })
    },
    async kill(address) {
      killed.push(address)
      const idx = terminals.findIndex((t) => t.address === address)
      if (idx < 0) throw new Error(`terminal not found: ${address}`)
      terminals[idx] = { ...terminals[idx]!, state: 'finished', exit_code: 0 }
      return terminals[idx]!
    },
    async rm(address) {
      removed.push(address)
      const idx = terminals.findIndex((t) => t.address === address)
      if (idx >= 0) terminals.splice(idx, 1)
    },
  }

  return {
    host: {
      client,
      worktreeService,
      subscribeSnapshot(fn: (snap: HerdrSnapshot) => void) {
        listeners.add(fn)
        return () => listeners.delete(fn)
      },
    },
    runs,
    sent,
    killed,
    removed,
    terminals,
  }
}

afterEach(() => {
  cleanupTrackedTempDirs(tempDirs)
})

describe('GitWorktreeService.recreateWorktreeAtPath (same-path reopen)', () => {
  test('re-attaches existing branch, falls back to fresh branch + -r2 collision suffix, runs setup, and enforces containment/symlink safety', async () => {
    const root = makeTempDir('vela-recreate-')
    const home = path.join(root, 'home')
    mkdirSync(home, { recursive: true })
    const { repoDir } = initRepoWithOrigin(root)

    // Add a deterministic .vela/worktree-setup.sh (gitignore its marker file so worktree stays clean).
    mkdirSync(path.join(repoDir, '.vela'), { recursive: true })
    writeFileSync(path.join(repoDir, '.gitignore'), '.setup-ran\n', 'utf8')
    writeFileSync(
      path.join(repoDir, '.vela', 'worktree-setup.sh'),
      '#!/bin/sh\necho "setup:$VELA_WORKTREE_BRANCH" > .setup-ran\n',
      { mode: 0o755 },
    )
    git(repoDir, 'add', '.gitignore', '.vela/worktree-setup.sh')
    git(repoDir, 'commit', '-q', '-m', 'Add setup script')
    git(repoDir, 'push', '-q', 'origin', 'main')

    const svc = new GitWorktreeService({
      home,
      env: { PATH: process.env.PATH, HOME: home },
    })

    // 1. Create a managed worktree, remove directory while keeping local branch -> recreate re-attaches branch.
    const created = await svc.createWorktree({
      repoPath: repoDir,
      branchName: 'feat/same-path',
      runSetupScript: true,
    })
    const origPath = created.worktreePath
    expect(readFileSync(path.join(origPath, '.setup-ran'), 'utf8')).toContain(
      'setup:feat/same-path',
    )

    await svc.removeWorktree({ worktreePath: origPath, deleteBranch: false })
    expect(existsSync(origPath)).toBe(false)

    const reattached = await svc.recreateWorktreeAtPath({
      repoPath: repoDir,
      worktreePath: origPath,
      branchName: 'feat/same-path',
      baseRef: 'main',
      runSetupScript: true,
    })
    expect(reattached.recreated).toBe(true)
    expect(reattached.reusedBranch).toBe(true)
    expect(reattached.worktreePath).toBe(origPath)
    expect(reattached.branchName).toBe('feat/same-path')
    expect(existsSync(origPath)).toBe(true)
    expect(readFileSync(path.join(origPath, '.setup-ran'), 'utf8')).toContain(
      'setup:feat/same-path',
    )

    // 2. Idempotent when already materialized on disk.
    const idem = await svc.recreateWorktreeAtPath({
      repoPath: repoDir,
      worktreePath: origPath,
      branchName: 'feat/same-path',
      runSetupScript: true,
    })
    expect(idem.recreated).toBe(false)
    expect(idem.worktreePath).toBe(origPath)

    // 3. Remove worktree AND delete branch -> recreate creates fresh branch off origin/main at exact same path.
    await svc.removeWorktree({ worktreePath: origPath, deleteBranch: true })
    expect(existsSync(origPath)).toBe(false)

    const recreatedFresh = await svc.recreateWorktreeAtPath({
      repoPath: repoDir,
      worktreePath: origPath,
      branchName: 'feat/same-path',
      baseRef: 'main',
      runSetupScript: true,
    })
    expect(recreatedFresh.recreated).toBe(true)
    expect(recreatedFresh.reusedBranch).toBe(false)
    expect(recreatedFresh.worktreePath).toBe(origPath)
    expect(recreatedFresh.branchName).toBe('feat/same-path')

    // 4. Branch checked out elsewhere -> auto-suffix `-r2` at exact same path.
    const otherWt = await svc.createWorktree({
      repoPath: repoDir,
      branchName: 'feat/checked-out-elsewhere',
      runSetupScript: false,
    })
    await svc.removeWorktree({ worktreePath: origPath, deleteBranch: true })
    const suffixed = await svc.recreateWorktreeAtPath({
      repoPath: repoDir,
      worktreePath: origPath,
      branchName: otherWt.branchName,
      baseRef: 'main',
      runSetupScript: false,
    })
    expect(suffixed.recreated).toBe(true)
    expect(suffixed.reusedBranch).toBe(false)
    expect(suffixed.worktreePath).toBe(origPath)
    expect(suffixed.branchName).toBe('feat/checked-out-elsewhere-r2')

    // 5. Security guards: outside managed root, dangling symlink, and non-worktree dir all reject loudly.
    await expect(
      svc.recreateWorktreeAtPath({
        repoPath: repoDir,
        worktreePath: path.join(root, 'outside-dir'),
        branchName: 'feat/escape',
      }),
    ).rejects.toThrow(/outside managed root/i)

    const dangling = path.join(home, '.vela', 'herdr-worktrees', 'dangling-wt')
    symlinkSync(path.join(root, 'nonexistent-escape'), dangling)
    await expect(
      svc.recreateWorktreeAtPath({
        repoPath: repoDir,
        worktreePath: dangling,
        branchName: 'feat/dangling',
      }),
    ).rejects.toThrow(/outside managed root/i)

    const nonWtDir = path.join(home, '.vela', 'herdr-worktrees', 'user-files')
    mkdirSync(nonWtDir, { recursive: true })
    writeFileSync(path.join(nonWtDir, 'precious.txt'), 'keep me', 'utf8')
    await expect(
      svc.recreateWorktreeAtPath({
        repoPath: repoDir,
        worktreePath: nonWtDir,
        branchName: 'feat/overwrite',
      }),
    ).rejects.toThrow(/non-worktree directory/i)
    expect(readFileSync(path.join(nonWtDir, 'precious.txt'), 'utf8')).toBe(
      'keep me',
    )

    // 6. Live symlink pointing at a sibling managed worktree is rejected (never clobbers or trusts symlinked path).
    const symlinkToSibling = path.join(
      home,
      '.vela',
      'herdr-worktrees',
      'alias-to-sibling',
    )
    symlinkSync(otherWt.worktreePath, symlinkToSibling)
    await expect(
      svc.recreateWorktreeAtPath({
        repoPath: repoDir,
        worktreePath: symlinkToSibling,
        branchName: 'feat/symlink-alias',
      }),
    ).rejects.toThrow(/outside managed root/i)

    // 7. Explicit non-main `baseRef` (e.g. `release/v2`) takes precedence over `origin/main` when recreating a deleted branch.
    git(repoDir, 'checkout', '-q', '-b', 'release/v2')
    writeFileSync(path.join(repoDir, 'RELEASE_V2.txt'), 'v2\n', 'utf8')
    git(repoDir, 'add', 'RELEASE_V2.txt')
    git(repoDir, 'commit', '-q', '-m', 'Release v2 base')
    git(repoDir, 'push', '-q', '-u', 'origin', 'release/v2')
    git(repoDir, 'checkout', '-q', 'main')

    const relWt = await svc.createWorktree({
      repoPath: repoDir,
      branchName: 'feat/on-release-v2',
      baseRef: 'release/v2',
      runSetupScript: false,
    })
    await svc.removeWorktree({
      worktreePath: relWt.worktreePath,
      deleteBranch: true,
      force: true,
    })
    const recreatedOnRelease = await svc.recreateWorktreeAtPath({
      repoPath: repoDir,
      worktreePath: relWt.worktreePath,
      branchName: 'feat/on-release-v2',
      baseRef: 'release/v2',
      runSetupScript: false,
    })
    expect(recreatedOnRelease.recreated).toBe(true)
    expect(recreatedOnRelease.reusedBranch).toBe(false)
    expect(existsSync(path.join(relWt.worktreePath, 'RELEASE_V2.txt'))).toBe(
      true,
    )

    svc.dispose()
  }, 20_000)
})

function createWorktreeGcRuntime(
  home: string,
  agentDir: string,
  now: () => number,
  worktreeGcOptions: {
    graceMs?: number
    landedGraceMs?: number
    sweepIntervalMs?: number
  } = {
    graceMs: DEFAULT_WORKTREE_GC_GRACE_MS,
    sweepIntervalMs: 0,
  },
) {
  const worktreeService = new GitWorktreeService({
    home,
    env: { PATH: process.env.PATH, HOME: home },
  })
  const fake = makeFakeHerdrHost(worktreeService)
  const runtime = new ProjectRuntime({
    herdr: fake.host,
    paths: { agentDir },
    launchOptions: { home, env: { PATH: process.env.PATH, HOME: home } },
    now,
    worktreeGcOptions,
    sleepPolicyOptions: { sweepIntervalMs: 0 },
  })
  return { worktreeService, fake, runtime }
}

describe('Projects v2 lazy 7-day GC, manual cleanup, same-path reopen/steer, and safe deleteProject', () => {
  test('Resolve keeps worktree, 7-day GC cleans ONLY done+clean+landed, Reopen & steer recreate exact path with auto-trust, and deleteProject spares dirty/unmerged', async () => {
    const root = makeTempDir('vela-proj-gc-')
    const home = path.join(root, 'home')
    const agentDir = path.join(home, '.vela')
    mkdirSync(agentDir, { recursive: true })
    const { repoDir } = initRepoWithOrigin(root)

    // Pre-trust repoDir in isolated agy settings.json so recreated worktree gets auto-trust --settings.
    const agyFile = path.join(
      home,
      '.gemini',
      'antigravity-cli',
      'settings.json',
    )
    mkdirSync(path.dirname(agyFile), { recursive: true })
    writeFileSync(
      agyFile,
      JSON.stringify({ trustedWorkspaces: [repoDir] }),
      'utf8',
    )

    let nowMs = 1_800_000_000_000
    const { worktreeService, fake, runtime } = createWorktreeGcRuntime(
      home,
      agentDir,
      () => nowMs,
    )
    const events: string[] = []
    runtime.subscribe((ev) => events.push(ev.type))
    await runtime.start()

    const project = await runtime.createProject({
      name: 'GC & Reopen Demo',
      repos: [
        { id: 'repo-1', path: repoDir, machine: null, defaultBranch: 'main' },
      ],
      engineDefaults: {
        coordinator: { engine: 'agy' },
        defaultThread: { engine: 'agy' },
      },
      autoSleepIdleThreads: true,
    })

    // Launch 3 worker threads:
    // A: landed + clean (will be GC'd after 7d, then reopened at exact same path!)
    // B: dirty (must NEVER be auto-GC'd or deleted on deleteProject)
    // C: unmerged commit (must NEVER be auto-GC'd or deleted on deleteProject)
    const workerA = await runtime.launchWorkerThread(project.slug, {
      title: 'Landed task A',
      branchName: 'feat/task-a',
      runSetupScript: false,
    })
    const workerB = await runtime.launchWorkerThread(project.slug, {
      title: 'Dirty task B',
      branchName: 'feat/task-b',
      runSetupScript: false,
    })
    const workerC = await runtime.launchWorkerThread(project.slug, {
      title: 'Unmerged task C',
      branchName: 'feat/task-c',
      runSetupScript: false,
    })

    // Make B dirty and C unmerged (A stays clean & landed at main).
    writeFileSync(
      path.join(workerB.worktree.worktreePath, 'uncommitted.txt'),
      'wip\n',
      'utf8',
    )
    writeFileSync(
      path.join(workerC.worktree.worktreePath, 'unmerged.txt'),
      'feature commit\n',
      'utf8',
    )
    git(workerC.worktree.worktreePath, 'add', 'unmerged.txt')
    git(workerC.worktree.worktreePath, 'commit', '-q', '-m', 'Unmerged work')

    // 1. Resolve A, B, C -> terminals sleep/reclaim to 0-PTY, ALL worktrees stay intact!
    await runtime.resolveThread(project.slug, workerA.thread.id)
    await runtime.resolveThread(project.slug, workerB.thread.id)
    await runtime.resolveThread(project.slug, workerC.thread.id)
    expect(existsSync(workerA.worktree.worktreePath)).toBe(true)
    expect(existsSync(workerB.worktree.worktreePath)).toBe(true)
    expect(existsSync(workerC.worktree.worktreePath)).toBe(true)

    // 2. Sweep BEFORE 7-day grace period -> cleans 0 worktrees.
    nowMs += 3 * 24 * 60 * 60_000
    const earlySweep = await runtime.sweepCleanableWorktrees()
    expect(earlySweep.cleaned).toHaveLength(0)
    expect(existsSync(workerA.worktree.worktreePath)).toBe(true)

    // 3. Sweep AFTER 7-day grace period -> cleans ONLY A; skips dirty B and unmerged C!
    nowMs += 5 * 24 * 60 * 60_000
    const gcSweep = await runtime.sweepCleanableWorktrees()
    expect(gcSweep.cleaned).toHaveLength(1)
    expect(gcSweep.cleaned[0]!.threadId).toBe(workerA.thread.id)
    expect(existsSync(workerA.worktree.worktreePath)).toBe(false)
    expect(existsSync(workerB.worktree.worktreePath)).toBe(true)
    expect(existsSync(workerC.worktree.worktreePath)).toBe(true)
    expect(events).toContain('thread_worktree_cleaned')

    const threadsAfterGc = await runtime.listThreads(project.slug)
    const threadAAfterGc = threadsAfterGc.find(
      (t) => t.id === workerA.thread.id,
    )!
    expect(threadAAfterGc.status).toBe('done')
    expect(threadAAfterGc.worktreePath).toBe(workerA.worktree.worktreePath)
    expect(threadAAfterGc.worktreeCleanedAt).toBeDefined()

    // 4. Manual cleanup refuses dirty B without force.
    const refusedDirty = await runtime.cleanupThreadWorktree(
      project.slug,
      workerB.thread.id,
      { force: false },
    )
    expect(refusedDirty.cleaned).toBe(false)
    if (!refusedDirty.cleaned) expect(refusedDirty.reason).toBe('dirty')

    // 5. Reopen A -> transparently recreates at EXACT SAME worktreePath, clears worktreeCleanedAt,
    //    applies agy --settings auto-trust, and flips status back to working!
    const reopenedA = await runtime.reopenThread(
      project.slug,
      workerA.thread.id,
    )
    expect(reopenedA.status).toBe('working')
    expect(reopenedA.worktreePath).toBe(workerA.worktree.worktreePath)
    expect(reopenedA.worktreeCleanedAt).toBeUndefined()
    expect(existsSync(workerA.worktree.worktreePath)).toBe(true)
    expect(events).toContain('thread_reopened')
    const reopenRun = fake.runs[fake.runs.length - 1]!
    expect(reopenRun.cwd).toBe(workerA.worktree.worktreePath)
    expect(reopenRun.argv).toContain('--settings')
    expect(reopenRun.argv).toContain(
      JSON.stringify({ trustedWorkspaces: [workerA.worktree.worktreePath] }),
    )

    // 6. Resolve A again, manually clean worktree, then steerThread -> auto-reopens & delivers message!
    await runtime.resolveThread(project.slug, workerA.thread.id)
    const manualClean = await runtime.cleanupThreadWorktree(
      project.slug,
      workerA.thread.id,
    )
    expect(manualClean.cleaned).toBe(true)
    expect(existsSync(workerA.worktree.worktreePath)).toBe(false)

    const steered = await runtime.steerThread(project.slug, workerA.thread.id, {
      text: 'Follow-up after cleanup',
    })
    expect(steered.sent).toBe(true)
    expect(steered.wokeThread).toBe(true)
    expect(existsSync(workerA.worktree.worktreePath)).toBe(true)
    expect(fake.sent[fake.sent.length - 1]?.text).toBe(
      'Follow-up after cleanup',
    )

    // 7. deleteProjectDetailed({ cleanupWorktrees: true }) deletes clean landed A,
    //    and strictly preserves dirty B and unmerged C on disk!
    const delSummary = await runtime.deleteProjectDetailed(project.slug, {
      cleanupWorktrees: true,
    })
    expect(delSummary.deleted).toBe(true)
    expect(delSummary.removedWorktrees).toEqual([workerA.worktree.worktreePath])
    expect(delSummary.preservedWorktrees?.map((p) => p.reason).sort()).toEqual([
      'dirty',
      'unmerged',
    ])
    expect(existsSync(workerA.worktree.worktreePath)).toBe(false)
    expect(existsSync(workerB.worktree.worktreePath)).toBe(true)
    expect(existsSync(workerC.worktree.worktreePath)).toBe(true)

    // 8. Scoped MCP tool ACL checks: Main can resolve_thread; Worker cannot; neither can call non-MCP reopen/cleanupWorktree.
    const { authorizeProjectMcpToolCall } = await import(
      '../../src/main/projects/rpc-auth-acl.ts'
    )
    const mainToken = runtime.rpcAuth.mintToken({
      projectId: project.id,
      projectSlug: project.slug,
      threadId: 'main_1',
      role: 'main',
    })
    const workerToken = runtime.rpcAuth.mintToken({
      projectId: project.id,
      projectSlug: project.slug,
      threadId: workerA.thread.id,
      role: 'thread',
    })
    await expect(
      authorizeProjectMcpToolCall(mainToken.claims, 'resolve_thread', {
        thread_id: workerA.thread.id,
      }),
    ).resolves.toBeUndefined()
    await expect(
      authorizeProjectMcpToolCall(workerToken.claims, 'resolve_thread', {
        thread_id: workerA.thread.id,
      }),
    ).rejects.toThrow(/not authorized/i)
    await expect(
      authorizeProjectMcpToolCall(mainToken.claims, 'reopen', {
        thread_id: workerA.thread.id,
      }),
    ).rejects.toThrow(/unknown or unauthorized/i)
    await expect(
      authorizeProjectMcpToolCall(mainToken.claims, 'cleanupWorktree', {
        thread_id: workerA.thread.id,
      }),
    ).rejects.toThrow(/unknown or unauthorized/i)

    await runtime.dispose()
    worktreeService.dispose()
  }, 25_000)

  test('HerdrSleepService parity: 7-day GC cleans sleeping finished threads, forgets stale sleep records, and Reopen bypasses stale sleep_service without leaking tokens on recreate failure', async () => {
    const root = makeTempDir('vela-proj-sleep-parity-')
    const home = path.join(root, 'home')
    const agentDir = path.join(home, '.vela')
    mkdirSync(agentDir, { recursive: true })
    const { repoDir } = initRepoWithOrigin(root)

    let nowMs = 1_800_100_000_000
    const worktreeService = new GitWorktreeService({
      home,
      env: { PATH: process.env.PATH, HOME: home },
    })
    const fake = makeFakeHerdrHost(worktreeService)

    // Real-Desktop-shaped HerdrSleepService adapter:
    // sleeping[addr] stays truthy on finished terminals across resolve, and wakeTerminal
    // throws ENOENT if invoked on a cleaned worktree without calling forgetTerminal first.
    const sleeping = new Set<string>()
    const forgotten: string[] = []
    const sleepWakeCalls: string[] = []
    const sleepService = {
      isSleeping: (address: string) => sleeping.has(address),
      async sleepTerminal(address: string) {
        sleeping.add(address)
        await fake.host.client.kill(address)
        return { slept: true as const, address, label: 'claude:id:s1' }
      },
      async wakeTerminal(address: string) {
        sleepWakeCalls.push(address)
        throw new Error(`stale sleepService.wakeTerminal called for ${address}`)
      },
      forgetTerminal(address: string) {
        forgotten.push(address)
        sleeping.delete(address)
      },
      touchActivity() {},
    }

    const runtime = new ProjectRuntime({
      herdr: fake.host,
      paths: { agentDir },
      launchOptions: { home, env: { PATH: process.env.PATH, HOME: home } },
      now: () => nowMs,
      sleepPolicyOptions: {
        sleepService,
        sweepIntervalMs: 0,
      },
      worktreeGcOptions: {
        graceMs: DEFAULT_WORKTREE_GC_GRACE_MS,
        sweepIntervalMs: 0,
      },
    })
    await runtime.start()

    const project = await runtime.createProject({
      name: 'Sleep Parity Demo',
      repos: [
        { id: 'repo-1', path: repoDir, machine: null, defaultBranch: 'main' },
      ],
      autoSleepIdleThreads: true,
    })

    const worker = await runtime.launchWorkerThread(project.slug, {
      title: 'Sleeping finished thread',
      branchName: 'feat/sleep-parity',
      runSetupScript: false,
    })
    const originalAddr = worker.thread.terminalAddress!

    // Resolve uses sleepService.sleepTerminal -> terminal is finished AND sleeping[addr] === true.
    await runtime.resolveThread(project.slug, worker.thread.id)
    expect(sleeping.has(originalAddr)).toBe(true)

    // 7-day GC must NOT skip a finished sleeping thread; it cleans the worktree and forgets the sleep record.
    nowMs += DEFAULT_WORKTREE_GC_GRACE_MS + 60_000
    const swept = await runtime.sweepCleanableWorktrees()
    expect(swept.cleaned).toHaveLength(1)
    expect(forgotten).toContain(originalAddr)
    expect(sleeping.has(originalAddr)).toBe(false)
    expect(existsSync(worker.worktree.worktreePath)).toBe(false)

    // Simulate a stale sleep record still lingering when worktree was deleted externally,
    // then Reopen must recreate BEFORE checking sleepService, forget the stale record,
    // and fall through to zero_pty_resume (never calling sleepService.wakeTerminal).
    sleeping.add(originalAddr)
    const reopened = await runtime.reopenThread(project.slug, worker.thread.id)
    expect(reopened.status).toBe('working')
    expect(existsSync(worker.worktree.worktreePath)).toBe(true)
    expect(sleepWakeCalls).toHaveLength(0)
    expect(sleeping.has(originalAddr)).toBe(false)

    // Failing worktree recreate (missing repo config) must NOT mint a Bearer token first.
    await runtime.resolveThread(project.slug, worker.thread.id)
    await runtime.cleanupThreadWorktree(project.slug, worker.thread.id)
    await runtime.updateProject(project.slug, { repos: [] })
    const tokensBeforeFailedWake = runtime.rpcAuth.activeTokenCount
    await expect(
      runtime.wakeThread(project.slug, worker.thread.id),
    ).rejects.toThrow(/matching repository is no longer configured/i)
    expect(runtime.rpcAuth.activeTokenCount).toBe(tokensBeforeFailedWake)

    await runtime.dispose()
    worktreeService.dispose()
  }, 25_000)

  test('Refuses to delete unmanaged external worktrees and managed worktrees shared with another thread across manual cleanup, GC, and deleteProject', async () => {
    const root = makeTempDir('vela-proj-shared-unmanaged-')
    const home = path.join(root, 'home')
    const agentDir = path.join(home, '.vela')
    mkdirSync(agentDir, { recursive: true })
    const { repoDir } = initRepoWithOrigin(root)

    // Create an external unmanaged git worktree outside ~/.vela/herdr-worktrees.
    const externalWt = path.join(root, 'external-user-wt')
    git(
      repoDir,
      'worktree',
      'add',
      '-q',
      '-b',
      'feat/external-wt',
      externalWt,
      'main',
    )

    let nowMs = 1_800_200_000_000
    const { worktreeService, runtime } = createWorktreeGcRuntime(
      home,
      agentDir,
      () => nowMs,
    )
    await runtime.start()

    const projA = await runtime.createProject({
      name: 'Shared Owner A',
      repos: [
        { id: 'repo-1', path: repoDir, machine: null, defaultBranch: 'main' },
      ],
    })
    const projB = await runtime.createProject({
      name: 'Shared Peer B',
      repos: [
        { id: 'repo-1', path: repoDir, machine: null, defaultBranch: 'main' },
      ],
    })

    const sharedWorker = await runtime.launchWorkerThread(projA.slug, {
      title: 'Shared managed wt',
      branchName: 'feat/shared-wt',
      runSetupScript: false,
    })
    const sharedPath = sharedWorker.worktree.worktreePath
    await runtime.resolveThread(projA.slug, sharedWorker.thread.id)

    // Register a second project's thread pointing at the same managed worktree path,
    // plus a done thread pointing at the external unmanaged worktree.
    await runtime.store.mutateThreads(projB.slug, (existing) => ({
      next: [
        ...existing,
        {
          id: 'thr_peer_active',
          title: 'Active peer on shared wt',
          terminalAddress: 't901',
          machine: null,
          engine: 'claude',
          repoId: 'repo-1',
          worktreePath: sharedPath,
          branch: 'feat/shared-wt',
          baseRef: 'main',
          status: 'working',
          pinned: false,
          createdAt: nowMs,
          updatedAt: nowMs,
        },
      ],
      result: null,
    }))
    await runtime.store.mutateThreads(projA.slug, (existing) => ({
      next: [
        ...existing,
        {
          id: 'thr_external_done',
          title: 'External unmanaged wt',
          terminalAddress: 't902',
          machine: null,
          engine: 'claude',
          repoId: 'repo-1',
          worktreePath: externalWt,
          branch: 'feat/external-wt',
          baseRef: 'main',
          status: 'done',
          pinned: false,
          createdAt: nowMs,
          updatedAt: nowMs,
        },
      ],
      result: null,
    }))

    // 1. Manual cleanup refuses shared managed worktree (`in_use`) and unmanaged worktree (`unmanaged_worktree`).
    const sharedManual = await runtime.cleanupThreadWorktree(
      projA.slug,
      sharedWorker.thread.id,
      { force: true },
    )
    expect(sharedManual.cleaned).toBe(false)
    if (!sharedManual.cleaned) expect(sharedManual.reason).toBe('in_use')
    expect(existsSync(sharedPath)).toBe(true)

    const unmanagedManual = await runtime.cleanupThreadWorktree(
      projA.slug,
      'thr_external_done',
      { force: true },
    )
    expect(unmanagedManual.cleaned).toBe(false)
    if (!unmanagedManual.cleaned) {
      expect(unmanagedManual.reason).toBe('unmanaged_worktree')
    }
    expect(existsSync(externalWt)).toBe(true)

    // 2. 7-day GC skips both.
    nowMs += DEFAULT_WORKTREE_GC_GRACE_MS + 60_000
    const swept = await runtime.sweepCleanableWorktrees()
    expect(swept.cleaned).toHaveLength(0)
    expect(existsSync(sharedPath)).toBe(true)
    expect(existsSync(externalWt)).toBe(true)

    // 3. deleteProjectDetailed({ cleanupWorktrees: true }) deletes projA metadata
    //    and strictly preserves both the shared worktree (`in_use`) and external worktree (`unmanaged_worktree`).
    const deleted = await runtime.deleteProjectDetailed(projA.slug, {
      cleanupWorktrees: true,
    })
    expect(deleted.deleted).toBe(true)
    expect(deleted.removedWorktrees ?? []).toHaveLength(0)
    expect(deleted.preservedWorktrees?.map((p) => p.reason).sort()).toEqual([
      'in_use',
      'unmanaged_worktree',
    ])
    expect(existsSync(sharedPath)).toBe(true)
    expect(existsSync(externalWt)).toBe(true)
    expect(await runtime.getProject(projA.slug)).toBeNull()

    await runtime.dispose()
    worktreeService.dispose()
  }, 25_000)

  test('Codex P1 guards: corrupt sibling threads.json fails closed, failed terminal kill preserves worktree, and remote SSH symlink check rejects unsafe target', async () => {
    const root = makeTempDir('vela-proj-codex-p1-')
    const home = path.join(root, 'home')
    const agentDir = path.join(home, '.vela')
    mkdirSync(agentDir, { recursive: true })
    const { repoDir } = initRepoWithOrigin(root)

    // 1. Remote SSH isManagedWorktreePath rejects remote symlinks (`unsafe`) and allows clean managed paths (`dir`).
    let remoteStatusReply = 'unsafe'
    const remoteSvc = new GitWorktreeService({
      home,
      env: { PATH: process.env.PATH, HOME: home },
      execCommand: async (req) => {
        const script = req.argv[2] ?? ''
        if (script.includes('mkdir -p')) {
          return {
            stdout: '/home/dev/.vela/herdr-worktrees\n',
            stderr: '',
            code: 0,
            timedOut: false,
          }
        }
        return {
          stdout: remoteStatusReply,
          stderr: '',
          code: 0,
          timedOut: false,
        }
      },
    })
    expect(
      await remoteSvc.isManagedWorktreePath(
        'remote-box',
        '/home/dev/.vela/herdr-worktrees/symlink-escape',
      ),
    ).toBe(false)
    remoteStatusReply = 'dir'
    expect(
      await remoteSvc.isManagedWorktreePath(
        'remote-box',
        '/home/dev/.vela/herdr-worktrees/valid-wt',
      ),
    ).toBe(true)
    remoteSvc.dispose()

    // 2. Corrupt sibling threads.json causes cleanup, GC, and deleteProject to fail closed (`inspect_failed`).
    const nowMs = 1_800_300_000_000
    const { worktreeService, fake, runtime } = createWorktreeGcRuntime(
      home,
      agentDir,
      () => nowMs,
    )
    let failKill = false
    const origKill = fake.host.client.kill
    fake.host.client.kill = async (address: string) => {
      if (failKill) throw new Error(`simulated kill failure for ${address}`)
      return origKill(address)
    }
    await runtime.start()

    const projClean = await runtime.createProject({
      name: 'Owner Clean',
      repos: [
        { id: 'repo-1', path: repoDir, machine: null, defaultBranch: 'main' },
      ],
    })
    const projCorrupt = await runtime.createProject({
      name: 'Sibling Corrupt',
      repos: [
        { id: 'repo-1', path: repoDir, machine: null, defaultBranch: 'main' },
      ],
    })
    const worker = await runtime.launchWorkerThread(projClean.slug, {
      title: 'Protected clean worker',
      branchName: 'feat/protected-clean',
      runSetupScript: false,
    })
    const wtPath = worker.worktree.worktreePath
    await runtime.resolveThread(projClean.slug, worker.thread.id)

    // Corrupt sibling project's threads.json so ownership cannot be verified.
    const corruptThreadsFile = path.join(
      agentDir,
      'projects',
      projCorrupt.slug,
      'threads.json',
    )
    const validSiblingThreads = readFileSync(corruptThreadsFile, 'utf8')
    writeFileSync(corruptThreadsFile, '{corrupt json', 'utf8')

    const blockedCleanup = await runtime.cleanupThreadWorktree(
      projClean.slug,
      worker.thread.id,
      { force: false },
    )
    expect(blockedCleanup.cleaned).toBe(false)
    if (!blockedCleanup.cleaned) {
      expect(blockedCleanup.reason).toBe('inspect_failed')
    }
    expect(existsSync(wtPath)).toBe(true)

    // Restore sibling threads.json, reopen worker so terminal is live, then fail kill().
    writeFileSync(corruptThreadsFile, validSiblingThreads, 'utf8')
    await runtime.reopenThread(projClean.slug, worker.thread.id)
    failKill = true

    // Forced cleanup on a live terminal whose kill fails must return `remove_failed` and preserve the worktree!
    const failedStopCleanup = await runtime.cleanupThreadWorktree(
      projClean.slug,
      worker.thread.id,
      { force: true },
    )
    expect(failedStopCleanup.cleaned).toBe(false)
    if (!failedStopCleanup.cleaned) {
      expect(failedStopCleanup.reason).toBe('remove_failed')
    }
    expect(existsSync(wtPath)).toBe(true)

    // deleteProjectDetailed({ cleanupWorktrees: true }) must NOT exclude the still-live terminal -> preserves worktree (`in_use`)!
    const delWithLiveKillFail = await runtime.deleteProjectDetailed(
      projClean.slug,
      { cleanupWorktrees: true },
    )
    expect(delWithLiveKillFail.deleted).toBe(true)
    expect(delWithLiveKillFail.removedWorktrees ?? []).toHaveLength(0)
    expect(delWithLiveKillFail.preservedWorktrees).toEqual([
      expect.objectContaining({ worktreePath: wtPath, reason: 'in_use' }),
    ])
    expect(existsSync(wtPath)).toBe(true)

    await runtime.dispose()
    worktreeService.dispose()
  }, 25_000)

  test('Two-tier default GC (24h landed / 7d missing) and batch inspectCleanableLandedWorktrees + cleanupLandedWorktrees enforce safety gates, scoping, and symlink-safe byte estimates', async () => {
    const root = makeTempDir('vela-proj-two-tier-batch-')
    const home = path.join(root, 'home')
    const agentDir = path.join(home, '.vela')
    mkdirSync(agentDir, { recursive: true })
    const { repoDir } = initRepoWithOrigin(root)

    const outsidePayload = path.join(root, 'huge-outside.bin')
    writeFileSync(outsidePayload, Buffer.alloc(64 * 1024, 0x41))

    let nowMs = 1_800_400_000_000
    // Omit graceMs & landedGraceMs to exercise production defaults (24h landed / 7d unknown-missing).
    const { worktreeService, fake, runtime } = createWorktreeGcRuntime(
      home,
      agentDir,
      () => nowMs,
      { sweepIntervalMs: 0 },
    )
    await runtime.start()

    const projA = await runtime.createProject({
      name: 'Two-Tier Project A',
      repos: [
        { id: 'repo-1', path: repoDir, machine: null, defaultBranch: 'main' },
      ],
    })
    const projB = await runtime.createProject({
      name: 'Two-Tier Project B',
      repos: [
        { id: 'repo-1', path: repoDir, machine: null, defaultBranch: 'main' },
      ],
    })

    const spawn = (slug: string, title: string, branchName: string) =>
      runtime.launchWorkerThread(slug, {
        title,
        branchName,
        runSetupScript: false,
      })
    const landed24h = await spawn(projA.slug, 'Landed 24h', 'feat/landed-24h')
    const dirty = await spawn(projA.slug, 'Dirty', 'feat/dirty-24h')
    const unmerged = await spawn(projA.slug, 'Unmerged', 'feat/unmerged-24h')
    const missing = await spawn(projA.slug, 'Missing 7d', 'feat/missing-7d')

    // Real commit on `landed24h`, merged into main and pushed to origin/main.
    writeFileSync(
      path.join(landed24h.worktree.worktreePath, 'shipped.txt'),
      'shipped\n',
    )
    git(landed24h.worktree.worktreePath, 'add', 'shipped.txt')
    git(landed24h.worktree.worktreePath, 'commit', '-q', '-m', 'Shipped work')
    git(repoDir, 'merge', '--ff-only', '-q', 'feat/landed-24h')
    git(repoDir, 'push', '-q', 'origin', 'main')

    writeFileSync(path.join(dirty.worktree.worktreePath, 'wip.txt'), 'dirty\n')
    writeFileSync(
      path.join(unmerged.worktree.worktreePath, 'local.txt'),
      'unmerged\n',
    )
    git(unmerged.worktree.worktreePath, 'add', 'local.txt')
    git(unmerged.worktree.worktreePath, 'commit', '-q', '-m', 'Local only')

    for (const w of [landed24h, dirty, unmerged, missing]) {
      await runtime.resolveThread(projA.slug, w.thread.id)
    }
    await worktreeService.removeWorktree({
      worktreePath: missing.worktree.worktreePath,
      deleteBranch: false,
      force: true,
    })

    // 1. At 23h (< 24h landed grace), nothing is swept.
    nowMs += DEFAULT_LANDED_WORKTREE_GC_GRACE_MS - 60 * 60_000
    expect((await runtime.sweepCleanableWorktrees()).cleaned).toHaveLength(0)
    expect(existsSync(landed24h.worktree.worktreePath)).toBe(true)

    // 2. At 25h (>= 24h landed grace, < 7d conservative grace): ONLY landed24h is reclaimed; missing waits for 7d.
    nowMs += 2 * 60 * 60_000
    const at25h = await runtime.sweepCleanableWorktrees()
    expect(at25h.cleaned.map((c) => c.threadId)).toEqual([landed24h.thread.id])
    expect(existsSync(landed24h.worktree.worktreePath)).toBe(false)
    expect(at25h.skipped).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ threadId: dirty.thread.id, reason: 'dirty' }),
        expect.objectContaining({
          threadId: unmerged.thread.id,
          reason: 'unmerged',
        }),
        expect.objectContaining({
          threadId: missing.thread.id,
          reason: 'grace_period',
        }),
      ]),
    )
    const missingPre7d = (await runtime.listThreads(projA.slug)).find(
      (t) => t.id === missing.thread.id,
    )!
    expect(missingPre7d.worktreeCleanedAt).toBeUndefined()

    // 3. Past 7d grace: missing worktree metadata is stamped cleaned; dirty & unmerged remain protected.
    nowMs += DEFAULT_WORKTREE_GC_GRACE_MS
    const at7d = await runtime.sweepCleanableWorktrees()
    expect(at7d.cleaned.map((c) => c.threadId)).toEqual([missing.thread.id])
    expect(existsSync(dirty.worktree.worktreePath)).toBe(true)
    expect(existsSync(unmerged.worktree.worktreePath)).toBe(true)

    // 4. Batch inspectCleanableLandedWorktrees & cleanupLandedWorktrees (with project scoping, symlink safety, & in_use guard).
    const landedA = await spawn(projA.slug, 'Landed A', 'feat/batch-landed-a')
    const liveDoneA = await spawn(projA.slug, 'Live Done A', 'feat/batch-live')
    const landedB = await spawn(projB.slug, 'Landed B', 'feat/batch-landed-b')

    writeFileSync(
      path.join(landedA.worktree.worktreePath, 'payload.bin'),
      Buffer.alloc(16 * 1024, 0x42),
    )
    writeFileSync(
      path.join(landedA.worktree.worktreePath, '.gitignore'),
      'outside-link\n',
    )
    git(landedA.worktree.worktreePath, 'add', 'payload.bin', '.gitignore')
    git(landedA.worktree.worktreePath, 'commit', '-q', '-m', 'Add payload')
    git(repoDir, 'merge', '--ff-only', '-q', 'feat/batch-landed-a')
    git(repoDir, 'push', '-q', 'origin', 'main')
    symlinkSync(
      outsidePayload,
      path.join(landedA.worktree.worktreePath, 'outside-link'),
    )

    await runtime.resolveThread(projA.slug, landedA.thread.id)
    await runtime.resolveThread(projA.slug, liveDoneA.thread.id)
    await runtime.resolveThread(projB.slug, landedB.thread.id)
    fake.terminals.push({ ...liveDoneA.terminal, state: 'live' })

    const allInspect = await runtime.inspectCleanableLandedWorktrees()
    expect(allInspect.count).toBe(2)
    expect(allInspect.items.map((i) => i.threadId).sort()).toEqual(
      [landedA.thread.id, landedB.thread.id].sort(),
    )

    const scopedInspect = await runtime.inspectCleanableLandedWorktrees(
      projA.slug,
    )
    expect(scopedInspect.count).toBe(1)
    expect(scopedInspect.items[0]).toMatchObject({
      projectSlug: projA.slug,
      threadId: landedA.thread.id,
      worktreePath: landedA.worktree.worktreePath,
      branch: 'feat/batch-landed-a',
    })
    expect(scopedInspect.estimatedBytes).toBeGreaterThanOrEqual(16 * 1024)
    expect(scopedInspect.estimatedBytes).toBeLessThan(64 * 1024)

    const batchA = await runtime.cleanupLandedWorktrees(projA.slug)
    expect(batchA.cleanedCount).toBe(1)
    expect(batchA.errorCount).toBe(0)
    expect(batchA.reclaimedBytes).toBeGreaterThanOrEqual(16 * 1024)
    expect(batchA.cleaned[0]?.threadId).toBe(landedA.thread.id)
    expect(batchA.skipped).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ threadId: dirty.thread.id, reason: 'dirty' }),
        expect.objectContaining({
          threadId: unmerged.thread.id,
          reason: 'unmerged',
        }),
        expect.objectContaining({
          threadId: liveDoneA.thread.id,
          reason: 'in_use',
        }),
      ]),
    )
    expect(existsSync(landedA.worktree.worktreePath)).toBe(false)
    expect(existsSync(dirty.worktree.worktreePath)).toBe(true)
    expect(existsSync(unmerged.worktree.worktreePath)).toBe(true)
    expect(existsSync(liveDoneA.worktree.worktreePath)).toBe(true)
    expect(existsSync(landedB.worktree.worktreePath)).toBe(true)
    expect(existsSync(outsidePayload)).toBe(true)

    const batchAll = await runtime.cleanupLandedWorktrees()
    expect(batchAll.cleanedCount).toBe(1)
    expect(batchAll.cleaned[0]?.threadId).toBe(landedB.thread.id)
    expect(existsSync(landedB.worktree.worktreePath)).toBe(false)

    await expect(
      runtime.inspectCleanableLandedWorktrees('nonexistent-project-slug'),
    ).rejects.toThrow(/does not exist/i)

    await runtime.dispose()
    worktreeService.dispose()
  }, 30_000)
})
