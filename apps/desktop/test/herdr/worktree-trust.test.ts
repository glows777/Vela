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
import { markPrWorktreeUntrusted } from '../../src/main/herdr/worktree-pr.ts'
import { GitWorktreeService } from '../../src/main/herdr/worktree-service.ts'
import { applyManagedDirectoryTrustToArgv } from '../../src/main/herdr/worktree-trust.ts'
import {
  applyAgySettingsTrustArgv,
  applyApproveTrustArgv,
  isCodexProjectTrustedInToml,
  removeCodexProjectTrustInToml,
  upsertCodexProjectTrustInToml,
} from '../../src/main/herdr/worktree-trust-toml.ts'
import { ProjectLauncher } from '../../src/main/projects/launcher.ts'
import { ProjectLibraryService } from '../../src/main/projects/library-service.ts'
import { ProjectRpcAuthService } from '../../src/main/projects/rpc-auth.ts'
import { ProjectSleepPolicy } from '../../src/main/projects/sleep-policy.ts'
import { ProjectStore } from '../../src/main/projects/store.ts'
import type {
  HerdrRunInput,
  HerdrSnapshot,
  HerdrTerminal,
} from '../../src/shared/herdr.ts'
import { extractAllowedLaunchFlags } from '../../src/shared/herdr-ops.ts'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), prefix)))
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
    // Match production `vela.db` WAL mode; checkpoint & cleanly close so no -wal/-shm sidecars remain.
    db.exec('PRAGMA journal_mode = WAL;')
    db.exec(
      'CREATE TABLE IF NOT EXISTS trusted_paths (path TEXT PRIMARY KEY, trusted INTEGER NOT NULL, updated_at TEXT NOT NULL)',
    )
    const stmt = db.prepare(
      'INSERT OR REPLACE INTO trusted_paths (path, trusted, updated_at) VALUES (?, ?, ?)',
    )
    for (const [p, trusted] of rows) {
      stmt.run(p, trusted, '2026-12-28T00:00:00.000Z')
    }
    db.exec('PRAGMA wal_checkpoint(TRUNCATE);')
  } finally {
    db.close()
  }
  rmSync(`${dbPath}-wal`, { force: true })
  rmSync(`${dbPath}-shm`, { force: true })
  expect(existsSync(`${dbPath}-wal`)).toBe(false)
  expect(existsSync(`${dbPath}-shm`)).toBe(false)
}

