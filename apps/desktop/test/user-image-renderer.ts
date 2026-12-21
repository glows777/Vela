import { expect } from 'bun:test'
import type { Page } from 'playwright'
import type { Event, Message, SettingsState } from '../src/shared/bridge.ts'
import { bluePNG, installImages, redPNG } from './image-draft-renderer.ts'

declare global {
  interface Window {
    historyImages: {
      reads: string[]
      commit: () => void
      release?: () => void
      hold?: boolean
      fail?: string
    }
  }
}

function installHistory({
  red,
  blue,
  history,
}: {
  red: string
  blue: string
  history: Message[]
}) {
  const { vela } = window
  const listeners = new Set<(e: Event) => void>()
  const saved = history.slice()
  let next: Message
  const state: Window['historyImages'] = {
    reads: [],
    commit() {
      saved.push(next)
      for (const listen of listeners)
        listen({
          type: 'local',
          channel: 'local',
          value: {
            type: 'message',
            id: `evt-${next.id}`,
            sessionId: 'Alpha',
            version: 1,
            time: next.createdAt,
            data: next,
          },
        })
    },
  }
  window.historyImages = state
  vela.onEvent = (fn) => {
    listeners.add(fn)
    return () => listeners.delete(fn)
  }
  const original = vela.messages
  vela.messages = async (input) => {
    const page = await original(input)
    if (input.sessionId === 'Alpha') {
      page.messages.unshift({
        sessionId: 'Alpha',
        id: 'older',
        role: 'user',
        text: '',
        createdAt: '2025-01-01T00:00:00Z',
        images: [{ source: 'retained', name: 'Retained image' }],
      })
      page.messages.push(...saved)
    }
    return page
  }
  vela.submit = async (_, input) => {
    if (state.fail) throw Error(state.fail)
    next = {
      sessionId: 'Alpha',
      role: 'user',
      id: `sent-${saved.length}`,
      text: input.text,
      createdAt: new Date().toISOString(),
      clientMessageId: input.clientMessageId,
      images: [{ source: 'original', name: 'same.png' }],
    }
    return { outcome: 'posted' }
  }
  vela.readUserImage = async ({ sessionId, messageId, index }) => {
    if (sessionId !== 'Alpha' || index !== 0) throw Error('Unexpected read')
    state.reads.push(messageId)
    if (state.hold) {
      state.hold = false
      await new Promise<void>((resolve) => {
        state.release = resolve
      })
    }
    if (
      messageId === 'missing' &&
      state.reads.filter((id) => id === 'missing').length === 1
    )
      return
    return `data:image/png;base64,${messageId === 'broken' ? btoa('Not a PNG') : messageId === 'sent-1' ? blue : red}`
  }
}

