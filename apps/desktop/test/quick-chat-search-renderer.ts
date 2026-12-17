import { expect } from 'bun:test'
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRuntime } from '@glows777/vela'
import { createFauxModel, fauxText } from '@glows777/vela/testing'
import type { Page } from 'playwright'
import {
  desktopMessageSearch,
  workspaceActivity,
} from '../src/main/message-search.ts'
import { createDesktopSession } from '../src/main/runtime-bridge.ts'
import { listDesktopSessions } from '../src/main/runtime-listing.ts'
import type {
  DesktopBridge,
  Event,
  SettingsState,
} from '../src/shared/bridge.ts'
import type {
  MessageSearchInput,
  WorkspaceActivityInput,
} from '../src/shared/message-search.ts'

/**
 * Quick chats View all routes message search through quick-scoped
 * workspaceActivity instead of the unscoped, cap-limited searchMessages.
 */
export async function verifyQuickChatSearch(
  page: Page,
  settings: SettingsState,
  openRenderer: () => Promise<void>,
) {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), 'vela-quick-history-')),
  )
  const workspace = join(root, 'Workspace')
  await mkdir(workspace)
  const rt = createRuntime({
    agentDir: join(root, 'owner'),
    mcp: false,
    defaultModel: createFauxModel({
      responses: Array.from({ length: 80 }, (_, i) =>
        fauxText(
          i === 0 ? 'Found the needle. Die ÄPFEL sind im Korb.' : 'Noted.',
        ),
      ),
    }),
  })
  const searchCalls: MessageSearchInput[] = []
  const activityCalls: WorkspaceActivityInput[] = []
  try {
    await rt.ready()
    await rt.trust.approve({ environment: 'local', cwd: workspace }, true)
    const quick = await createDesktopSession(rt, {})
    await rt.prompt(quick.sessionId, { text: 'Review the backlog' })
    await rt.waitForIdle(quick.sessionId)
    const homeDir = quick.location?.cwd
    expect(homeDir).toBeTruthy()
    await Bun.sleep(20)
    for (let i = 0; i < 31; i++) {
      const session = await createDesktopSession(rt, { cwd: workspace })
      await rt.prompt(session.sessionId, {
        text: `Newer workspace needle äpfel ${i}`,
      })
      await rt.waitForIdle(session.sessionId)
    }
    const host = {
      sessions: (channel: string, chatId?: string) =>
        listDesktopSessions(rt, channel, chatId, [workspace]),
      messages: async () => ({ messages: [] }),
      workspaceActivity: (
        input: Parameters<DesktopBridge['workspaceActivity']>[0],
      ) => {
        activityCalls.push(input)
        return workspaceActivity(rt, input, [workspace])
      },
      searchMessages: (
        input: Parameters<DesktopBridge['searchMessages']>[0],
      ) => {
        searchCalls.push(input)
        return desktopMessageSearch(rt, { method: 'searchMessages', input }, [
          workspace,
        ])
      },
      showContextMenu: async () => 'delete',
    }
    for (const [method, handler] of Object.entries(host))
      await page.exposeFunction(`quick_history_${method}`, handler)
    const script = await page.addInitScript(
      (settings) => {
        const host = Object.fromEntries(
          [
            'sessions',
            'messages',
            'workspaceActivity',
            'searchMessages',
            'showContextMenu',
          ].map((name) => [name, Reflect.get(window, `quick_history_${name}`)]),
        )
        const listeners = new Set<(event: Event) => void>()
        window.vela = {
          ...window.vela,
          ...host,
          settings: async () => settings,
          channels: async () => [{ name: 'local', description: 'Local' }],
          projects: async () => [],
          connection: async () => ({ connected: true }),
          onEvent: (listener) => {
            listeners.add(listener)
            return () => {
              listeners.delete(listener)
            }
          },
        } as DesktopBridge
      },
      {
        ...settings,
        homeDir: homeDir!,
        pinnedWorkspaces: [workspace],
      },
    )
    try {
      await openRenderer()
      const side = page.getByLabel('Sidebar')
      const quickCount = side.getByRole('button', {
        name: 'View all 1 quick chat',
      })
      await quickCount.waitFor({ timeout: 10_000 })
      await side
        .getByRole('button', { name: 'View all 31 sessions in Workspace' })
        .waitFor({ timeout: 10_000 })
      await quickCount.click()
      const history = page.getByRole('dialog', { name: 'Quick chats' })
      await history.waitFor({ timeout: 10_000 })
      // Idle listing loads real previews via quick-scoped workspaceActivity (#975).
      const idleOption = history.getByRole('option', {
        name: /Review the backlog/,
      })
      await idleOption.waitFor({ timeout: 10_000 })
      const idleText = (await idleOption.textContent()) ?? ''
      expect(idleText).toContain('Found the needle. Die ÄPFEL sind im Korb.')
      expect(idleText).not.toContain('No messages on the current branch')
      expect(activityCalls).toEqual([
        { cwd: '', query: '', titleMatches: [], quick: true },
      ])
      expect(searchCalls).toEqual([])

      const search = history.getByLabel('Search titles and messages')
      await search.fill('needle')
      await history
        .getByRole('option', { name: /Found the needle/ })
        .waitFor({ timeout: 10_000 })
      expect(await history.getByRole('option').count()).toBe(1)
      // Non-ASCII case folding keeps matching the saved Quick chat reply.
      await search.fill('äpfel')
      await history
        .getByRole('option', { name: /Die ÄPFEL sind im Korb/ })
        .waitFor({ timeout: 10_000 })
      expect(await history.getByRole('option').count()).toBe(1)
      expect(activityCalls).toEqual([
        { cwd: '', query: '', titleMatches: [], quick: true },
        { cwd: '', query: 'needle', titleMatches: [], quick: true },
        { cwd: '', query: 'äpfel', titleMatches: [], quick: true },
      ])
      expect(searchCalls).toEqual([])
    } finally {
      await script.dispose()
      await page.goto('about:blank')
    }
  } finally {
    await rt.dispose()
    await rm(root, { force: true, recursive: true })
  }
}
