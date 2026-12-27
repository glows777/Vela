import { expect } from 'bun:test'
import type { Page } from 'playwright'
import type {
  DesktopBridge,
  Event,
  LocalProject,
  Session,
  SettingsState,
} from '../src/shared/bridge.ts'

export async function verifyInstalledAgentSetup(
  page: Page,
  url: string,
  initial: SettingsState,
) {
  const open = async (mode: 'absent' | 'fresh' | 'restart' | 'broken') => {
    const script = await page.addInitScript(
      ({ mode, initial }) => {
        const settings: SettingsState = {
          ...initial,
          providers: initial.providers.map((provider) => ({
            ...provider,
            credential: undefined,
          })),
          model: mode === 'broken' ? 'removed/provider' : undefined,
          setup: {
            required: true,
            reason: mode === 'broken' ? 'unknown-model' : 'no-model',
          },
        }
        const project: LocalProject = {
          channel: 'local',
          id: 'proj-setup',
          name: 'Setup',
          cwd: '/fixture/setup',
          hubSessionId: mode === 'restart' ? 'external' : 'hub-setup',
        }
        const session: Session = {
          sessionId: 'external',
          channel: 'local',
          chatKind: 'direct',
          projectId: project.id,
          chatId: null,
          ...(mode === 'restart' ? { isHub: true } : {}),
          engine: { driver: 'codex' },
          state: 'done',
          task: 'Standalone',
          requester: { id: 'owner', name: 'You' },
          updatedAt: '2026-12-01T00:00:00Z',
        }
        const listeners = new Set<(event: Event) => void>()
        let created = mode === 'restart' || mode === 'broken'
        const bridge: Partial<DesktopBridge> = {
          settings: async () => settings,
          saveModel: async () => {
            throw Error('An agent choice must not write Vela settings')
          },
          channels: async () => [{ name: 'local', description: 'Local' }],
          connection: async () => ({ connected: true }),
          legacyProjects: async () => [project],
          sessions: async () => (created ? [session] : []),
          messages: async () => ({
            messages: [
              {
                id: 'saved',
                sessionId: session.sessionId,
                role: 'assistant',
                text: 'Previously saved answer',
                createdAt: session.updatedAt,
              },
            ],
          }),
          branchInfo: async () => ({
            native: false,
            busy: false,
            leafId: null,
            canClone: false,
            entries: [],
          }),
          listDrivers: async () => {
            document.body.dataset.checked = 'true'
            return [
              { id: 'vela', available: true },
              { id: 'codex', available: mode !== 'absent' },
              { id: 'pi', available: mode !== 'absent' },
            ]
          },
          driverModels: async () => ({ models: [], thinkingLevels: [] }),
          createSession: async (input) => {
            document.body.dataset.created = JSON.stringify(input)
            if (input.driver !== 'codex' || input.projectId !== project.id)
              throw Error('Expected the explicitly chosen project agent')
            created = true
            return session
          },
          submit: async (channel, message) => {
            document.body.dataset.sent = JSON.stringify({ channel, message })
            for (const publish of listeners)
              publish({ type: 'settings', value: { ...settings } })
            return { outcome: 'posted', sessionId: session.sessionId }
          },
          onEvent: (listener) => {
            listeners.add(listener)
            return () => listeners.delete(listener)
          },
        }
        window.vela = { ...window.vela, ...bridge }
      },
      { mode, initial },
    )
    try {
      await page.goto(url)
    } finally {
      await script.dispose()
    }
  }
  const button = (name: string) =>
    page.getByRole('button', { name, exact: true })
  const proceed = button('Continue with installed agent')
  const picker = page.getByRole('dialog', { name: 'Engine and model' })
  const openProject = () =>
    page
      .getByLabel('Sidebar')
      .getByRole('button', { name: 'Setup Local', exact: true })
      .click()
  const body = page.locator('body')
  await open('absent')
  await page.locator('body[data-checked]').waitFor()
  await button('Verify and save').waitFor()
  expect(await proceed.count()).toBe(0)
  await page.getByText(/Vela has no model to answer with yet/).waitFor()
  expect(await page.getByLabel('Sidebar').count()).toBe(0)
  await open('broken')
  await page.getByText(/removed\/provider/).waitFor()
  await button('Verify and save').waitFor()
  await open('fresh')
  await proceed.waitFor()
  await page
    .getByText(
      'Use an installed agent with its own sign-in, or set up a provider and model below.',
      { exact: true },
    )
    .waitFor()
  expect(await button('Verify and save').isDisabled()).toBe(true)
  await proceed.click()
  await page.getByRole('navigation', { name: 'Pages' }).waitFor()
  const input = page.getByRole('textbox', { name: 'Message Vela', exact: true })
  await input.fill('Keep this draft')
  await input.press('Enter')
  await picker.getByRole('radio', { name: 'Codex' }).waitFor()
  expect(await input.inputValue()).toBe('Keep this draft')
  expect(await body.getAttribute('data-created')).toBeNull()
  expect(await body.getAttribute('data-sent')).toBeNull()
  await picker.getByText('Codex', { exact: true }).click()
  await picker.getByRole('button', { name: 'Apply' }).click()
  await picker.waitFor({ state: 'hidden' })
  await input.press('Enter')
  await page.locator('body[data-sent]').waitFor()
  expect(JSON.parse((await body.getAttribute('data-created'))!)).toMatchObject({
    projectId: 'proj-setup',
    driver: 'codex',
  })
  expect(JSON.parse((await body.getAttribute('data-sent'))!)).toMatchObject({
    channel: 'local',
    message: { sessionId: 'external', text: 'Keep this draft' },
  })
  await page
    .getByRole('complementary', { name: 'Threads' })
    .getByRole('textbox', { name: 'Message Vela', exact: true })
    .waitFor()
  await open('restart')
  await openProject()
  await page.getByText('Previously saved answer', { exact: true }).waitFor()
  expect(await button('Engine and model').textContent()).toContain('Codex')
  expect(await body.getAttribute('data-created')).toBeNull()
  expect(await body.getAttribute('data-sent')).toBeNull()
}
