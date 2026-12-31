import { afterEach, describe, expect, test } from 'bun:test'
import { execFile, execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  type HerdrLaunchClient,
  launchHerdrTerminal,
} from '../../src/main/herdr/launch.ts'
import { HerdrSleepService } from '../../src/main/herdr/sleep-service.ts'
import { markPrWorktreeUntrusted } from '../../src/main/herdr/worktree-pr.ts'
import { GitWorktreeService } from '../../src/main/herdr/worktree-service.ts'
import {
  applyManagedDirectoryTrustToArgv,
  type ManagedTrustPolicy,
  resolveLocalPathStrict,
} from '../../src/main/herdr/worktree-trust.ts'
import { isCodexProjectTrustedInToml } from '../../src/main/herdr/worktree-trust-toml.ts'
import { ProjectLauncher } from '../../src/main/projects/launcher.ts'
import { ProjectLibraryService } from '../../src/main/projects/library-service.ts'
import { physicalPath } from '../../src/main/projects/paths.ts'
import { ProjectSleepPolicy } from '../../src/main/projects/sleep-policy.ts'
import { ProjectStore } from '../../src/main/projects/store.ts'
import { resolveProjectThreadWakeTrustPolicy } from '../../src/main/projects/thread-status.ts'
import type {
  HerdrRunInput,
  HerdrSnapshot,
  HerdrTerminal,
} from '../../src/shared/herdr.ts'

const nativeRealpath = realpathSync.native ?? realpathSync
const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = nativeRealpath(mkdtempSync(path.join(tmpdir(), prefix)))
  tempDirs.push(dir)
  return dir
}

function initGitRepo(repoDir: string): void {
  mkdirSync(repoDir, { recursive: true })
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repoDir })
  execFileSync('git', ['config', 'user.email', 'test@vela.local'], {
    cwd: repoDir,
  })
  execFileSync('git', ['config', 'user.name', 'Vela Test'], { cwd: repoDir })
  writeFileSync(path.join(repoDir, 'README.md'), 'hello\n', 'utf8')
  execFileSync('git', ['add', '.'], { cwd: repoDir })
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: repoDir })
}

function seedVelaTrustDb(dbPath: string, rows: Array<[string, number]>): void {
  mkdirSync(path.dirname(dbPath), { recursive: true })
  const db = new DatabaseSync(dbPath)
  try {
    db.exec('PRAGMA journal_mode = WAL;')
    db.exec(
      'CREATE TABLE IF NOT EXISTS trusted_paths (path TEXT PRIMARY KEY, trusted INTEGER NOT NULL, updated_at TEXT NOT NULL)',
    )
    const stmt = db.prepare(
      'INSERT OR REPLACE INTO trusted_paths (path, trusted, updated_at) VALUES (?, ?, ?)',
    )
    for (const [p, trusted] of rows) {
      stmt.run(p, trusted, '2026-12-31T00:00:00.000Z')
    }
    db.exec('PRAGMA wal_checkpoint(TRUNCATE);')
  } finally {
    db.close()
  }
  rmSync(`${dbPath}-wal`, { force: true })
  rmSync(`${dbPath}-shm`, { force: true })
}

