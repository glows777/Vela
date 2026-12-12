import { afterEach, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRuntime } from '@glows777/vela'
import { createFauxModel } from '@glows777/vela/testing'
import {
  desktopMessageSearch,
  workspaceActivity,
} from '../src/main/message-search.ts'
import { createDesktopSession } from '../src/main/runtime-bridge.ts'

const cleanups: Array<() => void | Promise<void>> = []

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn()
})

function tempDir(prefix: string) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('desktopMessageSearch openMessage preserves workspaceCwd for archived standalone worktree sessions', async () => {
  const dir = tempDir('vela-desktop-search-ws-')
  const agentDir = join(dir, 'agent')
  const repoDir = join(dir, 'repo')
  const worktreeBase = join(dir, 'worktrees')
  mkdirSync(agentDir, { recursive: true })
  mkdirSync(repoDir, { recursive: true })
  mkdirSync(worktreeBase, { recursive: true })

  const git = (...args: string[]) =>
    execFileSync('git', ['-C', repoDir, ...args], {
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Test',
        GIT_AUTHOR_EMAIL: 'test@localhost',
        GIT_COMMITTER_NAME: 'Test',
        GIT_COMMITTER_EMAIL: 'test@localhost',
      },
    }).trim()
  git('init', '-b', 'main')
  writeFileSync(join(repoDir, 'README.md'), 'hello\n')
  git('add', 'README.md')
  git('commit', '-m', 'init')

  writeFileSync(
    join(agentDir, 'config.json'),
    JSON.stringify({ worktreeBasePath: worktreeBase }),
  )
  const rt = await createRuntime({
    agentDir,
    defaultModel: createFauxModel([{ text: 'archived worktree reply' }]),
  })
  cleanups.push(() => rt.dispose())
  await rt.trust.approve({ environment: 'local', cwd: repoDir }, true)

  const session = await rt.sessions.create({
    kind: 'work',
    location: { environment: 'local', cwd: repoDir },
    worktree: true,
    name: 'Standalone WT',
  })
  await rt.prompt(session.id, { text: 'unique archived search token' })
  await rt.waitForIdle(session.id)
  const page = await rt.sessions.messages({ sessionId: session.id })
  const msg = page.messages.find((m) => m.role === 'user')!
  const search = { cwd: repoDir, query: 'unique archived', titleMatches: [] }
  expect(await workspaceActivity(rt, search, [repoDir])).toMatchObject([
    { sessionId: session.id, messageId: msg.id },
  ])
  expect(await workspaceActivity(rt, search, [])).toEqual([])
  await rt.sessions.setArchived(session.id, true)
  expect(await workspaceActivity(rt, search, [repoDir])).toEqual([])

  const opened = (await desktopMessageSearch(
    rt,
    {
      method: 'openMessage',
      input: { sessionId: session.id, messageId: msg.id, projectId: null },
    },
    [repoDir],
  )) as { session: { workspaceCwd?: string; archived?: boolean } }
  expect(opened.session.archived).toBe(true)
  expect(opened.session.workspaceCwd).toBe(repoDir)
}, 15_000)

test('createDesktopSession honors explicit null model/thinking overrides over workspace and project defaults', async () => {
  const dir = tempDir('vela-desktop-defaults-')
  const agentDir = join(dir, 'agent')
  const wsDir = join(dir, 'ws')
  mkdirSync(agentDir, { recursive: true })
  mkdirSync(wsDir, { recursive: true })

  const rt = await createRuntime({
    agentDir,
    defaultModel: createFauxModel(),
  })
  cleanups.push(() => rt.dispose())

  const proj = await rt.projects.create({
    name: 'Proj',
    cwd: wsDir,
    defaultDriver: 'vela',
    defaultModel: 'anthropic/claude-sonnet-4',
    defaultThinkingLevel: 'high',
  })

  const clearedProjectSession = await createDesktopSession(rt, {
    projectId: proj.id,
    driver: 'vela',
    model: null,
    thinkingLevel: null,
  })
  expect(clearedProjectSession.engine).toEqual({ driver: 'vela' })

  const clearedWsSession = await createDesktopSession(
    rt,
    {
      projectId: null,
      cwd: wsDir,
      driver: 'vela',
      model: null,
      thinkingLevel: null,
    },
    {
      driver: 'vela',
      model: 'openai/gpt-5',
      thinkingLevel: 'medium',
    },
  )
  expect(clearedWsSession.engine).toEqual({ driver: 'vela' })

  const inheritedWsSession = await createDesktopSession(
    rt,
    { projectId: null, cwd: wsDir },
    { driver: 'vela', model: 'openai/gpt-5', thinkingLevel: 'medium' },
  )
  expect(inheritedWsSession.engine).toEqual({
    driver: 'vela',
    model: 'openai/gpt-5',
    thinkingLevel: 'medium',
  })
})
