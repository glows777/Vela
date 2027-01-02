import { afterEach, describe, expect, test } from 'bun:test'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import type { ProjectRuntime } from '../../src/main/projects/runtime.ts'
import {
  AgyWorkspaceResolver,
  selectBestAgyWorkspace,
} from '../../src/main/usage/agy-workspace-resolver.ts'
import { ProjectRootsCache } from '../../src/main/usage/project-roots.ts'
import {
  createUsageService,
  type UsageService,
} from '../../src/main/usage/service.ts'
import { UsageStore } from '../../src/main/usage/store.ts'
import type {
  ProjectRecord,
  ProjectThreadRef,
} from '../../src/shared/projects.ts'
import { createTempDirTracker } from '../support/fixtures.ts'

const tempDirs = createTempDirTracker()
const cleanupClosers: Array<() => void> = []

function makeTempDir(prefix: string): string {
  return tempDirs.makeTempDir(prefix, { realpath: true })
}

function trackService(service: UsageService): UsageService {
  cleanupClosers.push(() => service.dispose())
  return service
}

function openTrackedUsageService(input: {
  home: string
  userDataDir: string
  agyDir: string
  runtime: ProjectRuntime
  nowMs: number
}): UsageService {
  return trackService(
    createUsageService({
      userDataDir: input.userDataDir,
      homeDir: input.home,
      agyDataDir: input.agyDir,
      velaAgentDir: join(input.home, '.vela'),
      getProjectRuntime: () => input.runtime,
      timeZone: 'UTC',
      now: () => input.nowMs,
    }),
  )
}

function trackStore(store: UsageStore): UsageStore {
  cleanupClosers.push(() => store.close())
  return store
}

function restoreChmodLater(targetPath: string, mode: number): void {
  cleanupClosers.push(() => {
    try {
      chmodSync(targetPath, mode)
    } catch {
      // Best-effort permission restoration before temp dir removal.
    }
  })
}

function writeTranscriptLines(
  filePath: string,
  records: readonly Record<string, unknown>[],
): void {
  mkdirSync(dirname(filePath), { recursive: true })
  const payload = `${records.map((rec) => JSON.stringify(rec)).join('\n')}\n`
  writeFileSync(filePath, payload, 'utf8')
}

