import { expect } from 'bun:test'
import type { Page } from 'playwright'
import type {
  DesktopBridge,
  Event,
  Message,
  Session,
  SettingsState,
  StreamEvent,
} from '../src/shared/bridge.ts'
import type { SessionBranchInfo } from '../src/shared/session-branching.ts'

declare global {
  interface Window {
    deliverPerf: (event: Event) => void
    perfStats: {
      observed: Set<Element>
      branchReads: number
      rowRectCalls: number
      countRects: boolean
    }
  }
}

export async function verifyPerfRegressions(
  page: Page,
  initialSettings: SettingsState,
  openRenderer: () => Promise<void>,
) {
  const script = await page.addInitScript((settings) => {
    const stats = {
      observed: new Set<Element>(),
      branchReads: 0,
      rowRectCalls: 0,
      countRects: false,
    }
    window.perfStats = stats

    const origObserve = ResizeObserver.prototype.observe
    ResizeObserver.prototype.observe = function (target, options) {
      stats.observed.add(target)
      return origObserve.call(this, target, options)
    }

    const origRect = Element.prototype.getBoundingClientRect
    Element.prototype.getBoundingClientRect = function () {
      if (
        stats.countRects &&
        (this.hasAttribute('data-reading-id') ||
          this.getAttribute('aria-label') === 'Session messages')
      ) {
        stats.rowRectCalls++
      }
      return origRect.call(this)
    }

    const project = {
      channel: 'local' as const,
      id: 'proj-perf',
      name: 'Perf',
      cwd: '/fixture/perf',
      hubSessionId: 'perf',
    }
    const session: Session = {
      channel: 'local',
      sessionId: 'perf',
      chatKind: 'direct',
      chatId: null,
      projectId: project.id,
      isHub: true,
      requester: { id: 'owner', name: 'You' },
      state: 'done',
      task: 'Perf',
      engine: { driver: 'codex' },
      updatedAt: '2026-12-16T00:00:00Z',
    }

    const messages: Message[] = Array.from({ length: 120 }, (_, i) => {
      const role = i % 2 === 0 ? 'user' : 'assistant'
      const time = new Date(Date.UTC(2026, 11, 16, 0, 0, i)).toISOString()
      if (i === 1) {
        return {
          id: 'm-1',
          sessionId: session.sessionId,
          role: 'assistant',
          text: '',
          createdAt: time,
          tools: [
            {
              id: 'todo-old',
              name: 'todo',
              status: 'done',
              input: {
                items: [{ text: 'Historical task', status: 'in_progress' }],
              },
            },
          ],
        }
      }
      return {
        id: `m-${i}`,
        sessionId: session.sessionId,
        role,
        text: `Message number ${i}\n\n${'Line of conversation content. '.repeat(3)}`,
        createdAt: time,
      }
    })

    const rawEntries: SessionBranchInfo['entries'] = [
      ...messages.map((m, i) => ({
        id: m.id,
        parentId: i === 0 ? null : `m-${i - 1}`,
        tipId: 'm-119',
        role: m.role,
        text: m.text,
        active: true,
        forkPosition: m.role === 'user' ? ('before' as const) : undefined,
      })),
      {
        id: 'm-0-alt',
        parentId: null,
        tipId: 'm-0-alt',
        role: 'user',
        text: 'Alternate root',
        active: false,
        forkPosition: 'before',
      },
    ]

    const searchSession: Session = {
      ...session,
      sessionId: 'perf-search',
      task: 'Merged search',
    }
    const searchMessages: Message[] = [
      {
        id: 'su-1',
        sessionId: 'perf-search',
        role: 'user',
        text: 'Inspect repo',
        createdAt: '2026-12-16T00:00:00Z',
      },
      {
        id: 'sa-1',
        sessionId: 'perf-search',
        runId: 'r-merge',
        role: 'assistant',
        text: 'Let me check the files first.',
        tools: [{ id: 'st-1', name: 'read', status: 'done', durationMs: 25 }],
        createdAt: '2026-12-16T00:00:01Z',
      },
      {
        id: 'sa-2',
        sessionId: 'perf-search',
        runId: 'r-merge',
        role: 'assistant',
        text: 'Everything looks clean.',
        createdAt: '2026-12-16T00:00:05Z',
      },
    ]

    const listeners = new Set<(event: Event) => void>()
    const bridge: Partial<DesktopBridge> = {
      settings: async () => settings,
      channels: async () => [
        { name: 'local', description: 'Local' },
        { name: 'lark', description: 'Lark' },
      ],
      legacyProjects: async () => [project],
      connection: async () => ({ connected: true }),
      sessions: async (channel) => (channel === 'local' ? [session] : []),
      messages: async (input) =>
        input.sessionId === 'perf' ? { messages } : { messages: [] },
      openMessage: async () => ({
        session: searchSession,
        messages: searchMessages,
      }),
      branchInfo: async () => {
        stats.branchReads = 0
        const entries = new Proxy(rawEntries, {
          get(target, prop, receiver) {
            if (typeof prop === 'string' && /^\d+$/.test(prop)) {
              stats.branchReads++
            }
            return Reflect.get(target, prop, receiver)
          },
        })
        return {
          native: true,
          busy: false,
          leafId: 'm-119',
          canClone: true,
          entries,
        }
      },
      branchAction: async () => ({ cancelled: true }),
      forkPreview: async () => null,
      onEvent(listener) {
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      },
    }
    window.vela = { ...window.vela, ...bridge }
    window.deliverPerf = (event) => {
      for (const listener of listeners) listener(event)
    }
  }, initialSettings)

  try {
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    await openRenderer()
    await page
      .getByLabel('Sidebar')
      .getByRole('button', { name: 'Perf Local', exact: true })
      .click()
    const chat = page.getByLabel('Session messages', { exact: true })
    await chat.locator('[data-reading-id="m-119"]').waitFor()
    await chat
      .locator('[data-reading-id="m-0"]')
      .getByText('1 / 2', { exact: true })
      .waitFor()

    const larkBtn = page.locator('button[data-connected="true"]')
    await larkBtn.waitFor()

    const initial = await page.evaluate(() => {
      const box = document.querySelector<HTMLElement>(
        '[aria-label="Session messages"]',
      )!
      const dot = document.querySelector<HTMLElement>(
        'button[data-connected="true"] span',
      )!
      const dotAnims = dot
        .getAnimations()
        .filter((a) => a.playState === 'running').length
      const todo = box.querySelector<HTMLElement>('[data-tool-name="todo"]')!
      const todoAnimated = Array.from(todo.querySelectorAll('*')).filter(
        (el) => getComputedStyle(el).animationName !== 'none',
      ).length
      const observedInChat = Array.from(window.perfStats.observed).filter(
        (el) => el === box || box.contains(el),
      ).length
      return {
        dotAnimName: getComputedStyle(dot).animationName,
        dotAnims,
        todoActive: todo.getAttribute('data-active'),
        todoAnimated,
        observedInChat,
        branchReads: window.perfStats.branchReads,
      }
    })

    const prevBranch = chat
      .locator('[data-reading-id="m-0"]')
      .getByRole('button', { name: 'Previous branch' })
    const nextBranch = chat
      .locator('[data-reading-id="m-0"]')
      .getByRole('button', { name: 'Next branch' })
    const prevDisabled = await prevBranch.isDisabled()
    const nextDisabled = await nextBranch.isDisabled()

    const streamChecks = await chat.evaluate(async (node) => {
      const box = node as HTMLElement
      const settle = () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
          ),
        )
      const emit = (value: StreamEvent) =>
        window.deliverPerf({ type: 'stream', channel: 'local', value })
      const emitState = (state: 'running' | 'done') =>
        window.deliverPerf({
          type: 'local',
          channel: 'local',
          value: {
            version: 1,
            id: `evt-perf-state-${state}`,
            time: '2026-12-16T00:02:00Z',
            sessionId: 'perf',
            type: 'session',
            data: {
              channel: 'local',
              sessionId: 'perf',
              chatKind: 'direct',
              chatId: null,
              projectId: 'proj-perf',
              isHub: true,
              requester: { id: 'owner', name: 'You' },
              state,
              task: 'Perf',
              engine: { driver: 'codex' },
              updatedAt: '2026-12-16T00:02:00Z',
            },
          },
        })
      const ids = { sessionId: 'perf', runId: 'r-live' }

      box.scrollTop = box.scrollHeight
      await settle()
      // 2px drift mimics fractional-DPI subpixel rounding and must stay pinned.
      box.scrollTop = Math.max(0, box.scrollHeight - box.clientHeight - 2)
      await settle()

      emitState('running')
      await settle()
      emit({ ...ids, type: 'run_started' })
      emit({
        ...ids,
        type: 'text_delta',
        contentIndex: 0,
        delta: '|A|B|\n|---|---|\n|1|2|\n\nStart',
      })
      await settle()
      const followGap = box.scrollHeight - box.clientHeight - box.scrollTop
      const tableBefore = box.querySelector('[data-streaming] table')
      emit({ ...ids, type: 'text_delta', contentIndex: 0, delta: ' more' })
      await settle()
      const tableAfter = box.querySelector('[data-streaming] table')

      emit({
        ...ids,
        type: 'tool_started',
        toolCallId: 'todo-live',
        toolName: 'todo',
        input: { items: [{ text: 'Active task', status: 'in_progress' }] },
      })
      emit({
        ...ids,
        type: 'tool_finished',
        toolCallId: 'todo-live',
        toolName: 'todo',
        isError: false,
      })
      await settle()
      const liveTodo = box.querySelector<HTMLElement>(
        '[data-streaming] [data-tool-name="todo"]',
      )
      const liveTodoActive = liveTodo?.getAttribute('data-active') ?? null
      const liveTodoAnimated = liveTodo
        ? Array.from(liveTodo.querySelectorAll('*')).filter(
            (el) => getComputedStyle(el).animationName !== 'none',
          ).length
        : 0

      emit({ ...ids, type: 'run_finished' })
      emitState('done')
      await settle()

      // Scroll up near the bottom to verify O(log N) capture scan.
      window.perfStats.rowRectCalls = 0
      window.perfStats.countRects = true
      box.scrollTop = Math.floor((box.scrollHeight - box.clientHeight) * 0.75)
      await settle()
      const scrollRectCalls = window.perfStats.rowRectCalls
      window.perfStats.countRects = false

      return {
        followGap,
        sameTable: tableBefore !== null && tableBefore === tableAfter,
        liveTodoActive,
        liveTodoAnimated,
        scrollRectCalls,
      }
    })

    // Unrelated parent re-render must not trigger redundant restore() layout reads on the transcript.
    const rerenderRectCalls = await page.evaluate(async () => {
      window.perfStats.rowRectCalls = 0
      window.perfStats.countRects = true
      window.deliverPerf({
        type: 'connection',
        channel: 'lark',
        value: { connected: true },
      })
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      )
      window.perfStats.countRects = false
      return window.perfStats.rowRectCalls
    })

    // A committed todo card pulses only while its running turn owns it; earlier cards,
    // waiting state, and newer live todos follow the single active tool call.
    const committedChecks = await chat.evaluate(async (node) => {
      const box = node as HTMLElement
      const settle = () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
          ),
        )
      const emitStream = (value: StreamEvent) =>
        window.deliverPerf({ type: 'stream', channel: 'local', value })
      const emitSession = (state: 'running' | 'waiting' | 'done') =>
        window.deliverPerf({
          type: 'local',
          channel: 'local',
          value: {
            version: 1,
            id: `evt-session-${state}`,
            time: '2026-12-16T00:02:06Z',
            sessionId: 'perf',
            type: 'session',
            data: {
              channel: 'local',
              sessionId: 'perf',
              chatKind: 'direct',
              chatId: null,
              projectId: 'proj-perf',
              isHub: true,
              requester: { id: 'owner', name: 'You' },
              state,
              task: 'Perf',
              engine: { driver: 'codex' },
              updatedAt: '2026-12-16T00:02:06Z',
            },
          },
        })
      const todoCards = () =>
        Array.from(box.querySelectorAll<HTMLElement>('[data-tool-name="todo"]'))
      const activeTodoCount = () =>
        box.querySelectorAll('[data-tool-name="todo"][data-active="true"]')
          .length
      const animatedTodoDots = () =>
        Array.from(
          box.querySelectorAll<Element>('[data-tool-name="todo"] *'),
        ).filter((el) => getComputedStyle(el).animationName !== 'none').length

      emitSession('running')
      window.deliverPerf({
        type: 'local',
        channel: 'local',
        value: {
          version: 1,
          id: 'evt-committed-todo',
          time: '2026-12-16T00:02:05Z',
          sessionId: 'perf',
          type: 'message',
          data: {
            id: 'm-committed-todo',
            sessionId: 'perf',
            role: 'assistant',
            text: '',
            createdAt: '2026-12-16T00:02:05Z',
            tools: [
              {
                id: 'todo-committed',
                name: 'todo',
                status: 'done',
                input: {
                  items: [
                    { text: 'Committed live task', status: 'in_progress' },
                  ],
                },
              },
            ],
          },
        },
      })
      await settle()
      const committedActive = todoCards().map((card) =>
        card.getAttribute('data-active'),
      )
      const committedAnimated = animatedTodoDots()

      emitStream({ sessionId: 'perf', runId: 'r-live-2', type: 'run_started' })
      emitStream({
        sessionId: 'perf',
        runId: 'r-live-2',
        type: 'tool_started',
        toolCallId: 'todo-live-2',
        toolName: 'todo',
        input: { items: [{ text: 'Newer live task', status: 'in_progress' }] },
      })
      emitStream({
        sessionId: 'perf',
        runId: 'r-live-2',
        type: 'tool_finished',
        toolCallId: 'todo-live-2',
        toolName: 'todo',
        isError: false,
      })
      await settle()
      const liveSuppressedCommitted = todoCards().map((card) => ({
        active: card.getAttribute('data-active'),
        live: card.textContent?.includes('Newer live task') ?? false,
      }))

      emitSession('waiting')
      await settle()
      const waitingActive = activeTodoCount()

      emitStream({ sessionId: 'perf', runId: 'r-live-2', type: 'run_finished' })
      emitSession('done')
      await settle()
      const endedActive = activeTodoCount()

      return {
        committedActive,
        committedAnimated,
        liveSuppressedCommitted,
        waitingActive,
        endedActive,
      }
    })

    // Searching an earlier merged non-native step ID highlights it and expands the rollup.
    await page.evaluate(() =>
      sessionStorage.setItem(
        'vela.search.message',
        JSON.stringify({
          sessionId: 'perf-search',
          messageId: 'sa-1',
          projectId: null,
        }),
      ),
    )
    await page.reload()
    await page
      .locator('[aria-label="Session messages"] [data-role="assistant"]')
      .waitFor()
    const hit = page.locator(
      '[data-message-id="sa-1"][data-highlighted="true"]',
    )
    await page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ),
    )
    const searchHighlighted = (await hit.count()) === 1
    const searchExpanded =
      searchHighlighted &&
      (await hit
        .getByText('Let me check the files first.', { exact: true })
        .count()) === 1

    const summary = {
      ...initial,
      prevDisabled,
      nextDisabled,
      ...streamChecks,
      ...committedChecks,
      rerenderRectCalls,
      searchHighlighted,
      searchExpanded,
    }
    const detail = JSON.stringify(summary)
    expect(summary.dotAnimName, detail).toBe('none')
    expect(summary.dotAnims, detail).toBe(0)
    expect(summary.todoActive, detail).toBeNull()
    expect(summary.todoAnimated, detail).toBe(0)
    expect(summary.observedInChat, detail).toBeLessThanOrEqual(4)
    expect(summary.branchReads, detail).toBeLessThan(1500)
    expect(summary.prevDisabled, detail).toBe(true)
    expect(summary.nextDisabled, detail).toBe(false)
    expect(summary.followGap, detail).toBeLessThanOrEqual(2)
    expect(summary.sameTable, detail).toBe(true)
    expect(summary.liveTodoActive, detail).toBe('true')
    expect(summary.liveTodoAnimated, detail).toBeGreaterThan(0)
    expect(summary.committedActive, detail).toEqual([null, 'true'])
    expect(summary.committedAnimated, detail).toBe(1)
    expect(summary.liveSuppressedCommitted, detail).toEqual([
      { active: null, live: false },
      { active: null, live: false },
      { active: 'true', live: true },
    ])
    expect(summary.waitingActive, detail).toBe(0)
    expect(summary.endedActive, detail).toBe(0)
    expect(summary.scrollRectCalls, detail).toBeLessThan(25)
    expect(summary.rerenderRectCalls, detail).toBe(0)
    expect(summary.searchHighlighted, detail).toBe(true)
    expect(summary.searchExpanded, detail).toBe(true)
  } finally {
    await script.dispose()
    await page.emulateMedia({ reducedMotion: null })
    await page.evaluate(() => sessionStorage.removeItem('vela.search.message'))
  }
}