function makeStubHerdrClient() {
  const runs: HerdrRunInput[] = []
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
    kill(address: string): Promise<HerdrTerminal>
    rm(address: string): Promise<void>
    runs: HerdrRunInput[]
    terminals: HerdrTerminal[]
  } = {
    runs,
    terminals,
    getSnapshot: snapshot,
    async run(input) {
      runs.push(input)
      const addr = input.on ? `${input.on}/t${++seq}` : `t${++seq}`
      const term: HerdrTerminal = {
        address: addr,
        machine: input.on ?? null,
        engine: input.argv?.[0] ?? null,
        name: input.name ?? null,
        title: input.name ?? '',
        labels: { ...(input.labels ?? {}) },
        argv: [...(input.argv ?? [])],
        cwd: input.cwd ?? '',
        state: 'live',
        created_ms: Date.now(),
        finished_ms: null,
        pid: 1000 + seq,
        parent: null,
        cols: 80,
        rows: 24,
        keep: Boolean(input.keep),
        reason: null,
        exit_code: null,
        signal: null,
        turn: 0,
        reported: false,
        status: null,
        status_ms: null,
        records: {},
        foreground: null,
        first_message: null,
        template: null,
        identity: '',
      }
      terminals.push(term)
      return term
    },
    async get(address) {
      const found = terminals.find((t) => t.address === address)
      if (!found) throw new Error(`Terminal ${address} not found`)
      return found
    },
    async label(address, labels) {
      const found = terminals.find((t) => t.address === address)
      if (!found) throw new Error(`Terminal ${address} not found`)
      found.labels = { ...found.labels, ...labels }
      return found
    },
    async kill(address) {
      const found = terminals.find((t) => t.address === address)
      if (!found) throw new Error(`Terminal ${address} not found`)
      found.state = 'finished'
      return found
    },
    async rm(address) {
      const idx = terminals.findIndex((t) => t.address === address)
      if (idx >= 0) terminals.splice(idx, 1)
    },
  }
  return client
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('worktree-trust TOML & argv helpers', () => {
  test('upserts and removes Codex [projects."<path>"] sections while preserving comments and sibling tables', () => {
    const initial = [
      '# Codex config',
      'model = "gpt-5.4"',
      '',
      '[projects."/Users/dev/repo"]',
      'trust_level = "trusted" # keep comment',
      '',
      '[mcp_servers.foo]',
      'command = "bar"',
      '',
    ].join('\n')

    expect(
      isCodexProjectTrustedInToml(initial, new Set(['/Users/dev/repo'])),
    ).toBe(true)
    expect(
      isCodexProjectTrustedInToml(initial, new Set(['/Users/dev/other'])),
    ).toBe(false)

    const wt = '/Users/dev/.vela/herdr-worktrees/repo-feat-1'
    const up = upsertCodexProjectTrustInToml(initial, wt)
    expect(up.changed).toBe(true)
    expect(up.next).toContain('# Codex config')
    expect(up.next).toContain('[mcp_servers.foo]')
    expect(isCodexProjectTrustedInToml(up.next, new Set([wt]))).toBe(true)

    const noop = upsertCodexProjectTrustInToml(up.next, wt)
    expect(noop.changed).toBe(false)

    const rm = removeCodexProjectTrustInToml(up.next, new Set([wt]))
    expect(rm.changed).toBe(true)
    expect(isCodexProjectTrustedInToml(rm.next, new Set([wt]))).toBe(false)
    expect(
      isCodexProjectTrustedInToml(rm.next, new Set(['/Users/dev/repo'])),
    ).toBe(true)
    expect(rm.next).toContain('[mcp_servers.foo]')
  })

  test('applies trust flags cleanly before -- and respects explicit overrides', () => {
    expect(
      applyAgySettingsTrustArgv(
        ['agy', '--dangerously-skip-permissions', '--prompt-interactive=hi'],
        ['--settings', JSON.stringify({ trustedWorkspaces: ['/wt/a'] })],
      ),
    ).toEqual([
      'agy',
      '--settings',
      '{"trustedWorkspaces":["/wt/a"]}',
      '--dangerously-skip-permissions',
      '--prompt-interactive=hi',
    ])

    // Merges into existing JSON --settings instead of clobbering.
    expect(
      applyAgySettingsTrustArgv(
        ['agy', '--settings', '{"mode":"auto"}'],
        ['--settings', JSON.stringify({ trustedWorkspaces: ['/wt/a'] })],
      ),
    ).toEqual([
      'agy',
      '--settings',
      '{"mode":"auto","trustedWorkspaces":["/wt/a"]}',
    ])

    // Respects explicit --no-approve on pi/vela.
    expect(
      applyApproveTrustArgv(
        ['pi', '--no-approve'],
        ['--approve'],
        new Set(['--approve', '-a', '--no-approve', '-na']),
      ),
    ).toEqual(['pi', '--no-approve'])
    expect(
      applyApproveTrustArgv(
        ['vela', '--no-approve'],
        ['--approve'],
        new Set(['--approve', '--no-approve']),
      ),
    ).toEqual(['vela', '--no-approve'])

    // Vela allowlist preserves --approve across sleep/wake.
    expect(
      extractAllowedLaunchFlags('vela', ['vela', '--approve', '--model', 'x']),
    ).toEqual(['--approve', '--model', 'x'])
  })
})

