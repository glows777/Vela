import { afterEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  commitWorkspaceChanges,
  readWorkspaceGitStatus,
} from '../src/main/workspace-inspector/git.ts'
import { resolveWorkspaceTarget } from '../src/main/workspace-inspector/resolve.ts'
import { ChangedFileGroup } from '../src/renderer/inspector/change-branch-diff.tsx'
import { shouldStageAllOnCommit } from '../src/renderer/inspector/change-panel.tsx'
import type { WorkspaceChangedFile } from '../src/shared/workspace-inspector.ts'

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
      { kind: 'session', sessionId: 'staged-cap' },
      { resolveSessionCwd: async () => repoDir },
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
})
