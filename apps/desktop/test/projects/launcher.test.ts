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
import {
  buildLaunchContextString,
  VELA_PROJECT_MAIN_CONTEXT,
  VELA_PROJECT_THREAD_CONTEXT,
} from '../../src/main/herdr/host-context.ts'
import { GitWorktreeService } from '../../src/main/herdr/worktree-service.ts'
import {
  buildProjectEngineArgv,
  ENGINE_CLI_CAPABILITIES,
  normalizeProjectTerminalAddress,
  type ProjectHerdrClient,
  ProjectLauncher,
} from '../../src/main/projects/launcher.ts'
import { ProjectLibraryService } from '../../src/main/projects/library-service.ts'
import { physicalPath } from '../../src/main/projects/paths.ts'
import { ProjectStore } from '../../src/main/projects/store.ts'
import type {
  HerdrRunInput,
  HerdrSnapshot,
  HerdrTerminal,
} from '../../src/shared/herdr.ts'
import {
  PROJECT_GIT_BRANCH_LABEL_KEY,
  PROJECT_ID_LABEL_KEY,
  PROJECT_LABEL_KEY,
  PROJECT_ROLE_LABEL_KEY,
  PROJECT_THREAD_LABEL_KEY,
} from '../../src/shared/projects.ts'

const scratchDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  scratchDirs.push(dir)
  return dir
}

function initGitRepo(name = 'repo'): string {
  const dir = makeTempDir(`vela-launch-${name}-`)
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], {
    cwd: dir,
  })
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir })
  writeFileSync(join(dir, 'README.md'), '# demo\n')
  execFileSync('git', ['add', 'README.md'], { cwd: dir })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir })
  return physicalPath(dir)
}