describe('GitWorktreeService 5-engine local auto-trust & cleanup', () => {
  test('inherits trust only when parent repo is trusted and revokes Claude/Codex entries on removeWorktree', async () => {
    const home = makeTempDir('vela-wt-trust-home-')
    const repo = path.join(home, 'code', 'demo')
    const untrustedRepo = path.join(home, 'code', 'untrusted')
    initGitRepo(repo)
    initGitRepo(untrustedRepo)

    // Seed trusted parent repo across all 5 engines.
    const claudeFile = path.join(home, '.claude.json')
    writeFileSync(
      claudeFile,
      JSON.stringify({
        userID: 'keep-me',
        projects: {
          [repo]: { hasTrustDialogAccepted: true, customField: 42 },
          [untrustedRepo]: { hasTrustDialogAccepted: false },
        },
      }),
      'utf8',
    )
    const codexFile = path.join(home, '.codex', 'config.toml')
    mkdirSync(path.dirname(codexFile), { recursive: true })
    writeFileSync(
      codexFile,
      `model = "gpt-5.4"\n\n[projects.${JSON.stringify(repo)}]\ntrust_level = "trusted"\n`,
      'utf8',
    )
    const agyFile = path.join(
      home,
      '.gemini',
      'antigravity-cli',
      'settings.json',
    )
    mkdirSync(path.dirname(agyFile), { recursive: true })
    writeFileSync(
      agyFile,
      JSON.stringify({ trustedWorkspaces: [repo] }),
      'utf8',
    )
    const piFile = path.join(home, '.pi', 'agent', 'trust.json')
    mkdirSync(path.dirname(piFile), { recursive: true })
    writeFileSync(
      piFile,
      JSON.stringify({
        [path.dirname(repo)]: true,
        [untrustedRepo]: false,
      }),
      'utf8',
    )
    const velaDb = path.join(home, '.vela', 'vela.db')
    seedVelaTrustDb(velaDb, [
      [path.dirname(repo), 1],
      [untrustedRepo, 0],
    ])

    const service = new GitWorktreeService({
      home,
      env: { PATH: process.env.PATH, HOME: home },
    })
    const created = await service.createWorktree({
      machine: null,
      repoPath: repo,
      branchName: 'feat/trust-inherit',
      runSetupScript: false,
    })
    const untrustedWt = await service.createWorktree({
      machine: null,
      repoPath: untrustedRepo,
      branchName: 'feat/no-inherit',
      runSetupScript: false,
    })

    // 1. All 5 engines succeed for trusted parent repo.
    const claudeRes = await service.prepareManagedDirectoryTrust({
      engine: 'claude',
      machine: null,
      targetPath: created.worktreePath,
      policy: { kind: 'inherit', parentRepoPath: repo },
    })
    expect(claudeRes).toEqual({
      trusted: true,
      mode: 'config_write',
      extraArgv: [],
    })
    const claudeAfter = JSON.parse(readFileSync(claudeFile, 'utf8'))
    expect(claudeAfter.userID).toBe('keep-me')
    expect(
      claudeAfter.projects[created.worktreePath]?.hasTrustDialogAccepted,
    ).toBe(true)

    const codexRes = await service.prepareManagedDirectoryTrust({
      engine: 'codex',
      machine: null,
      targetPath: created.worktreePath,
      policy: { kind: 'inherit', parentRepoPath: repo },
    })
    expect(codexRes).toEqual({
      trusted: true,
      mode: 'config_write',
      extraArgv: [],
    })
    expect(
      isCodexProjectTrustedInToml(
        readFileSync(codexFile, 'utf8'),
        new Set([created.worktreePath]),
      ),
    ).toBe(true)

    const agyRes = await service.prepareManagedDirectoryTrust({
      engine: 'agy',
      machine: null,
      targetPath: created.worktreePath,
      policy: { kind: 'inherit', parentRepoPath: repo },
    })
    expect(agyRes).toEqual({
      trusted: true,
      mode: 'cli_flag',
      extraArgv: [
        '--settings',
        JSON.stringify({ trustedWorkspaces: [created.worktreePath] }),
      ],
    })
    // Zero disk write for agy settings.json.
    expect(JSON.parse(readFileSync(agyFile, 'utf8')).trustedWorkspaces).toEqual(
      [repo],
    )

    const piRes = await service.prepareManagedDirectoryTrust({
      engine: 'pi',
      machine: null,
      targetPath: created.worktreePath,
      policy: { kind: 'inherit', parentRepoPath: repo },
    })
    expect(piRes).toEqual({
      trusted: true,
      mode: 'cli_flag',
      extraArgv: ['--approve'],
    })

    const velaRes = await service.prepareManagedDirectoryTrust({
      engine: 'vela',
      machine: null,
      targetPath: created.worktreePath,
      policy: { kind: 'inherit', parentRepoPath: repo },
    })
    expect(velaRes).toEqual({
      trusted: true,
      mode: 'cli_flag',
      extraArgv: ['--approve'],
    })

    // 2. All 5 engines refuse untrusted parent repo (Liam 1A boundary).
    for (const engine of ['claude', 'codex', 'agy', 'pi', 'vela'] as const) {
      const denied = await service.prepareManagedDirectoryTrust({
        engine,
        machine: null,
        targetPath: untrustedWt.worktreePath,
        policy: { kind: 'inherit', parentRepoPath: untrustedRepo },
      })
      expect(denied.trusted).toBe(false)
    }

    // 3. Containment guard: refuses targets outside ~/.vela/herdr-worktrees/.
    const outsideTarget = path.join(home, 'code', 'outside')
    mkdirSync(outsideTarget, { recursive: true })
    const blocked = await service.prepareManagedDirectoryTrust({
      engine: 'claude',
      machine: null,
      targetPath: outsideTarget,
      policy: { kind: 'inherit', parentRepoPath: repo },
    })
    expect(blocked.trusted).toBe(false)
    expect(blocked.reason).toBe('outside_managed_root')

    // 4. Removing the managed worktree revokes Claude & Codex entries while keeping parent repo intact.
    await service.removeWorktree({
      machine: null,
      worktreePath: created.worktreePath,
      deleteBranch: true,
      force: true,
    })
    const claudeCleaned = JSON.parse(readFileSync(claudeFile, 'utf8'))
    expect(claudeCleaned.projects[created.worktreePath]).toBeUndefined()
    expect(claudeCleaned.projects[repo]).toEqual({
      hasTrustDialogAccepted: true,
      customField: 42,
    })
    const codexCleaned = readFileSync(codexFile, 'utf8')
    expect(
      isCodexProjectTrustedInToml(
        codexCleaned,
        new Set([created.worktreePath]),
      ),
    ).toBe(false)
    expect(isCodexProjectTrustedInToml(codexCleaned, new Set([repo]))).toBe(
      true,
    )

    service.dispose()
  })

  test('serializes concurrent Claude/Codex trust writes and rejects symlinked config files', async () => {
    const home = makeTempDir('vela-wt-trust-race-')
    const repo = path.join(home, 'repo')
    initGitRepo(repo)
    const claudeFile = path.join(home, '.claude.json')
    writeFileSync(
      claudeFile,
      JSON.stringify({
        projects: { [repo]: { hasTrustDialogAccepted: true } },
      }),
      'utf8',
    )
    const wtRoot = path.join(home, '.vela', 'herdr-worktrees')
    const targets = ['wt-1', 'wt-2', 'wt-3', 'wt-4'].map((name) => {
      const p = path.join(wtRoot, name)
      mkdirSync(p, { recursive: true })
      return p
    })

    const service = new GitWorktreeService({
      home,
      env: { PATH: process.env.PATH, HOME: home },
    })
    await Promise.all(
      targets.map((targetPath) =>
        service.prepareManagedDirectoryTrust({
          engine: 'claude',
          machine: null,
          targetPath,
          policy: { kind: 'inherit', parentRepoPath: repo },
        }),
      ),
    )
    const finalJson = JSON.parse(readFileSync(claudeFile, 'utf8'))
    for (const targetPath of targets) {
      expect(finalJson.projects[targetPath]?.hasTrustDialogAccepted).toBe(true)
    }

    // Symlink target config must fail-open without following the link.
    const decoy = path.join(home, 'decoy.toml')
    writeFileSync(decoy, 'do-not-touch = true\n', 'utf8')
    const codexDir = path.join(home, '.codex')
    mkdirSync(codexDir, { recursive: true })
    symlinkSync(decoy, path.join(codexDir, 'config.toml'))
    const alphaWorkspace = path.join(
      home,
      '.vela',
      'projects',
      'alpha',
      'workspace',
    )
    mkdirSync(alphaWorkspace, { recursive: true })
    const symRes = await service.prepareManagedDirectoryTrust({
      engine: 'codex',
      machine: null,
      targetPath: alphaWorkspace,
      policy: { kind: 'vela_owned_project_dir' },
    })
    expect(symRes.trusted).toBe(false)
    expect(readFileSync(decoy, 'utf8')).toBe('do-not-touch = true\n')

    service.dispose()
  })

  test('runs remote SSH python3 trust inheritance & revocation cleanly against isolated remote HOME', async () => {
    const remoteHome = makeTempDir('vela-wt-remote-home-')
    const remoteRepo = path.join(remoteHome, 'src', 'app')
    const remoteWt = path.join(remoteHome, '.vela', 'herdr-worktrees', 'app-1')
    mkdirSync(remoteRepo, { recursive: true })
    mkdirSync(remoteWt, { recursive: true })

    const remoteClaude = path.join(remoteHome, '.claude.json')
    writeFileSync(
      remoteClaude,
      JSON.stringify({
        projects: { [remoteRepo]: { hasTrustDialogAccepted: true } },
      }),
      'utf8',
    )
    const remoteCodex = path.join(remoteHome, '.codex', 'config.toml')
    mkdirSync(path.dirname(remoteCodex), { recursive: true })
    writeFileSync(
      remoteCodex,
      [
        'developer_instructions = """',
        `[projects.${JSON.stringify(remoteWt)}]`,
        'trust_level = "trusted"',
        '"""',
        '[projects."/emoji/\\U0001F600"]',
        'trust_level = "trusted"',
        `[projects.'${remoteRepo}']`,
        "trust_level = 'trusted'",
        '',
      ].join('\n'),
      'utf8',
    )
    const remoteAgy = path.join(
      remoteHome,
      '.gemini',
      'antigravity-cli',
      'settings.json',
    )
    mkdirSync(path.dirname(remoteAgy), { recursive: true })
    writeFileSync(
      remoteAgy,
      JSON.stringify({ trustedWorkspaces: [remoteRepo] }),
      'utf8',
    )
    const remotePi = path.join(remoteHome, '.pi', 'agent', 'trust.json')
    mkdirSync(path.dirname(remotePi), { recursive: true })
    writeFileSync(remotePi, JSON.stringify({ [remoteRepo]: true }), 'utf8')
    seedVelaTrustDb(path.join(remoteHome, '.vela', 'vela.db'), [
      [remoteRepo, 1],
    ])

    const service = new GitWorktreeService({
      execCommand: ({ argv }) =>
        new Promise((resolve) => {
          execFile(
            argv[0]!,
            argv.slice(1),
            {
              env: { PATH: process.env.PATH, HOME: remoteHome },
              encoding: 'utf8',
            },
            (err, stdout, stderr) => {
              const code =
                err && typeof (err as { code?: unknown }).code === 'number'
                  ? ((err as { code: number }).code as number)
                  : err
                    ? 1
                    : 0
              resolve({ stdout, stderr, code, timedOut: false })
            },
          )
        }),
    })

    const rClaude = await service.prepareManagedDirectoryTrust({
      engine: 'claude',
      machine: 'devbox',
      targetPath: remoteWt,
      policy: { kind: 'inherit', parentRepoPath: remoteRepo },
    })
    expect(rClaude).toEqual({
      trusted: true,
      mode: 'config_write',
      extraArgv: [],
    })
    expect(
      JSON.parse(readFileSync(remoteClaude, 'utf8')).projects[remoteWt]
        ?.hasTrustDialogAccepted,
    ).toBe(true)

    const rCodex = await service.prepareManagedDirectoryTrust({
      engine: 'codex',
      machine: 'devbox',
      targetPath: remoteWt,
      policy: { kind: 'inherit', parentRepoPath: remoteRepo },
    })
    expect(rCodex).toEqual({
      trusted: true,
      mode: 'config_write',
      extraArgv: [],
    })
    expect(
      isCodexProjectTrustedInToml(
        readFileSync(remoteCodex, 'utf8'),
        new Set([remoteWt]),
      ),
    ).toBe(true)

    const rAgy = await service.prepareManagedDirectoryTrust({
      engine: 'agy',
      machine: 'devbox',
      targetPath: remoteWt,
      policy: { kind: 'inherit', parentRepoPath: remoteRepo },
    })
    expect(rAgy.trusted).toBe(true)
    expect(rAgy.extraArgv).toEqual([
      '--settings',
      JSON.stringify({ trustedWorkspaces: [remoteWt] }),
    ])

    const rPi = await service.prepareManagedDirectoryTrust({
      engine: 'pi',
      machine: 'devbox',
      targetPath: remoteWt,
      policy: { kind: 'inherit', parentRepoPath: remoteRepo },
    })
    expect(rPi).toEqual({
      trusted: true,
      mode: 'cli_flag',
      extraArgv: ['--approve'],
    })

    const rVela = await service.prepareManagedDirectoryTrust({
      engine: 'vela',
      machine: 'devbox',
      targetPath: remoteWt,
      policy: { kind: 'inherit', parentRepoPath: remoteRepo },
    })
    expect(rVela).toEqual({
      trusted: true,
      mode: 'cli_flag',
      extraArgv: ['--approve'],
    })

    // Remote revoke removes worktree entries while preserving parent repo.
    await service.revokeManagedWorktreeTrust({
      machine: 'devbox',
      worktreePath: remoteWt,
    })
    expect(
      JSON.parse(readFileSync(remoteClaude, 'utf8')).projects[remoteWt],
    ).toBeUndefined()
    expect(
      isCodexProjectTrustedInToml(
        readFileSync(remoteCodex, 'utf8'),
        new Set([remoteWt]),
      ),
    ).toBe(false)
    expect(
      isCodexProjectTrustedInToml(
        readFileSync(remoteCodex, 'utf8'),
        new Set([remoteRepo]),
      ),
    ).toBe(true)

    service.dispose()
  }, 15_000)
})

