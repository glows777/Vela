import { expect } from 'bun:test'
import type { Page } from 'playwright'
import type {
  ComposerAttachment,
  Session,
  SettingsState,
} from '../src/shared/bridge.ts'
import { bluePNG, installImages, redPNG } from './image-draft-renderer.ts'

export async function verifyCreation(
  page: Page,
  settings: SettingsState,
  open: () => Promise<void>,
  origin: string,
  scenario: string,
) {
  const script = await page.addInitScript(installImages, settings)
  const setup = await page.addInitScript(
    ({ redPNG, bluePNG }) => {
      const {
        vela,
        imageFiles: { request },
        imageDraft: d,
      } = window
      d.inputs['red.png'] = redPNG
      d.inputs['blue.png'] = bluePNG
      const mainProject = {
        channel: 'local' as const,
        id: 'proj-img',
        name: 'Img',
        cwd: '/fixture/img',
        hubSessionId: 'hub-img',
      }
      const otherProject = {
        channel: 'local' as const,
        id: 'proj-other',
        name: 'Other',
        cwd: '/fixture/other',
        hubSessionId: 'hub-other',
      }
      const hubSession = (id: string, projectId: string): Session => ({
        channel: 'local',
        sessionId: id,
        projectId,
        chatKind: 'direct',
        chatId: null,
        isHub: true,
        task: '',
        state: 'done',
        requester: { id: 'fixture', name: 'You' },
        updatedAt: '2026-01-01T00:00:00Z',
      })
      const session: Session = {
        channel: 'local',
        sessionId: 'new0',
        projectId: mainProject.id,
        chatKind: 'direct',
        chatId: null,
        task: '',
        blank: true,
        state: 'done',
        requester: { id: 'fixture', name: 'You' },
        updatedAt: '2026-01-01T00:00:00Z',
      }
      let created = false
      vela.legacyProjects = async () => [mainProject, otherProject]
      vela.sessions = async () => [
        hubSession('hub-img', mainProject.id),
        hubSession('hub-other', otherProject.id),
        ...(created ? [session] : []),
      ]
      vela.messages = async () => ({ messages: [] })
      vela.createSession = async () => {
        created = true
        return session
      }
      vela.submit = async (_, message) => {
        const result = await request('submit', { ...message, projectId: null })
        session.blank = false
        return result
      }
      vela.deleteSession = async (input) => {
        const deleted = await request('delete', input)
        if (deleted) created = false
        return deleted
      }
    },
    { redPNG, bluePNG },
  )
  const field = page.locator('textarea[data-draft]')
  const go = (name: string) =>
    page
      .getByLabel('Sidebar')
      .getByRole('button', { name, exact: true })
      .click()
  const attach = (name: string) =>
    page.evaluate((name) => window.imageDraft.attach([name]), name)
  const finish = (name: string, fail = false) =>
    page.evaluate(({ name, fail }) => window.imageDraft.finish(name, fail), {
      name,
      fail,
    })
  const events = () => page.evaluate(() => window.imageFiles.request('events'))
  const early = ['early', 'failure', 'away'].includes(scenario)
  const result =
    scenario === 'unknown'
      ? 'ECONNRESET'
      : scenario === 'accepted' || early
        ? ''
        : 'ENOSPC'
  try {
    await open()
    await page.evaluate(() => window.imageFiles.request('reset'))
    const homeField = page.locator('textarea[data-draft]').first()
    const source = await homeField.getAttribute('data-draft')
    const target = 'session:new0'
    const targetField = page.locator(`textarea[data-draft="${target}"]`)
    await homeField.fill('original')
    await attach('red.png')
    if (!early) await finish('red.png')
    await homeField.press('Enter')
    if (!early) await targetField.waitFor()
    const activeField = early ? homeField : targetField
    if (scenario !== 'empty') {
      await activeField.fill('new input')
      await attach('blue.png')
      if (!['failure', 'reading'].includes(scenario)) await finish('blue.png')
      if (scenario === 'sent') {
        await activeField.press('Enter')
        await page.waitForFunction(async () =>
          (await window.imageFiles.request('events')).some(
            ([kind]) => kind === 'prompt',
          ),
        )
      }
    }
    if (scenario === 'away') {
      await go('Other Local')
      await page.locator('textarea[data-draft="session:hub-other"]').waitFor()
      await page
        .locator('textarea[data-draft="session:hub-other"]')
        .fill('other view')
    }
    const otherKey = scenario === 'away' ? 'session:hub-other' : null
    if (early) await finish('red.png')
    await page.waitForFunction(async () =>
      (await window.imageFiles.request('events')).some(
        ([, name]) => name === 'red.png',
      ),
    )
    await page.evaluate(
      (result) => window.imageFiles.request('release', result),
      result,
    )
    if (scenario === 'reading') await finish('blue.png')
    if (scenario === 'failure') {
      await finish('blue.png', true)
      if (origin === 'home') await go('Home')
      expect(await page.evaluate(() => window.updateFixture.canSave())).toBe(
        false,
      )
      const retry = page.getByRole('button', { name: 'Retry blue.png' })
      expect(await retry.count()).toBe(1)
      await retry.click()
      await finish('blue.png')
    }
    await page.waitForFunction(() => window.updateFixture.canSave())
    const log = await events()
    expect(log.filter(([type]) => type === 'delete')).toEqual(
      scenario === 'empty' ? [['delete', 'new0']] : [],
    )
    expect(
      log
        .filter(([type]) => type === 'prompt')
        .map(([, id, input]) => [id, (input as { text: string }).text]),
    ).toEqual(
      scenario === 'sent'
        ? [['new0', 'new input']]
        : result
          ? []
          : [['new0', 'original']],
    )
    const saved = await page.evaluate(() => {
      const { drafts, attachments } = JSON.parse(window.updateFixture.saved!)
      return {
        drafts: Object.fromEntries(drafts),
        files: Object.fromEntries(
          attachments.map(([key, files]: [string, ComposerAttachment[]]) => [
            key,
            files.map((f) => f.dataBase64),
          ]),
        ),
      }
    })
    const rejected = result === 'ENOSPC'
    const firstKey =
      origin === 'quick' && scenario !== 'empty' ? target : source!
    const nextKey = origin === 'home' && early ? source! : target
    const expected: Record<string, string[]> = {}
    if (rejected) expected[firstKey] = ['original']
    if (!['empty', 'sent'].includes(scenario))
      expected[nextKey] = [...(expected[nextKey] ?? []), 'new input']
    expect(saved.drafts).toEqual({
      ...Object.fromEntries(
        Object.entries(expected).map(([key, lines]) => [key, lines.join('\n')]),
      ),
      ...(otherKey ? { [otherKey]: 'other view' } : {}),
    })
    expect(saved.files).toEqual(
      Object.fromEntries(
        Object.entries(expected).map(([key, lines]) => [
          key,
          lines.map((s) => (s === 'original' ? redPNG : bluePNG)),
        ]),
      ),
    )
    if (otherKey) {
      expect(await field.getAttribute('data-draft')).toBe(otherKey)
      expect(await field.inputValue()).toBe('other view')
    }
    if (origin === 'quick' && scenario === 'empty') {
      expect(await field.inputValue()).toBe('original')
      expect(
        await page.getByRole('button', { name: 'Remove red.png' }).count(),
      ).toBe(1)
    }
    if (origin === 'quick' && scenario !== 'empty') {
      await go('Home')
      await go('Quick chat')
      expect(await field.inputValue()).toBe(expected[target]?.join('\n') ?? '')
    }
  } finally {
    await setup.dispose()
    await script.dispose()
  }
}
