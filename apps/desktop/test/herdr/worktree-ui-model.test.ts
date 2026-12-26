import { afterEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { ExecutionEnv } from '@glows777/vela/internal/shared/execution'
import { readWorkspaceBranchDiff } from '../../src/main/workspace-inspector/git-branch-diff.ts'
import type { ResolvedWorkspace } from '../../src/main/workspace-inspector/resolve.ts'
import {
  buildFastLauncherRequest,
  canUseFastLauncherWorktree,
} from '../../src/renderer/herdr/fast-agent-launcher-model.ts'
import { buildHerdrAgentContextMenuItems } from '../../src/renderer/herdr/herdr-space-menu.tsx'
import { buildHerdrRunInput } from '../../src/renderer/herdr/new-agent-dialog.tsx'
import {
  buildFixCiPrompt,
  isSafeHttpUrl,
  shouldQueryPrForInspection,
} from '../../src/renderer/herdr/use-sidebar-worktree-status.ts'
import {
  loadWorktreeWorkspacePref,
  resolveDefaultWorktreeBaseRef,
  saveWorktreeWorkspacePref,
  WORKTREE_PREFS_STORAGE_KEY,
  worktreeWorkspacePrefKey,
} from '../../src/renderer/herdr/worktree-prefs.ts'
import { buildHomeHerdrLaunch } from '../../src/renderer/home/home-helpers.ts'
import type {
  HerdrListWorktreeBranchesResult,
  HerdrWorktreeInspection,
  HerdrWorktreePrInfo,
} from '../../src/shared/herdr-worktree.ts'
import { createTranslator } from '../../src/shared/i18n/index.ts'

const origLocalStorage = globalThis.localStorage

function installMockStorage() {
  const store = new Map<string, string>()
  const mock = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, value)
    },
    removeItem: (key: string) => {
      store.delete(key)
    },
    clear: () => store.clear(),
    get length() {
      return store.size
    },
    key: (index: number) => [...store.keys()][index] ?? null,
  }
  Object.defineProperty(globalThis, 'localStorage', {
    value: mock,
    configurable: true,
    writable: true,
  })
  return store
}

afterEach(() => {
  Object.defineProperty(globalThis, 'localStorage', {
    value: origLocalStorage,
    configurable: true,
    writable: true,
  })
})

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test User',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test User',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      GIT_TERMINAL_PROMPT: '0',
    },
  }).trim()
}

function makeLocalResolvedWorkspace(root: string): ResolvedWorkspace {
  const env: Pick<ExecutionEnv, 'id' | 'exec'> = {
    id: 'node:local',
    exec: async (argv, opts) => {
      const proc = Bun.spawn(argv, {
        cwd: opts?.cwd ?? root,
        env: { ...process.env, ...opts?.env },
        stdout: 'pipe',
        stderr: 'pipe',
      })
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ])
      if (stdout)
        opts?.onOutput?.(stdout, new AbortController().signal, {
          stream: 'stdout',
        })
      if (stderr)
        opts?.onOutput?.(stderr, new AbortController().signal, {
          stream: 'stderr',
        })
      return { ok: true, value: { exitCode, timedOut: false, aborted: false } }
    },
  }
  return {
    root,
    isRemote: false,
    env: env as ExecutionEnv,
    cleanup: async () => {},
  }
}

