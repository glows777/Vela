import { afterEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRuntime } from '@glows777/vela'
import { createFauxModel, fauxText } from '@glows777/vela/testing'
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

test('Quick chats history search is scoped to Quick chats before any result cap (#938)', async () => {
  const dir = tempDir('vela-quick-search-')
  const agentDir = join(dir, 'agent')
  const workspace = join(dir, 'workspace')
  mkdirSync(agentDir, { recursive: true })
  mkdirSync(workspace, { recursive: true })
  const rt = await createRuntime({
    agentDir,
    mcp: false,
    defaultModel: createFauxModel({
      responses: Array.from({ length: 80 }, (_, i) =>
        fauxText(i === 0 ? 'Found the needle.' : 'Noted.'),
      ),
    }),
  })
  cleanups.push(() => rt.dispose())
  await rt.ready()
  await rt.trust.approve({ environment: 'local', cwd: workspace }, true)

  const quick = await createDesktopSession(rt, {})
  await rt.prompt(quick.sessionId, { text: 'Review the backlog' })
  await rt.waitForIdle(quick.sessionId)
  const archivedQuick = await createDesktopSession(rt, {})
  await rt.prompt(archivedQuick.sessionId, { text: 'Archived needle note' })
  await rt.waitForIdle(archivedQuick.sessionId)
  await Bun.sleep(20)

  // More than the 30-hit global search cap of newer workspace and project hits.
  const project = await rt.projects.create({ name: 'Projects', cwd: workspace })
  for (let i = 0; i < 31; i++) {
    const session =
      i % 2 === 0
        ? await createDesktopSession(rt, { cwd: workspace })
        : await createDesktopSession(rt, { projectId: project.id })
    await rt.prompt(session.sessionId, { text: `Newer needle hit ${i}` })
    await rt.waitForIdle(session.sessionId)
  }

  // Unscoped search is capped at 30 newest hits, so the older Quick chats drop out.
  const unscoped = await desktopMessageSearch(
    rt,
    { method: 'searchMessages', input: { query: 'needle' } },
    [workspace],
  )
  expect(unscoped).toHaveLength(30)
  expect(unscoped.some((hit) => hit.sessionId === quick.sessionId)).toBe(false)

  const quickInput = {
    cwd: '',
    query: 'needle',
    titleMatches: [],
    quick: true,
  }
  const hits = await workspaceActivity(rt, quickInput, [workspace])
  expect(new Set(hits.map((hit) => hit.sessionId))).toEqual(
    new Set([quick.sessionId, archivedQuick.sessionId]),
  )
  expect(hits.every((hit) => hit.preview.includes('needle'))).toBe(true)

  await rt.sessions.setArchived(archivedQuick.sessionId, true)
  expect(
    (await workspaceActivity(rt, quickInput, [workspace])).map(
      (hit) => hit.sessionId,
    ),
  ).toEqual([quick.sessionId])

  // Pinning the home folder moves its sessions into that workspace, not Quick chats.
  const homeCwd = quick.location?.cwd
  expect(homeCwd).toBeTruthy()
  const pinnedHome = [workspace, homeCwd!]
  expect(await workspaceActivity(rt, quickInput, pinnedHome)).toEqual([])
  expect(
    new Set(
      (
        await workspaceActivity(
          rt,
          { cwd: homeCwd!, query: 'needle', titleMatches: [] },
          pinnedHome,
        )
      ).map((hit) => hit.sessionId),
    ),
  ).toEqual(new Set([quick.sessionId]))

  // Empty or malformed requests still fail loudly.
  await expect(
    workspaceActivity(rt, { cwd: '', query: 'needle', titleMatches: [] }, [
      workspace,
    ]),
  ).rejects.toThrow('Choose a workspace and enter a valid history search.')
  await expect(
    workspaceActivity(
      rt,
      { cwd: workspace, query: 'needle', titleMatches: [], quick: true },
      [workspace],
    ),
  ).rejects.toThrow('Choose a workspace and enter a valid history search.')
  await expect(
    workspaceActivity(
      rt,
      {
        cwd: '',
        query: 'needle',
        titleMatches: [],
        quick: 'yes' as unknown as boolean,
      },
      [workspace],
    ),
  ).rejects.toThrow('Choose a workspace and enter a valid history search.')
}, 30_000)

test('Quick chats history search keeps non-ASCII case folding before the result cap (#938)', async () => {
  const dir = tempDir('vela-quick-search-unicode-')
  const agentDir = join(dir, 'agent')
  const workspace = join(dir, 'workspace')
  mkdirSync(agentDir, { recursive: true })
  mkdirSync(workspace, { recursive: true })
  const rt = await createRuntime({
    agentDir,
    mcp: false,
    defaultModel: createFauxModel({
      responses: Array.from({ length: 60 }, (_, i) =>
        fauxText(i === 0 ? 'Die ÄPFEL sind im Korb.' : 'Noted.'),
      ),
    }),
  })
  cleanups.push(() => rt.dispose())
  await rt.ready()
  await rt.trust.approve({ environment: 'local', cwd: workspace }, true)

  const quick = await createDesktopSession(rt, {})
  await rt.prompt(quick.sessionId, { text: 'Explain the fruit basket' })
  await rt.waitForIdle(quick.sessionId)
  await Bun.sleep(20)
  for (let i = 0; i < 31; i++) {
    const session = await createDesktopSession(rt, { cwd: workspace })
    await rt.prompt(session.sessionId, { text: `Newer äpfel note ${i}` })
    await rt.waitForIdle(session.sessionId)
  }

  // Unscoped search keeps its old truncation behavior: the 30 newest hits win.
  const unscoped = await desktopMessageSearch(
    rt,
    { method: 'searchMessages', input: { query: 'äpfel' } },
    [workspace],
  )
  expect(unscoped).toHaveLength(30)
  expect(unscoped.some((hit) => hit.sessionId === quick.sessionId)).toBe(false)

  for (const query of ['äpfel', 'ÄPFEL', 'korb']) {
    const hits = await workspaceActivity(
      rt,
      { cwd: '', query, titleMatches: [], quick: true },
      [workspace],
    )
    expect(hits.map((hit) => hit.sessionId)).toEqual([quick.sessionId])
    expect(hits[0]?.preview).toContain('ÄPFEL')
  }

  // Idle Quick chats activity returns the real message preview (#975).
  const idleQuick = await workspaceActivity(
    rt,
    { cwd: '', query: '', titleMatches: [], quick: true },
    [workspace],
  )
  expect(idleQuick.map((hit) => hit.sessionId)).toEqual([quick.sessionId])
  expect(idleQuick[0]?.preview).toContain('Die ÄPFEL sind im Korb.')

  // Workspace View all search also folds non-ASCII letter case (#976).
  const workspaceHits = await workspaceActivity(
    rt,
    { cwd: workspace, query: 'ÄPFEL', titleMatches: [] },
    [workspace],
  )
  expect(workspaceHits).toHaveLength(31)
  expect(workspaceHits.every((hit) => hit.preview.includes('äpfel'))).toBe(true)
}, 30_000)
