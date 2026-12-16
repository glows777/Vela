import { expect } from 'bun:test'
import { mkdir, readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Page } from 'playwright'
import type {
  DesktopBridge,
  Event,
  Message,
  Project,
  Session,
  SettingsState,
} from '../src/shared/bridge.ts'

declare global {
  interface Window {
    __scalingProbe?: {
      counts: Record<string, number>
      sessionViews: Record<string, number>
      visibleBySession: Record<string, number>
      hit: (name: string, args: unknown[]) => void
      reset: () => void
    }
    __scalingDeliver?: (event: Event) => void
    __scalingCalls?: Array<{
      sessionId: string
      recent?: boolean
      before?: string
      limit?: number
    }>
  }
}

const PROBE_TARGETS: Array<{ suffix: string; name: string }> = [
  { suffix: 'src/renderer/app.tsx', name: 'App' },
  { suffix: 'src/renderer/frame/sidebar.tsx', name: 'Sidebar' },
  { suffix: 'src/renderer/frame/header-bar.tsx', name: 'HeaderBar' },
  { suffix: 'src/renderer/home/home.tsx', name: 'Home' },
  { suffix: 'src/renderer/project/project-page.tsx', name: 'ProjectPage' },
  { suffix: 'src/renderer/session/session-view.tsx', name: 'SessionView' },
  {
    suffix: 'src/renderer/frame/app-palette.ts',
    name: 'buildAppPaletteItems',
  },
  { suffix: 'src/renderer/format.ts', name: 'visibleMessages' },
]

async function buildInstrumentedRenderer(outDir: string): Promise<string> {
  const desktop = resolve(import.meta.dir, '..')
  await mkdir(outDir, { recursive: true })
  const built = await Bun.build({
    entrypoints: [join(desktop, 'src/renderer/main.tsx')],
    outdir: outDir,
    target: 'browser',
    format: 'iife',
    define: { 'process.env.NODE_ENV': '"development"' },
    plugins: [
      {
        name: 'scaling-probe',
        setup(build) {
          build.onLoad({ filter: /\.(?:ts|tsx)$/ }, async (args) => {
            const norm = args.path.replaceAll('\\', '/')
            const target = PROBE_TARGETS.find((item) =>
              norm.endsWith(item.suffix),
            )
            if (!target) return undefined
            const raw = await readFile(args.path, 'utf8')
            const marker = `export function ${target.name}(`
            if (!raw.includes(marker)) {
              throw new Error(`Missing ${marker} in ${args.path}`)
            }
            const renamed = raw.replace(
              marker,
              `function __orig_${target.name}(`,
            )
            const wrapper = `\nexport function ${target.name}(...args: Parameters<typeof __orig_${target.name}>) { (globalThis as { __scalingProbe?: { hit: (k: string, a: unknown[]) => void } }).__scalingProbe?.hit(${JSON.stringify(target.name)}, args); return __orig_${target.name}(...args) }\n`
            return {
              contents: renamed + wrapper,
              loader: norm.endsWith('.tsx') ? 'tsx' : 'ts',
            }
          })
        },
      },
    ],
  })
  if (!built.success) {
    throw new Error(built.logs.map((log) => log.message).join('\n'))
  }
  const htmlPath = join(outDir, 'index.html')
  await Bun.write(
    htmlPath,
    '<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="main.css"><div id="root"></div><script defer src="main.js"></script>',
  )
  return pathToFileURL(htmlPath).href
}