function makeFakeHerdrClient() {
  let seq = 1
  const terminals = new Map<string, HerdrTerminal>()
  const runCalls: HerdrRunInput[] = []
  const labelCalls: Array<{
    terminal: string
    labels: Record<string, string>
  }> = []
  const killCalls: string[] = []
  const rmCalls: string[] = []
  let failNextRun: Error | null = null

  const getSnapshot = (): HerdrSnapshot => ({
    connection: 'connected',
    socketPath: '/tmp/isolated-test-hc.sock',
    version: '0.1.23',
    coreName: 'local',
    features: [],
    terminals: [...terminals.values()],
    machines: [],
    docs: {},
    templates: [],
    herdrAppAvailable: true,
    sessionTitles: {},
  })

  const client: ProjectHerdrClient = {
    getSnapshot,
    async run(input: HerdrRunInput): Promise<HerdrTerminal> {
      runCalls.push(input)
      if (failNextRun) {
        const err = failNextRun
        failNextRun = null
        throw err
      }
      const pane = `t${seq++}`
      const address = input.on ? `${input.on}/${pane}` : pane
      const term: HerdrTerminal = {
        address,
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
        pid: 4200 + seq,
        parent: null,
        cols: 120,
        rows: 40,
        keep: input.keep === true,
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
      terminals.set(address, term)
      return term
    },
    async get(terminal: string): Promise<HerdrTerminal> {
      const found = terminals.get(terminal)
      if (!found) throw new Error(`Terminal not found: ${terminal}`)
      return found
    },
    async label(
      terminal: string,
      labels: Record<string, string>,
    ): Promise<HerdrTerminal> {
      labelCalls.push({ terminal, labels })
      const existing = terminals.get(terminal)
      if (!existing) throw new Error(`Terminal not found: ${terminal}`)
      const nextLabels = { ...existing.labels }
      for (const [k, v] of Object.entries(labels)) {
        if (v === '') delete nextLabels[k]
        else nextLabels[k] = v
      }
      const updated = { ...existing, labels: nextLabels }
      terminals.set(terminal, updated)
      return updated
    },
    async kill(terminal: string): Promise<HerdrTerminal> {
      killCalls.push(terminal)
      const existing = terminals.get(terminal)
      if (!existing) throw new Error(`Terminal not found: ${terminal}`)
      const updated = { ...existing, state: 'finished', exit_code: 0 }
      terminals.set(terminal, updated)
      return updated
    },
    async rm(terminal: string): Promise<void> {
      rmCalls.push(terminal)
      terminals.delete(terminal)
    },
  }

  return {
    client,
    terminals,
    runCalls,
    labelCalls,
    killCalls,
    rmCalls,
    setFailNextRun: (err: Error) => {
      failNextRun = err
    },
  }
}

afterEach(() => {
  while (scratchDirs.length > 0) {
    rmSync(scratchDirs.pop()!, { recursive: true, force: true })
  }
})

describe('ProjectLauncher (Main, Worker, and Move to Project adoption)', () => {
  test('builds verified engine CLI flags for all 5 engines without prompt-cache prefix drift', () => {
    expect(ENGINE_CLI_CAPABILITIES.claude.supportsAddDir).toBe(true)
    expect(ENGINE_CLI_CAPABILITIES.codex.supportsAddDir).toBe(true)
    expect(ENGINE_CLI_CAPABILITIES.agy.supportsAddDir).toBe(true)
    expect(ENGINE_CLI_CAPABILITIES.pi.supportsAddDir).toBe(false)
    expect(ENGINE_CLI_CAPABILITIES.vela.supportsAddDir).toBe(false)

    // Claude: repeatable --add-dir, --model, --effort, and `--` before prompt
    expect(
      buildProjectEngineArgv({
        target: {
          engine: 'claude',
          model: 'claude-sonnet-4-6',
          effort: 'high',
        },
        mountDirs: ['/repo-a', '/repo-b'],
        initialPrompt: 'Plan work',
      }),
    ).toEqual({
      argv: [
        'claude',
        '--model',
        'claude-sonnet-4-6',
        '--effort',
        'high',
        '--add-dir',
        '/repo-a',
        '--add-dir',
        '/repo-b',
        '--',
        'Plan work',
      ],
      nativeMountedDirs: ['/repo-a', '/repo-b'],
      unmountedDirs: [],
    })

    // Codex: -m, -c model_reasoning_effort="...", -s workspace-write when mounting --add-dir without bypassPermissions
    expect(
      buildProjectEngineArgv({
        target: { engine: 'codex', model: 'gpt-5.4', effort: 'xhigh' },
        mountDirs: ['/repo-a'],
      }),
    ).toEqual({
      argv: [
        'codex',
        '-m',
        'gpt-5.4',
        '-c',
        'model_reasoning_effort="xhigh"',
        '-s',
        'workspace-write',
        '--add-dir',
        '/repo-a',
      ],
      nativeMountedDirs: ['/repo-a'],
      unmountedDirs: [],
    })

    // Codex with bypassPermissions=true omits -s workspace-write so prepareCodexLaunch applies bypass flag cleanly
    expect(
      buildProjectEngineArgv({
        target: { engine: 'codex' },
        mountDirs: ['/repo-a'],
        bypassPermissions: true,
      }).argv,
    ).toEqual(['codex', '--add-dir', '/repo-a'])

    // Codex with no mountDirs omits -s workspace-write
    expect(
      buildProjectEngineArgv({
        target: { engine: 'codex' },
        mountDirs: [],
      }).argv,
    ).toEqual(['codex'])

    // AGY: repeatable --add-dir, --model, --effort, --prompt-interactive=...
    expect(
      buildProjectEngineArgv({
        target: { engine: 'agy', model: 'gemini-3', effort: 'medium' },
        mountDirs: ['/repo-a', '/docs'],
        initialPrompt: 'Inspect',
      }).argv,
    ).toEqual([
      'agy',
      '--model',
      'gemini-3',
      '--effort',
      'medium',
      '--add-dir',
      '/repo-a',
      '--add-dir',
      '/docs',
      '--prompt-interactive=Inspect',
    ])

    // Pi & Vela: NO --add-dir flag; paths returned in unmountedDirs for bootstrap message
    expect(
      buildProjectEngineArgv({
        target: { engine: 'pi', model: 'anthropic/sonnet', effort: 'high' },
        mountDirs: ['/repo-a'],
      }),
    ).toEqual({
      argv: ['pi', '--model', 'anthropic/sonnet', '--thinking', 'high'],
      nativeMountedDirs: [],
      unmountedDirs: ['/repo-a'],
    })
    expect(
      buildProjectEngineArgv({
        target: { engine: 'vela', effort: 'low' },
        mountDirs: ['/repo-a'],
      }),
    ).toEqual({
      argv: ['vela', '--thinking', 'low'],
      nativeMountedDirs: [],
      unmountedDirs: ['/repo-a'],
    })
  })

  test('launches Main Coordinator in isolated project cwd with --add-dir mounts, headless --keep, labels, and env', async () => {
    const agentDir = makeTempDir('vela-main-agent-')
    const fakeHome = makeTempDir('vela-main-home-')
    const localRepo = initGitRepo('local')
    const linkedDir = makeTempDir('vela-main-linked-')
    const brokenLinkedDir = makeTempDir('vela-main-broken-')
    const store = new ProjectStore({ agentDir, env: {} })
    const libraryService = new ProjectLibraryService({ store })
    const worktreeService = new GitWorktreeService({ home: fakeHome })
    const herdr = makeFakeHerdrClient()
    let herdrAppInvoked = false

    const launcher = new ProjectLauncher({
      store,
      libraryService,
      worktreeService,
      herdrClient: herdr.client,
      launchOptions: {
        home: fakeHome,
        env: {},
        runHerdrAppCommand: async () => {
          herdrAppInvoked = true
          return { stdout: '{"terminal":"wrong"}', stderr: '' }
        },
      },
      remoteApiProvider: ({ project, role }) => ({
        apiUrl: `http://100.64.0.1:4123/projects/${project.slug}`,
        token: `tok_${role}`,
      }),
    })

    const proj = await store.createProject({
      name: 'Vela Core',
      repos: [
        {
          id: 'repo-local',
          path: localRepo,
          machine: null,
          defaultBranch: 'main',
        },
        {
          id: 'repo-mbp',
          path: '/Users/dev/Vela',
          machine: 'mbp',
          defaultBranch: 'main',
        },
      ],
      engineDefaults: {
        coordinator: {
          engine: 'claude',
          model: 'claude-sonnet-4-6',
          effort: 'high',
        },
        defaultThread: { engine: 'codex' },
      },
    })

    await libraryService.linkLocalFolder(proj.slug, { hostPath: linkedDir })
    await libraryService.linkLocalFolder(proj.slug, {
      hostPath: brokenLinkedDir,
    })
    rmSync(brokenLinkedDir, { recursive: true, force: true })

    // 1. Native --add-dir engine (claude)
    const launched = await launcher.launchMain(proj.slug)
    const layout = store.layoutFor(proj.slug)

    expect(herdrAppInvoked).toBe(false)
    expect(launched.terminal.cwd).toBe(layout.workspaceDir)
    expect(launched.terminal.cwd).not.toBe(layout.projectDir)
    expect(launched.terminal.cwd).not.toBe(localRepo)
    expect(launched.terminal.keep).toBe(true)
    expect(launched.terminal.labels[PROJECT_LABEL_KEY]).toBe(proj.slug)
    expect(launched.terminal.labels[PROJECT_ROLE_LABEL_KEY]).toBe('main')
    expect(launched.terminal.labels[PROJECT_THREAD_LABEL_KEY]).toBe(
      launched.threadId,
    )
    expect(launched.terminal.labels[PROJECT_ID_LABEL_KEY]).toBe(proj.id)
    expect(launched.terminal.labels['herdr.space']).toBeUndefined()

    expect(launched.env).toEqual({
      VELA_PROJECT_ID: proj.id,
      VELA_PROJECT_SLUG: proj.slug,
      VELA_THREAD_ID: launched.threadId,
      VELA_PROJECT_ROLE: 'main',
      VELA_PROJECT_SOCK: store.root.projectsSockFile,
      VELA_PROJECT_API: `http://100.64.0.1:4123/projects/${proj.slug}`,
      VELA_PROJECT_TOKEN: 'tok_main',
    })

    // Only existing local repo + live linked folder + libraryDir mounted via --add-dir; projectDir/memoryDir never mounted; broken linked skipped; remote repo in bootstrapContext
    expect(launched.bootstrapContext.nativeMountedDirs).toEqual([
      physicalPath(localRepo),
      physicalPath(linkedDir),
      physicalPath(layout.libraryDir),
    ])
    expect(launched.bootstrapContext.nativeMountedDirs).not.toContain(
      physicalPath(layout.projectDir),
    )
    expect(launched.bootstrapContext.nativeMountedDirs).not.toContain(
      physicalPath(layout.memoryDir),
    )
    expect(launched.bootstrapContext.bootstrapContextDirs.repos).toEqual([
      {
        id: 'repo-mbp',
        path: '/Users/dev/Vela',
        machine: 'mbp',
        defaultBranch: 'main',
      },
    ])
    expect(launched.project.mainTerminalAddress).toBe(launched.terminal.address)

    // 2. Engine without --add-dir (`pi`): 0 --add-dir flags, all repos & linked folders returned in bootstrapContext
    const piMain = await launcher.launchMain(proj.slug, {
      engineOverride: { engine: 'pi', effort: 'medium' },
    })
    expect(piMain.argv).not.toContain('--add-dir')
    expect(piMain.bootstrapContext.nativeMountedDirs).toEqual([])
    expect(piMain.bootstrapContext.bootstrapContextDirs.repos).toHaveLength(2)
    expect(
      piMain.bootstrapContext.bootstrapContextDirs.linkedFolders.map(
        (f) => f.hostPath,
      ),
    ).toEqual([physicalPath(linkedDir)])

    worktreeService.dispose()
  })

  test('launches local and remote SSH Worker Threads with isolated worktrees and rolls back cleanly on launch failure', async () => {
    const agentDir = makeTempDir('vela-wt-agent-')
    const fakeHome = makeTempDir('vela-wt-home-')
    const localRepo = initGitRepo('worker')
    const store = new ProjectStore({ agentDir, env: {} })
    const libraryService = new ProjectLibraryService({ store })

    const remoteWorktreePath = '/Users/dev/.vela/herdr-worktrees/remote-wt-1'
    const remoteExecCommands: Array<{
      machine: string | null
      argv: readonly string[]
    }> = []

    const worktreeService = new GitWorktreeService({
      home: fakeHome,
      execCommand: async (input) => {
        remoteExecCommands.push({ machine: input.machine, argv: input.argv })
        if (input.machine === null) {
          // Delegate local commands to real git!
          const { execFile } = await import('node:child_process')
          return await new Promise((resolveCmd) => {
            execFile(
              input.argv[0]!,
              [...input.argv.slice(1)],
              { cwd: input.cwd || undefined, encoding: 'utf8' },
              (err, stdout, stderr) => {
                resolveCmd({
                  stdout: stdout ?? '',
                  stderr: stderr ?? (err ? err.message : ''),
                  code: err ? 1 : 0,
                  timedOut: false,
                })
              },
            )
          })
        }
        // Remote SSH mock on `mbp`
        const cmd = input.argv.join(' ')
        if (cmd.includes('rev-parse --show-toplevel')) {
          return {
            stdout: '/Users/dev/Vela\n',
            stderr: '',
            code: 0,
            timedOut: false,
          }
        }
        if (cmd.includes('rev-parse --verify')) {
          return {
            stdout: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n',
            stderr: '',
            code: 0,
            timedOut: false,
          }
        }
        if (cmd.includes('herdr-worktrees')) {
          return {
            stdout: '/Users/dev/.vela/herdr-worktrees\n',
            stderr: '',
            code: 0,
            timedOut: false,
          }
        }
        if (cmd.includes('worktree add')) {
          return { stdout: '', stderr: '', code: 0, timedOut: false }
        }
        return {
          stdout: '__VELA_WORKTREE_SETUP_MISSING_96__\n',
          stderr: '',
          code: 96,
          timedOut: false,
        }
      },
    })

    const herdr = makeFakeHerdrClient()
    const launcher = new ProjectLauncher({
      store,
      libraryService,
      worktreeService,
      herdrClient: herdr.client,
      launchOptions: { home: fakeHome, env: {} },
      remoteApiProvider: ({ machine, threadId }) =>
        machine
          ? {
              apiUrl: 'https://controller.tailnet:4123/projects',
              token: `scoped_${threadId}`,
            }
          : null,
    })

    const proj = await store.createProject({
      name: 'Multi Host',
      repos: [
        {
          id: 'local-repo',
          path: localRepo,
          machine: null,
          defaultBranch: 'main',
        },
        {
          id: 'remote-mbp',
          path: '/Users/dev/Vela',
          machine: 'mbp',
          defaultBranch: 'main',
        },
      ],
      engineDefaults: {
        coordinator: { engine: 'claude' },
        defaultThread: { engine: 'codex' },
      },
    })

    // 1. Local Worker Thread: real git worktree + --add-dir <projectDir> + threads.json ref
    const localWorker = await launcher.launchWorkerThread(proj.slug, {
      title: 'Fix parser edge case',
      repoId: 'local-repo',
      runSetupScript: false,
    })
    const layout = store.layoutFor(proj.slug)
    expect(existsSync(localWorker.worktree.worktreePath)).toBe(true)
    expect(localWorker.terminal.cwd).toBe(localWorker.worktree.worktreePath)
    expect(localWorker.terminal.keep).toBe(true)
    expect(localWorker.terminal.labels[PROJECT_LABEL_KEY]).toBe(proj.slug)
    expect(localWorker.terminal.labels[PROJECT_ROLE_LABEL_KEY]).toBe('thread')
    expect(localWorker.terminal.labels[PROJECT_THREAD_LABEL_KEY]).toBe(
      localWorker.thread.id,
    )
    expect(localWorker.terminal.labels[PROJECT_GIT_BRANCH_LABEL_KEY]).toBe(
      localWorker.worktree.branchName,
    )
    expect(localWorker.bootstrapContext.nativeMountedDirs).toEqual([
      physicalPath(layout.libraryDir),
    ])
    expect(localWorker.bootstrapContext.nativeMountedDirs).not.toContain(
      physicalPath(layout.projectDir),
    )
    expect(localWorker.bootstrapContext.nativeMountedDirs).not.toContain(
      physicalPath(layout.memoryDir),
    )
    expect(localWorker.env.VELA_PROJECT_ROLE).toBe('thread')
    expect(localWorker.env.VELA_THREAD_ID).toBe(localWorker.thread.id)

    // 2. Remote SSH Worker Thread: no local --add-dir, passes `on: 'mbp'` + VELA_PROJECT_API/TOKEN
    const remoteWorker = await launcher.launchWorkerThread(proj.slug, {
      title: 'Remote build check',
      repoId: 'remote-mbp',
      branchName: 'vela/multi-host/remote-check',
      runSetupScript: false,
    })
    expect(remoteWorker.terminal.machine).toBe('mbp')
    expect(remoteWorker.terminal.address.startsWith('mbp/')).toBe(true)
    expect(remoteWorker.argv).not.toContain('--add-dir')
    expect(remoteWorker.bootstrapContext.nativeMountedDirs).toEqual([])
    expect(remoteWorker.env.VELA_PROJECT_API).toBe(
      'https://controller.tailnet:4123/projects',
    )
    expect(remoteWorker.env.VELA_PROJECT_TOKEN).toBe(
      `scoped_${remoteWorker.thread.id}`,
    )
    expect(
      remoteExecCommands.some(
        (c) => c.machine === 'mbp' && c.argv.includes('worktree'),
      ),
    ).toBe(true)
    expect(remoteWorktreePath).toBeTruthy()

    // Verify threads.json stores lightweight references only
    const threads = await store.listThreads(proj.slug)
    expect(threads).toHaveLength(2)
    expect(threads.map((t) => t.terminalAddress)).toContain(
      localWorker.terminal.address,
    )
    expect(threads.map((t) => t.terminalAddress)).toContain(
      remoteWorker.terminal.address,
    )

    // 3. Rollback on launch failure: freshly created local worktree is cleaned up (leaks=0)
    herdr.setFailNextRun(new Error('hc daemon unavailable'))
    const beforeWorktrees = (
      await worktreeService.listWorktrees(null, localRepo)
    ).worktrees.length
    await expect(
      launcher.launchWorkerThread(proj.slug, {
        title: 'Should roll back',
        repoId: 'local-repo',
        runSetupScript: false,
      }),
    ).rejects.toThrow(/hc daemon unavailable/)
    const afterWorktrees = (
      await worktreeService.listWorktrees(null, localRepo)
    ).worktrees.length
    expect(afterWorktrees).toBe(beforeWorktrees)

    // Clean up created local worktree
    await worktreeService.removeWorktree({
      machine: null,
      worktreePath: localWorker.worktree.worktreePath,
      deleteBranch: true,
      force: true,
    })
    worktreeService.dispose()
  })

  test('adopts standalone Herdr terminal (Move to Project…), inspects worktree, writes labels, and blocks duplicates/conflicts', async () => {
    const agentDir = makeTempDir('vela-adopt-agent-')
    const fakeHome = makeTempDir('vela-adopt-home-')
    const repo = initGitRepo('adopt')
    const store = new ProjectStore({ agentDir, env: {} })
    const libraryService = new ProjectLibraryService({ store })
    const worktreeService = new GitWorktreeService({ home: fakeHome })
    const herdr = makeFakeHerdrClient()

    const wt = await worktreeService.createWorktree({
      machine: null,
      repoPath: repo,
      branchName: 'feat/standalone-work',
      baseRef: 'main',
      runSetupScript: false,
    })

    const projA = await store.createProject({
      name: 'Project A',
      repos: [
        { id: 'repo-a', path: repo, machine: null, defaultBranch: 'main' },
      ],
    })
    const projB = await store.createProject({ name: 'Project B' })

    // Seed a standalone terminal running Claude inside the real worktree
    const standalone: HerdrTerminal = {
      address: 't99',
      machine: null,
      engine: 'claude',
      name: 'Refactor auth',
      title: 'Refactor auth',
      labels: {},
      argv: ['claude'],
      cwd: wt.worktreePath,
      state: 'live',
      created_ms: 10_000,
      finished_ms: null,
      pid: 9999,
      parent: null,
      cols: 120,
      rows: 40,
      keep: true,
      reason: null,
      exit_code: null,
      signal: null,
      turn: 1,
      reported: true,
      status: { state: 'working' },
      status_ms: 11_000,
      records: {},
      foreground: null,
      first_message: null,
      template: null,
      identity: '',
    }
    herdr.terminals.set('t99', standalone)

    // Plain shell terminal (no agent) -> must fail loudly unless engine overridden
    const shellDir = makeTempDir('vela-shell-dir-')
    mkdirSync(shellDir, { recursive: true })
    herdr.terminals.set('t-shell', {
      ...standalone,
      address: 't-shell',
      engine: 'zsh',
      argv: ['zsh'],
      cwd: shellDir,
      status: null,
    })

    const launcher = new ProjectLauncher({
      store,
      libraryService,
      worktreeService,
      herdrClient: herdr.client,
      resolveSessionIdentity: (term) =>
        term.address === 't99'
          ? { engine: 'claude', sessionId: 'sess-uuid-99' }
          : null,
    })

    expect(normalizeProjectTerminalAddress('herdr:t99')).toBe('t99')
    expect(normalizeProjectTerminalAddress('herdr:mbp/t7')).toBe('mbp/t7')

    const adopted = await launcher.adoptTerminal(projA.slug, 'herdr:t99')
    expect(adopted.thread.terminalAddress).toBe('t99')
    expect(adopted.thread.engine).toBe('claude')
    expect(adopted.thread.repoId).toBe('repo-a')
    expect(adopted.thread.worktreePath).toBe(physicalPath(wt.worktreePath))
    expect(adopted.thread.branch).toBe('feat/standalone-work')
    expect(adopted.thread.baseRef).toBe('main')
    expect(adopted.terminal.labels[PROJECT_LABEL_KEY]).toBe(projA.slug)
    expect(adopted.terminal.labels[PROJECT_ROLE_LABEL_KEY]).toBe('thread')
    expect(adopted.terminal.labels[PROJECT_THREAD_LABEL_KEY]).toBe(
      adopted.thread.id,
    )
    expect(adopted.terminal.labels[PROJECT_ID_LABEL_KEY]).toBe(projA.id)
    expect(adopted.terminal.labels['vela.session']).toBe(
      'claude:id:sess-uuid-99',
    )

    // Reject adopting into another project or adopting twice into same project
    await expect(launcher.adoptTerminal(projB.slug, 't99')).rejects.toThrow(
      /already belongs to project/i,
    )
    await expect(launcher.adoptTerminal(projA.slug, 't99')).rejects.toThrow(
      /already adopted/i,
    )
    await expect(
      launcher.adoptTerminal(projA.slug, 'missing-99'),
    ).rejects.toThrow(/not found/i)
    await expect(launcher.adoptTerminal(projA.slug, 't-shell')).rejects.toThrow(
      /unable to detect a supported agent engine/i,
    )

    await worktreeService.removeWorktree({
      machine: null,
      worktreePath: wt.worktreePath,
      deleteBranch: true,
      force: true,
    })
    worktreeService.dispose()
  })

  test('rejects duplicate explicit threadId and cleans up --keep labels+rm on post-launch persistence rollback', async () => {
    const agentDir = makeTempDir('vela-rb-agent-')
    const fakeHome = makeTempDir('vela-rb-home-')
    const repo = initGitRepo('rollback')
    const store = new ProjectStore({ agentDir, env: {} })
    const libraryService = new ProjectLibraryService({ store })
    const worktreeService = new GitWorktreeService({ home: fakeHome })
    const herdr = makeFakeHerdrClient()

    const launcher = new ProjectLauncher({
      store,
      libraryService,
      worktreeService,
      herdrClient: herdr.client,
      launchOptions: { home: fakeHome, env: {} },
    })

    const proj = await store.createProject({
      name: 'Rollback Guard',
      repos: [{ id: 'r1', path: repo, machine: null, defaultBranch: 'main' }],
    })

    // First worker with explicit threadId succeeds
    const first = await launcher.launchWorkerThread(proj.slug, {
      title: 'First worker',
      repoId: 'r1',
      threadId: 'thr_unique_1',
      runSetupScript: false,
    })

    // Blocker #1: duplicate explicit threadId fails fast without creating a worktree or overwriting
    await expect(
      launcher.launchWorkerThread(proj.slug, {
        title: 'Colliding worker',
        repoId: 'r1',
        threadId: 'thr_unique_1',
        runSetupScript: false,
      }),
    ).rejects.toThrow(/already exists/i)

    // Blocker #3: if persistence fails after `--keep` launch, rollback clears labels, kills, and rm's terminal
    const origMutateThreads = store.mutateThreads.bind(store)
    store.mutateThreads = async () => {
      throw new Error('disk full during persist')
    }
    await expect(
      launcher.launchWorkerThread(proj.slug, {
        title: 'Failed persist worker',
        repoId: 'r1',
        threadId: 'thr_fail_persist',
        runSetupScript: false,
      }),
    ).rejects.toThrow(/disk full during persist/)
    store.mutateThreads = origMutateThreads

    // Rolled-back terminal was cleared of project labels, killed, and removed from hc!
    expect(herdr.rmCalls.length).toBe(1)
    expect(herdr.killCalls.length).toBe(1)
    const clearedLabelCall = herdr.labelCalls.find(
      (c) =>
        c.terminal === herdr.rmCalls[0] &&
        c.labels[PROJECT_LABEL_KEY] === '' &&
        c.labels[PROJECT_ROLE_LABEL_KEY] === '',
    )
    expect(clearedLabelCall).toBeDefined()
    expect(herdr.terminals.has(herdr.rmCalls[0]!)).toBe(false)

    // Same rollback hygiene for launchMain when updateProject fails
    const origUpdateProject = store.updateProject.bind(store)
    store.updateProject = async () => {
      throw new Error('main persist failed')
    }
    await expect(launcher.launchMain(proj.slug)).rejects.toThrow(
      /main persist failed/,
    )
    store.updateProject = origUpdateProject
    expect(herdr.rmCalls.length).toBe(2)

    // Codex P2: non-default custom worktreeSetupScript fails loudly instead of silently running .vela/worktree-setup.sh
    const customScriptProj = await store.createProject({
      name: 'Custom Setup Guard',
      repos: [{ id: 'r1', path: repo, machine: null, defaultBranch: 'main' }],
      worktreeSetupScript: 'scripts/custom-setup.sh',
    })
    await expect(
      launcher.launchWorkerThread(customScriptProj.slug, {
        title: 'Should reject custom setup script',
        repoId: 'r1',
      }),
    ).rejects.toThrow(/Custom worktreeSetupScript.*not supported/i)

    await worktreeService.removeWorktree({
      machine: null,
      worktreePath: first.worktree.worktreePath,
      deleteBranch: true,
      force: true,
    })
    worktreeService.dispose()
  })

  test('cold-start launchMain and launchWorkerThread inject role-specific static pointers without pasting instructions into argv', async () => {
    const agentDir = makeTempDir('vela-launch-ptr-agent-')
    const fakeHome = makeTempDir('vela-launch-ptr-home-')
    const repo = initGitRepo('ptr-repo')
    const store = new ProjectStore({ agentDir, env: {} })
    const libraryService = new ProjectLibraryService({ store })
    const worktreeService = new GitWorktreeService({ home: fakeHome })
    const herdr = makeFakeHerdrClient()
    const launcher = new ProjectLauncher({
      store,
      libraryService,
      worktreeService,
      herdrClient: herdr.client,
      launchOptions: { home: fakeHome, env: {} },
    })

    const proj = await store.createProject({
      name: 'Pointer Test',
      repos: [{ id: 'r1', path: repo, machine: null, defaultBranch: 'main' }],
    })
    await store.writeInstructions(
      proj.slug,
      'SECRET_LARGE_INSTRUCTIONS_STAY_ON_DISK',
    )

    const combinedMain = buildLaunchContextString({
      injectHostContext: true,
      projectContextRole: 'main',
    })!

    for (const engine of ['claude', 'codex', 'pi', 'vela', 'agy'] as const) {
      const mainRes = await launcher.launchMain(proj.slug, {
        engineOverride: { engine },
        initialPrompt: 'Plan next milestone',
        injectHostContext: engine === 'claude' || engine === 'codex',
      })
      const joined = mainRes.terminal.argv.join(' ')
      expect(joined).not.toContain('SECRET_LARGE_INSTRUCTIONS_STAY_ON_DISK')
      expect(joined).not.toContain(VELA_PROJECT_THREAD_CONTEXT)
      if (engine === 'agy') {
        expect(mainRes.terminal.argv).not.toContain('--append-system-prompt')
        expect(mainRes.env.VELA_PROJECT_ROLE).toBe('main')
      } else if (engine === 'claude') {
        expect(mainRes.terminal.argv).toContain(combinedMain)
      } else if (engine === 'codex') {
        expect(mainRes.terminal.argv).toContain(
          `developer_instructions=${JSON.stringify(combinedMain)}`,
        )
      } else {
        expect(mainRes.terminal.argv).toContain(VELA_PROJECT_MAIN_CONTEXT)
      }
    }

    const workerRes = await launcher.launchWorkerThread(proj.slug, {
      title: 'Worker Pointer Check',
      repoId: 'r1',
      engineOverride: { engine: 'codex' },
      initialPrompt: 'Fix unit test',
      runSetupScript: false,
    })
    expect(workerRes.terminal.argv).toContain(
      `developer_instructions=${JSON.stringify(VELA_PROJECT_THREAD_CONTEXT)}`,
    )
    expect(workerRes.terminal.argv.join(' ')).not.toContain(
      VELA_PROJECT_MAIN_CONTEXT,
    )
    expect(workerRes.terminal.argv.join(' ')).not.toContain(
      'SECRET_LARGE_INSTRUCTIONS_STAY_ON_DISK',
    )

    await worktreeService.removeWorktree({
      machine: null,
      worktreePath: workerRes.worktree.worktreePath,
      deleteBranch: true,
      force: true,
    })
    worktreeService.dispose()
  })
})
