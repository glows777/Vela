import { afterEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  applyFileCheckpointPlan,
  buildClaudeFileHistoryPlan,
  buildFileCheckpointPreview,
  buildTranscriptPatchPlan,
  PatchConflictError,
  parseApplyPatchMutations,
} from '../src/main/herdr/checkpoint-files.ts'
import {
  HerdrCheckpointStore,
  isCheckpointTurnEdge,
  selectCheckpointForWindow,
} from '../src/main/herdr/checkpoints.ts'
import {
  resolveSafeBackupFile,
  resolveSafeWorkspacePath,
  WorkspaceContainmentError,
} from '../src/main/herdr/workspace-path-guard.ts'
import type { Message } from '../src/shared/bridge.ts'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function git(cwd: string, args: string[]): string {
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

function createGitWorkspace(): string {
  const repo = makeTempDir('vela-herdr-cp-repo-')
  git(repo, ['init', '-q', '-b', 'main'])
  writeFileSync(join(repo, 'app.ts'), 'const a = 1\nconst b = 2\n', 'utf8')
  writeFileSync(join(repo, 'keep.txt'), 'original keep\n', 'utf8')
  git(repo, ['add', '.'])
  git(repo, ['commit', '-q', '-m', 'initial'])
  return repo
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('workspace-path-guard security', () => {
  test('rejects path traversal, absolute escapes, NUL bytes, backslashes, and symlinks', () => {
    const outer = makeTempDir('vela-herdr-guard-')
    const workspace = join(outer, 'workspace')
    mkdirSync(join(workspace, 'src'), { recursive: true })
    const secret = join(outer, 'secret.txt')
    writeFileSync(secret, 'TOP_SECRET', 'utf8')
    writeFileSync(join(workspace, 'src', 'ok.ts'), 'export const x = 1\n')

    // Valid relative and absolute paths inside workspace pass.
    const okRel = resolveSafeWorkspacePath(workspace, 'src/ok.ts')
    expect(okRel.relPath).toBe('src/ok.ts')
    const okAbs = resolveSafeWorkspacePath(
      workspace,
      join(workspace, 'src', 'new-file.ts'),
    )
    expect(okAbs.relPath).toBe('src/new-file.ts')

    // Traversal, absolute outside, NUL, backslash, empty all fail with WorkspaceContainmentError.
    for (const bad of [
      '',
      '   ',
      '../secret.txt',
      'src/../../secret.txt',
      secret,
      '/etc/passwd',
      'src/ok.ts\0.txt',
      'src\\ok.ts',
    ]) {
      expect(() => resolveSafeWorkspacePath(workspace, bad)).toThrow(
        WorkspaceContainmentError,
      )
    }

    // Symlink file pointing outside workspace is rejected.
    symlinkSync(secret, join(workspace, 'link-secret.txt'))
    expect(() =>
      resolveSafeWorkspacePath(workspace, 'link-secret.txt'),
    ).toThrow(WorkspaceContainmentError)

    // Symlink directory pointing outside workspace is rejected.
    symlinkSync(outer, join(workspace, 'escape-dir'))
    expect(() =>
      resolveSafeWorkspacePath(workspace, 'escape-dir/secret.txt'),
    ).toThrow(WorkspaceContainmentError)

    // Backup file guard rejects traversal and symlink inside backup root.
    const backupRoot = join(outer, 'file-history', 'sid-1')
    mkdirSync(backupRoot, { recursive: true })
    writeFileSync(join(backupRoot, 'abc@v1'), 'backup ok', 'utf8')
    symlinkSync(secret, join(backupRoot, 'evil@v1'))

    expect(resolveSafeBackupFile(backupRoot, 'abc@v1')).toContain('abc@v1')
    for (const badBackup of ['../secret.txt', 'a/b', 'evil@v1', 'a\\b']) {
      expect(() => resolveSafeBackupFile(backupRoot, badBackup)).toThrow(
        WorkspaceContainmentError,
      )
    }
    expect(readFileSync(secret, 'utf8')).toBe('TOP_SECRET')
  })
})

describe('HerdrCheckpointStore (shadow git)', () => {
  test('snapshots, previews live diffs with computeLineDiff, restores safely, and preserves user git index', async () => {
    const repo = createGitWorkspace()
    const shadowBase = makeTempDir('vela-herdr-shadow-')
    let clock = 1_700_000_000_000
    const store = new HerdrCheckpointStore({
      baseDir: shadowBase,
      now: () => clock,
    })

    // Stage an unrelated change in the user's own git index to verify shadow repo never touches it.
    writeFileSync(join(repo, 'staged.txt'), 'staged by user\n', 'utf8')
    git(repo, ['add', 'staged.txt'])
    const headBefore = git(repo, ['rev-parse', 'HEAD'])

    const cp1 = await store.snapshot(repo, true)
    expect(cp1).not.toBeNull()
    expect(cp1!.tree).toMatch(/^[0-9a-f]{40,64}$/)

    // Make mutations across modified, added, deleted, and binary files.
    clock += 5_000
    writeFileSync(
      join(repo, 'app.ts'),
      'const a = 1\nconst b = 99\nconst c = 3\n',
      'utf8',
    )
    writeFileSync(join(repo, 'created.ts'), 'export const created = true\n')
    rmSync(join(repo, 'keep.txt'))
    writeFileSync(join(repo, 'bin.dat'), Buffer.from([0x00, 0x01, 0x02, 0xff]))

    const preview = await store.previewRestore(repo, cp1!.tree)
    expect(preview.available).toBe(true)
    expect(preview.source).toBe('git-shadow')
    expect(preview.filesChanged).toBe(4)

    const byPath = new Map(preview.files.map((f) => [f.path, f]))
    expect(byPath.get('app.ts')?.status).toBe('modified')
    expect(byPath.get('app.ts')?.rows.some((r) => r.op === 'remove')).toBe(true)
    expect(byPath.get('app.ts')?.rows.some((r) => r.op === 'add')).toBe(true)
    expect(byPath.get('created.ts')?.status).toBe('deleted')
    expect(byPath.get('keep.txt')?.status).toBe('added')
    expect(byPath.get('bin.dat')?.binary).toBe(true)
    expect(byPath.get('bin.dat')?.rows).toEqual([])

    // Restore back to cp1.
    clock += 5_000
    const restored = await store.restore(repo, cp1!.tree)
    expect(restored.filesChanged).toBe(4)
    expect(readFileSync(join(repo, 'app.ts'), 'utf8')).toBe(
      'const a = 1\nconst b = 2\n',
    )
    expect(readFileSync(join(repo, 'keep.txt'), 'utf8')).toBe('original keep\n')
    expect(existsSync(join(repo, 'created.ts'))).toBe(false)
    expect(existsSync(join(repo, 'bin.dat'))).toBe(false)

    // Pre-restore safety snapshot was appended, so the post-edit state is still recoverable.
    const logged = await store.list(repo)
    expect(logged.length).toBeGreaterThanOrEqual(2)
    expect(logged.at(-1)?.tree).toBe(restored.before.tree)

    // Restoring back to the safety snapshot brings the mutated files right back.
    clock += 5_000
    await store.restore(repo, restored.before.tree)
    expect(existsSync(join(repo, 'created.ts'))).toBe(true)

    // User's HEAD and git index were untouched by shadow operations.
    expect(git(repo, ['rev-parse', 'HEAD'])).toBe(headBefore)
    expect(git(repo, ['diff', '--cached', '--name-only'])).toBe('staged.txt')
  })

  test('rejects mode 120000 symlink entries in targetTree across ALL changed paths without materializing them', async () => {
    const outer = makeTempDir('vela-herdr-symlink-tree-')
    const repo = join(outer, 'repo')
    mkdirSync(repo, { recursive: true })
    const secret = join(outer, 'secret.txt')
    writeFileSync(secret, 'OUTSIDE_SECRET', 'utf8')

    git(repo, ['init', '-q', '-b', 'main'])
    writeFileSync(join(repo, 'app.ts'), 'export const v = 1\n', 'utf8')
    git(repo, ['add', '.'])
    git(repo, ['commit', '-q', '-m', 'init'])

    const shadowBase = makeTempDir('vela-herdr-symlink-shadow-')
    let clock = 1_700_000_000_000
    const store = new HerdrCheckpointStore({
      baseDir: shadowBase,
      now: () => clock,
    })

    // Snapshot a tree containing >20 normal files PLUS a deleted-later mode 120000 symlink
    // named `z-escape-link` (sorted past the 20-file preview slice).
    for (let i = 0; i < 24; i++) {
      writeFileSync(
        join(repo, `file-${String(i).padStart(2, '0')}.txt`),
        `v1-${i}\n`,
        'utf8',
      )
    }
    const linkPath = join(repo, 'z-escape-link')
    symlinkSync(secret, linkPath)
    const cpWithSymlink = await store.snapshot(repo, true)
    expect(cpWithSymlink).not.toBeNull()

    // Remove the symlink and mutate the 24 normal files so z-escape-link is entry #25.
    clock += 5_000
    rmSync(linkPath)
    for (let i = 0; i < 24; i++) {
      writeFileSync(
        join(repo, `file-${String(i).padStart(2, '0')}.txt`),
        `v2-${i}\n`,
        'utf8',
      )
    }

    await expect(
      store.previewRestore(repo, cpWithSymlink!.tree),
    ).rejects.toThrow(WorkspaceContainmentError)
    await expect(store.restore(repo, cpWithSymlink!.tree)).rejects.toThrow(
      WorkspaceContainmentError,
    )
    expect(existsSync(linkPath)).toBe(false)
    expect(readFileSync(secret, 'utf8')).toBe('OUTSIDE_SECRET')
  })

  test('selectCheckpointForWindow & isCheckpointTurnEdge match Alma timing semantics', () => {
    const cps = [
      { at: 1000, tree: 'a'.repeat(40) },
      { at: 2000, tree: 'b'.repeat(40) },
      { at: 3500, tree: 'c'.repeat(40) },
    ]
    expect(selectCheckpointForWindow(cps, 1500, 3000)?.tree).toBe(
      'b'.repeat(40),
    )
    expect(selectCheckpointForWindow(cps, 2500, 3000)).toBeNull()
    expect(selectCheckpointForWindow(cps, 1500, null)?.tree).toBe(
      'c'.repeat(40),
    )

    expect(isCheckpointTurnEdge('idle', 'working')).toBe(true)
    expect(isCheckpointTurnEdge('working', 'done')).toBe(true)
    expect(isCheckpointTurnEdge('working', 'working')).toBe(false)
    expect(isCheckpointTurnEdge(undefined, 'done')).toBe(false)
  })
})

describe('Claude file-history & transcript-patch checkpoints', () => {
  test('Claude file-history-snapshot builds preview, restores with backup, and rejects ../ escapes', () => {
    const outer = makeTempDir('vela-herdr-claude-fh-')
    const workspace = join(outer, 'repo')
    const claudeDir = join(outer, '.claude')
    const backupDir = join(outer, 'backups')
    const sessionId = '11111111-1111-4111-8111-111111111111'
    mkdirSync(join(workspace, 'src'), { recursive: true })
    mkdirSync(join(claudeDir, 'file-history', sessionId), { recursive: true })

    // Outside file must never be read or touched.
    const outsideSecret = join(outer, 'outside.txt')
    writeFileSync(outsideSecret, 'DO_NOT_TOUCH', 'utf8')

    // Current workspace files (post-agent edit).
    writeFileSync(join(workspace, 'src', 'index.ts'), 'export const v = 2\n')
    writeFileSync(join(workspace, 'src', 'added.ts'), 'export const n = 1\n')

    // Prior backup in ~/.claude/file-history/<sid>/.
    writeFileSync(
      join(claudeDir, 'file-history', sessionId, 'hash1@v1'),
      'export const v = 1\n',
    )

    const transcriptLines = [
      JSON.stringify({
        type: 'user',
        uuid: 'u-1',
        message: { role: 'user', content: 'edit files' },
      }),
      JSON.stringify({
        type: 'file-history-snapshot',
        messageId: 'u-1',
        snapshot: {
          messageId: 'u-1',
          trackedFileBackups: {
            'src/index.ts': { backupFileName: 'hash1@v1', version: 1 },
            'src/added.ts': { backupFileName: null, version: 1 },
          },
        },
      }),
      // Later snapshot for same file (both exact and ./-prefixed alias) must NOT override earliest backup.
      JSON.stringify({
        type: 'file-history-snapshot',
        messageId: 'u-2',
        snapshot: {
          messageId: 'u-2',
          trackedFileBackups: {
            'src/index.ts': { backupFileName: 'later-missing@v2', version: 2 },
            './src/index.ts': {
              backupFileName: 'later-missing-alias@v2',
              version: 2,
            },
          },
        },
      }),
    ]

    const plan = buildClaudeFileHistoryPlan({
      transcriptLines,
      targetLineNumber: 1,
      targetUuid: 'u-1',
      sessionId,
      workspaceRoot: workspace,
      claudeConfigDir: claudeDir,
    })
    expect(plan).not.toBeNull()
    expect(plan!.source).toBe('claude-file-history')
    expect(plan!.targets.map((t) => t.relPath)).toEqual([
      'src/index.ts',
      'src/added.ts',
    ])

    const preview = buildFileCheckpointPreview(plan!, workspace)
    expect(preview.available).toBe(true)
    expect(preview.filesChanged).toBe(2)
    expect(preview.insertions).toBe(1)
    expect(preview.deletions).toBe(2)

    const applied = applyFileCheckpointPlan(plan!, workspace, backupDir)
    expect(applied.filesChanged).toBe(2)
    expect(readFileSync(join(workspace, 'src', 'index.ts'), 'utf8')).toBe(
      'export const v = 1\n',
    )
    expect(existsSync(join(workspace, 'src', 'added.ts'))).toBe(false)
    // Pre-restore backup was saved before overwriting/deleting.
    const snapDirs = readdirSync(backupDir)
    expect(snapDirs.length).toBe(1)
    expect(
      readFileSync(join(backupDir, snapDirs[0]!, 'src', 'index.ts'), 'utf8'),
    ).toBe('export const v = 2\n')

    // Real-world Claude `../outside.txt` trackedFileBackups entry is strictly rejected.
    const maliciousLines = [
      JSON.stringify({
        type: 'file-history-snapshot',
        messageId: 'u-1',
        snapshot: {
          messageId: 'u-1',
          trackedFileBackups: {
            '../outside.txt': { backupFileName: null, version: 1 },
          },
        },
      }),
    ]
    expect(() =>
      buildClaudeFileHistoryPlan({
        transcriptLines: maliciousLines,
        targetLineNumber: 1,
        targetUuid: 'u-1',
        sessionId,
        workspaceRoot: workspace,
        claudeConfigDir: claudeDir,
      }),
    ).toThrow(WorkspaceContainmentError)
    expect(readFileSync(outsideSecret, 'utf8')).toBe('DO_NOT_TOUCH')
  })

  test('Codex apply_patch and pi edit reverse-patch preview, restore, and conflict detection', () => {
    const workspace = makeTempDir('vela-herdr-patch-')
    mkdirSync(join(workspace, 'src'), { recursive: true })
    writeFileSync(
      join(workspace, 'src', 'math.ts'),
      'export function add(a: number, b: number) {\n  return a + b + 1\n}\n',
    )
    writeFileSync(
      join(workspace, 'src', 'extra.ts'),
      'export const extra = 1\n',
    )

    const patch = [
      '*** Begin Patch',
      '*** Update File: src/math.ts',
      '@@',
      ' export function add(a: number, b: number) {',
      '-  return a + b',
      '+  return a + b + 1',
      ' }',
      '*** Add File: src/extra.ts',
      '+export const extra = 1',
      '*** Delete File: src/removed.ts',
      '-export const old = 42',
      '*** End Patch',
    ].join('\n')

    expect(parseApplyPatchMutations(patch).length).toBe(3)

    const messages: Message[] = [
      {
        id: 'u1',
        sessionId: 's1',
        role: 'user',
        text: 'Update math',
        createdAt: '2026-12-20T10:00:00.000Z',
      },
      {
        id: 'a1',
        sessionId: 's1',
        role: 'assistant',
        text: 'Done',
        tools: [{ name: 'apply_patch', input: patch, status: 'done' }],
        createdAt: '2026-12-20T10:01:00.000Z',
      },
    ]

    const plan = buildTranscriptPatchPlan({
      messages,
      fromMessageIndex: 0,
      workspaceRoot: workspace,
    })
    expect(plan).not.toBeNull()
    const preview = buildFileCheckpointPreview(plan!, workspace)
    expect(preview.filesChanged).toBe(3)

    applyFileCheckpointPlan(plan!, workspace)
    expect(readFileSync(join(workspace, 'src', 'math.ts'), 'utf8')).toBe(
      'export function add(a: number, b: number) {\n  return a + b\n}\n',
    )
    expect(existsSync(join(workspace, 'src', 'extra.ts'))).toBe(false)
    expect(readFileSync(join(workspace, 'src', 'removed.ts'), 'utf8')).toBe(
      'export const old = 42\n',
    )

    // Diverged file fails loudly with PatchConflictError instead of silently corrupting disk.
    expect(() =>
      buildTranscriptPatchPlan({
        messages,
        fromMessageIndex: 0,
        workspaceRoot: workspace,
      }),
    ).toThrow(PatchConflictError)

    // Full Write without git snapshot also fails loudly with PatchConflictError.
    const writeMessages: Message[] = [
      {
        id: 'a2',
        sessionId: 's1',
        role: 'assistant',
        text: 'Wrote file',
        tools: [
          {
            name: 'write',
            input: { path: 'src/math.ts', content: 'overwritten' },
            status: 'done',
          },
        ],
        createdAt: '2026-12-20T10:02:00.000Z',
      },
    ]
    expect(() =>
      buildTranscriptPatchPlan({
        messages: writeMessages,
        fromMessageIndex: 0,
        workspaceRoot: workspace,
      }),
    ).toThrow(PatchConflictError)

    // Codex `*** Move to:` (both move-only and move+edit) fails loudly with PatchConflictError
    // instead of silently dropping the rename or mutating the old filename.
    const moveOnlyPatch = [
      '*** Begin Patch',
      '*** Update File: src/math.ts',
      '*** Move to: src/calc.ts',
      '*** End Patch',
    ].join('\n')
    const moveWithEditPatch = [
      '*** Begin Patch',
      '*** Update File: src/math.ts',
      '*** Move to: src/calc.ts',
      '@@',
      ' export function add(a: number, b: number) {',
      '-  return a + b',
      '+  return a + b + 2',
      ' }',
      '*** End Patch',
    ].join('\n')
    expect(parseApplyPatchMutations(moveOnlyPatch)).toEqual([
      { kind: 'move', rawPath: 'src/math.ts', targetPath: 'src/calc.ts' },
    ])
    expect(parseApplyPatchMutations(moveWithEditPatch)).toEqual([
      { kind: 'move', rawPath: 'src/math.ts', targetPath: 'src/calc.ts' },
    ])
    for (const renamePatch of [moveOnlyPatch, moveWithEditPatch]) {
      const renameMessages: Message[] = [
        {
          id: 'a-move',
          sessionId: 's1',
          role: 'assistant',
          text: 'Renamed',
          tools: [{ name: 'apply_patch', input: renamePatch, status: 'done' }],
          createdAt: '2026-12-20T10:03:00.000Z',
        },
      ]
      expect(() =>
        buildTranscriptPatchPlan({
          messages: renameMessages,
          fromMessageIndex: 0,
          workspaceRoot: workspace,
        }),
      ).toThrow(PatchConflictError)
    }
  })

  test('clears stale regular shadow index.lock (>60s) before git add while preserving fresh locks and refusing symlinks', async () => {
    const repo = createGitWorkspace()
    const baseDir = makeTempDir('vela-herdr-cp-lock-')
    const outsideTarget = join(
      makeTempDir('vela-herdr-cp-outside-'),
      'keep.txt',
    )
    writeFileSync(outsideTarget, 'do-not-delete\n', 'utf8')

    const clock = 1_700_000_200_000
    const store = new HerdrCheckpointStore({ baseDir, now: () => clock })
    const cp1 = await store.snapshot(repo, { force: true })
    expect(cp1).not.toBeNull()

    const shadowDirs = readdirSync(baseDir)
    expect(shadowDirs).toHaveLength(1)
    const lockPath = join(baseDir, shadowDirs[0]!, 'index.lock')

    // 1. Stale regular index.lock (>60s old) is automatically unlinked so snapshot recovers cleanly.
    writeFileSync(lockPath, 'stale', 'utf8')
    const staleSec = (clock - 65_000) / 1000
    utimesSync(lockPath, staleSec, staleSec)
    writeFileSync(join(repo, 'a.txt'), 'after stale lock\n', 'utf8')

    const cp2 = await store.snapshot(repo, { force: true })
    expect(cp2).not.toBeNull()
    expect(cp2!.tree).not.toBe(cp1!.tree)
    expect(existsSync(lockPath)).toBe(false)

    // 2. Fresh index.lock (<60s old) is NOT removed prematurely (git fails loudly).
    writeFileSync(lockPath, 'fresh', 'utf8')
    const freshSec = (clock - 10_000) / 1000
    utimesSync(lockPath, freshSec, freshSec)
    await expect(store.snapshot(repo, { force: true })).rejects.toThrow(
      /index\.lock/i,
    )
    expect(existsSync(lockPath)).toBe(true)
    rmSync(lockPath, { force: true })

    // 3. Symlink index.lock is NEVER unlinked or followed.
    symlinkSync(outsideTarget, lockPath)
    await expect(store.snapshot(repo, { force: true })).rejects.toThrow(
      /index\.lock|symlink/i,
    )
    expect(readFileSync(outsideTarget, 'utf8')).toBe('do-not-delete\n')
  })
})