describe('worktree-prefs per-workspace persistence', () => {
  test('separates local and remote SSH workspace keys and round-trips preferences', () => {
    installMockStorage()

    expect(worktreeWorkspacePrefKey(null, '/repo/vela/')).toBe('::/repo/vela')
    expect(worktreeWorkspacePrefKey('gpu-box', '/srv/vela/')).toBe(
      'gpu-box::/srv/vela',
    )
    expect(worktreeWorkspacePrefKey(null, '   ')).toBeNull()

    saveWorktreeWorkspacePref(null, '/repo/vela/', {
      enabled: true,
      baseRef: 'main',
    })
    saveWorktreeWorkspacePref('gpu-box', '/repo/vela', {
      enabled: false,
      baseRef: 'origin/release',
    })

    expect(loadWorktreeWorkspacePref(null, '/repo/vela')).toEqual({
      enabled: true,
      baseRef: 'main',
    })
    expect(loadWorktreeWorkspacePref('gpu-box', '/repo/vela/')).toEqual({
      enabled: false,
      baseRef: 'origin/release',
    })
  })

  test('ignores corrupted localStorage JSON gracefully', () => {
    const store = installMockStorage()
    store.set(WORKTREE_PREFS_STORAGE_KEY, '{not-json')
    expect(loadWorktreeWorkspacePref(null, '/repo/vela')).toBeNull()
  })

  test('resolveDefaultWorktreeBaseRef prioritizes saved -> default -> current -> HEAD', () => {
    const result: HerdrListWorktreeBranchesResult = {
      repoRoot: '/repo/vela',
      currentBranch: 'feat/ui',
      defaultBranch: 'main',
      branches: [
        {
          name: 'main',
          kind: 'local',
          isCurrent: false,
          isDefault: true,
          commitSha: 'aaaa',
        },
        {
          name: 'feat/ui',
          kind: 'local',
          isCurrent: true,
          isDefault: false,
          commitSha: 'bbbb',
        },
        {
          name: 'origin/release',
          kind: 'remote',
          isCurrent: false,
          isDefault: false,
          commitSha: 'cccc',
        },
      ],
      worktrees: [],
    }

    expect(resolveDefaultWorktreeBaseRef(result, 'origin/release')).toBe(
      'origin/release',
    )
    expect(resolveDefaultWorktreeBaseRef(result, 'deleted-branch')).toBe('main')
    expect(resolveDefaultWorktreeBaseRef(result, null)).toBe('main')
    expect(resolveDefaultWorktreeBaseRef(null, 'main')).toBe('main')
    expect(resolveDefaultWorktreeBaseRef(null, '')).toBe('HEAD')
  })
})

describe('full-entry worktree launch builders (local + remote + baseRef)', () => {
  test('buildHerdrRunInput forwards worktree and worktreeBaseRef for local and remote', () => {
    const remoteInput = buildHerdrRunInput({
      machine: 'gpu-box',
      agent: 'claude',
      folder: '/srv/app',
      name: 'wt-test',
      firstMessage: 'Fix failing test',
      worktree: true,
      worktreeBaseRef: 'origin/main',
    })
    expect(remoteInput.on).toBe('gpu-box')
    expect(remoteInput.worktree).toBe(true)
    expect(remoteInput.worktreeBaseRef).toBe('origin/main')

    const noWtInput = buildHerdrRunInput({
      machine: '__local__',
      agent: 'claude',
      folder: '/repo/app',
      name: '',
      firstMessage: '',
      worktree: false,
      worktreeBaseRef: 'origin/main',
    })
    expect(noWtInput.worktree).toBeUndefined()
    expect(noWtInput.worktreeBaseRef).toBeUndefined()
  })

  test('Fast launcher allows remote SSH worktrees and carries worktreeBaseRef', () => {
    const remoteSpace = {
      key: 'gpu-box::sp-1',
      machine: 'gpu-box',
      machineLabel: 'gpu-box',
      realSpaceId: 'sp-1',
      name: 'ml-gateway',
      folder: '/srv/ml-gateway',
      inHerdrDoc: true,
      empty: false,
    }
    expect(canUseFastLauncherWorktree(remoteSpace)).toBe(true)
    const req = buildFastLauncherRequest({
      agent: 'codex',
      space: remoteSpace,
      worktree: true,
      worktreeBaseRef: 'origin/develop',
    })
    expect(req.intent?.machine).toBe('gpu-box')
    expect(req.intent?.worktree).toBe(true)
    expect(req.intent?.worktreeBaseRef).toBe('origin/develop')
    expect(req.input?.on).toBe('gpu-box')
    expect(req.input?.worktree).toBe(true)
    expect(req.input?.worktreeBaseRef).toBe('origin/develop')
  })

  test('buildHomeHerdrLaunch builds canonical intent + input with remote & worktreeBaseRef', () => {
    const req = buildHomeHerdrLaunch({
      agent: 'claude',
      text: 'Audit worktree diff',
      machine: 'mbp',
      cwd: '/srv/vela',
      spaceId: 'sp-vela',
      bypassPermissions: false,
      worktree: true,
      worktreeBaseRef: 'main',
    })
    expect(req.machine).toBe('mbp')
    expect(req.intent.machine).toBe('mbp')
    expect(req.intent.spaceId).toBe('sp-vela')
    expect(req.intent.worktree).toBe(true)
    expect(req.intent.worktreeBaseRef).toBe('main')
    expect(req.input.on).toBe('mbp')
    expect(req.input.worktree).toBe(true)
    expect(req.input.worktreeBaseRef).toBe('main')
  })
})