function makeStubHerdrClient() {
  const runs: HerdrRunInput[] = []
  const attachedWrites: Array<{ terminal: string; text: string }> = []
  let seq = 0
  const terminals: HerdrTerminal[] = []
  const snapshot = (): HerdrSnapshot => ({
    connection: 'connected',
    socketPath: '/tmp/isolated-test.sock',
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
    kill(address: string): Promise<HerdrTerminal>
    rm(address: string): Promise<void>
    attach(
      opts: { terminal: string },
      handlers: { onData: (data: Uint8Array) => void },
    ): Promise<{ write(data: Uint8Array | string): void; close(): void }>
    keys(address: string, keys: string[]): Promise<{ ok: boolean }>
    readScreen(address: string): Promise<{ text: string }>
    setSleeping(sleeping: Record<string, unknown>): void
    setPtyHeadroom(): void
    runs: HerdrRunInput[]
    attachedWrites: Array<{ terminal: string; text: string }>
    terminals: HerdrTerminal[]
  } = {
    runs,
    attachedWrites,
    terminals,
    getSnapshot: snapshot,
    async get(address) {
      const found = terminals.find((t) => t.address === address)
      if (!found) throw new Error(`not found: ${address}`)
      return found
    },
    async run(input) {
      runs.push(input)
      const addr = input.on ? `${input.on}/t${++seq}` : `t${++seq}`
      const term: HerdrTerminal = {
        address: addr,
        machine: input.on ?? null,
        state: 'live',
        agent: input.argv?.[0] ?? null,
        status: 'idle',
        cwd: input.cwd ?? '',
        pid: 2000 + seq,
        argv: [...(input.argv ?? [])],
        labels: { ...(input.labels ?? {}) },
        turn: 0,
      }
      terminals.push(term)
      return term
    },
    async label(address, labels) {
      const found = terminals.find((t) => t.address === address)
      if (!found) throw new Error(`not found: ${address}`)
      found.labels = { ...found.labels, ...labels }
      return found
    },
    async kill(address) {
      const found = terminals.find((t) => t.address === address)
      if (!found) throw new Error(`not found: ${address}`)
      found.state = 'finished'
      return found
    },
    async rm(address) {
      const idx = terminals.findIndex((t) => t.address === address)
      if (idx >= 0) terminals.splice(idx, 1)
    },
    async attach(opts) {
      return {
        write(data: Uint8Array | string) {
          const text =
            typeof data === 'string' ? data : Buffer.from(data).toString('utf8')
          attachedWrites.push({ terminal: opts.terminal, text })
          const found = terminals.find((t) => t.address === opts.terminal)
          if (found && found.pid !== null && text.includes('--resume')) {
            found.foreground = {
              pid: found.pid + 1,
              argv: ['agy'],
              cwd: found.cwd,
            }
          }
        },
        close() {},
      }
    },
    async keys(address) {
      const found = terminals.find((t) => t.address === address)
      if (
        found &&
        found.pid !== null &&
        found.foreground &&
        found.foreground.pid !== found.pid
      ) {
        found.foreground = {
          pid: found.pid,
          argv: ['/bin/zsh'],
          cwd: found.cwd,
        }
      }
      return { ok: true }
    },
    async readScreen() {
      return { text: '$ \n' }
    },
    setSleeping() {},
    setPtyHeadroom() {},
  }
  return client
}

function makeLocalExecAsRemote(remoteHome: string) {
  return (opts: {
    machine: string
    cwd?: string
    argv: string[]
    timeoutMs?: number
  }) =>
    new Promise<{
      code: number | null
      stdout: string
      stderr: string
      timedOut: boolean
    }>((resolve) => {
      execFile(
        opts.argv[0]!,
        opts.argv.slice(1),
        {
          cwd: opts.cwd || remoteHome,
          env: {
            PATH: process.env.PATH,
            HOME: remoteHome,
          },
          timeout: opts.timeoutMs ?? 10_000,
        },
        (err, stdout, stderr) => {
          const code = err
            ? typeof (err as { code?: unknown }).code === 'number'
              ? ((err as { code: number }).code ?? 1)
              : 1
            : 0
          resolve({
            code,
            stdout: String(stdout ?? ''),
            stderr: String(stderr ?? ''),
            timedOut: Boolean((err as { killed?: boolean } | null)?.killed),
          })
        },
      )
    })
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('project worktree auto-trust & macOS APFS case canonicalization', () => {
  test('auto-trusts configured project.repos worktrees across all 5 engines without parent trust, while keeping ad-hoc & standalone worktrees on strict inherit', async () => {
    const home = makeTempDir('vela-proj-wt-trust-')
    const configuredRepo = path.join(home, 'repos', 'vela-website')
    const unconfiguredRepo = path.join(home, 'repos', 'unconfigured-repo')
    initGitRepo(configuredRepo)
    initGitRepo(unconfiguredRepo)

    // Seed only a minimal ~/.claude.json with zero trusted projects (Claude requires config file to exist).
    const claudeFile = path.join(home, '.claude.json')
    writeFileSync(claudeFile, JSON.stringify({ projects: {} }), 'utf8')
    // Deliberately leave codex config.toml, agy settings.json, pi trust.json, and vela.db absent.

    const agentDir = path.join(home, '.vela')
    const store = new ProjectStore({ agentDir })
    const libraryService = new ProjectLibraryService({ agentDir, store })
    const env = { PATH: process.env.PATH, HOME: home }
    const worktreeService = new GitWorktreeService({ home, env })
    const herdrClient = makeStubHerdrClient()

    const launcher = new ProjectLauncher({
      store,
      libraryService,
      worktreeService,
      herdrClient,
      launchOptions: { home, env },
    })

    const project = await store.createProject({
      name: 'Vela Leader',
      repos: [
        {
          id: 'vela-website',
          path: configuredRepo,
          machine: null,
          defaultBranch: 'main',
        },
      ],
      engineDefaults: {
        coordinator: { engine: 'agy' },
        defaultThread: { engine: 'agy' },
      },
    })

    // 1. All 5 engines launch configured project.repos worktrees with automatic trust.
    const engines = ['agy', 'pi', 'vela', 'codex', 'claude'] as const
    const launchedByEngine = new Map<
      (typeof engines)[number],
      Awaited<ReturnType<ProjectLauncher['launchWorkerThread']>>
    >()
    for (const engine of engines) {
      const launched = await launcher.launchWorkerThread(project.slug, {
        title: `Task ${engine}`,
        repoId: 'vela-website',
        engineOverride: { engine },
        runSetupScript: false,
      })
      launchedByEngine.set(engine, launched)
      const run = herdrClient.runs[herdrClient.runs.length - 1]!
      if (engine === 'agy') {
        expect(run.argv).toContain('--settings')
        expect(run.argv).toContain(
          JSON.stringify({
            trustedWorkspaces: [launched.worktree.worktreePath],
          }),
        )
      } else if (engine === 'pi' || engine === 'vela') {
        expect(run.argv).toContain('--approve')
      } else if (engine === 'codex') {
        const codexFile = path.join(home, '.codex', 'config.toml')
        expect(existsSync(codexFile)).toBe(true)
        expect(
          isCodexProjectTrustedInToml(
            readFileSync(codexFile, 'utf8'),
            new Set([launched.worktree.worktreePath]),
          ),
        ).toBe(true)
      } else if (engine === 'claude') {
        const parsed = JSON.parse(readFileSync(claudeFile, 'utf8')) as {
          projects: Record<string, { hasTrustDialogAccepted?: boolean }>
        }
        expect(
          parsed.projects[launched.worktree.worktreePath]
            ?.hasTrustDialogAccepted,
        ).toBe(true)
      }
    }

    // 2. Ad-hoc repoPath not configured in project.repos stays on strict parent-repo inherit.
    await launcher.launchWorkerThread(project.slug, {
      title: 'Ad-hoc untrusted',
      repoPath: unconfiguredRepo,
      engineOverride: { engine: 'agy' },
      runSetupScript: false,
    })
    const adHocRun = herdrClient.runs[herdrClient.runs.length - 1]!
    expect(adHocRun.argv).not.toContain('--settings')

    // 3. Standalone Herdr worktree launch stays on strict parent-repo inherit.
    await launchHerdrTerminal(
      herdrClient,
      { argv: ['agy'], cwd: configuredRepo, worktree: true, keep: true },
      { home, env, worktreeService },
    )
    const standaloneRun = herdrClient.runs[herdrClient.runs.length - 1]!
    expect(standaloneRun.argv).not.toContain('--settings')

    // 4. 0-PTY wakeThread re-applies agy trust for configured repo worktree without parent trust.
    const agyWorker = launchedByEngine.get('agy')!
    await store.mutateThreads(project.slug, (existing) => ({
      next: existing.map((t) =>
        t.id === agyWorker.thread.id
          ? {
              ...t,
              sessionLabel: 'agy:id:33333333-3333-3333-3333-333333333333',
            }
          : t,
      ),
      result: undefined,
    }))
    await herdrClient.rm(agyWorker.terminal.address)
    const sleepPolicy = new ProjectSleepPolicy({
      store,
      herdrClient,
      worktreeService,
      launchOptions: { home, env },
    })
    const wokenZeroPty = await sleepPolicy.wakeThread(
      project.slug,
      agyWorker.thread.id,
    )
    expect(wokenZeroPty.woken).toBe(true)
    const wakeZeroPtyRun = herdrClient.runs[herdrClient.runs.length - 1]!
    expect(wakeZeroPtyRun.argv).toContain('--settings')
    expect(wakeZeroPtyRun.argv).toContain(
      JSON.stringify({ trustedWorkspaces: [agyWorker.worktree.worktreePath] }),
    )

    // 5. HerdrSleepService relaunch wake propagates vela_project_worktree so agy stays trusted even without prior --settings.
    const sleepStateDir = makeTempDir('vela-proj-sleep-state-')
    const sleepService = new HerdrSleepService({
      client: herdrClient,
      stateDir: sleepStateDir,
      homeDir: home,
      sleep: async () => {},
      launchTerminal: (input, extra) =>
        launchHerdrTerminal(herdrClient, input, {
          home,
          env,
          worktreeService,
          ...(extra?.managedTrustPolicy
            ? { managedTrustPolicy: extra.managedTrustPolicy }
            : {}),
        }),
      prepareShellWakeArgv: (rec, resumeArgv, managedTrustPolicy) =>
        applyManagedDirectoryTrustToArgv({
          engine: rec.agent,
          machine: null,
          cwd: rec.cwd ?? undefined,
          argv: resumeArgv,
          home,
          env,
          explicitPolicy: managedTrustPolicy,
          prepareTrust: (req) =>
            worktreeService.prepareManagedDirectoryTrust(req),
          resolveRepoRoot: (m, p) =>
            worktreeService.resolveManagedWorktreeRepoRoot(m, p),
        }),
    })
    const wakingAddr = wokenZeroPty.woken
      ? wokenZeroPty.terminal.address
      : agyWorker.terminal.address
    const wakingTerm = herdrClient.terminals.find(
      (t) => t.address === wakingAddr,
    )!
    // Strip prior --settings so wake MUST prove managedTrustPolicy re-injects trust.
    wakingTerm.argv = ['agy']
    wakingTerm.labels['vela.session'] =
      'agy:id:33333333-3333-3333-3333-333333333333'
    const slept = await sleepService.sleepTerminal(wakingAddr, { manual: true })
    expect(slept.slept).toBe(true)

    const sleepPolicyWithBackend = new ProjectSleepPolicy({
      store,
      herdrClient,
      worktreeService,
      sleepService,
      launchOptions: { home, env },
    })
    const wokenViaSleep = await sleepPolicyWithBackend.wakeThread(
      project.slug,
      agyWorker.thread.id,
    )
    expect(wokenViaSleep.woken).toBe(true)
    if (wokenViaSleep.woken) {
      expect(wokenViaSleep.mode).toBe('sleep_service')
    }
    const wakeSleepRun = herdrClient.runs[herdrClient.runs.length - 1]!
    expect(wakeSleepRun.argv).toContain('--settings')
    expect(wakeSleepRun.argv).toContain(
      JSON.stringify({ trustedWorkspaces: [agyWorker.worktree.worktreePath] }),
    )

    // 5b. HerdrSleepService shell-in-place wake also propagates vela_project_worktree via prepareShellWakeArgv.
    const shellAddr = wokenViaSleep.woken
      ? wokenViaSleep.terminal.address
      : wakingAddr
    const shellTerm = herdrClient.terminals.find(
      (t) => t.address === shellAddr,
    )!
    shellTerm.argv = ['/bin/zsh']
    shellTerm.pid = 4100
    shellTerm.foreground = {
      pid: 4101,
      argv: ['agy'],
      cwd: agyWorker.worktree.worktreePath,
    }
    shellTerm.labels['vela.session'] =
      'agy:id:33333333-3333-3333-3333-333333333333'
    const sleptShell = await sleepService.sleepTerminal(shellAddr, {
      manual: true,
    })
    expect(sleptShell.slept).toBe(true)
    const writesBefore = herdrClient.attachedWrites.length
    const wokenShell = await sleepPolicyWithBackend.wakeThread(
      project.slug,
      agyWorker.thread.id,
    )
    expect(wokenShell.woken).toBe(true)
    if (wokenShell.woken) {
      expect(wokenShell.mode).toBe('sleep_service')
    }
    const wakeShellCmd = herdrClient.attachedWrites
      .slice(writesBefore)
      .map((s) => s.text)
      .join('')
    expect(wakeShellCmd).toContain('--settings')
    expect(wakeShellCmd).toContain(agyWorker.worktree.worktreePath)

    // 6. resolveProjectThreadWakeTrustPolicy returns vela_project_worktree only when matchedRepoPath exists.
    expect(
      resolveProjectThreadWakeTrustPolicy({
        worktreePath: agyWorker.worktree.worktreePath,
        matchedRepoPath: configuredRepo,
        wakeCwd: agyWorker.worktree.worktreePath,
        projectDir: store.layoutFor(project.slug).projectDir,
        workspaceDir: store.layoutFor(project.slug).workspaceDir,
        projectsRoot: store.root.projectsRoot,
      }),
    ).toEqual({ kind: 'vela_project_worktree' })
    expect(
      resolveProjectThreadWakeTrustPolicy({
        worktreePath: agyWorker.worktree.worktreePath,
        matchedRepoPath: undefined,
        wakeCwd: agyWorker.worktree.worktreePath,
        projectDir: store.layoutFor(project.slug).projectDir,
        workspaceDir: store.layoutFor(project.slug).workspaceDir,
        projectsRoot: store.root.projectsRoot,
      }),
    ).toBeUndefined()

    sleepPolicyWithBackend.dispose()
    sleepPolicy.dispose()
    sleepService.dispose()
    worktreeService.dispose()
  })

  test('rejects untrusted PR sentinel and out-of-root targets under vela_project_worktree (local & remote SSH)', async () => {
    const home = makeTempDir('vela-proj-wt-sec-')
    const repo = path.join(home, 'repo')
    initGitRepo(repo)
    const claudeFile = path.join(home, '.claude.json')
    writeFileSync(claudeFile, JSON.stringify({ projects: {} }), 'utf8')

    const env = { PATH: process.env.PATH, HOME: home }
    const localService = new GitWorktreeService({ home, env })
    const createdWt = await localService.createWorktree({
      repoPath: repo,
      branchName: 'feat/pr-guard',
      runSetupScript: false,
    })

    // Remote SSH parity (executed via local python3 with isolated HOME).
    const remoteService = new GitWorktreeService({
      home,
      env,
      machineExec: makeLocalExecAsRemote(home),
    })

    // Before marking as untrusted PR, vela_project_worktree trusts all 5 engines remotely too.
    for (const engine of ['agy', 'pi', 'vela', 'codex', 'claude'] as const) {
      const res = await remoteService.prepareManagedDirectoryTrust({
        engine,
        machine: 'mac-remote',
        targetPath: createdWt.worktreePath,
        policy: { kind: 'vela_project_worktree' },
      })
      expect(res.trusted).toBe(true)
    }

    // Mark worktree with untrusted PR sentinel.
    const gitDir = execFileSync('git', ['rev-parse', '--git-dir'], {
      cwd: createdWt.worktreePath,
      encoding: 'utf8',
    }).trim()
    await markPrWorktreeUntrusted(
      async () => ({ stdout: '', stderr: '', code: 0, timedOut: false }),
      {
        machine: null,
        worktreePath: createdWt.worktreePath,
        resolvedGitDir: path.resolve(createdWt.worktreePath, gitDir),
        prNumber: 99,
        timeoutMs: 5000,
      },
    )

    const policies: ManagedTrustPolicy[] = [
      { kind: 'vela_project_worktree' },
      { kind: 'inherit', parentRepoPath: repo },
    ]
    // Nested subdirectory inside an untrusted PR checkout must also fail closed locally and remotely.
    const nestedSubdir = path.join(createdWt.worktreePath, 'apps', 'web')
    mkdirSync(nestedSubdir, { recursive: true })
    for (const policy of policies) {
      for (const targetPath of [createdWt.worktreePath, nestedSubdir]) {
        const localRes = await localService.prepareManagedDirectoryTrust({
          engine: 'agy',
          machine: null,
          targetPath,
          policy,
        })
        expect(localRes.trusted).toBe(false)
        expect(localRes.reason).toBe('untrusted_pr_worktree')

        const remoteRes = await remoteService.prepareManagedDirectoryTrust({
          engine: 'agy',
          machine: 'mac-remote',
          targetPath,
          policy,
        })
        expect(remoteRes.trusted).toBe(false)
        expect(remoteRes.reason).toBe('untrusted_pr_worktree')
      }
    }

    // Symlinked .git inside a managed worktree fails closed locally and remotely.
    const symGitWt = path.join(home, '.vela', 'herdr-worktrees', 'sym-git-wt')
    mkdirSync(symGitWt, { recursive: true })
    symlinkSync(path.join(home, 'decoy-git'), path.join(symGitWt, '.git'))
    expect(
      (
        await localService.prepareManagedDirectoryTrust({
          engine: 'agy',
          machine: null,
          targetPath: symGitWt,
          policy: { kind: 'vela_project_worktree' },
        })
      ).reason,
    ).toBe('untrusted_pr_worktree')
    expect(
      (
        await remoteService.prepareManagedDirectoryTrust({
          engine: 'agy',
          machine: 'mac-remote',
          targetPath: symGitWt,
          policy: { kind: 'vela_project_worktree' },
        })
      ).reason,
    ).toBe('untrusted_pr_worktree')

    // Outside managed worktrees root is rejected locally and remotely.
    const localOutside = await localService.prepareManagedDirectoryTrust({
      engine: 'agy',
      machine: null,
      targetPath: repo,
      policy: { kind: 'vela_project_worktree' },
    })
    expect(localOutside.trusted).toBe(false)
    expect(localOutside.reason).toBe('outside_managed_root')

    const remoteOutside = await remoteService.prepareManagedDirectoryTrust({
      engine: 'agy',
      machine: 'mac-remote',
      targetPath: repo,
      policy: { kind: 'vela_project_worktree' },
    })
    expect(remoteOutside.trusted).toBe(false)
    expect(remoteOutside.reason).toBe('outside_managed_root')

    // Reverse-direction APFS case mismatch (non-canonical parentRepoPath & non-canonical HOME vs canonical configs).
    const revHome = makeTempDir('vela-apfs-rev-')
    const revCanonicalParent = path.join(revHome, 'RevMixedHome')
    mkdirSync(revCanonicalParent, { recursive: true })
    const revLowerHome = path.join(revHome, 'revmixedhome')
    const revCanonicalRepo = path.join(revCanonicalParent, 'UpperRepo')
    initGitRepo(revCanonicalRepo)
    const revLowerRepo = path.join(revLowerHome, 'upperrepo')

    const revAgyFile = path.join(
      revCanonicalParent,
      '.gemini',
      'antigravity-cli',
      'settings.json',
    )
    mkdirSync(path.dirname(revAgyFile), { recursive: true })
    writeFileSync(
      revAgyFile,
      JSON.stringify({ trustedWorkspaces: [revCanonicalRepo] }),
      'utf8',
    )
    writeFileSync(
      path.join(revCanonicalParent, '.claude.json'),
      JSON.stringify({
        projects: { [revCanonicalRepo]: { hasTrustDialogAccepted: true } },
      }),
      'utf8',
    )
    mkdirSync(path.join(revCanonicalParent, '.codex'), { recursive: true })
    writeFileSync(
      path.join(revCanonicalParent, '.codex', 'config.toml'),
      `[projects.${JSON.stringify(revCanonicalRepo)}]\ntrust_level = "trusted"\n`,
      'utf8',
    )
    mkdirSync(path.join(revCanonicalParent, '.pi', 'agent'), {
      recursive: true,
    })
    writeFileSync(
      path.join(revCanonicalParent, '.pi', 'agent', 'trust.json'),
      JSON.stringify({ [revCanonicalRepo]: true }),
      'utf8',
    )
    seedVelaTrustDb(path.join(revCanonicalParent, '.vela', 'vela.db'), [
      [revCanonicalRepo, 1],
    ])

    const revLocalSvc = new GitWorktreeService({
      home: revLowerHome,
      env: { PATH: process.env.PATH, HOME: revLowerHome },
    })
    const revWt = await revLocalSvc.createWorktree({
      repoPath: revCanonicalRepo,
      branchName: 'feat/case-rev',
      runSetupScript: false,
    })
    const revRemoteSvc = new GitWorktreeService({
      home: revLowerHome,
      env: { PATH: process.env.PATH, HOME: revLowerHome },
      machineExec: makeLocalExecAsRemote(revLowerHome),
    })
    for (const engine of ['agy', 'claude', 'codex', 'pi', 'vela'] as const) {
      const localRes = await revLocalSvc.prepareManagedDirectoryTrust({
        engine,
        machine: null,
        targetPath: revWt.worktreePath,
        policy: { kind: 'inherit', parentRepoPath: revLowerRepo },
      })
      expect(localRes.trusted).toBe(true)

      const remoteRes = await revRemoteSvc.prepareManagedDirectoryTrust({
        engine,
        machine: 'mac-remote',
        targetPath: revWt.worktreePath,
        policy: { kind: 'inherit', parentRepoPath: revLowerRepo },
      })
      expect(remoteRes.trusted).toBe(true)
    }

    revRemoteSvc.dispose()
    revLocalSvc.dispose()
    remoteService.dispose()
    localService.dispose()
  }, 20_000)

  test('canonicalizes APFS case-mismatched parent repo paths across all 5 engines (local & remote) and physicalPath', async () => {
    const home = makeTempDir('vela-apfs-case-')
    const canonicalRepo = path.join(home, 'MixedCaseRepo')
    initGitRepo(canonicalRepo)
    const lowerRepo = path.join(home, 'mixedcaserepo')
    if (!existsSync(lowerRepo)) {
      // Case-sensitive filesystem (e.g. Linux CI): skip APFS case-folding probe.
      return
    }

    expect(resolveLocalPathStrict(lowerRepo)).toBe(canonicalRepo)
    expect(physicalPath(lowerRepo)).toBe(canonicalRepo)

    // Seed all 5 engine trust configs with LOWERCASE parent path while repoRoot uses canonical MixedCase.
    const agyFile = path.join(
      home,
      '.gemini',
      'antigravity-cli',
      'settings.json',
    )
    mkdirSync(path.dirname(agyFile), { recursive: true })
    writeFileSync(
      agyFile,
      JSON.stringify({ trustedWorkspaces: [lowerRepo] }),
      'utf8',
    )

    const claudeFile = path.join(home, '.claude.json')
    writeFileSync(
      claudeFile,
      JSON.stringify({
        projects: { [lowerRepo]: { hasTrustDialogAccepted: true } },
      }),
      'utf8',
    )

    const codexFile = path.join(home, '.codex', 'config.toml')
    mkdirSync(path.dirname(codexFile), { recursive: true })
    writeFileSync(
      codexFile,
      `[projects.${JSON.stringify(lowerRepo)}]\ntrust_level = "trusted"\n`,
      'utf8',
    )

    const piFile = path.join(home, '.pi', 'agent', 'trust.json')
    mkdirSync(path.dirname(piFile), { recursive: true })
    writeFileSync(piFile, JSON.stringify({ [lowerRepo]: true }), 'utf8')

    seedVelaTrustDb(path.join(home, '.vela', 'vela.db'), [[lowerRepo, 1]])

    const env = { PATH: process.env.PATH, HOME: home }
    const localService = new GitWorktreeService({ home, env })
    const wt = await localService.createWorktree({
      repoPath: canonicalRepo,
      branchName: 'feat/case-check',
      runSetupScript: false,
    })

    for (const engine of ['agy', 'claude', 'codex', 'pi', 'vela'] as const) {
      const res = await localService.prepareManagedDirectoryTrust({
        engine,
        machine: null,
        targetPath: wt.worktreePath,
        policy: { kind: 'inherit', parentRepoPath: canonicalRepo },
      })
      expect(res.trusted).toBe(true)
    }

    // Remote macOS SSH probe (python3 darwin F_GETPATH) matches case-mismatched configs too.
    const remoteService = new GitWorktreeService({
      home,
      env,
      machineExec: makeLocalExecAsRemote(home),
    })
    for (const engine of ['agy', 'claude', 'codex', 'pi', 'vela'] as const) {
      const res = await remoteService.prepareManagedDirectoryTrust({
        engine,
        machine: 'mac-remote',
        targetPath: wt.worktreePath,
        policy: { kind: 'inherit', parentRepoPath: canonicalRepo },
      })
      expect(res.trusted).toBe(true)
    }

    // Reverse-direction APFS case mismatch (non-canonical parentRepoPath & non-canonical HOME vs canonical configs).
    const revHome = makeTempDir('vela-apfs-rev-')
    const revCanonicalParent = path.join(revHome, 'RevMixedHome')
    mkdirSync(revCanonicalParent, { recursive: true })
    const revLowerHome = path.join(revHome, 'revmixedhome')
    const revCanonicalRepo = path.join(revCanonicalParent, 'UpperRepo')
    initGitRepo(revCanonicalRepo)
    const revLowerRepo = path.join(revLowerHome, 'upperrepo')

    const revAgyFile = path.join(
      revCanonicalParent,
      '.gemini',
      'antigravity-cli',
      'settings.json',
    )
    mkdirSync(path.dirname(revAgyFile), { recursive: true })
    writeFileSync(
      revAgyFile,
      JSON.stringify({ trustedWorkspaces: [revCanonicalRepo] }),
      'utf8',
    )
    writeFileSync(
      path.join(revCanonicalParent, '.claude.json'),
      JSON.stringify({
        projects: { [revCanonicalRepo]: { hasTrustDialogAccepted: true } },
      }),
      'utf8',
    )
    mkdirSync(path.join(revCanonicalParent, '.codex'), { recursive: true })
    writeFileSync(
      path.join(revCanonicalParent, '.codex', 'config.toml'),
      `[projects.${JSON.stringify(revCanonicalRepo)}]\ntrust_level = "trusted"\n`,
      'utf8',
    )
    mkdirSync(path.join(revCanonicalParent, '.pi', 'agent'), {
      recursive: true,
    })
    writeFileSync(
      path.join(revCanonicalParent, '.pi', 'agent', 'trust.json'),
      JSON.stringify({ [revCanonicalRepo]: true }),
      'utf8',
    )
    seedVelaTrustDb(path.join(revCanonicalParent, '.vela', 'vela.db'), [
      [revCanonicalRepo, 1],
    ])

    const revLocalSvc = new GitWorktreeService({
      home: revLowerHome,
      env: { PATH: process.env.PATH, HOME: revLowerHome },
    })
    const revWt = await revLocalSvc.createWorktree({
      repoPath: revCanonicalRepo,
      branchName: 'feat/case-rev',
      runSetupScript: false,
    })
    const revRemoteSvc = new GitWorktreeService({
      home: revLowerHome,
      env: { PATH: process.env.PATH, HOME: revLowerHome },
      machineExec: makeLocalExecAsRemote(revLowerHome),
    })
    for (const engine of ['agy', 'claude', 'codex', 'pi', 'vela'] as const) {
      const localRes = await revLocalSvc.prepareManagedDirectoryTrust({
        engine,
        machine: null,
        targetPath: revWt.worktreePath,
        policy: { kind: 'inherit', parentRepoPath: revLowerRepo },
      })
      expect(localRes.trusted).toBe(true)

      const remoteRes = await revRemoteSvc.prepareManagedDirectoryTrust({
        engine,
        machine: 'mac-remote',
        targetPath: revWt.worktreePath,
        policy: { kind: 'inherit', parentRepoPath: revLowerRepo },
      })
      expect(remoteRes.trusted).toBe(true)
    }

    revRemoteSvc.dispose()
    revLocalSvc.dispose()
    remoteService.dispose()
    localService.dispose()
  }, 20_000)
})