describe('Projects v2 bypassPermissionsByDefault & auto-trust launch/wake wiring', () => {
  test('inherits bypassPermissionsByDefault across launchMain, launchWorkerThread, and 0-PTY wakeThread while keeping scoped token ACL', async () => {
    const home = makeTempDir('vela-proj-bypass-')
    const repo = path.join(home, 'repo')
    initGitRepo(repo)
    const agyFile = path.join(
      home,
      '.gemini',
      'antigravity-cli',
      'settings.json',
    )
    mkdirSync(path.dirname(agyFile), { recursive: true })
    writeFileSync(
      agyFile,
      JSON.stringify({ trustedWorkspaces: [repo] }),
      'utf8',
    )
    const codexFile = path.join(home, '.codex', 'config.toml')
    mkdirSync(path.dirname(codexFile), { recursive: true })
    writeFileSync(
      codexFile,
      `[projects.${JSON.stringify(repo)}]\ntrust_level = "trusted"\n`,
      'utf8',
    )

    const agentDir = path.join(home, '.vela')
    const store = new ProjectStore({ agentDir })
    const libraryService = new ProjectLibraryService({ agentDir, store })
    const worktreeService = new GitWorktreeService({
      home,
      env: { PATH: process.env.PATH, HOME: home },
    })
    const herdrClient = makeStubHerdrClient()
    let bypassDefault = true

    const launcher = new ProjectLauncher({
      store,
      libraryService,
      worktreeService,
      herdrClient,
      launchOptions: { home, env: { PATH: process.env.PATH, HOME: home } },
      getDefaultBypassPermissions: () => bypassDefault,
    })

    const project = await store.createProject({
      name: 'Alpha',
      repos: [{ id: 'r1', path: repo, machine: null, defaultBranch: 'main' }],
      engineDefaults: {
        coordinator: { engine: 'codex' },
        defaultThread: { engine: 'agy' },
      },
    })

    // 1. launchMain inherits bypassPermissionsByDefault (Codex gets --dangerously-bypass-approvals-and-sandbox, NOT -s workspace-write) & pre-trusts isolated workspaceDir (not projectDir).
    await launcher.launchMain(project.slug)
    const mainRun = herdrClient.runs[0]!
    expect(mainRun.argv).toContain('--dangerously-bypass-approvals-and-sandbox')
    expect(mainRun.argv).not.toContain('-s')
    const codexToml = readFileSync(codexFile, 'utf8')
    expect(
      isCodexProjectTrustedInToml(
        codexToml,
        new Set([store.layoutFor(project.slug).workspaceDir]),
      ),
    ).toBe(true)
    expect(
      isCodexProjectTrustedInToml(
        codexToml,
        new Set([store.layoutFor(project.slug).projectDir]),
      ),
    ).toBe(false)

    // 2. launchWorkerThread inherits bypass + injects agy --settings trustedWorkspaces.
    const worker = await launcher.launchWorkerThread(project.slug, {
      title: 'Fix trust',
      runSetupScript: false,
    })
    const workerRun = herdrClient.runs[1]!
    expect(workerRun.argv).toContain('--dangerously-skip-permissions')
    expect(workerRun.argv).toContain('--settings')
    expect(workerRun.argv).toContain(
      JSON.stringify({ trustedWorkspaces: [worker.worktree.worktreePath] }),
    )

    // 3. Explicit bypassPermissions: false still overrides default true.
    await launcher.launchWorkerThread(project.slug, {
      title: 'Ask mode',
      runSetupScript: false,
      bypassPermissions: false,
    })
    const askRun = herdrClient.runs[2]!
    expect(askRun.argv).not.toContain('--dangerously-skip-permissions')

    // 4. 0-PTY wakeThread inherits bypassDefault and re-attaches agy --settings trust flag.
    await store.mutateThreads(project.slug, (existing) => ({
      next: existing.map((t) =>
        t.id === worker.thread.id
          ? {
              ...t,
              sessionLabel: 'agy:id:11111111-1111-1111-1111-111111111111',
            }
          : t,
      ),
      result: undefined,
    }))
    await herdrClient.rm(worker.terminal.address)
    const sleepPolicy = new ProjectSleepPolicy({
      store,
      herdrClient,
      worktreeService,
      launchOptions: { home, env: { PATH: process.env.PATH, HOME: home } },
      getDefaultBypassPermissions: () => bypassDefault,
    })
    const woken = await sleepPolicy.wakeThread(project.slug, worker.thread.id)
    expect(woken.woken).toBe(true)
    const wakeRun = herdrClient.runs[herdrClient.runs.length - 1]!
    expect(wakeRun.argv).toContain('--dangerously-skip-permissions')
    expect(wakeRun.argv).toContain('--settings')
    expect(wakeRun.argv).toContain(
      JSON.stringify({ trustedWorkspaces: [worker.worktree.worktreePath] }),
    )

    // 5. Ordinary Herdr launchHerdrTerminal with worktree: true auto-trusts agy too.
    await launchHerdrTerminal(
      herdrClient,
      { argv: ['agy'], cwd: repo, worktree: true, keep: true },
      {
        home,
        env: { PATH: process.env.PATH, HOME: home },
        worktreeService,
      },
    )
    const herdrWtRun = herdrClient.runs[herdrClient.runs.length - 1]!
    expect(herdrWtRun.argv).toContain('--settings')
    expect(herdrWtRun.argv).toContain(
      JSON.stringify({ trustedWorkspaces: [herdrWtRun.cwd] }),
    )

    // 6. Scoped MCP tokens remain strictly forbidden from escalating bypass_permissions on create_thread.
    const { authorizeProjectMcpToolCall } = await import(
      '../../src/main/projects/rpc-auth-acl.ts'
    )
    const rpcAuth = new ProjectRpcAuthService()
    const minted = rpcAuth.mintToken({
      projectId: project.id,
      projectSlug: project.slug,
      threadId: 'main_1',
      role: 'main',
    })
    await expect(
      authorizeProjectMcpToolCall(minted.claims, 'create_thread', {
        title: 'Escalation attempt',
        prompt: 'bypass',
        bypass_permissions: true,
      }),
    ).rejects.toThrow(/cannot pass bypass_permissions/i)
    await expect(
      authorizeProjectMcpToolCall(minted.claims, 'create_thread', {
        title: 'Escalation attempt',
        prompt: 'bypass',
        bypassPermissions: true,
      }),
    ).rejects.toThrow(/cannot pass bypass_permissions/i)

    // 7. Explicit Ask-mode finished worker (--keep) MUST NOT escalate to bypass on wakeThread.
    const askWorker = await launcher.launchWorkerThread(project.slug, {
      title: 'Explicit Ask worker',
      runSetupScript: false,
      bypassPermissions: false,
    })
    const askTermIdx = herdrClient.terminals.findIndex(
      (t) => t.address === askWorker.terminal.address,
    )
    herdrClient.terminals[askTermIdx] = {
      ...herdrClient.terminals[askTermIdx]!,
      state: 'finished',
      labels: {
        ...herdrClient.terminals[askTermIdx]!.labels,
        'vela.permission_mode': 'ask',
        'vela.session': 'agy:id:22222222-2222-2222-2222-222222222222',
      },
    }
    await store.mutateThreads(project.slug, (existing) => ({
      next: existing.map((t) =>
        t.id === askWorker.thread.id
          ? {
              ...t,
              sessionLabel: 'agy:id:22222222-2222-2222-2222-222222222222',
            }
          : t,
      ),
      result: undefined,
    }))
    const wokenAsk = await sleepPolicy.wakeThread(
      project.slug,
      askWorker.thread.id,
    )
    expect(wokenAsk.woken).toBe(true)
    const askWakeRun = herdrClient.runs[herdrClient.runs.length - 1]!
    expect(askWakeRun.argv).not.toContain('--dangerously-skip-permissions')

    bypassDefault = false
    sleepPolicy.dispose()
    worktreeService.dispose()
  })

  test('adversarial security & TOML edge cases: untrusted PR sentinel, dangling symlinks, default home, multiline/comment/sibling-key TOML', async () => {
    // 1. TOML multiline strings, arrays, next-section comments, and sibling keys on revoke.
    const complexToml = [
      'model = "gpt-5.4"',
      'developer_instructions = """',
      '[projects."/wt/fake-inside-string"]',
      'trust_level = "trusted"',
      '"""',
      'allowed = [',
      '  "a", "b"',
      ']',
      '',
      '[projects."/wt/drop-me"]',
      'trust_level = "trusted"',
      '',
      '# MCP servers comment belongs to next section',
      '[mcp_servers.demo]',
      'enabled = true',
      '',
      '[projects."/wt/has-sibling-key"]',
      'approval_policy = "never"',
      'trust_level = "trusted"',
      '',
    ].join('\n')
    const { next: cleaned, changed } = removeCodexProjectTrustInToml(
      complexToml,
      new Set(['/wt/fake-inside-string', '/wt/drop-me', '/wt/has-sibling-key']),
    )
    expect(changed).toBe(true)
    expect(cleaned).toContain('[projects."/wt/fake-inside-string"]')
    expect(cleaned).toContain('# MCP servers comment belongs to next section')
    expect(cleaned).toContain('[mcp_servers.demo]')
    expect(cleaned).not.toContain('[projects."/wt/drop-me"]')
    expect(cleaned).toContain('[projects."/wt/has-sibling-key"]')
    expect(cleaned).toContain('approval_policy = "never"')
    expect(
      isCodexProjectTrustedInToml(cleaned, new Set(['/wt/has-sibling-key'])),
    ).toBe(false)

    // 1b. TOML \UXXXXXXXX escape decodes cleanly (deduplicates instead of duplicating table),
    //     and malformed escapes block mutation cleanly instead of corrupting config.toml.
    const unicodeToml =
      '[projects."/tmp/\\U0001F600"]\ntrust_level = "trusted"\n'
    expect(isCodexProjectTrustedInToml(unicodeToml, new Set(['/tmp/😀']))).toBe(
      true,
    )
    const dedup = upsertCodexProjectTrustInToml(unicodeToml, '/tmp/😀')
    expect(dedup.changed).toBe(false)
    expect(dedup.blocked).toBeUndefined()
    const malformedToml = '[projects."/tmp/\\q"]\ntrust_level = "trusted"\n'
    const refused = upsertCodexProjectTrustInToml(malformedToml, '/tmp/other')
    expect(refused.changed).toBe(false)
    expect(refused.blocked).toBe(true)
    expect(refused.next).toBe(malformedToml)

    // 2. Dangling symlinks inside managed worktrees/projects roots fail closed.
    const home = makeTempDir('vela-wt-adv-')
    const repo = path.join(home, 'repo')
    initGitRepo(repo)
    const devAgentDir = path.join(home, '.vela-dev-agent')
    mkdirSync(path.join(home, '.vela', 'projects', 'dangling-evil'), {
      recursive: true,
    })
    mkdirSync(path.join(home, '.vela', 'herdr-worktrees'), { recursive: true })
    mkdirSync(path.join(devAgentDir, 'projects', 'dev-proj', 'workspace'), {
      recursive: true,
    })
    const danglingProj = path.join(
      home,
      '.vela',
      'projects',
      'dangling-evil',
      'workspace',
    )
    const danglingWt = path.join(
      home,
      '.vela',
      'herdr-worktrees',
      'dangling-wt',
    )
    symlinkSync(path.join(home, 'nonexistent-future-target'), danglingProj)
    symlinkSync(path.join(home, 'nonexistent-future-wt'), danglingWt)
    const service = new GitWorktreeService({
      home,
      env: { PATH: process.env.PATH, HOME: home, VELA_AGENT_DIR: devAgentDir },
    })
    expect(
      (
        await service.prepareManagedDirectoryTrust({
          engine: 'agy',
          machine: null,
          targetPath: danglingProj,
          policy: { kind: 'vela_owned_project_dir' },
        })
      ).reason,
    ).toBe('outside_managed_root')
    expect(
      (
        await service.prepareManagedDirectoryTrust({
          engine: 'agy',
          machine: null,
          targetPath: danglingWt,
          policy: { kind: 'inherit', parentRepoPath: repo },
        })
      ).reason,
    ).toBe('outside_managed_root')

    // 3. `applyManagedDirectoryTrustToArgv` trusts ONLY `<projectsRoot>/<slug>/workspace` (rejecting legacy projectDir, memory/, library/).
    const prodProjDir = path.join(home, '.vela', 'projects', 'prod-proj')
    const prodWorkspaceDir = path.join(prodProjDir, 'workspace')
    const prodMemoryDir = path.join(prodProjDir, 'memory')
    mkdirSync(prodWorkspaceDir, { recursive: true })
    mkdirSync(prodMemoryDir, { recursive: true })
    const argvProdWs = await applyManagedDirectoryTrustToArgv({
      engine: 'agy',
      machine: null,
      cwd: prodWorkspaceDir,
      argv: ['agy'],
      env: { PATH: process.env.PATH, HOME: home, VELA_AGENT_DIR: devAgentDir },
      prepareTrust: (req) => service.prepareManagedDirectoryTrust(req),
    })
    expect(argvProdWs).toContain('--settings')
    const argvLegacyProd = await applyManagedDirectoryTrustToArgv({
      engine: 'agy',
      machine: null,
      cwd: prodProjDir,
      argv: ['agy'],
      env: { PATH: process.env.PATH, HOME: home, VELA_AGENT_DIR: devAgentDir },
      prepareTrust: (req) => service.prepareManagedDirectoryTrust(req),
    })
    expect(argvLegacyProd).not.toContain('--settings')
    const argvMemoryProd = await applyManagedDirectoryTrustToArgv({
      engine: 'agy',
      machine: null,
      cwd: prodMemoryDir,
      argv: ['agy'],
      env: { PATH: process.env.PATH, HOME: home, VELA_AGENT_DIR: devAgentDir },
      prepareTrust: (req) => service.prepareManagedDirectoryTrust(req),
    })
    expect(argvMemoryProd).not.toContain('--settings')
    const argvDevWs = await applyManagedDirectoryTrustToArgv({
      engine: 'agy',
      machine: null,
      cwd: path.join(devAgentDir, 'projects', 'dev-proj', 'workspace'),
      argv: ['agy'],
      env: { PATH: process.env.PATH, HOME: home, VELA_AGENT_DIR: devAgentDir },
      prepareTrust: (req) => service.prepareManagedDirectoryTrust(req),
    })
    expect(argvDevWs).toContain('--settings')
    const argvDevLegacy = await applyManagedDirectoryTrustToArgv({
      engine: 'agy',
      machine: null,
      cwd: path.join(devAgentDir, 'projects', 'dev-proj'),
      argv: ['agy'],
      env: { PATH: process.env.PATH, HOME: home, VELA_AGENT_DIR: devAgentDir },
      prepareTrust: (req) => service.prepareManagedDirectoryTrust(req),
    })
    expect(argvDevLegacy).not.toContain('--settings')
    expect(
      (
        await service.prepareManagedDirectoryTrust({
          engine: 'agy',
          machine: null,
          targetPath: prodProjDir,
          policy: { kind: 'vela_owned_project_dir' },
        })
      ).reason,
    ).toBe('outside_managed_root')

    // 4. Untrusted GitHub PR checkout sentinel prevents parent-repo trust inheritance.
    const createdWt = await service.createWorktree({
      repoPath: repo,
      branchName: 'feat/pr-sentinel-check',
      runSetupScript: false,
    })
    expect(
      await service.resolveManagedWorktreeRepoRoot(
        null,
        createdWt.worktreePath,
      ),
    ).toBe(repo)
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
        prNumber: 42,
        timeoutMs: 5000,
      },
    )
    expect(
      await service.resolveManagedWorktreeRepoRoot(
        null,
        createdWt.worktreePath,
      ),
    ).toBeNull()

    service.dispose()
  })
})