export async function verifyImageHistory(
  page: Page,
  settings: SettingsState,
  open: () => Promise<void>,
) {
  const setup = await page.addInitScript(installImages, settings)
  const saved: Message[] = []
  const fixture = () =>
    page.addInitScript(installHistory, {
      red: redPNG,
      blue: bluePNG,
      history: saved,
    })
  let script = await fixture()
  const visit = (name: string) =>
    page
      .getByLabel('Sidebar')
      .getByRole('button', { name: `${name} Local`, exact: true })
      .click()
  const field = page.locator('[data-draft="session:Alpha"]')
  const sent = page.locator('[data-reading-id^="sent-"]')
  const frame = () =>
    page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ),
    )
  const bytes = async (selector: string) =>
    page.locator(selector).evaluate(async (img: HTMLImageElement) => {
      await img.decode()
      return img.src.split(',')[1]
    })
  const send = async (text: string, data: string) => {
    await field.fill(text)
    await page.evaluate(async (data) => {
      const d = window.imageDraft
      d.inputs['same.png'] = data
      d.attach(['same.png'])
      await d.finish('same.png')
    }, data)
    await field.press('Enter')
  }
  try {
    await open()
    await visit('Alpha')
    await field.waitFor()
    for (const [index, data] of [redPNG, bluePNG].entries()) {
      const text = index === 0 ? 'caption' : ''
      await send(text, data)
      expect(await bytes('[data-reading-id^="pending:"] img')).toBe(data)
      await page.evaluate(() => {
        window.historyImages.hold = true
        window.historyImages.commit()
      })
      await page.waitForFunction(() => !!window.historyImages.release)
      expect(await page.locator('[data-reading-id^="pending:"]').count()).toBe(
        0,
      )
      expect(await sent.count()).toBe(index + 1)
      const row = sent.nth(index)
      const remaining = await row.evaluate(async (el) => {
        // Measure a stable row after the sent-message entrance animation.
        await Promise.all(
          el.getAnimations().map((animation) => animation.finished),
        )
        const section = el.closest('section')!
        section.scrollTop -= 32
        return section.scrollHeight - section.scrollTop - section.clientHeight
      })
      expect(Math.abs(remaining - 32)).toBeLessThanOrEqual(1)
      await frame()
      const top = () => row.evaluate((el) => el.getBoundingClientRect().top)
      const before = await top()
      await page.evaluate(() => {
        window.historyImages.release!()
        delete window.historyImages.release
      })
      expect(await bytes(`[data-reading-id="sent-${index}"] img`)).toBe(data)
      await frame()
      expect(Math.abs((await top()) - before)).toBeLessThanOrEqual(2)
      expect(await row.locator('p').innerText()).toBe(text)
      saved.push({
        id: `sent-${index}`,
        sessionId: 'Alpha',
        role: 'user',
        text,
        createdAt: new Date().toISOString(),
        images: [{ source: 'original', name: 'same.png' }],
      })
    }
    expect(await page.evaluate(() => window.historyImages.reads)).toEqual([
      'sent-0',
      'sent-1',
    ])
    await visit('Beta')
    await page.locator('[data-draft="session:Beta"]').waitFor()
    expect(await sent.count()).toBe(0)
    await visit('Alpha')
    expect(await bytes('[data-reading-id="sent-1"] img')).toBe(bluePNG)
    await script.dispose()
    for (const id of ['missing', 'broken'])
      saved.push({
        id,
        sessionId: 'Alpha',
        role: 'user',
        text: '',
        createdAt: new Date().toISOString(),
        images: [{ source: 'original', name: 'selected.png' }],
      })
    script = await fixture()
    await open()
    await visit('Alpha')
    await field.waitFor()
    await page
      .locator('[data-reading-id="broken"]')
      .getByText('Original image unavailable')
      .waitFor()
    const missing = page.locator('[data-reading-id="missing"]')
    await missing.getByRole('button', { name: 'Retry', exact: true }).click()
    expect(await bytes('[data-reading-id="missing"] img')).toBe(redPNG)
    expect(await bytes('[data-reading-id="sent-1"] img')).toBe(bluePNG)
    await sent.first().scrollIntoViewIfNeeded()
    expect(await bytes('[data-reading-id="sent-0"] img')).toBe(redPNG)
    expect(await sent.count()).toBe(2)
    expect(await page.locator('body').innerText()).not.toContain('base64')
    await sent.first().evaluate((el) => {
      el.closest('section')!.scrollTop = 0
    })
    await page.getByText('Retained version').waitFor()
    expect(await bytes('[data-reading-id="older"] img')).toBe(redPNG)
    const upgrade =
      'Message not sent. Update and restart the Vela background service, then send again.'
    await page.evaluate((reason) => {
      window.historyImages.fail = reason
    }, upgrade)
    await send('recover', bluePNG)
    await page.getByText(upgrade, { exact: false }).first().waitFor()
    expect(await field.inputValue()).toBe('recover')
    expect(await bytes('[aria-label="Attachments"] img')).toBe(bluePNG)
  } finally {
    await script.dispose()
    await setup.dispose()
  }
}
