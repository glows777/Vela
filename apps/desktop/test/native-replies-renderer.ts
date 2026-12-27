import { expect } from 'bun:test'
import type { Page } from 'playwright'
import type {
  DesktopBridge,
  LocalProject,
  Message,
  Session,
  SettingsState,
} from '../src/shared/bridge.ts'

/** Exercise the real branch controls and the search route against the same raw transcript. */
export async function verifyNativeReplyTargets(
  page: Page,
  initialSettings: SettingsState,
  openRenderer: () => Promise<void>,
) {
  const script = await page.addInitScript((settings) => {
    const project: LocalProject = {
      channel: 'local',
      id: 'proj-native',
      name: 'Native',
      cwd: '/fixture/native',
      hubSessionId: 'native-parts',
    }
    const session: Session = {
      channel: 'local',
      sessionId: 'native-parts',
      chatKind: 'direct',
      chatId: null,
      projectId: project.id,
      isHub: true,
      requester: { id: 'owner', name: 'You' },
      state: 'done',
      task: 'Two inputs',
      engine: { driver: 'codex' },
      updatedAt: '2026-12-01T00:00:00Z',
    }
    const messages: Message[] = ['alpha', 'beta'].map((id, index) => ({
      id,
      sessionId: session.sessionId,
      role: 'assistant',
      text: 'Same answer',
      createdAt: session.updatedAt,
      nativePart: { runId: 'same-run', final: index === 1 },
    }))
    messages.splice(1, 0, {
      id: 'steer',
      sessionId: session.sessionId,
      role: 'user',
      text: 'Follow-up',
      createdAt: session.updatedAt,
    })
    const bridge: Partial<DesktopBridge> = {
      settings: async () => settings,
      channels: async () => [{ name: 'local', description: 'Local' }],
      legacyProjects: async () => [project],
      connection: async () => ({ connected: true }),
      sessions: async () => [session],
      messages: async () => ({ messages }),
      openMessage: async () => ({ session, messages }),
      branchInfo: async () => ({
        native: false,
        busy: false,
        leafId: 'beta',
        canClone: true,
        entries: messages.map((message, index) => ({
          id: message.id,
          parentId: messages[index - 1]?.id ?? null,
          tipId: 'beta',
          role: message.role,
          text: message.text,
          active: true,
          forkPosition:
            message.role === 'assistant' ? ('at' as const) : undefined,
        })),
      }),
      forkPreview: async () => null,
      branchAction: async (id, action) => {
        if (
          action.kind !== 'fork' ||
          id !== session.sessionId ||
          action.position !== 'at'
        )
          throw Error('Expected a fork at an assistant message')
        document.body.dataset.forked = action.entryId
        return { cancelled: true }
      },
      onEvent: () => () => {},
    }
    window.vela = { ...window.vela, ...bridge }
  }, initialSettings)
  try {
    await openRenderer()
    const sidebar = page.getByLabel('Sidebar')
    await sidebar
      .getByRole('button', { name: 'Native Local', exact: true })
      .click()
    const answer = page.locator('article[data-role="assistant"]')
    await answer.waitFor()
    expect(await answer.count()).toBe(1)
    const roles = () =>
      page
        .locator('[data-role="user"],article[data-role="assistant"]')
        .evaluateAll((nodes) =>
          nodes.map((node) => node.getAttribute('data-role')),
        )
    expect(await roles()).toEqual(['user', 'assistant'])
    expect(await answer.getByText('Same answer', { exact: true }).count()).toBe(
      2,
    )
    for (const id of ['alpha', 'beta']) {
      const part = answer.locator(`[data-message-id="${id}"]`)
      await part.hover()
      await part
        .getByRole('button', { name: 'More message actions', exact: true })
        .click()
      await page
        .getByRole('menu', { name: 'Message actions' })
        .getByRole('menuitem', { name: 'Fork from here', exact: true })
        .click()
      const dialog = page.getByRole('dialog', { name: 'Fork to new session' })
      await dialog.getByRole('button', { name: 'Fork', exact: true }).click()
      await dialog.getByText('Fork cancelled.', { exact: true }).waitFor()
      expect(await page.locator('body').getAttribute('data-forked')).toBe(id)
      await page.keyboard.press('Escape')
      await dialog.waitFor({ state: 'hidden' })
    }
    for (const messageId of ['beta', 'alpha']) {
      await page.evaluate(
        (id) =>
          sessionStorage.setItem(
            'vela.search.message',
            JSON.stringify({
              sessionId: 'native-parts',
              messageId: id,
              projectId: 'proj-native',
            }),
          ),
        messageId,
      )
      await page.reload()
      const hit = page.locator('[data-message-id][data-highlighted="true"]')
      await hit.waitFor()
      expect(await hit.getAttribute('data-message-id')).toBe(messageId)
      expect(await answer.count()).toBe(1)
      expect(await roles()).toEqual(['user', 'assistant'])
      expect(await hit.getByText('Same answer', { exact: true }).count()).toBe(
        1,
      )
    }
  } finally {
    await script.dispose()
    await page.evaluate(() => sessionStorage.removeItem('vela.search.message'))
  }
}