function createConversationSummariesDb(
  agyDir: string,
  rows: ReadonlyArray<{ conversationId: string; workspaceUris: string }>,
  options?: { keepWalOpen?: boolean },
): { dbPath: string; writerDb?: DatabaseSync } {
  mkdirSync(agyDir, { recursive: true })
  const dbPath = join(agyDir, 'conversation_summaries.db')
  const db = new DatabaseSync(dbPath)
  try {
    if (options?.keepWalOpen) {
      db.exec('PRAGMA journal_mode = WAL;')
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        workspace_uris TEXT NOT NULL
      );
    `)
    const stmt = db.prepare(
      'INSERT OR REPLACE INTO conversation_summaries (conversation_id, workspace_uris) VALUES (?, ?)',
    )
    for (const row of rows) {
      stmt.run(row.conversationId, row.workspaceUris)
    }
    if (options?.keepWalOpen) {
      return { dbPath, writerDb: db }
    }
    db.close()
    return { dbPath }
  } catch (error) {
    db.close()
    throw error
  }
}

function makeProjectRecord(
  slug: string,
  repos: Array<{ path: string; machine?: string | null }>,
  archived = false,
): ProjectRecord {
  return {
    schemaVersion: 1,
    id: `proj_${slug}`,
    slug,
    name: slug,
    goal: '',
    repos: repos.map((repo, idx) => ({
      id: `repo_${slug}_${idx}`,
      path: repo.path,
      machine: repo.machine ?? null,
      defaultBranch: 'main',
    })),
    engineDefaults: {
      coordinator: { engine: 'agy' },
      defaultThread: { engine: 'agy' },
    },
    useAccountMemory: true,
    p2pEnabled: false,
    autoSleepIdleThreads: true,
    worktreeSetupScript: '.vela/worktree-setup.sh',
    pinned: false,
    archived,
    mainTerminalAddress: null,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
  }
}

function makeThreadRef(
  id: string,
  options: {
    worktreePath?: string
    machine?: string | null
    status?: ProjectThreadRef['status']
    worktreeCleanedAt?: number
  },
): ProjectThreadRef {
  return {
    id,
    title: id,
    terminalAddress: `term_${id}`,
    machine: options.machine ?? null,
    engine: 'agy',
    worktreePath: options.worktreePath,
    status: options.status ?? 'working',
    pinned: false,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...(options.worktreeCleanedAt !== undefined
      ? { worktreeCleanedAt: options.worktreeCleanedAt }
      : {}),
  }
}

function makeFakeProjectRuntime(input: {
  projectsRoot: string
  projects: ProjectRecord[]
  threadsBySlug: Record<string, ProjectThreadRef[]>
  throwThreadsForSlug?: string
}): ProjectRuntime {
  return {
    root: {
      agentDir: dirname(input.projectsRoot),
      projectsRoot: input.projectsRoot,
      accountMemoryDir: join(dirname(input.projectsRoot), 'memory'),
      accountMemoryIndexFile: join(
        dirname(input.projectsRoot),
        'memory',
        'MEMORY.md',
      ),
      p2pGrantsFile: join(input.projectsRoot, 'p2p-grants.json'),
      rpcTokensFile: join(
        dirname(input.projectsRoot),
        '.projects-rpc-tokens.json',
      ),
    },
    store: {
      layoutFor: (slug: string) => ({
        workspaceDir: join(input.projectsRoot, slug, 'workspace'),
      }),
    },
    listProjects: async () => input.projects,
    listThreads: async (slug: string) => {
      if (slug === input.throwThreadsForSlug) {
        throw new Error(`simulated threads.json error for ${slug}`)
      }
      return input.threadsBySlug[slug] ?? []
    },
  } as unknown as ProjectRuntime
}

afterEach(() => {
  for (const close of cleanupClosers.splice(0).reverse()) close()
  tempDirs.cleanup()
})

describe('AgyWorkspaceResolver (read-only conversation_summaries.db)', () => {
  test('decodes file://, percent-encoded UTF-8, localhost, malformed %, deduplicates, and ignores non-local URIs', () => {
    const agyDir = makeTempDir('vela-agy-uri-')
    const { dbPath } = createConversationSummariesDb(agyDir, [
      {
        conversationId: 'conv-encoded',
        workspaceUris: JSON.stringify([
          'file:///Users/alice/my%20workspace/claude%20context/',
          'file:///Users/alice/my%20workspace/claude%20context',
          'file://localhost/Users/alice/%E4%B8%AD%E6%96%87/app',
          'file:///Users/alice/100%_raw/sub%20dir',
          'file:///C:/Users/alice/%FF_bad/win%20dir',
          'vscode-remote://ssh-remote+box/home/alice/repo',
          'file://remote-host.internal/share/repo',
          'https://example.com/repo',
        ]),
      },
      {
        conversationId: 'conv-malformed',
        workspaceUris: '{not-an-array',
      },
      {
        conversationId: 'conv-empty',
        workspaceUris: '[]',
      },
    ])

    const beforeStat = statSync(dbPath)
    const resolver = new AgyWorkspaceResolver({ agyDataDir: agyDir })

    expect(resolver.resolveWorkspaces('conv-encoded')).toEqual([
      '/Users/alice/my workspace/claude context',
      '/Users/alice/\u4e2d\u6587/app',
      '/Users/alice/100%_raw/sub dir',
      'C:/Users/alice/%FF_bad/win dir',
    ])
    expect(resolver.resolveWorkspaces('conv-malformed')).toEqual([])
    expect(resolver.resolveWorkspaces('conv-empty')).toEqual([])
    expect(resolver.resolveWorkspaces('conv-missing')).toEqual([])

    // Verify strictly read-only: no WAL/SHM sidecars created and file untouched.
    expect(existsSync(`${dbPath}-wal`)).toBe(false)
    expect(existsSync(`${dbPath}-shm`)).toBe(false)
    const afterStat = statSync(dbPath)
    expect(afterStat.size).toBe(beforeStat.size)
    expect(afterStat.mtimeMs).toBe(beforeStat.mtimeMs)
  })

  test('reads from read-only DB file/directory and reads uncheckpointed rows from active WAL', () => {
    // 1. Read-only file & directory (immutable=1 read-only open).
    const roDir = makeTempDir('vela-agy-ro-')
    const { dbPath } = createConversationSummariesDb(roDir, [
      {
        conversationId: 'conv-ro',
        workspaceUris: JSON.stringify(['file:///work/readonly-project']),
      },
    ])
    chmodSync(dbPath, 0o444)
    restoreChmodLater(dbPath, 0o644)
    chmodSync(roDir, 0o555)
    restoreChmodLater(roDir, 0o755)

    const roResolver = new AgyWorkspaceResolver({ agyDataDir: roDir })
    expect(roResolver.resolveWorkspaces('conv-ro')).toEqual([
      '/work/readonly-project',
    ])

    // 2. Active WAL writer with uncheckpointed rows.
    const walDir = makeTempDir('vela-agy-wal-')
    const { writerDb } = createConversationSummariesDb(
      walDir,
      [
        {
          conversationId: 'conv-wal-1',
          workspaceUris: JSON.stringify(['file:///work/wal-initial']),
        },
      ],
      { keepWalOpen: true },
    )
    try {
      let nowMs = 100_000
      const walResolver = new AgyWorkspaceResolver({
        agyDataDir: walDir,
        ttlMs: 10_000,
        now: () => nowMs,
      })
      expect(walResolver.resolveWorkspaces('conv-wal-1')).toEqual([
        '/work/wal-initial',
      ])

      // Write a second conversation while writer stays open in WAL mode.
      writerDb!
        .prepare(
          'INSERT INTO conversation_summaries (conversation_id, workspace_uris) VALUES (?, ?)',
        )
        .run('conv-wal-2', JSON.stringify(['file:///work/wal-fresh']))

      // Within TTL without refresh(): cached map is reused (no SQLite re-open).
      expect(walResolver.resolveWorkspaces('conv-wal-2')).toEqual([])

      // Explicit refresh() re-checks stat + WAL signature and loads the new row.
      walResolver.refresh()
      expect(walResolver.resolveWorkspaces('conv-wal-2')).toEqual([
        '/work/wal-fresh',
      ])

      // Advancing past TTL also sees updates cleanly.
      writerDb!
        .prepare(
          'INSERT INTO conversation_summaries (conversation_id, workspace_uris) VALUES (?, ?)',
        )
        .run('conv-wal-3', JSON.stringify(['file:///work/wal-after-ttl']))
      nowMs += 15_000
      expect(walResolver.resolveWorkspaces('conv-wal-3')).toEqual([
        '/work/wal-after-ttl',
      ])
    } finally {
      writerDb?.close()
    }
  })

  test('fails gracefully on missing DB, corrupt file, wrong schema, and symlinked paths', () => {
    // Missing DB.
    const emptyDir = makeTempDir('vela-agy-empty-')
    const emptyResolver = new AgyWorkspaceResolver({ agyDataDir: emptyDir })
    expect(emptyResolver.hasEntries()).toBe(false)
    expect(emptyResolver.resolveWorkspaces('any')).toEqual([])

    // Corrupt non-SQLite file.
    const corruptDir = makeTempDir('vela-agy-corrupt-')
    writeFileSync(
      join(corruptDir, 'conversation_summaries.db'),
      'not a sqlite database at all',
      'utf8',
    )
    const corruptResolver = new AgyWorkspaceResolver({ agyDataDir: corruptDir })
    expect(corruptResolver.hasEntries()).toBe(false)
    expect(corruptResolver.resolveWorkspaces('any')).toEqual([])

    // Valid SQLite DB without conversation_summaries table.
    const wrongTableDir = makeTempDir('vela-agy-wrongtable-')
    const wrongDb = new DatabaseSync(
      join(wrongTableDir, 'conversation_summaries.db'),
    )
    wrongDb.exec('CREATE TABLE other (id TEXT PRIMARY KEY);')
    wrongDb.close()
    const wrongResolver = new AgyWorkspaceResolver({
      agyDataDir: wrongTableDir,
    })
    expect(wrongResolver.hasEntries()).toBe(false)
    expect(wrongResolver.resolveWorkspaces('any')).toEqual([])

    // Symlinked DB file and symlinked directory are rejected.
    const realDir = makeTempDir('vela-agy-real-')
    const { dbPath: realDbPath } = createConversationSummariesDb(realDir, [
      {
        conversationId: 'conv-secret',
        workspaceUris: JSON.stringify(['file:///secret/project']),
      },
    ])
    const symFileDir = makeTempDir('vela-agy-symfile-')
    symlinkSync(realDbPath, join(symFileDir, 'conversation_summaries.db'))
    expect(
      new AgyWorkspaceResolver({ agyDataDir: symFileDir }).resolveWorkspaces(
        'conv-secret',
      ),
    ).toEqual([])

    const symParent = makeTempDir('vela-agy-symdir-')
    const symLinkDir = join(symParent, 'agy-link')
    symlinkSync(realDir, symLinkDir)
    expect(
      new AgyWorkspaceResolver({ agyDataDir: symLinkDir }).resolveWorkspaces(
        'conv-secret',
      ),
    ).toEqual([])
    // Trailing slash must not bypass POSIX lstat symlink rejection.
    expect(
      new AgyWorkspaceResolver({
        agyDataDir: `${symLinkDir}/`,
      }).resolveWorkspaces('conv-secret'),
    ).toEqual([])
  })

  test('selectBestAgyWorkspace picks the candidate with longest matching project root and falls back to first candidate', () => {
    const matcher = (cwd: string | null | undefined) => {
      if (!cwd) return null
      if (cwd.startsWith('/work/mono/sub-project')) {
        return {
          slug: 'sub-project',
          matchedRootLength: '/work/mono/sub-project'.length,
        }
      }
      if (cwd.startsWith('/work/mono')) {
        return { slug: 'mono', matchedRootLength: '/work/mono'.length }
      }
      return null
    }

    // Picks longer matching project root even if shorter root or unmatched path came earlier.
    expect(
      selectBestAgyWorkspace(
        [
          '/tmp/scratch',
          '/work/mono/deep/unmatched-subdir',
          '/work/mono/sub-project/src',
        ],
        matcher,
      ),
    ).toEqual({
      cwd: '/work/mono/sub-project/src',
      projectSlug: 'sub-project',
    })

    // Falls back to first candidate when none matches a known project.
    expect(
      selectBestAgyWorkspace(['/tmp/first', '/tmp/second'], matcher),
    ).toEqual({
      cwd: '/tmp/first',
      projectSlug: null,
    })

    expect(selectBestAgyWorkspace([], matcher)).toBeNull()
  })
})

describe('ProjectRootsCache (Projects v3 repos + workspaceDir + done/active thread worktrees)', () => {
  test('indexes repos, workspaceDir, and all thread worktreePaths (including done & remote threads) with longest-prefix matching', async () => {
    const root = makeTempDir('vela-roots-')
    const projectsRoot = join(root, '.vela', 'projects')
    const alphaRepo = join(root, 'codes', 'alpha')
    const alphaSubRepo = join(root, 'codes', 'alpha', 'packages', 'sub')
    const alphaDoneWt = join(root, '.vela', 'herdr-worktrees', 'alpha-done-wt')
    const alphaWorkingWt = join(
      root,
      '.vela',
      'herdr-worktrees',
      'alpha-working-wt',
    )
    const remoteWt = '/srv/worktrees/alpha-gpu-wt'

    const runtime = makeFakeProjectRuntime({
      projectsRoot,
      projects: [
        makeProjectRecord('alpha', [{ path: alphaRepo }]),
        makeProjectRecord('alpha-sub', [{ path: alphaSubRepo }]),
        makeProjectRecord('broken-threads', [
          { path: join(root, 'codes', 'broken') },
        ]),
      ],
      threadsBySlug: {
        alpha: [
          makeThreadRef('thr_done', {
            worktreePath: alphaDoneWt,
            status: 'done',
            worktreeCleanedAt: 1_700_000_050_000,
          }),
          makeThreadRef('thr_working', {
            worktreePath: alphaWorkingWt,
            status: 'working',
          }),
          makeThreadRef('thr_remote', {
            worktreePath: remoteWt,
            machine: 'gpu-box',
            status: 'done',
          }),
        ],
        'alpha-sub': [],
      },
      throwThreadsForSlug: 'broken-threads',
    })

    let nowMs = 50_000
    const cache = new ProjectRootsCache(
      () => runtime,
      undefined,
      () => nowMs,
    )
    await cache.ensureFresh(true)

    // Matches repo path and prefers longest prefix for nested sub-project.
    expect(cache.resolve(join(alphaRepo, 'src'))).toBe('alpha')
    expect(cache.resolve(join(alphaSubRepo, 'lib'))).toBe('alpha-sub')

    // Matches project workspaceDir.
    const alphaWorkspace = join(projectsRoot, 'alpha', 'workspace')
    expect(cache.resolve(alphaWorkspace)).toBe('alpha')
    expect(cache.resolve(join(alphaWorkspace, 'notes'))).toBe('alpha')

    // Matches both working and done thread worktreePaths (including cleaned worktrees).
    expect(cache.resolve(alphaDoneWt)).toBe('alpha')
    expect(cache.resolve(join(alphaDoneWt, 'apps', 'desktop'))).toBe('alpha')
    expect(cache.resolve(alphaWorkingWt)).toBe('alpha')

    // Matches remote thread worktreePath only on its machine host, never on local.
    expect(cache.resolve(remoteWt, 'local')).toBeNull()
    expect(cache.resolve(remoteWt, 'gpu-box')).toBe('alpha')

    // Project whose listThreads() failed still has its repo & workspaceDir indexed.
    expect(cache.resolve(join(root, 'codes', 'broken'))).toBe('broken-threads')
    expect(
      cache.resolve(join(projectsRoot, 'broken-threads', 'workspace')),
    ).toBe('broken-threads')

    // resolveMatch reports exact matchedRootLength and priority for multi-URI selection.
    const match = cache.resolveMatch(join(alphaSubRepo, 'src'))
    expect(match).toEqual({
      slug: 'alpha-sub',
      matchedRootLength: alphaSubRepo.length,
      priority: 1,
    })

    // Exclusive workspaceDir/worktreePath beats a longer shared repo root across projects.
    const sharedRepo = join(
      root,
      'codes',
      'very-long-shared-monorepo-repository',
    )
    const sharedRuntime = makeFakeProjectRuntime({
      projectsRoot,
      projects: [
        makeProjectRecord('shared-first', [{ path: sharedRepo }]),
        makeProjectRecord('shared-second', [{ path: sharedRepo }]),
      ],
      threadsBySlug: {},
    })
    const sharedCache = new ProjectRootsCache(
      () => sharedRuntime,
      undefined,
      () => nowMs,
    )
    await sharedCache.ensureFresh(true)
    const secondWorkspace = join(projectsRoot, 'shared-second', 'workspace')
    expect(
      selectBestAgyWorkspace([sharedRepo, secondWorkspace], (cwd, host) =>
        sharedCache.resolveMatch(cwd, host),
      ),
    ).toEqual({
      cwd: secondWorkspace,
      projectSlug: 'shared-second',
    })

    nowMs += 5_000
    await cache.ensureFresh(false)
    expect(cache.hasAttributionSource()).toBe(true)
  })
})

describe('UsageService agy scanning + historical NULL backfill + byProject rollup attribution', () => {
  test('resolves agy cwd/project_slug during scan, backfills legacy NULL rows idempotently, and updates byProject totals accurately', async () => {
    const home = makeTempDir('vela-usage-agy-e2e-')
    const userDataDir = join(home, 'userdata')
    const agyDir = join(home, '.gemini', 'antigravity-cli')
    const projectsRoot = join(home, '.vela', 'projects')
    const repoPath = join(home, 'codes', 'vela-repo')
    const workspaceDir = join(projectsRoot, 'vela-leader', 'workspace')
    const doneWorktree = join(
      home,
      '.vela',
      'herdr-worktrees',
      'vela-leader-done-1536',
    )
    const nowMs = Date.parse('2026-12-28T10:00:00Z')

    // Populate read-only conversation_summaries.db for:
    // - Coordinator multi-URI conversation (unmatched scratch + project workspaceDir + repo)
    // - Worker done-thread conversation (done worktree + session dir)
    // - Standalone conversation (no matching project root)
    // - Legacy pre-existing agy conversation (backfill cwd IS NULL)
    // - Legacy multi-URI agy conversation that previously stored fallback scratch cwd (backfill project_slug IS NULL)
    createConversationSummariesDb(agyDir, [
      {
        conversationId: 'conv-coord-live',
        workspaceUris: JSON.stringify([
          pathToFileURL(join(home, 'scratch-dir')).href,
          pathToFileURL(workspaceDir).href,
          pathToFileURL(repoPath).href,
        ]),
      },
      {
        conversationId: 'conv-worker-done',
        workspaceUris: JSON.stringify([
          pathToFileURL(doneWorktree).href,
          pathToFileURL(join(home, '.vela', 'projects-sessions', 'thr-1')).href,
        ]),
      },
      {
        conversationId: 'conv-standalone',
        workspaceUris: JSON.stringify([
          pathToFileURL(join(home, 'personal-notes')).href,
        ]),
      },
      {
        conversationId: 'conv-legacy-null',
        workspaceUris: JSON.stringify([pathToFileURL(doneWorktree).href]),
      },
      {
        conversationId: 'conv-legacy-multi',
        workspaceUris: JSON.stringify([
          pathToFileURL(join(home, 'unmatched-first')).href,
          pathToFileURL(workspaceDir).href,
        ]),
      },
    ])

    // Write fresh agy transcripts (NO cwd field in PLANNER_RESPONSE/CHECKPOINT).
    writeTranscriptLines(
      join(
        agyDir,
        'brain',
        'conv-coord-live',
        '.system_generated',
        'logs',
        'transcript.jsonl',
      ),
      [
        {
          type: 'PLANNER_RESPONSE',
          step_index: 1,
          status: 'DONE',
          model: 'gemini-4-neon',
          created_at: '2026-12-28T06:00:00Z',
          input_tokens: 1000,
          output_tokens: 200,
        },
        {
          type: 'CHECKPOINT',
          step_index: 2,
          status: 'DONE',
          model: null,
          created_at: '2026-12-28T06:05:00Z',
          input_tokens: 500,
          output_tokens: 100,
        },
      ],
    )
    writeTranscriptLines(
      join(
        agyDir,
        'brain',
        'conv-worker-done',
        '.system_generated',
        'logs',
        'transcript.jsonl',
      ),
      [
        {
          type: 'PLANNER_RESPONSE',
          step_index: 1,
          status: 'DONE',
          model: 'gemini-4-neon',
          created_at: '2026-12-28T07:00:00Z',
          input_tokens: 2000,
          output_tokens: 300,
        },
      ],
    )
    writeTranscriptLines(
      join(
        agyDir,
        'brain',
        'conv-standalone',
        '.system_generated',
        'logs',
        'transcript.jsonl',
      ),
      [
        {
          type: 'PLANNER_RESPONSE',
          step_index: 1,
          status: 'DONE',
          model: 'gemini-4-neon',
          created_at: '2026-12-28T08:00:00Z',
          input_tokens: 400,
          output_tokens: 50,
        },
      ],
    )

    // Pre-seed legacy rows in usage-index-v1.sqlite simulating pre-fix history.
    const dbPath = join(userDataDir, 'usage-index-v1.sqlite')
    const seedStore = trackStore(new UsageStore(dbPath))
    seedStore.applyBatchDeltas({
      events: [
        {
          id: 'agy:conv-legacy-null:main:1:1766905200000',
          host: 'local',
          engine: 'agy',
          sourceKind: 'main',
          sessionId: 'conv-legacy-null',
          filePath: join(
            agyDir,
            'brain',
            'conv-legacy-null',
            '.system_generated',
            'logs',
            'transcript.jsonl',
          ),
          cwd: null,
          projectSlug: null,
          model: 'gemini-4-neon',
          tsMs: Date.parse('2026-12-28T03:00:00Z'),
          inputTokens: 3000,
          outputTokens: 400,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          costUsdRaw: null,
        },
        {
          id: 'agy:conv-legacy-multi:main:1:1766905800000',
          host: 'local',
          engine: 'agy',
          sourceKind: 'main',
          sessionId: 'conv-legacy-multi',
          filePath: null,
          cwd: join(home, 'unmatched-first'),
          projectSlug: null,
          model: 'gemini-4-neon',
          tsMs: Date.parse('2026-12-28T03:10:00Z'),
          inputTokens: 700,
          outputTokens: 100,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          costUsdRaw: null,
        },
        {
          id: 'claude:sess-legacy-wt:msg-1',
          host: 'local',
          engine: 'claude',
          sourceKind: 'main',
          sessionId: 'sess-legacy-wt',
          filePath: null,
          cwd: doneWorktree,
          projectSlug: null,
          model: 'claude-sonnet-4-6',
          tsMs: Date.parse('2026-12-28T03:20:00Z'),
          inputTokens: 800,
          outputTokens: 200,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          costUsdRaw: null,
        },
        {
          id: 'agy:conv-legacy-null:main:remote:1766906400000',
          host: 'remote-box',
          engine: 'agy',
          sourceKind: 'main',
          sessionId: 'conv-legacy-null',
          filePath: null,
          cwd: null,
          projectSlug: null,
          model: 'gemini-4-neon',
          tsMs: Date.parse('2026-12-28T03:30:00Z'),
          inputTokens: 100,
          outputTokens: 50,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          costUsdRaw: null,
        },
      ],
    })
    seedStore.setMeta('last_sync_ms', String(nowMs - 60_000))
    seedStore.close()

    const runtime = makeFakeProjectRuntime({
      projectsRoot,
      projects: [makeProjectRecord('vela-leader', [{ path: repoPath }])],
      threadsBySlug: {
        'vela-leader': [
          makeThreadRef('thr_done_1536', {
            worktreePath: doneWorktree,
            status: 'done',
          }),
        ],
      },
    })

    const service = openTrackedUsageService({
      home,
      userDataDir,
      agyDir,
      runtime,
      nowMs,
    })

    // Pre-refresh state: legacy NULL agy row is still unattributed ('standalone').
    const beforeRows = new Map(
      service.store.queryEvents().map((r) => [r.id, r]),
    )
    expect(
      beforeRows.get('agy:conv-legacy-null:main:1:1766905200000')?.cwd,
    ).toBeNull()
    expect(
      beforeRows.get('agy:conv-legacy-null:main:1:1766905200000')?.projectSlug,
    ).toBeNull()

    // Run local refresh -> scans new agy transcripts + backfills legacy NULL rows.
    const refreshRes = await service.refresh({ includeRemote: false })
    expect(refreshRes.scannedFiles).toBe(3)
    expect(refreshRes.addedEvents).toBe(4)

    const afterRows = new Map(service.store.queryEvents().map((r) => [r.id, r]))

    // 1. Freshly scanned coordinator conversation picked workspaceDir (longest matching root).
    const coordMain = afterRows.get(
      `agy:conv-coord-live:main:1:${Date.parse('2026-12-28T06:00:00Z')}`,
    )
    expect(coordMain?.cwd).toBe(workspaceDir)
    expect(coordMain?.projectSlug).toBe('vela-leader')
    const coordCheckpoint = afterRows.get(
      `agy:conv-coord-live:checkpoint:2:${Date.parse('2026-12-28T06:05:00Z')}`,
    )
    expect(coordCheckpoint?.cwd).toBe(workspaceDir)
    expect(coordCheckpoint?.projectSlug).toBe('vela-leader')

    // 2. Freshly scanned done-thread worker conversation attributed via done thread worktreePath.
    const workerRow = afterRows.get(
      `agy:conv-worker-done:main:1:${Date.parse('2026-12-28T07:00:00Z')}`,
    )
    expect(workerRow?.cwd).toBe(doneWorktree)
    expect(workerRow?.projectSlug).toBe('vela-leader')

    // 3. Standalone conversation got fallback first workspace URI with null projectSlug.
    const standaloneRow = afterRows.get(
      `agy:conv-standalone:main:1:${Date.parse('2026-12-28T08:00:00Z')}`,
    )
    expect(standaloneRow?.cwd).toBe(join(home, 'personal-notes'))
    expect(standaloneRow?.projectSlug).toBeNull()

    // 4. Legacy local agy row with cwd IS NULL was backfilled with cwd + project_slug.
    const legacyNull = afterRows.get(
      'agy:conv-legacy-null:main:1:1766905200000',
    )
    expect(legacyNull?.cwd).toBe(doneWorktree)
    expect(legacyNull?.projectSlug).toBe('vela-leader')

    // 5. Legacy local agy multi-URI row was re-attributed to the matching workspaceDir + project_slug.
    const legacyMulti = afterRows.get(
      'agy:conv-legacy-multi:main:1:1766905800000',
    )
    expect(legacyMulti?.cwd).toBe(workspaceDir)
    expect(legacyMulti?.projectSlug).toBe('vela-leader')

    // 6. Legacy non-agy local row with cwd IS NOT NULL and project_slug IS NULL was backfilled.
    const legacyClaude = afterRows.get('claude:sess-legacy-wt:msg-1')
    expect(legacyClaude?.projectSlug).toBe('vela-leader')

    // 7. Remote host row was NOT mutated by local backfill.
    const remoteRow = afterRows.get(
      'agy:conv-legacy-null:main:remote:1766906400000',
    )
    expect(remoteRow?.cwd).toBeNull()
    expect(remoteRow?.projectSlug).toBeNull()

    // 8. Verify byProject rollup aggregates reflect all backfilled + scanned tokens accurately.
    const stats = await service.getStats({ period: 'month' })
    const byProject = new Map(stats.byProject.map((p) => [p.projectSlug, p]))

    // vela-leader = coord(1200 + 600) + worker(2300) + legacyNull(3400) + legacyMulti(800) + legacyClaude(1000) = 9300
    expect(byProject.get('vela-leader')?.totalTokens).toBe(9300)
    expect(byProject.get('vela-leader')?.turns).toBe(6)

    // standalone = conv-standalone(450) + remoteRow(150) = 600
    expect(byProject.get('standalone')?.totalTokens).toBe(600)
    expect(byProject.get('standalone')?.turns).toBe(2)

    // 9. Verify backfill is strictly idempotent on re-run.
    const secondPass = service.store.backfillLocalAttribution({
      resolveAgyWorkspaces: (id) =>
        new AgyWorkspaceResolver({ agyDataDir: agyDir }).resolveWorkspaces(id),
      resolveProjectMatch: (cwd) =>
        cwd === workspaceDir || cwd === doneWorktree
          ? { slug: 'vela-leader', matchedRootLength: cwd.length }
          : null,
    })
    expect(secondPass).toEqual({
      updatedAgyCwdRows: 0,
      updatedProjectSlugRows: 0,
      hasMore: false,
    })
  })

  test('backfillLocalAttribution enforces bounded maxUpdatesPerPhase across multiple passes', () => {
    const store = trackStore(new UsageStore(':memory:'))
    store.applyBatchDeltas({
      events: ['s1', 's2', 's3'].map((sid, idx) => ({
        id: `agy:${sid}:main:1:${1_766_900_000_000 + idx}`,
        host: 'local',
        engine: 'agy',
        sourceKind: 'main',
        sessionId: sid,
        filePath: null,
        cwd: null,
        projectSlug: null,
        model: 'gemini-4-neon',
        tsMs: 1_766_900_000_000 + idx,
        inputTokens: 100,
        outputTokens: 10,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        costUsdRaw: null,
      })),
    })

    const opts = {
      resolveAgyWorkspaces: (sid: string) => [`/work/proj/${sid}`],
      resolveProjectMatch: (cwd: string | null | undefined) =>
        cwd?.startsWith('/work/proj/')
          ? { slug: 'proj', matchedRootLength: '/work/proj'.length }
          : null,
      maxUpdatesPerPhase: 1,
    }

    const p1 = store.backfillLocalAttribution(opts)
    expect(p1).toEqual({
      updatedAgyCwdRows: 1,
      updatedProjectSlugRows: 0,
      hasMore: true,
    })
    const p2 = store.backfillLocalAttribution(opts)
    expect(p2).toEqual({
      updatedAgyCwdRows: 1,
      updatedProjectSlugRows: 0,
      hasMore: true,
    })
    const p3 = store.backfillLocalAttribution(opts)
    expect(p3).toEqual({
      updatedAgyCwdRows: 1,
      updatedProjectSlugRows: 0,
      hasMore: true,
    })
    const p4 = store.backfillLocalAttribution(opts)
    expect(p4).toEqual({
      updatedAgyCwdRows: 0,
      updatedProjectSlugRows: 0,
      hasMore: false,
    })

    const all = store.queryEvents()
    expect(all.every((r) => r.projectSlug === 'proj' && r.cwd !== null)).toBe(
      true,
    )
  })

  test('UsageService.refresh drains >200 historical NULL-cwd agy sessions in a single refresh', async () => {
    const home = makeTempDir('vela-usage-agy-drain-')
    const userDataDir = join(home, 'userdata')
    const agyDir = join(home, '.gemini', 'antigravity-cli')
    const projectsRoot = join(home, '.vela', 'projects')
    const workspaceDir = join(projectsRoot, 'drain-proj', 'workspace')
    const nowMs = Date.parse('2026-12-28T10:00:00Z')
    const totalSessions = 250

    createConversationSummariesDb(
      agyDir,
      Array.from({ length: totalSessions }, (_, i) => ({
        conversationId: `conv-drain-${String(i).padStart(4, '0')}`,
        workspaceUris: JSON.stringify([pathToFileURL(workspaceDir).href]),
      })),
    )

    const dbPath = join(userDataDir, 'usage-index-v1.sqlite')
    const seedStore = trackStore(new UsageStore(dbPath))
    seedStore.applyBatchDeltas({
      events: Array.from({ length: totalSessions }, (_, i) => ({
        id: `agy:conv-drain-${String(i).padStart(4, '0')}:main:1:${nowMs - 10_000 + i}`,
        host: 'local',
        engine: 'agy' as const,
        sourceKind: 'main',
        sessionId: `conv-drain-${String(i).padStart(4, '0')}`,
        filePath: null,
        cwd: null,
        projectSlug: null,
        model: 'gemini-4-neon',
        tsMs: nowMs - 10_000 + i,
        inputTokens: 100,
        outputTokens: 20,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        costUsdRaw: null,
      })),
    })
    seedStore.setMeta('last_sync_ms', String(nowMs - 60_000))
    seedStore.close()

    const runtime = makeFakeProjectRuntime({
      projectsRoot,
      projects: [makeProjectRecord('drain-proj', [])],
      threadsBySlug: {},
    })
    const service = openTrackedUsageService({
      home,
      userDataDir,
      agyDir,
      runtime,
      nowMs,
    })

    // Single refresh must drain all 250 (> 200 batch size) sessions cooperatively.
    await service.refresh({ includeRemote: false })
    const rows = service.store.queryEvents()
    expect(rows).toHaveLength(totalSessions)
    expect(
      rows.every(
        (r) => r.cwd === workspaceDir && r.projectSlug === 'drain-proj',
      ),
    ).toBe(true)

    const stats = await service.getStats({ period: 'month' })
    const drainProj = stats.byProject.find(
      (p) => p.projectSlug === 'drain-proj',
    )
    expect(drainProj?.turns).toBe(totalSessions)
    expect(drainProj?.totalTokens).toBe(totalSessions * 120)
  })

  test('backfillLocalAttribution paginates past permanently unresolvable prefixes and wraps around to retry later', () => {
    const store = trackStore(new UsageStore(':memory:'))
    const baseTs = 1_766_900_000_000
    store.applyBatchDeltas({
      events: [
        // Phase 1 (agy cwd IS NULL): 2 unresolvable sessions followed by 1 resolvable session.
        ...['a-unres-1', 'a-unres-2', 'z-resolvable'].map((sid, idx) => ({
          id: `agy:${sid}:main:1:${baseTs + idx}`,
          host: 'local',
          engine: 'agy' as const,
          sourceKind: 'main',
          sessionId: sid,
          filePath: null,
          cwd: null,
          projectSlug: null,
          model: 'gemini-4-neon',
          tsMs: baseTs + idx,
          inputTokens: 100,
          outputTokens: 10,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          costUsdRaw: null,
        })),
        // Phase 2a (local cwd IS NOT NULL, project_slug IS NULL): 2 standalone cwds followed by 1 project cwd.
        ...['/a/standalone-1', '/a/standalone-2', '/m/project/repo'].map(
          (cwd, idx) => ({
            id: `claude:c-${idx}:m1`,
            host: 'local',
            engine: 'claude' as const,
            sourceKind: 'main',
            sessionId: `c-${idx}`,
            filePath: null,
            cwd,
            projectSlug: null,
            model: 'claude-sonnet-4-6',
            tsMs: baseTs + 100 + idx,
            inputTokens: 100,
            outputTokens: 10,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            reasoningTokens: 0,
            costUsdRaw: null,
          }),
        ),
        // Phase 2b (agy cwd IS NOT NULL, project_slug IS NULL): 2 unresolvable sessions followed by 1 multi-URI match.
        ...['b-unres-1', 'b-unres-2', 'z-multi-match'].map((sid, idx) => ({
          id: `agy:${sid}:main:2:${baseTs + 200 + idx}`,
          host: 'local',
          engine: 'agy' as const,
          sourceKind: 'main',
          sessionId: sid,
          filePath: null,
          cwd: `/z-scratch/${sid}`,
          projectSlug: null,
          model: 'gemini-4-neon',
          tsMs: baseTs + 200 + idx,
          inputTokens: 100,
          outputTokens: 10,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          costUsdRaw: null,
        })),
      ],
    })

    let newlyAddedProjectRoot: string | null = null
    const runPass = () =>
      store.backfillLocalAttribution({
        resolveAgyWorkspaces: (sid) => {
          if (sid === 'z-resolvable') return ['/m/project/repo']
          if (sid === 'z-multi-match') {
            return ['/z-scratch/z-multi-match', '/m/project/repo']
          }
          if (sid === 'a-unres-1' && newlyAddedProjectRoot) {
            return [newlyAddedProjectRoot]
          }
          return []
        },
        resolveProjectMatch: (cwd) => {
          if (cwd === '/m/project/repo') {
            return { slug: 'z-proj', matchedRootLength: cwd.length }
          }
          if (newlyAddedProjectRoot && cwd === newlyAddedProjectRoot) {
            return { slug: 'late-proj', matchedRootLength: cwd.length }
          }
          return null
        },
        maxUpdatesPerPhase: 2,
        maxScanKeysPerPhase: 2,
      })

    // Pass 1 scans the first 2 unresolvable keys in each phase -> 0 updates, cursors advance past prefix.
    expect(runPass()).toEqual({
      updatedAgyCwdRows: 0,
      updatedProjectSlugRows: 0,
      hasMore: true,
    })

    // Pass 2 advances past the unresolvable prefixes and resolves all 3 trailing keys.
    expect(runPass()).toEqual({
      updatedAgyCwdRows: 1,
      updatedProjectSlugRows: 2,
      hasMore: true,
    })

    const afterPass2 = new Map(store.queryEvents().map((r) => [r.id, r]))
    expect(
      afterPass2.get(`agy:z-resolvable:main:1:${baseTs + 2}`)?.projectSlug,
    ).toBe('z-proj')
    expect(afterPass2.get('claude:c-2:m1')?.projectSlug).toBe('z-proj')
    expect(
      afterPass2.get(`agy:z-multi-match:main:2:${baseTs + 202}`)?.projectSlug,
    ).toBe('z-proj')

    // Pass 3 finishes the remaining trailing page for Phase 2a and wraps its cursor back to ''.
    expect(runPass()).toEqual({
      updatedAgyCwdRows: 0,
      updatedProjectSlugRows: 0,
      hasMore: true,
    })

    // Now previously-unresolvable prefix keys become resolvable; wrapped cursors pick them up on pass 4.
    newlyAddedProjectRoot = '/a/standalone-1'
    expect(runPass()).toEqual({
      updatedAgyCwdRows: 1,
      updatedProjectSlugRows: 1,
      hasMore: true,
    })

    const afterPass4 = new Map(store.queryEvents().map((r) => [r.id, r]))
    expect(afterPass4.get(`agy:a-unres-1:main:1:${baseTs}`)?.projectSlug).toBe(
      'late-proj',
    )
    expect(afterPass4.get('claude:c-0:m1')?.projectSlug).toBe('late-proj')
  })
})
