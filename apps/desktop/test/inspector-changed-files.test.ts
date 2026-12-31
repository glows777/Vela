import { afterEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createRemoteHerdrExecutionEnv } from '../src/main/herdr/diff.ts'
import {
  commitWorkspaceChanges,
  readWorkspaceGitStatus,
} from '../src/main/workspace-inspector/git.ts'
import { execGit } from '../src/main/workspace-inspector/git-helpers.ts'
import { resolveWorkspaceTarget } from '../src/main/workspace-inspector/resolve.ts'
import { ChangedFileGroup } from '../src/renderer/inspector/change-branch-diff.tsx'
import { shouldStageAllOnCommit } from '../src/renderer/inspector/change-panel.tsx'
import type { WorkspaceChangedFile } from '../src/shared/workspace-inspector.ts'
import { makeLocalWorkspaceResolverDeps } from './support/fixtures.ts'

const tempDirs: string[] = []
afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

const runGit = (cwd: string, args: string[]) =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Inspector Test',
      GIT_AUTHOR_EMAIL: 'inspector@vela.local',
      GIT_COMMITTER_NAME: 'Inspector Test',
      GIT_COMMITTER_EMAIL: 'inspector@vela.local',
    },
  }).trim()

describe('ChangedFileGroup bounded pagination and truncation summary', () => {
  test('caps initial rendered rows for huge dirty file lists and shows honest Showing first N of M summary', () => {
    const files: WorkspaceChangedFile[] = Array.from(
      { length: 500 },
      (_, idx) => ({
        path: `src/file-${String(idx).padStart(4, '0')}.ts`,
        status: 'M',
        staged: false,
        additions: 1,
        deletions: 0,
        binary: false,
      }),
    )

    const html = renderToStaticMarkup(
      createElement(ChangedFileGroup, {
        label: 'Unstaged changes',
        heading: 'Changes',
        actionLabel: 'Stage all',
        files,
        busy: false,
        onBulkAction: () => {},
        onSelect: () => {},
      }),
    )

    const rowMatches = html.match(/<li\b/g) ?? []
    expect(rowMatches.length).toBeLessThan(500)
    expect(rowMatches.length).toBeGreaterThan(0)
    expect(html).toContain(`Showing first ${rowMatches.length} of 500 files`)
  })

  test('preserves repository-wide staged state when capping status rows and never auto-stages unstaged files', async () => {
    expect(
      shouldStageAllOnCommit({ truncated: false, stagedCount: 0 }, 0),
    ).toBe(true)
    expect(shouldStageAllOnCommit({ truncated: true, stagedCount: 1 }, 0)).toBe(
      false,
    )
    expect(shouldStageAllOnCommit({ truncated: true }, 0)).toBe(false)
    expect(shouldStageAllOnCommit({ truncated: true, stagedCount: 0 }, 0)).toBe(
      true,
    )
    expect(shouldStageAllOnCommit(undefined, 1)).toBe(false)

    const repoDir = mkdtempSync(path.join(tmpdir(), 'vela-staged-cap-'))
    tempDirs.push(repoDir)
    runGit(repoDir, ['init', '-b', 'main'])
    runGit(repoDir, ['config', 'user.name', 'Inspector Test'])
    runGit(repoDir, ['config', 'user.email', 'inspector@vela.local'])
    runGit(repoDir, ['config', 'commit.gpgsign', 'false'])
    writeFileSync(path.join(repoDir, 'README.md'), 'init\n')
    runGit(repoDir, ['add', 'README.md'])
    runGit(repoDir, ['commit', '-m', 'init'])

    // Create 15 unstaged `a-*` files that sort ahead of a single staged `z-staged.txt`.
    for (let i = 0; i < 15; i++) {
      writeFileSync(
        path.join(repoDir, `a-${String(i).padStart(3, '0')}.txt`),
        `unstaged-${i}\n`,
      )
    }
    writeFileSync(path.join(repoDir, 'z-staged.txt'), 'only this staged\n')
    runGit(repoDir, ['add', 'z-staged.txt'])

    const resolved = await resolveWorkspaceTarget(
      { kind: 'herdr', address: 'staged-cap' },
      makeLocalWorkspaceResolverDeps(repoDir, 'staged-cap'),
    )
    try {
      const capped = await readWorkspaceGitStatus(resolved, { maxFiles: 10 })
      expect(capped.truncated).toBe(true)
      expect(capped.totalFiles).toBe(16)
      expect(capped.stagedCount).toBe(1)
      expect(
        capped.files.some((f) => f.path === 'z-staged.txt' && f.staged),
      ).toBe(true)
      expect(shouldStageAllOnCommit(capped, 0)).toBe(false)

      const commitRes = await commitWorkspaceChanges(
        resolved,
        'commit staged only',
        {
          stageAll: shouldStageAllOnCommit(
            capped,
            capped.files.filter((f) => f.staged).length,
          ),
        },
      )
      const committedFiles = runGit(repoDir, [
        'show',
        '--pretty=format:',
        '--name-only',
        commitRes.sha,
      ])
        .split('\n')
        .filter(Boolean)
      expect(committedFiles).toEqual(['z-staged.txt'])
      // All 15 unstaged files must remain untracked/unstaged after committing z-staged.txt.
      expect(commitRes.status.files.filter((f) => !f.staged)).toHaveLength(15)
      expect(commitRes.status.stagedCount).toBe(0)
    } finally {
      await resolved.cleanup()
    }
  })

  test('execGit enforces bounded default maxStdoutBytes, readWorkspaceGitStatus caps huge status & trims partial trailing records, and remote diff chunks abort early', async () => {
    // 1. execGit default maxStdoutBytes bounds runaway stdout cleanly.
    const bigChunk = 'x'.repeat(256 * 1024)
    let emittedChunks = 0
    const mockResolved = {
      cwd: '/repo',
      isRemote: false,
      cleanup: async () => {},
      env: {
        id: 'mock',
        cwd: '/repo',
        async exec(
          _cmd: string | readonly string[],
          opts?: {
            onOutput?: (
              chunk: string,
              signal: AbortSignal | undefined,
              meta: { stream: 'stdout' | 'stderr' },
            ) => void
          },
          signal?: AbortSignal,
        ) {
          for (let i = 0; i < 32; i++) {
            if (signal?.aborted) {
              const err = new Error('Aborted') as Error & { code: string }
              err.code = 'aborted'
              return { ok: false as const, error: err }
            }
            emittedChunks += 1
            opts?.onOutput?.(bigChunk, signal, { stream: 'stdout' })
          }
          return { ok: true as const, value: { exitCode: 0 } }
        },
      },
    }
    const execRes = await execGit(
      mockResolved as unknown as Parameters<typeof execGit>[0],
      ['status'],
    )
    expect(execRes.truncated).toBe(true)
    expect(Buffer.byteLength(execRes.stdout, 'utf8')).toBeLessThanOrEqual(
      4 * 1024 * 1024,
    )
    expect(emittedChunks).toBeLessThan(32)

    // 2. readWorkspaceGitStatus caps huge dirty file lists (e.g. 2,500 files) with honest totalFiles & truncated flag.
    const totalDirty = 2_500
    const statusHeader = '# branch.oid 1111111\0# branch.head main\0'
    const statusEntries = Array.from(
      { length: totalDirty },
      (_, idx) => `? dir/file-${String(idx).padStart(5, '0')}.txt\0`,
    ).join('')
    const statusResolved = {
      cwd: '/repo',
      isRemote: true,
      cleanup: async () => {},
      env: {
        id: 'mock-huge',
        cwd: '/repo',
        async exec(
          cmd: string | readonly string[],
          opts?: {
            onOutput?: (
              chunk: string,
              signal: AbortSignal | undefined,
              meta: { stream: 'stdout' | 'stderr' },
            ) => void
          },
          signal?: AbortSignal,
        ) {
          const argv = Array.isArray(cmd) ? cmd : [cmd]
          if (argv.includes('--show-toplevel')) {
            opts?.onOutput?.('/repo\n', signal, { stream: 'stdout' })
          } else if (argv.includes('status')) {
            opts?.onOutput?.(statusHeader + statusEntries, signal, {
              stream: 'stdout',
            })
          }
          return { ok: true as const, value: { exitCode: 0 } }
        },
      },
    }
    const hugeStatus = await readWorkspaceGitStatus(
      statusResolved as unknown as Parameters<typeof readWorkspaceGitStatus>[0],
    )
    expect(hugeStatus.isRepo).toBe(true)
    expect(hugeStatus.files.length).toBeLessThanOrEqual(2_000)
    expect(hugeStatus.truncated).toBe(true)
    expect(hugeStatus.totalFiles).toBe(totalDirty)

    // 3. createRemoteHerdrExecutionEnv chunks large stdoutBytes and stops on abort without decoding all bytes.
    const payload = Buffer.alloc(1024 * 1024, 0x61) // 1 MiB of 'a'
    const remoteEnv = createRemoteHerdrExecutionEnv(
      {
        machineExec: async () => ({
          code: 0,
          signal: null,
          timed_out: false,
          truncated: false,
          stdout: '',
          stderr: '',
          stdoutBytes: payload,
          stderrBytes: new Uint8Array(0),
        }),
      },
      'box',
      '/srv/repo',
    )
    const ctrl = new AbortController()
    let deliveredBytes = 0
    let chunkCount = 0
    const remoteRes = await remoteEnv.exec(
      ['git', 'diff'],
      {
        onOutput(chunk) {
          chunkCount += 1
          deliveredBytes += Buffer.byteLength(chunk, 'utf8')
          ctrl.abort()
        },
      },
      ctrl.signal,
    )
    expect(remoteRes.ok).toBe(false)
    expect(chunkCount).toBe(1)
    expect(deliveredBytes).toBeLessThan(payload.byteLength)
  })
})
