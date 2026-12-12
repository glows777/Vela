import { expect } from 'bun:test'
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRuntime } from '@glows777/vela'
import { createFauxModel, fauxText } from '@glows777/vela/testing'
import type { Page } from 'playwright'
import { workspaceActivity } from '../src/main/message-search.ts'
import {
  createDesktopSession,
  fetchDesktopMessages,
  mapLocalRuntimeEvent,
} from '../src/main/runtime-bridge.ts'
import { listDesktopSessions } from '../src/main/runtime-listing.ts'
import { inspectDesktopSessionSummary } from '../src/main/runtime-session-actions.ts'
import { handleBranchRequest } from '../src/main/session-branching.ts'
import type {
  DesktopBridge,
  Event,
  SettingsState,
} from '../src/shared/bridge.ts'

/** Exercise real branch navigation and persistence through a narrow test bridge. */
export async function verifyWorkspaceDrafts(
  page: Page,
  settings: SettingsState,
  openRenderer: () => Promise<void>,
) {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), 'vela-tree-history-')),
  )
  const cwd = join(root, 'Notes')
  await mkdir(cwd)
  const rt = createRuntime({
    agentDir: join(root, 'owner'),
    mcp: false,
    defaultModel: createFauxModel({ responses: [fauxText('Original reply')] }),
  })
  const deleted: string[] = []
  const list = () => listDesktopSessions(rt, 'local', 'quick', [cwd])
  const host = {
    sessions: list,
    messages: (input: Parameters<DesktopBridge['messages']>[0]) =>
      fetchDesktopMessages(rt, input, new Map()),
    workspaceActivity: (
      input: Parameters<DesktopBridge['workspaceActivity']>[0],
    ) => workspaceActivity(rt, input, [cwd]),
    branchInfo: (sessionId: string) => rt.sessions.branchInfo(sessionId),
    branchAction: async (
      sessionId: string,
      action: Parameters<DesktopBridge['branchAction']>[1],
    ) => {
      const result = await handleBranchRequest(rt, {
        method: 'branchAction',
        sessionId,
        action,
      })
      const event = (await rt.events.list({ sessionId })).findLast(
        (e) => e.type === 'branch_changed',
      )
      const session = (await list()).find((s) => s.sessionId === sessionId)
      if (!event || !session) throw Error('Missing branch change or session')
      return { result, events: mapLocalRuntimeEvent(event, null, session) }
    },
    createSession: () => createDesktopSession(rt, { cwd }),
    inspectSession: (id: string) => inspectDesktopSessionSummary(rt, id),
    deleteSession: async ({ sessionId }: { sessionId: string }) => {
      deleted.push(sessionId)
      return true
    },
  }
  try {
    await rt.ready()
    const { id } = await rt.sessions.create({
      location: { environment: 'local', cwd },
    })
    await rt.prompt(id, { text: 'Original question' })
    await rt.waitForIdle(id)
    const leaf = (await rt.sessions.get(id))!.leafMessageId
    await createDesktopSession(rt, { cwd, name: 'Sibling' })
    for (const [method, handler] of Object.entries(host))
      await page.exposeFunction(`history_${method}`, handler)
    const script = await page.addInitScript(
      (settings) => {
        const host = Object.fromEntries(
          [
            'sessions',
            'messages',
            'workspaceActivity',
            'branchInfo',
            'branchAction',
            'createSession',
            'inspectSession',
            'deleteSession',
          ].map((name) => [name, Reflect.get(window, `history_${name}`)]),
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
          branchAction: async (id, action) => {
            const { result, events } = await host.branchAction(id, action)
            for (const event of events)
              for (const listener of listeners) listener(event)
            return result
          },
          showContextMenu: async () => 'delete',
        } as DesktopBridge
      },
      { ...settings, pinnedWorkspaces: [cwd] },
    )
    try {
      const side = page.getByLabel('Sidebar')
      const count = side.getByRole('button', {
        name: 'View all 2 sessions in Notes',
      })
      const startEdit = async () => {
        await side.getByTitle('Original question').click()
        await page
          .getByRole('button', { name: 'Edit & resend', disabled: false })
          .click()
        await edit.waitFor()
        await edit.fill('Unsent replacement')
        await side.getByTitle('Sibling').click()
        await edit.waitFor({ state: 'hidden' })
        await count.click()
      }
      const edit = page.getByRole('textbox', { name: 'Edit message' })
      const history = page.getByRole('dialog', { name: 'Notes' })
      const confirmDelete = page.getByRole('dialog', { name: 'Delete session' })
      await openRenderer()
      await startEdit()
      await history.getByRole('option', { name: /Draft/ }).click()
      await edit.waitFor()
      expect(await edit.inputValue()).toBe('Unsent replacement')
      await page.getByRole('button', { name: 'Cancel edit' }).click()
      await page.getByText('Original reply', { exact: true }).waitFor()
      expect((await rt.sessions.get(id))?.leafMessageId).toBe(leaf)

      await startEdit()
      await page.reload()
      await count.click()
      await history
        .getByRole('option', { name: /Untitled conversation/ })
        .click()
      await page
        .getByRole('textbox', { name: 'Message Vela', exact: true })
        .fill('/tree')
      await page
        .getByRole('textbox', { name: 'Message Vela', exact: true })
        .press('Enter')
      await page
        .getByRole('list', { name: 'Session branches' })
        .getByRole('button', { name: /Original question/ })
        .waitFor()
      expect((await rt.sessions.branchInfo(id)).entries).toHaveLength(2)
      await page.keyboard.press('Escape')
      await side.getByTitle('Untitled conversation').click({ button: 'right' })
      await confirmDelete.getByRole('button', { name: 'Cancel' }).click()
      expect(deleted).toEqual([])

      await side.getByRole('button', { name: 'New session in Notes' }).click()
      await side
        .locator('button[aria-current=page][title="New session"]')
        .waitFor()
      const composer = page.getByRole('textbox', {
        name: 'Message Vela',
        exact: true,
      })
      await composer.fill('Keep this workspace draft')
      await side.getByRole('button', { name: 'Home', exact: true }).click()
      await side
        .getByRole('button', { name: 'View all 3 sessions in Notes' })
        .click()
      await history
        .getByRole('button', { name: 'Actions for New session' })
        .click()
      await confirmDelete.waitFor()
      expect(deleted).toEqual([])
      await confirmDelete.getByRole('button', { name: 'Cancel' }).click()
      await side.getByTitle('New session', { exact: true }).click()
      await composer.waitFor()
      expect(await composer.inputValue()).toBe('Keep this workspace draft')
      expect(deleted).toEqual([])
    } finally {
      await script.dispose()
      await page.goto('about:blank')
    }
  } finally {
    await rt.dispose()
    await rm(root, { force: true, recursive: true })
  }
}