export async function verifyRendererScaling(
  page: Page,
  initialSettings: SettingsState,
  scratch: string,
) {
  const probeUrl = await buildInstrumentedRenderer(
    join(scratch, 'scaling-probe'),
  )
  const mod = process.platform === 'darwin' ? 'Meta' : 'Control'
  const shotDir = process.env.VELA_SCALING_SHOTS
  if (shotDir) await mkdir(shotDir, { recursive: true })

  const script = await page.addInitScript((settings) => {
    const counts: Record<string, number> = {}
    const sessionViews: Record<string, number> = {}
    const visibleBySession: Record<string, number> = {}
    const reset = () => {
      for (const key of Object.keys(counts)) delete counts[key]
      for (const key of Object.keys(sessionViews)) delete sessionViews[key]
      for (const key of Object.keys(visibleBySession))
        delete visibleBySession[key]
    }
    window.__scalingProbe = {
      counts,
      sessionViews,
      visibleBySession,
      reset,
      hit(name, args) {
        counts[name] = (counts[name] ?? 0) + 1
        if (name === 'SessionView') {
          const props = args[0] as { session?: { sessionId?: string } }
          const sid = props?.session?.sessionId
          if (sid) sessionViews[sid] = (sessionViews[sid] ?? 0) + 1
        } else if (name === 'visibleMessages') {
          const sid = args[1] as string | undefined
          if (sid) visibleBySession[sid] = (visibleBySession[sid] ?? 0) + 1
        }
      },
    }

    const project: Project = {
      id: 'proj-alpha',
      channel: 'local',
      name: 'Alpha',
      cwd: '/alpha',
      hubSessionId: 'hub-a',
    }
    const baseTime = Date.UTC(2026, 11, 16, 10, 0, 0)
    const iso = (sec: number) => new Date(baseTime + sec * 1000).toISOString()

    const hubSession: Session = {
      channel: 'local',
      sessionId: 'hub-a',
      chatKind: 'group',
      chatId: 'proj-alpha',
      projectId: 'proj-alpha',
      isHub: true,
      task: 'Main session',
      state: 'running',
      runId: 'run-a',
      requester: { id: 'owner', name: 'You' },
      updatedAt: iso(900),
    }
    const threadSession: Session = {
      channel: 'local',
      sessionId: 'thread-b',
      chatKind: 'group',
      chatId: 'proj-alpha',
      projectId: 'proj-alpha',
      task: 'Thread B',
      state: 'done',
      requester: { id: 'owner', name: 'You' },
      updatedAt: iso(800),
    }
    const bigSession: Session = {
      channel: 'local',
      sessionId: 's-big',
      chatKind: 'quick',
      chatId: null,
      projectId: null,
      workspaceCwd: '/ws',
      task: 'Long session',
      state: 'done',
      requester: { id: 'owner', name: 'You' },
      updatedAt: iso(1000),
    }
    const lruSessions: Session[] = Array.from({ length: 20 }, (_, i) => ({
      channel: 'local',
      sessionId: `lru-${i}`,
      chatKind: 'quick',
      chatId: null,
      projectId: null,
      workspaceCwd: '/ws',
      task: `LRU ${i}`,
      state: i === 1 ? 'running' : 'done',
      ...(i === 1 ? { runId: 'run-lru-1' } : {}),
      requester: { id: 'owner', name: 'You' },
      updatedAt: iso(100 + i),
    }))
    const allSessions = [hubSession, threadSession, bigSession, ...lruSessions]

    const bigMessages: Message[] = Array.from({ length: 1000 }, (_, i) => ({
      id: `m-${i}`,
      sessionId: 's-big',
      role: i % 2 === 0 ? 'user' : 'assistant',
      text:
        i === 940
          ? 'Message 940 m-940-needle boundary row with enough text to wrap cleanly in the transcript.'
          : `Message ${i}: ${'Steady reading content for transcript scroll anchoring. '.repeat(3)}`,
      createdAt: iso(i),
    }))

    const calls: NonNullable<Window['__scalingCalls']> = []
    window.__scalingCalls = calls
    const listeners = new Set<(event: Event) => void>()

    const bridge: Partial<DesktopBridge> = {
      settings: async () => ({ ...settings, pinnedWorkspaces: ['/ws'] }),
      channels: async () => [{ name: 'local', description: 'Local' }],
      projects: async () => [project],
      connection: async () => ({ connected: true }),
      sessions: async (_ch, chatId) =>
        chatId
          ? allSessions.filter((s) =>
              chatId === 'quick' ? s.chatKind === 'quick' : s.chatId === chatId,
            )
          : allSessions,
      messages: async (input) => {
        calls.push({
          sessionId: input.sessionId,
          ...(input.recent !== undefined ? { recent: input.recent } : {}),
          ...(input.before !== undefined ? { before: input.before } : {}),
          ...(input.limit !== undefined ? { limit: input.limit } : {}),
        })
        if (input.sessionId === 's-big') {
          const limit = input.limit ?? 60
          const end =
            input.before !== undefined
              ? Number(input.before)
              : bigMessages.length
          const start = Math.max(0, end - limit)
          const slice = bigMessages.slice(start, end)
          return {
            messages: slice,
            ...(start > 0 ? { prevCursor: String(start) } : {}),
          }
        }
        return {
          messages: [
            {
              id: `msg-${input.sessionId}`,
              sessionId: input.sessionId,
              role: 'assistant',
              text: `Body for ${input.sessionId}`,
              createdAt: iso(1),
            },
          ],
        }
      },
      openMessage: async ({ sessionId }) => ({
        session: bigSession,
        messages: sessionId === 's-big' ? bigMessages.slice(0, 12) : [],
      }),
      inspectSession: async (sessionId) => ({
        sessionId,
        cwd: '/alpha',
        thinkingLevel: 'off',
        availableThinkingLevels: [],
        usage: { tokens: 0, contextWindow: 0, percent: 0, costTotal: 0 },
        activeTools: [],
        skills: [],
        promptTemplates: [],
        commands: [],
        extensions: [],
        hooks: { pre: [], post: [] },
        runningJobs: [],
        trusted: true,
      }),
      branchInfo: async () => ({
        native: false,
        busy: false,
        leafId: null,
        canClone: true,
        entries: [],
      }),
      onEvent(listener) {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
    }
    window.vela = { ...window.vela, ...bridge }
    window.__scalingDeliver = (event) => {
      for (const listener of listeners) listener(event)
    }
  }, initialSettings)

  const settle = () =>
    page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
          ),
        ),
    )

  const openProbe = async () => {
    if (page.url().startsWith('file:')) {
      await page.evaluate(() => {
        for (const key of [
          'vela:sidebar-groups-collapsed',
          'vela:last-view',
          'vela:composer-drafts',
        ]) {
          localStorage.removeItem(key)
        }
      })
    }
    await page.goto(probeUrl)
    await page
      .getByRole('button', { name: 'Engine and model', exact: true })
      .waitFor({ timeout: 12_000 })
    await settle()
  }

  try {
    await page.setViewportSize({ width: 1280, height: 800 })
    await openProbe()

    // 1. paletteOpen === false: buildAppPaletteItems never ran during boot; streaming 20 text_delta frames
    //    into hub-a causes 0 renders of App, Sidebar, HeaderBar, or Home.
    const bootPalette = await page.evaluate(
      () => window.__scalingProbe!.counts.buildAppPaletteItems ?? 0,
    )
    expect(bootPalette).toBe(0)

    await page.evaluate(() => {
      window.__scalingDeliver!({
        type: 'stream',
        channel: 'local',
        value: { type: 'run_started', sessionId: 'hub-a', runId: 'run-a' },
      })
      window.__scalingProbe!.reset()
    })
    for (let i = 0; i < 20; i++) {
      await page.evaluate((idx) => {
        window.__scalingDeliver!({
          type: 'stream',
          channel: 'local',
          value: {
            type: 'text_delta',
            sessionId: 'hub-a',
            runId: 'run-a',
            contentIndex: 0,
            delta: `chunk-${idx} `,
          },
        })
      }, i)
    }
    await settle()
    const homeCounts = await page.evaluate(() => ({
      counts: { ...window.__scalingProbe!.counts },
    }))
    expect(homeCounts.counts.App ?? 0).toBe(0)
    expect(homeCounts.counts.Sidebar ?? 0).toBe(0)
    expect(homeCounts.counts.HeaderBar ?? 0).toBe(0)
    expect(homeCounts.counts.Home ?? 0).toBe(0)
    expect(homeCounts.counts.buildAppPaletteItems ?? 0).toBe(0)

    // 2. Open project Alpha: loadProject fetches hub-a with recent:true, limit:60 and does NOT eagerly fetch thread-b.
    await page
      .getByLabel('Sidebar')
      .getByRole('button', { name: 'Alpha Local' })
      .click()
    await page.getByText('Body for hub-a').waitFor()
    await settle()
    const callsAfterProject = await page.evaluate(() => [
      ...window.__scalingCalls!,
    ])
    expect(
      callsAfterProject.some(
        (c) => c.sessionId === 'hub-a' && c.recent === true && c.limit === 60,
      ),
    ).toBe(true)
    expect(callsAfterProject.some((c) => c.sessionId === 'thread-b')).toBe(
      false,
    )

    // Open thread-b in the Threads drawer; now thread-b loads lazily.
    await page
      .getByRole('button', { name: /Thread B/ })
      .first()
      .click()
    await page.getByText('Body for thread-b').waitFor()
    await settle()

    // Stream 20 text_delta frames into hub-a while thread-b is also mounted:
    // App, Sidebar, HeaderBar, ProjectPage, and SessionView(thread-b) must have 0 renders,
    // visibleMessages(thread-b) must have 0 calls, and buildAppPaletteItems stays 0.
    await page.evaluate(() => window.__scalingProbe!.reset())
    for (let i = 0; i < 20; i++) {
      await page.evaluate((idx) => {
        window.__scalingDeliver!({
          type: 'stream',
          channel: 'local',
          value: {
            type: 'text_delta',
            sessionId: 'hub-a',
            runId: 'run-a',
            contentIndex: 0,
            delta: `live-${idx} `,
          },
        })
      }, i)
    }
    await settle()
    const projProbe = await page.evaluate(() => ({
      counts: { ...window.__scalingProbe!.counts },
      sessionViews: { ...window.__scalingProbe!.sessionViews },
      visibleBySession: { ...window.__scalingProbe!.visibleBySession },
    }))
    expect(projProbe.counts.App ?? 0).toBe(0)
    expect(projProbe.counts.Sidebar ?? 0).toBe(0)
    expect(projProbe.counts.HeaderBar ?? 0).toBe(0)
    expect(projProbe.counts.ProjectPage ?? 0).toBe(0)
    expect(projProbe.sessionViews['thread-b'] ?? 0).toBe(0)
    expect(projProbe.sessionViews['hub-a'] ?? 0).toBeGreaterThan(0)
    expect(projProbe.visibleBySession['thread-b'] ?? 0).toBe(0)
    expect(projProbe.counts.buildAppPaletteItems ?? 0).toBe(0)

    // Regression: opening Inspector while thread-b is selected in the Threads drawer keeps
    // SessionInspector todos live (both streaming and committed) without re-rendering the frame.
    await page.keyboard.press(`${mod}+i`)
    const inspector = page.getByRole('complementary', { name: 'Inspector' })
    await inspector.waitFor()
    await settle()
    await page.evaluate(() => {
      window.__scalingProbe!.reset()
      window.__scalingDeliver!({
        type: 'stream',
        channel: 'local',
        value: { type: 'run_started', sessionId: 'thread-b', runId: 'run-b' },
      })
      window.__scalingDeliver!({
        type: 'stream',
        channel: 'local',
        value: {
          type: 'tool_started',
          sessionId: 'thread-b',
          runId: 'run-b',
          toolCallId: 'tc-todo-live',
          toolName: 'todo',
          input: {
            items: [{ text: 'Drawer thread live todo', status: 'in_progress' }],
          },
        },
      })
    })
    await inspector
      .getByText('Drawer thread live todo', { exact: true })
      .waitFor()
    await page.evaluate(() => {
      window.__scalingDeliver!({
        type: 'stream',
        channel: 'local',
        value: { type: 'run_finished', sessionId: 'thread-b', runId: 'run-b' },
      })
      window.__scalingDeliver!({
        type: 'local',
        channel: 'local',
        value: {
          version: 1,
          id: 'ev-thread-b-todo',
          time: '2026-12-16T10:15:00Z',
          sessionId: 'thread-b',
          type: 'message',
          data: {
            id: 'msg-thread-b-todo',
            sessionId: 'thread-b',
            role: 'assistant',
            text: '',
            createdAt: '2026-12-16T10:15:00Z',
            tools: [
              {
                id: 'tc-todo-done',
                name: 'todo',
                status: 'done',
                input: {
                  items: [
                    { text: 'Drawer thread committed todo', status: 'done' },
                  ],
                },
              },
            ],
          },
        },
      })
    })
    await inspector
      .getByText('Drawer thread committed todo', { exact: true })
      .waitFor()
    await settle()
    const inspectorProbe = await page.evaluate(() => ({
      counts: { ...window.__scalingProbe!.counts },
    }))
    expect(inspectorProbe.counts.App ?? 0).toBe(0)
    expect(inspectorProbe.counts.Sidebar ?? 0).toBe(0)
    expect(inspectorProbe.counts.HeaderBar ?? 0).toBe(0)
    expect(inspectorProbe.counts.ProjectPage ?? 0).toBe(0)
    await inspector.getByRole('button', { name: 'Close inspector' }).click()
    await inspector.waitFor({ state: 'detached' })
    await settle()

    // Positive control: a structural `session` update re-renders App & Sidebar, still skipping palette while closed.
    await page.evaluate(() => {
      window.__scalingDeliver!({
        type: 'local',
        channel: 'local',
        value: {
          version: 1,
          id: 'ev-title',
          time: '2026-12-16T10:20:00Z',
          type: 'session',
          data: {
            channel: 'local',
            sessionId: 'thread-b',
            chatKind: 'group',
            chatId: 'proj-alpha',
            projectId: 'proj-alpha',
            task: 'Thread B renamed',
            state: 'done',
            requester: { id: 'owner', name: 'You' },
            updatedAt: '2026-12-16T10:20:00Z',
          },
        },
      })
    })
    await settle()
    const afterStruct = await page.evaluate(() => ({
      counts: { ...window.__scalingProbe!.counts },
    }))
    expect(afterStruct.counts.App ?? 0).toBeGreaterThan(0)
    expect(afterStruct.counts.Sidebar ?? 0).toBeGreaterThan(0)
    expect(afterStruct.counts.buildAppPaletteItems ?? 0).toBe(0)

    // Opening palette runs buildAppPaletteItems.
    await page.keyboard.press(`${mod}+k`)
    await page.getByPlaceholder(/Search projects/).waitFor()
    expect(
      await page.evaluate(
        () => window.__scalingProbe!.counts.buildAppPaletteItems ?? 0,
      ),
    ).toBeGreaterThan(0)
    await page.keyboard.press('Escape')
    await settle()

    // 3. Tail-first 1,000-message session, SessionFindBar hint, and Show earlier scroll anchor <= 2px.
    await page.evaluate(() => {
      window.__scalingCalls!.length = 0
      window.__scalingDeliver!({
        type: 'navigate_session',
        sessionId: 's-big',
        channel: 'local',
      })
    })
    const chat = page.getByLabel('Session messages', { exact: true })
    await chat.locator('[data-reading-id="m-999"]').waitFor()
    await settle()
    const bigInitial = await page.evaluate(() => ({
      calls: window.__scalingCalls!.filter((c) => c.sessionId === 's-big'),
      count: document.querySelectorAll(
        'section[aria-label="Session messages"] [data-reading-id]',
      ).length,
      has940: Boolean(document.querySelector('[data-reading-id="m-940"]')),
      has939: Boolean(document.querySelector('[data-reading-id="m-939"]')),
    }))
    expect(bigInitial.calls).toEqual([
      { sessionId: 's-big', recent: true, limit: 60 },
    ])
    expect(bigInitial.count).toBe(60)
    expect(bigInitial.has940).toBe(true)
    expect(bigInitial.has939).toBe(false)

    // Scroll to top so Show earlier messages is visible, open Cmd+F and verify hint + no overflow.
    await chat.evaluate((el) => {
      ;(el as HTMLElement).scrollTop = 0
    })
    await settle()
    const showEarlier = chat.getByRole('button', {
      name: 'Show earlier messages',
      exact: true,
    })
    await showEarlier.waitFor()
    await page.keyboard.press(`${mod}+f`)
    const findBar = page.getByRole('search', { name: 'Find in session' })
    await findBar
      .getByText('Loaded only · ⌘K for all', { exact: true })
      .waitFor()
    const findInput = findBar.getByRole('textbox', {
      name: 'Find in session',
      exact: true,
    })
    await findInput.fill('m-940-needle')
    await findBar.getByText('1 of 1', { exact: true }).waitFor()
    const findState = await page.evaluate(() => {
      const bar = document.querySelector<HTMLElement>(
        'search[aria-label="Find in session"]',
      )!
      return {
        overflow: bar.scrollWidth > bar.clientWidth + 1,
        hasHighlight: Boolean(CSS.highlights?.has('vela-find')),
        marks: document.querySelectorAll(
          'section[aria-label="Session messages"] mark',
        ).length,
      }
    })
    expect(findState.overflow).toBe(false)
    expect(findState.hasHighlight).toBe(true)
    expect(findState.marks).toBe(0)

    if (shotDir) {
      await chat.evaluate((el) => {
        ;(el as HTMLElement).scrollTop = 0
      })
      await settle()
      await page.evaluate((s) => {
        window.__scalingDeliver!({
          type: 'settings',
          value: { ...s, pinnedWorkspaces: ['/ws'], theme: 'light' },
        })
      }, initialSettings)
      await settle()
      await page.screenshot({
        path: join(shotDir, 'w2-3-earlier-find-light.png'),
      })
      await page.evaluate((s) => {
        window.__scalingDeliver!({
          type: 'settings',
          value: { ...s, pinnedWorkspaces: ['/ws'], theme: 'dark' },
        })
      }, initialSettings)
      await settle()
      await page.screenshot({
        path: join(shotDir, 'w2-3-earlier-find-dark.png'),
      })
      await page.evaluate((s) => {
        window.__scalingDeliver!({
          type: 'settings',
          value: { ...s, pinnedWorkspaces: ['/ws'], theme: 'system' },
        })
      }, initialSettings)
      await settle()
    }

    await findInput.press('Escape')
    await findBar.waitFor({ state: 'detached' })

    // Verify scroll anchor preservation (<= 2px drift) when clicking Show earlier messages.
    const anchor = chat.locator('[data-reading-id="m-944"]')
    const topBefore = await anchor.evaluate(async (node) => {
      node.scrollIntoView({ block: 'center' })
      await new Promise((r) =>
        requestAnimationFrame(() => requestAnimationFrame(r)),
      )
      return node.getBoundingClientRect().top
    })
    await showEarlier.evaluate((btn) => (btn as HTMLButtonElement).click())
    await chat.locator('[data-reading-id="m-880"]').waitFor()
    await settle()
    const topAfter = await anchor.evaluate(
      (node) => node.getBoundingClientRect().top,
    )
    expect(Math.abs(topAfter - topBefore)).toBeLessThanOrEqual(2)
    const bigAfter = await page.evaluate(() => ({
      calls: window.__scalingCalls!.filter((c) => c.sessionId === 's-big'),
      count: document.querySelectorAll(
        'section[aria-label="Session messages"] [data-reading-id]',
      ).length,
    }))
    expect(bigAfter.calls).toEqual([
      { sessionId: 's-big', recent: true, limit: 60 },
      { sessionId: 's-big', before: '940', limit: 60 },
    ])
    expect(bigAfter.count).toBe(120)

    // 4. LRU eviction across 20 sessions: lru-1 protected by active stream stays cached; lru-0 reloads.
    await page.evaluate(() => {
      window.__scalingDeliver!({
        type: 'stream',
        channel: 'local',
        value: { type: 'run_started', sessionId: 'lru-1', runId: 'run-lru-1' },
      })
    })
    for (let i = 0; i < 20; i++) {
      await page.evaluate((idx) => {
        window.__scalingDeliver!({
          type: 'navigate_session',
          sessionId: `lru-${idx}`,
          channel: 'local',
        })
      }, i)
      await chat.locator(`[data-reading-id="msg-lru-${i}"]`).waitFor()
    }
    await settle()
    const countFor = (sid: string) =>
      page.evaluate(
        (id) => window.__scalingCalls!.filter((c) => c.sessionId === id).length,
        sid,
      )
    expect(await countFor('lru-0')).toBe(1)
    expect(await countFor('lru-1')).toBe(1)
    expect(await countFor('lru-15')).toBe(1)

    await page.evaluate(() => {
      window.__scalingDeliver!({
        type: 'navigate_session',
        sessionId: 'lru-0',
        channel: 'local',
      })
    })
    await chat.locator('[data-reading-id="msg-lru-0"]').waitFor()
    await settle()
    expect(await countFor('lru-0')).toBe(2)

    await page.evaluate(() => {
      window.__scalingDeliver!({
        type: 'navigate_session',
        sessionId: 'lru-1',
        channel: 'local',
      })
    })
    await chat.locator('[data-reading-id="msg-lru-1"]').waitFor()
    await settle()
    expect(await countFor('lru-1')).toBe(1)

    await page.evaluate(() => {
      window.__scalingDeliver!({
        type: 'navigate_session',
        sessionId: 'lru-15',
        channel: 'local',
      })
    })
    await chat.locator('[data-reading-id="msg-lru-15"]').waitFor()
    await settle()
    expect(await countFor('lru-15')).toBe(1)

    // 5. MessageSearchSession opens a bounded window around m-5 and Open full session opens s-big cleanly.
    await page.evaluate(() =>
      sessionStorage.setItem(
        'vela.search.message',
        JSON.stringify({
          sessionId: 's-big',
          messageId: 'm-5',
          projectId: null,
        }),
      ),
    )
    await page.goto(probeUrl)
    await page.locator('[data-reading-id="m-5"]').waitFor()
    await page
      .getByRole('button', { name: 'Open full session', exact: true })
      .click()
    await page.locator('[data-reading-id="m-999"]').waitFor()
    await page
      .getByRole('button', { name: 'Show earlier messages', exact: true })
      .waitFor()
  } finally {
    await script.dispose()
    await page.evaluate(() => sessionStorage.removeItem('vela.search.message'))
  }
}