describe('sidebar PR & Landed helpers', () => {
  const samplePr: HerdrWorktreePrInfo = {
    number: 1241,
    url: 'https://github.com/glows777/Vela/pull/1241',
    title: 'Slice B1',
    state: 'OPEN',
    isDraft: false,
    ci: 'failing',
    headRefName: 'projects-v2/b1',
    baseRefName: 'main',
  }

  test('isSafeHttpUrl enforces strict http/https scheme validation', () => {
    expect(isSafeHttpUrl('https://github.com/glows777/Vela/pull/42')).toBe(true)
    expect(isSafeHttpUrl('http://git.internal/org/repo/pull/7')).toBe(true)
    expect(isSafeHttpUrl('javascript:alert(1)')).toBe(false)
    expect(isSafeHttpUrl('file:///etc/passwd')).toBe(false)
    expect(isSafeHttpUrl('data:text/html,hi')).toBe(false)
    expect(isSafeHttpUrl('')).toBe(false)
    expect(isSafeHttpUrl(undefined)).toBe(false)
  })

  test('buildFixCiPrompt localizes prompts cleanly in en and zh-Hans', () => {
    const en = createTranslator('en')
    const zh = createTranslator('zh-Hans')
    expect(buildFixCiPrompt(samplePr, en)).toContain('PR #1241')
    expect(buildFixCiPrompt(samplePr, en)).toContain(samplePr.url)
    expect(buildFixCiPrompt(samplePr, zh)).toContain('PR #1241')
    expect(
      buildFixCiPrompt({ ...samplePr, url: 'javascript:evil()' }, en),
    ).not.toContain('javascript:')
  })

  test('buildHerdrAgentContextMenuItems exposes Open PR and Fix CI only when valid', () => {
    const en = createTranslator('en')
    const withPr = buildHerdrAgentContextMenuItems({
      herdrAppAvailable: false,
      pinned: false,
      isMuted: false,
      canMarkUnread: true,
      canArchive: true,
      pr: samplePr,
      canFixCi: true,
      t: en,
    })
    const ids = withPr.map((item) => ('id' in item ? item.id : 'sep'))
    expect(ids).toContain('open-pr')
    expect(ids).toContain('fix-ci')

    const unsafePr = buildHerdrAgentContextMenuItems({
      herdrAppAvailable: false,
      pinned: false,
      isMuted: false,
      canMarkUnread: true,
      pr: { ...samplePr, url: 'file:///tmp/x' },
      canFixCi: true,
      t: en,
    })
    const unsafeIds = unsafePr.map((item) => ('id' in item ? item.id : 'sep'))
    expect(unsafeIds).not.toContain('open-pr')
    expect(unsafeIds).toContain('fix-ci')

    const noPr = buildHerdrAgentContextMenuItems({
      herdrAppAvailable: false,
      pinned: false,
      isMuted: false,
      canMarkUnread: true,
      t: en,
    })
    const noPrIds = noPr.map((item) => ('id' in item ? item.id : 'sep'))
    expect(noPrIds).not.toContain('open-pr')
    expect(noPrIds).not.toContain('fix-ci')
  })

  test('shouldQueryPrForInspection skips non-worktree default branch and non-git directories', () => {
    const baseInspection: HerdrWorktreeInspection = {
      machine: null,
      isGitRepo: true,
      isWorktree: false,
      repoRoot: '/repo',
      worktreePath: '/repo',
      branchName: 'main',
      detached: false,
      defaultBranch: 'main',
      headSha: 'abc1234',
      dirty: false,
      dirtyCount: 0,
      stagedCount: 0,
      unstagedCount: 0,
      untrackedCount: 0,
      dirtyFiles: [],
      unpushedCount: 0,
      aheadOfDefaultCount: 0,
      landed: true,
      landedState: {
        landed: true,
        reason: 'same_commit',
        headSha: 'abc1234',
        baseRef: 'main',
        baseSha: 'abc1234',
        cached: false,
      },
      safeToRemove: false,
      warnings: [],
    }
    expect(shouldQueryPrForInspection(baseInspection)).toBe(false)
    expect(
      shouldQueryPrForInspection({
        ...baseInspection,
        branchName: 'feat/pr-badges',
      }),
    ).toBe(true)
    expect(
      shouldQueryPrForInspection({
        ...baseInspection,
        isWorktree: true,
        branchName: 'herdr/claude-1',
      }),
    ).toBe(true)
    expect(
      shouldQueryPrForInspection({
        ...baseInspection,
        isGitRepo: false,
      }),
    ).toBe(false)
  })
})

