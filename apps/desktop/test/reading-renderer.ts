import { expect } from 'bun:test'
import type { Page } from 'playwright'
import type {
  DesktopBridge,
  Event,
  Message,
  MessageToolCall,
  Session,
  SettingsState,
  StreamEvent,
} from '../src/shared/bridge.ts'

declare global {
  interface Window {
    deliverReading: (event: Event) => void
  }
}

export async function verifyReading(
  page: Page,
  settings: SettingsState,
  open: () => Promise<void>,
) {
  const script = await page.addInitScript((settings) => {
    const history: Message[] = JSON.parse(
      sessionStorage.getItem('reading-history') ?? '[]',
    )
    sessionStorage.removeItem('reading-history')
    const project = {
      channel: 'local' as const,
      id: 'proj-read',
      name: 'Reading',
      cwd: '/fixture/reading',
      hubSessionId: 'read',
    }
    const session: Session = {
      channel: 'local',
      sessionId: 'read',
      chatKind: 'direct',
      chatId: null,
      projectId: project.id,
      isHub: true,
      requester: { id: 'owner', name: 'You' },
      state: 'done',
      task: 'Read',
      engine: { driver: 'codex' },
      updatedAt: '2026-12-01T00:00:00Z',
    }
    const listeners = new Set<(event: Event) => void>()
    const bridge: Partial<DesktopBridge> = {
      settings: async () => settings,
      channels: async () => [{ name: 'local', description: 'Local' }],
      projects: async () => [project],
      connection: async () => ({ connected: true }),
      sessions: async () => [session],
      submit: async (_, message) => {
        document.body.dataset.sent = message.text
        return { outcome: 'posted' }
      },
      messages: async () => ({ messages: history }),
      branchInfo: async () => ({
        native: false,
        busy: false,
        leafId: null,
        canClone: true,
        entries: [],
      }),
      onEvent(listener) {
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      },
    }
    window.vela = { ...window.vela, ...bridge }
    window.deliverReading = (event) => {
      if (
        event.type === 'local' &&
        event.value.type === 'message' &&
        event.value.data.id === 'p1'
      ) {
        sessionStorage.setItem(
          'reading-history',
          JSON.stringify([event.value.data]),
        )
      }
      for (const listener of listeners) listener(event)
    }
  }, settings)
  try {
    const chat = page.getByLabel('Session messages', { exact: true })
    const openChat = async () => {
      await open()
      await page
        .getByLabel('Sidebar')
        .getByRole('button', { name: 'Reading Local', exact: true })
        .click()
      await chat.waitFor()
    }
    await openChat()
    await page.emulateMedia({ reducedMotion: 'reduce' })
    const result = await chat.evaluate(async (node) => {
      const box = node as HTMLElement
      box.style.cssText = 'flex:none;height:656px'
      const ids = { sessionId: 'read', runId: 'r' }
      const stream = (value: StreamEvent) =>
        window.deliverReading({ type: 'stream', channel: 'local', value })
      const delta = (delta: string, contentIndex = 31) =>
        stream({ ...ids, type: 'text_delta', delta, contentIndex })
      const reset = () => stream({ ...ids, type: 'run_started', reset: true })
      const settle = () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
          ),
        )
      const checks = []
      for (const count of [5, 20, 30]) {
        reset()
        await settle()
        for (let i = 0; i < count; i++) {
          const tool = {
            ...ids,
            toolName: 'read',
            toolCallId: `tool-${i}`,
            input: { path: 'example.txt' },
          }
          stream({ ...tool, type: 'tool_started' })
          stream({
            ...tool,
            type: 'tool_finished',
            output: 'result',
            isError: false,
          })
        }
        await settle()
        for (const button of box.querySelectorAll<HTMLButtonElement>(
          '[data-tool-group] button[aria-expanded="false"]',
        ))
          button.click()
        await settle()
        for (const button of box.querySelectorAll<HTMLButtonElement>(
          '[data-tool-name] button[aria-expanded="false"]',
        ))
          button.click()
        await settle()
        box.scrollTop = box.scrollHeight
        await settle()
        delta('Answer')
        await settle()
        const answer = Array.from(
          box.querySelectorAll('[data-streaming] p'),
        ).find((p) => p.textContent === 'Answer')!
        const y =
          answer.getBoundingClientRect().bottom -
          box.getBoundingClientRect().top
        box.scrollTop -= 32
        await settle()
        const top = box.scrollTop
        delta(' continues')
        await settle()
        checks.push({
          count,
          expanded: box.querySelectorAll(
            '[data-tool-name] [aria-expanded=true]',
          ).length,
          y,
          drift: box.scrollTop - top,
          height: box.clientHeight,
        })
        box.scrollTop = box.scrollHeight
        await settle()
        delta('\n\nnew paragraph')
        await settle()
        if (box.scrollHeight - box.clientHeight - box.scrollTop > 2)
          throw Error(`Follow did not resume after ${count} tools`)
      }
      delta(' retired')
      reset()
      await settle()
      const retired = box.textContent?.includes('retired')
      const text = `${'## Title\n\n**Answer**\n\n|A|B|\n|---|---|\n|1|2|\n\n```js\ntrue\n```\n\n'.repeat(
        14,
      )}Tail`
      delta(text)
      await settle()
      box.scrollTop = 800
      await settle()
      const heading = () =>
        box.querySelectorAll('h2')[4]!.getBoundingClientRect().top
      const typography = () =>
        ['p', 'th', 'td', 'pre code'].map((selector) => {
          const style = getComputedStyle(box.querySelector(selector)!)
          return [parseFloat(style.fontSize), parseFloat(style.lineHeight)]
        })
      const streaming = typography()
      const before = heading(),
        live = box.querySelector('article')!.offsetHeight
      let second = 0
      function commit(
        id: string,
        body: string,
        final: boolean,
        tools?: MessageToolCall[],
        parts?: string[],
      ) {
        const time = new Date(
          Date.UTC(2026, 11, 1, 0, 0, ++second),
        ).toISOString()
        window.deliverReading({
          type: 'local',
          channel: 'local',
          value: {
            ...ids,
            id,
            time,
            version: 1,
            type: 'message',
            data: {
              ...ids,
              id,
              role: 'assistant',
              createdAt: time,
              text: body,
              tools,
              nativePart: parts ? undefined : { runId: ids.runId, final },
              blocks: parts?.map((text, index) => ({
                type: 'text',
                text,
                index,
              })),
            },
          },
        })
        stream({
          ...ids,
          type: 'message_committed',
          messageId: id,
          role: 'assistant',
        })
      }
      delta(' trailing')
      commit('p1', `${text} trailing`, false)
      await settle()
      const committed = typography()
      const after = heading(),
        height = box.querySelector('article')!.offsetHeight
      commit('p2', 'Last', true)
      stream({ ...ids, type: 'run_finished' })
      await settle()
      const grouped = heading()
      window.deliverReading({
        type: 'local',
        channel: 'local',
        value: {
          ...ids,
          id: 'early',
          time: '2026-12-01T00:00:00Z',
          version: 1,
          type: 'message',
          data: {
            sessionId: 'read',
            id: 'early',
            role: 'user',
            text: 'Earlier',
            createdAt: '2026-12-01T00:00:00Z',
          },
        },
      })
      await settle()
      const prepended = heading()
      const image = document.createElement('img')
      image.width = 300
      image.height = 120
      box.querySelector('[data-role=user]')!.append(image)
      await settle()
      const resized = heading()
      const positions = []
      for (const mode of [
        'settled flat',
        'settled structured',
        'immediate flat',
        'immediate structured',
        'repeated flat',
        'closed',
        'expanded',
      ]) {
        const indexed = mode !== 'closed' && mode !== 'expanded'
        const sections = Array.from({ length: 55 }, (_, i) =>
          mode === 'repeated flat'
            ? '## Title\n\nSame'
            : `## Section ${i + 1}\n\nParagraph ${i + 1}`,
        ).join('\n\n')
        ids.runId = mode
        reset()
        await settle()
        const tools: MessageToolCall[] = []
        if (indexed) delta('Opening', 0)
        else {
          for (let i = 0; i < 5; i++) {
            const id = `c${i}`
            const name = 'commandExecution'
            const input = `echo ${i}`
            const call = { ...ids, toolCallId: id, toolName: name }
            stream({ ...call, type: 'tool_started', input })
            stream({
              ...call,
              type: 'tool_finished',
              output: 'done',
              isError: false,
            })
            tools.push({ id, name, input, output: 'done', status: 'done' })
          }
          await settle()
          if (mode === 'expanded') {
            for (const button of box.querySelectorAll<HTMLButtonElement>(
              '[data-streaming] [data-tool-group] button[aria-expanded="false"]',
            ))
              button.click()
            await settle()
            for (const button of box.querySelectorAll<HTMLButtonElement>(
              '[data-streaming] [data-tool-name] button[aria-expanded="false"]',
            ))
              button.click()
            await settle()
          }
        }
        delta(sections, 1)
        await settle()
        const row = () =>
          box.querySelector<HTMLElement>(`[data-run="${mode}"]`)!
        const position = () =>
          row().querySelectorAll('h2')[12]!.getBoundingClientRect().top -
          box.getBoundingClientRect().top
        const expanded = row().querySelectorAll(
          '[data-tool-name] [aria-expanded=true]',
        ).length
        box.scrollTop = box.scrollHeight
        await settle()
        box.scrollTop += position() - 50
        await settle()
        const start = position()
        if (indexed) {
          const extra = '\n\nExtra'.repeat(4)
          const parts = [`Opening${extra}`, sections]
          delta(extra, 0)
          if (mode.startsWith('settled')) {
            await settle()
            if (row().querySelectorAll('p').length !== 60)
              throw Error('Missing earlier indexed paragraphs')
            positions.push({ mode, start, end: position(), expanded })
          }
          commit(
            mode,
            parts.join('\n\n'),
            true,
            undefined,
            mode.endsWith('structured') ? parts : undefined,
          )
          stream({ ...ids, type: 'run_finished' })
          await settle()
          const actual = Array.from(
            row().querySelectorAll('h2, p'),
            (el) => el.textContent,
          )
          const expected = parts
            .join('\n\n')
            .replaceAll('## ', '')
            .split('\n\n')
          if (
            box.querySelector('[data-streaming]') ||
            box.querySelectorAll(`[data-run="${mode}"]`).length !== 1 ||
            !row().dataset.readingId ||
            row().querySelectorAll('p').length !== 60 ||
            row().querySelectorAll('h2').length !== 55 ||
            JSON.stringify(actual) !== JSON.stringify(expected)
          )
            throw Error(`Incorrect final content for ${mode}`)
          positions.push({
            mode: `${mode} commit`,
            start,
            end: position(),
            expanded,
          })
          continue
        }
        commit(mode, sections, true, tools)
        stream({ ...ids, type: 'run_finished' })
        await settle()
        if (
          !row().dataset.readingId ||
          !row().querySelector('[data-turn-rollup="true"]')
        )
          throw Error('Missing completed turn rollup')
        positions.push({ mode, start, end: position(), expanded })
        const rollupToggle = row().querySelector<HTMLButtonElement>(
          '[data-turn-rollup="true"] > button[aria-expanded="false"]',
        )
        rollupToggle?.click()
        await settle()
        const groupToggle = row().querySelector<HTMLButtonElement>(
          '[data-tool-group="true"] > button[aria-expanded="false"]',
        )
        groupToggle?.click()
        await settle()
        if (row().querySelectorAll('[data-tool-name]').length !== 5)
          throw Error('Missing committed tool rows inside rollup')
        rollupToggle?.click()
        await settle()
        if (mode === 'closed') {
          const beforeImage = position()
          const delayed = image.cloneNode() as HTMLImageElement
          delayed.style.display = 'block'
          row().querySelector('h2 + p')!.after(delayed)
          await settle()
          positions.push({
            mode: 'image',
            start: beforeImage,
            end: position(),
            expanded,
          })
        }
      }
      return {
        checks,
        streaming,
        committed,
        retired,
        live,
        height,
        before,
        after,
        grouped,
        prepended,
        resized,
        positions,
        copies: box.textContent?.split('trailing').length,
      }
    })
    const px = { small: 12, default: 14, large: 16, xl: 18 }[
      settings.chatTextSize
    ]
    expect(result.streaming.map(([size]) => size)).toEqual([
      px,
      px - 2,
      px,
      px - 1,
    ])
    expect(result.streaming[0]![1]!).toBeCloseTo(px * 1.6, 2)
    expect(result.committed).toEqual(result.streaming)
    for (const check of result.checks) {
      expect(check.height).toBe(656)
      expect(check.expanded).toBe(check.count)
      expect(check.y).toBeGreaterThan(0)
      expect(check.y).toBeLessThanOrEqual(656)
      expect(Math.abs(check.drift)).toBeLessThanOrEqual(2)
    }
    expect(result.retired).toBe(false)
    expect(result.copies).toBe(2)
    expect(result.live).toBe(result.height)
    for (const position of [
      result.after,
      result.grouped,
      result.prepended,
      result.resized,
    ])
      expect(Math.abs(position - result.before)).toBeLessThanOrEqual(2)
    for (const { mode, start, end, expanded } of result.positions) {
      expect(expanded).toBe(mode === 'expanded' ? 5 : 0)
      expect(Math.abs(start - 50)).toBeLessThanOrEqual(2)
      expect(
        Math.abs(end - start),
        JSON.stringify(result.positions),
      ).toBeLessThanOrEqual(2)
    }
    const composer = page.locator('main textarea:visible')
    await composer.fill('Resume reading')
    await composer.press('Enter')
    await page.locator('body[data-sent="Resume reading"]').waitFor()
    await page.waitForFunction(() => {
      const node = document.querySelector('[aria-label="Session messages"]')!
      return node.scrollHeight - node.scrollTop - node.clientHeight <= 2
    })
    await openChat()
    const replay = chat.locator('[data-reading-id="p1"]')
    await replay.locator('table').first().waitFor()
    const replayed = await replay.evaluate((row) =>
      ['p', 'th', 'td', 'pre code'].map((selector) => {
        const style = getComputedStyle(row.querySelector(selector)!)
        return [parseFloat(style.fontSize), parseFloat(style.lineHeight)]
      }),
    )
    expect(replayed).toEqual(result.streaming)
  } finally {
    await script.dispose()
    await page.emulateMedia({ reducedMotion: null })
  }
}
