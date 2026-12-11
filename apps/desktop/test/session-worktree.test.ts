import { expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRuntime } from '@glows777/vela'
import { createFauxModel, fauxText } from '@glows777/vela/testing'
import {
  createDesktopSession,
  DesktopClientIdTracker,
  deleteDesktopSession,
  submitDesktopMessage,
} from '../src/main/runtime-bridge.ts'
import { listDesktopSessions } from '../src/main/runtime-listing.ts'
import { previewSessionCheckout } from '../src/main/session-worktree.ts'

test('first-send worktree stays under its pinned subdirectory and deletion rechecks confirmed risks', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'desktop-worktree-')))
  const owner = join(dir, 'owner'),
    repo = join(dir, 'repo'),
    pinned = join(repo, 'package')
  await mkdir(owner)
  await mkdir(pinned, { recursive: true })
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim()
  git('init', '-q', '-b', 'main')
  await writeFile(join(repo, '.gitignore'), '.env*\n')
  git('add', '.gitignore')
  git(
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.invalid',
    'commit',
    '-qm',
    'initial',
  )
  await writeFile(
    join(owner, 'config.json'),
    JSON.stringify({ worktreeBasePath: join(dir, 'trees'), baseRef: 'main' }),
  )
  const rt = createRuntime({
    agentDir: owner,
    mcp: false,
    defaultModel: createFauxModel({ responses: [fauxText('Done')] }),
  })
  try {
    const blank = await createDesktopSession(rt, { cwd: pinned })
    expect(blank.canAttachWorktree).toBe(true)
    const outside = await createDesktopSession(rt, { cwd: owner })
    expect(outside.canAttachWorktree).toBe(false)
    expect(await rt.worktrees.list()).toHaveLength(0)
    await submitDesktopMessage(rt, false, new DesktopClientIdTracker(), {
      method: 'submit',
      channel: 'local',
      message: {
        sessionId: blank.sessionId,
        text: 'Use checkout',
        worktree: true,
      },
    })
    await rt.waitForIdle(blank.sessionId)
    const session = (
      await listDesktopSessions(rt, 'local', undefined, [pinned])
    ).find((s) => s.sessionId === blank.sessionId)
    expect(session?.workspaceCwd).toBe(pinned)
    expect(session?.location?.cwd).not.toBe(pinned)
    expect(
      (await listDesktopSessions(rt, 'local', undefined, [owner])).some(
        (s) => s.sessionId === blank.sessionId,
      ),
    ).toBe(false)
    const clean = await previewSessionCheckout(rt, blank.sessionId)
    await writeFile(join(session!.location!.cwd, '.env.local'), 'test data')
    await writeFile(join(session!.location!.cwd, 'change.txt'), 'changes')
    await expect(
      deleteDesktopSession(rt, { sessionId: blank.sessionId }),
    ).rejects.toThrow('Review the worktree')
    await expect(
      deleteDesktopSession(rt, {
        sessionId: blank.sessionId,
        confirmed: clean,
      }),
    ).rejects.toThrow('worktree changed')
    const current = await previewSessionCheckout(rt, blank.sessionId)
    expect(current.changedPaths).toEqual(['change.txt'])
    expect(current.atRiskLocalFiles).toEqual(['.env.local'])
    expect(
      await deleteDesktopSession(rt, {
        sessionId: blank.sessionId,
        confirmed: current,
      }),
    ).toBe(true)
    expect(await rt.sessions.get(blank.sessionId)).toBeUndefined()
    expect(git('status', '--porcelain')).toBe('')
  } finally {
    await rt.dispose()
    await rm(dir, { recursive: true, force: true })
  }
}, 15_000)