describe('workspaceInspector readWorkspaceBranchDiff on real Git worktree', () => {
  test('returns committed, working-tree, and untracked changes vs base branch and file patches', async () => {
    const tmp = realpathSync(mkdtempSync(path.join(tmpdir(), 'vela-b2-diff-')))
    try {
      const repoDir = path.join(tmp, 'repo')
      const wtDir = path.join(tmp, 'wt-feature')
      git(tmp, 'init', '-b', 'main', repoDir)
      writeFileSync(path.join(repoDir, 'base.txt'), 'line1\nline2\n')
      git(repoDir, 'add', 'base.txt')
      git(repoDir, 'commit', '-m', 'initial commit')

      git(repoDir, 'worktree', 'add', '-b', 'feat/worktree-ui', wtDir, 'main')
      writeFileSync(path.join(wtDir, 'committed.txt'), 'hello branch\n')
      git(wtDir, 'add', 'committed.txt')
      git(wtDir, 'commit', '-m', 'add committed file')

      writeFileSync(path.join(wtDir, 'base.txt'), 'line1\nline2-edited\n')
      writeFileSync(path.join(wtDir, 'notes.md'), '# untracked note\n')

      const resolved = makeLocalResolvedWorkspace(wtDir)
      const list = await readWorkspaceBranchDiff(resolved, { baseRef: 'main' })
      expect(list.baseRef).toBe('main')
      expect(list.files.map((f) => f.path)).toEqual([
        'base.txt',
        'committed.txt',
        'notes.md',
      ])
      expect(list.files.find((f) => f.path === 'notes.md')?.status).toBe('?')
      expect(list.files.find((f) => f.path === 'notes.md')?.additions).toBe(1)

      const trackedPatch = await readWorkspaceBranchDiff(resolved, {
        baseRef: 'main',
        path: 'committed.txt',
      })
      expect(trackedPatch.patch?.binary).toBe(false)
      expect(trackedPatch.patch?.text).toContain('+hello branch')

      const untrackedPatch = await readWorkspaceBranchDiff(resolved, {
        baseRef: 'main',
        path: 'notes.md',
      })
      expect(untrackedPatch.patch?.binary).toBe(false)
      expect(untrackedPatch.patch?.text).toContain('+# untracked note')

      await expect(
        readWorkspaceBranchDiff(resolved, { baseRef: 'nonexistent-ref' }),
      ).rejects.toThrow('could not be resolved')
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  test('returns empty diff for clean unrelated histories and throws on fatal merge-base errors', async () => {
    const tmp = realpathSync(
      mkdtempSync(path.join(tmpdir(), 'vela-b2-orphan-')),
    )
    try {
      const repoDir = path.join(tmp, 'repo')
      git(tmp, 'init', '-b', 'main', repoDir)
      writeFileSync(path.join(repoDir, 'main.txt'), 'root\n')
      git(repoDir, 'add', 'main.txt')
      git(repoDir, 'commit', '-m', 'main root')

      git(repoDir, 'checkout', '--orphan', 'orphan-branch')
      git(repoDir, 'rm', '-rf', '.')
      writeFileSync(path.join(repoDir, 'orphan.txt'), 'separate\n')
      git(repoDir, 'add', 'orphan.txt')
      git(repoDir, 'commit', '-m', 'orphan root')

      const resolved = makeLocalResolvedWorkspace(repoDir)
      const unrelated = await readWorkspaceBranchDiff(resolved, {
        baseRef: 'main',
      })
      expect(unrelated).toEqual({ baseRef: 'main', files: [] })
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }

    const failingEnv: Pick<ExecutionEnv, 'id' | 'exec'> = {
      id: 'node:stub',
      exec: async (argv, opts) => {
        const joined = argv.join(' ')
        const emit = (text: string, stream: 'stdout' | 'stderr') =>
          opts?.onOutput?.(text, new AbortController().signal, { stream })
        if (joined.includes('--show-toplevel')) {
          emit('/stub/repo\n', 'stdout')
          return {
            ok: true,
            value: { exitCode: 0, timedOut: false, aborted: false },
          }
        }
        if (joined.includes('--verify')) {
          emit('deadbeef\n', 'stdout')
          return {
            ok: true,
            value: { exitCode: 0, timedOut: false, aborted: false },
          }
        }
        if (joined.includes('merge-base')) {
          emit('fatal: object database corrupt\n', 'stderr')
          return {
            ok: true,
            value: { exitCode: 128, timedOut: false, aborted: false },
          }
        }
        return {
          ok: true,
          value: { exitCode: 0, timedOut: false, aborted: false },
        }
      },
    }
    const failingWorkspace: ResolvedWorkspace = {
      root: '/stub/repo',
      isRemote: false,
      env: failingEnv as ExecutionEnv,
      cleanup: async () => {},
    }
    await expect(
      readWorkspaceBranchDiff(failingWorkspace, { baseRef: 'main' }),
    ).rejects.toThrow(
      'Git merge-base failed against main: fatal: object database corrupt',
    )
  })
})
