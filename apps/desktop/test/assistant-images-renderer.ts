import { expect } from 'bun:test'
import type { Page } from 'playwright'
import type {
  DesktopBridge,
  Message,
  Project,
  Session,
  SettingsState,
} from '../src/shared/bridge.ts'
import type {
  HerdrBridge,
  HerdrSnapshot,
  HerdrTerminal,
  HerdrTranscriptState,
} from '../src/shared/herdr.ts'
import { redPNG } from './image-draft-renderer.ts'

declare global {
  interface Window {
    __assistantImgTest?: {
      workspaceCalls: Array<{
        sessionId: string
        path: string
        thumbnail?: boolean
      }>
      herdrCalls: Array<{
        terminal: string
        path: string
        thumbnail?: boolean
      }>
    }
  }
}

/**
 * Verifies live Chromium inline thumbnail rendering, click-to-lightbox, graceful plain-text
 * fallback on rejected reads, DOM zero-leak of `file://` / sentinel URLs, and unchanged
 * `http(s)` links/images across both Local Projects (`SessionView`) and Herdr (`HerdrTranscriptBody`).
 */
export async function verifyAssistantMarkdownImages(
  page: Page,
  settings: SettingsState,
  openRenderer: () => Promise<void>,
): Promise<void> {
  const thumbDataUrl = `data:image/png;base64,${redPNG}`
  const script = await page.addInitScript(
    ({ initialSettings, pngUrl }) => {
      const workspaceCalls: Array<{
        sessionId: string
        path: string
        thumbnail?: boolean
      }> = []
      const herdrCalls: Array<{
        terminal: string
        path: string
        thumbnail?: boolean
      }> = []
      window.__assistantImgTest = { workspaceCalls, herdrCalls }

      const project: Project = {
        channel: 'local',
        id: 'proj-asst-img',
        name: 'Image Demo',
        cwd: '/fixture/image-demo',
        hubSessionId: 'sess-asst-img',
      }
      const session: Session = {
        sessionId: 'sess-asst-img',
        channel: 'local',
        chatId: 'proj-asst-img',
        chatKind: 'direct',
        projectId: 'proj-asst-img',
        isHub: true,
        requester: { id: 'owner', name: 'You' },
        engine: { driver: 'vela' },
        state: 'done',
        task: 'Image Demo',
        updatedAt: '2026-12-21T10:00:00.000Z',
      }
      const projectMessages: Message[] = [
        {
          id: 'u1',
          sessionId: 'sess-asst-img',
          role: 'user',
          text: 'Show verification screenshots',
          createdAt: '2026-12-21T10:00:00.000Z',
        },
        {
          id: 'a1',
          sessionId: 'sess-asst-img',
          role: 'assistant',
          text: [
            'Inline local:',
            '',
            '![Local shot](/fixture/image-demo/local.png)',
            '',
            '![File URL shot](file:///fixture/image-demo/file-url.png)',
            '',
            'Links:',
            '- [verify-overlay-loading.png](file:///fixture/image-demo/verify-overlay-loading.png)',
            '- [blocked-secret.png](file:///etc/blocked-secret.png)',
            '- [report.pdf](file:///fixture/image-demo/report.pdf)',
            '- [Docs](https://docs.example.test)',
            '- ![Chart](https://img.example.test/chart.png)',
          ].join('\n'),
          createdAt: '2026-12-21T10:00:05.000Z',
        },
      ]

      const terminal: HerdrTerminal = {
        address: 't-agy-1',
        machine: null,
        engine: 'agy',
        name: null,
        title: 'Agy Visual Check',
        labels: { 'herdr.space': 'sp-demo' },
        argv: ['agy'],
        cwd: '/fixture/image-demo',
        state: 'live',
        created_ms: Date.UTC(2026, 11, 21, 9, 0, 0),
        finished_ms: null,
        pid: 4242,
        parent: null,
        cols: 120,
        rows: 40,
        keep: true,
        reason: null,
        exit_code: null,
        signal: null,
        turn: 1,
        reported: true,
        status: { state: 'idle', app: 'agy' },
        status_ms: Date.UTC(2026, 11, 21, 10, 0, 0),
        records: {},
        foreground: null,
        first_message: null,
        template: null,
        identity: 'id-t-agy-1',
      }
      const herdrSnapshot: HerdrSnapshot = {
        connection: 'connected',
        socketPath: '/tmp/herdr.sock',
        version: '0.1',
        coreName: 'default',
        features: [],
        terminals: [terminal],
        machines: [],
        docs: {
          '': {
            machine: null,
            version: 1,
            spaces: [
              {
                id: 'sp-demo',
                name: 'Demo Space',
                folder: '/fixture/image-demo',
                tabs: [{ id: 'tab-1', name: '1', terminals: ['t-agy-1'] }],
              },
            ],
          },
        },
        templates: [],
        herdrAppAvailable: true,
        sessionTitles: {},
      }
      const herdrTranscript: HerdrTranscriptState<Message> = {
        terminal: 't-agy-1',
        binding: {
          kind: 'file',
          engine: 'agy',
          sessionId: 'conv-agy-1',
          source: 'lock',
        },
        messages: [
          {
            id: 'ha1',
            sessionId: 't-agy-1',
            role: 'assistant',
            text: [
              'Saved screenshots:',
              '- [verify-overlay-loading.png](file:///Users/dev/.gemini/antigravity-cli/brain/conv-agy-1/scratch/verify-overlay-loading.png)',
              '- [denied-outside.png](file:///etc/denied-outside.png)',
            ].join('\n'),
            createdAt: '2026-12-21T10:01:00.000Z',
          },
        ],
        hasEarlier: false,
        totalLines: 1,
      }

      const herdr: Partial<HerdrBridge<Message>> = {
        ...window.vela.herdr,
        getSnapshot: async () => herdrSnapshot,
        onSnapshot: () => () => {},
        onTranscriptUpdate: () => () => {},
        onLivePreview: () => () => {},
        onNavigateTerminal: () => () => {},
        getTranscript: async () => herdrTranscript,
        unwatchTranscript: async () => {},
        setActiveTerminal: async () => {},
        markSeen: async () => {},
        getApproval: async () => null,
        getModelControl: async () => null,
        listCommands: async () => [],
        getSettings: async () => ({
          suppressWhenHerdrFrontmost: true,
          bypassPermissionsByDefault: false,
          notifyOnTurnComplete: true,
          mutedTerminals: [],
          mutedSpaces: [],
        }),
        readAttachmentImage: async () => undefined,
        readAssistantImage: async (addr, imgPath, opts) => {
          herdrCalls.push({
            terminal: addr,
            path: imgPath,
            thumbnail: opts?.thumbnail,
          })
          return imgPath.includes('/brain/conv-agy-1/scratch/')
            ? pngUrl
            : undefined
        },
      }

      const bridge: Partial<DesktopBridge> = {
        settings: async () => initialSettings,
        channels: async () => [{ name: 'local', description: 'Local' }],
        connection: async () => ({ connected: true }),
        projects: async () => [project],
        sessions: async () => [session],
        messages: async () => ({ messages: projectMessages }),
        branchInfo: async () => ({
          native: false,
          busy: false,
          leafId: null,
          canClone: false,
          entries: [],
        }),
        inspectSession: async (sessionId) => ({
          sessionId,
          cwd: '/fixture/image-demo',
          modelLabel: 'test-provider/original',
          thinkingLevel: 'medium',
          availableThinkingLevels: ['off', 'low', 'medium', 'high'],
          usage: { tokens: 0, contextWindow: 1000, percent: 0, costTotal: 0 },
          activeTools: [],
          skills: [],
          promptTemplates: [],
          commands: [],
          extensions: [],
          hooks: { pre: [], post: [] },
          runningJobs: [],
          trusted: true,
        }),
        listDrivers: async () => [{ id: 'vela', available: true }],
        driverModels: async () => ({
          models: [{ id: 'test-provider/original', name: 'Original' }],
          thinkingLevels: ['off', 'low', 'medium', 'high'],
        }),
        listApprovals: async () => [],
        listEnvironments: async () => [],
        readWorkspaceImage: async (input) => {
          workspaceCalls.push({
            sessionId: input.sessionId,
            path: input.path,
            thumbnail: input.thumbnail,
          })
          return input.path.startsWith('/fixture/image-demo/')
            ? pngUrl
            : undefined
        },
        onEvent: () => () => {},
        herdr: herdr as HerdrBridge<Message>,
      }
      window.vela = { ...window.vela, ...bridge }
    },
    { initialSettings: settings, pngUrl: thumbDataUrl },
  )

  try {
    await openRenderer()

    // 1. Verify Local Project SessionView rendering, lightbox, fallback, and security invariants.
    await page
      .locator('aside[aria-label="Sidebar"] button')
      .filter({ hasText: 'Image Demo' })
      .first()
      .click()

    const localBtn = page.getByRole('button', {
      name: 'View Local shot',
      exact: true,
    })
    const fileBtn = page.getByRole('button', {
      name: 'View File URL shot',
      exact: true,
    })
    const linkBtn = page.getByRole('button', {
      name: 'View verify-overlay-loading.png',
      exact: true,
    })
    await fileBtn.waitFor()
    await linkBtn.waitFor()
    await page
      .locator('[data-assistant-image="true"]')
      .first()
      .scrollIntoViewIfNeeded()
    await localBtn.waitFor()

    // Verify rendered <img> elements use main-process data URLs.
    expect(await localBtn.locator('img').getAttribute('src')).toBe(thumbDataUrl)
    expect(await fileBtn.locator('img').getAttribute('src')).toBe(thumbDataUrl)
    expect(await linkBtn.locator('img').getAttribute('src')).toBe(thumbDataUrl)

    // Blocked image collapses gracefully back to plain text (exact single occurrence, zero broken box).
    await page.waitForFunction(() => {
      const blockedCalls =
        window.__assistantImgTest?.workspaceCalls.filter(
          (c) => c.path === '/etc/blocked-secret.png',
        ) ?? []
      return (
        blockedCalls.length > 0 &&
        document.querySelectorAll('[data-assistant-image-link="true"]')
          .length === 1
      )
    })
    const blockedCount = await page.evaluate(() => {
      const text = document.body.innerText
      return text.split('blocked-secret.png').length - 1
    })
    expect(blockedCount).toBe(1)

    // Click inline image link thumbnail -> opens shared lightbox and fetches full-res (`thumbnail` omitted).
    await linkBtn.click()
    const dialog = page.getByRole('dialog', {
      name: 'verify-overlay-loading.png',
    })
    await dialog.waitFor()
    const fullImg = dialog.locator('img')
    await fullImg.waitFor()
    expect(await fullImg.getAttribute('src')).toBe(thumbDataUrl)
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'hidden' })

    const wsCalls = await page.evaluate(
      () => window.__assistantImgTest?.workspaceCalls ?? [],
    )
    expect(
      wsCalls.some(
        (c) =>
          c.sessionId === 'sess-asst-img' &&
          c.path === '/fixture/image-demo/verify-overlay-loading.png' &&
          c.thumbnail === true,
      ),
    ).toBe(true)
    expect(
      wsCalls.some(
        (c) =>
          c.sessionId === 'sess-asst-img' &&
          c.path === '/fixture/image-demo/verify-overlay-loading.png' &&
          c.thumbnail === undefined,
      ),
    ).toBe(true)
    // Non-image PDF never triggers image reads and never renders an <a> link.
    expect(wsCalls.some((c) => c.path.endsWith('.pdf'))).toBe(false)
    expect(await page.locator('a', { hasText: 'report.pdf' }).count()).toBe(0)
    // External http(s) link and Markdown image button remain intact.
    expect(
      await page
        .locator('a[href="https://docs.example.test/"]', { hasText: 'Docs' })
        .count(),
    ).toBe(1)
    await page
      .getByRole('button', {
        name: 'Load image from img.example.test',
        exact: true,
      })
      .waitFor()

    // No raw `file://` or internal sentinel strings may exist anywhere inside rendered transcript prose.
    const projectLeakCheck = await page.evaluate(() => {
      const prose = [...document.querySelectorAll('[data-reading-text]')]
      const proseHtml = prose.map((el) => el.innerHTML).join('\n')
      return {
        proseCount: prose.length,
        proseHasFileUrl: proseHtml.includes('file://'),
        proseHasSentinel: proseHtml.includes('vela-local-img:'),
        bodyHasSentinel: document.body.innerHTML.includes('vela-local-img:'),
        proseFileElements: prose.reduce(
          (sum, el) =>
            sum +
            el.querySelectorAll(
              'a[href^="file:"], a[href^="vela-local-img:"], img[src^="file:"], img[src^="vela-local-img:"]',
            ).length,
          0,
        ),
      }
    })
    expect(projectLeakCheck).toEqual({
      proseCount: 1,
      proseHasFileUrl: false,
      proseHasSentinel: false,
      bodyHasSentinel: false,
      proseFileElements: 0,
    })

    // 2. Verify HerdrTranscriptBody rendering, click-to-lightbox, and fallback.
    await page
      .locator('aside[aria-label="Sidebar"] button')
      .filter({ hasText: 'Agy Visual Check' })
      .first()
      .click()

    const herdrBtn = page.getByRole('button', {
      name: 'View verify-overlay-loading.png',
      exact: true,
    })
    await herdrBtn.waitFor()
    expect(await herdrBtn.locator('img').getAttribute('src')).toBe(thumbDataUrl)

    await page.waitForFunction(() => {
      const denied =
        window.__assistantImgTest?.herdrCalls.filter(
          (c) => c.path === '/etc/denied-outside.png',
        ) ?? []
      return (
        denied.length > 0 &&
        document.querySelectorAll('[data-assistant-image-link="true"]')
          .length === 1
      )
    })

    await herdrBtn.click()
    const herdrDialog = page.getByRole('dialog', {
      name: 'verify-overlay-loading.png',
    })
    await herdrDialog.waitFor()
    await herdrDialog.locator('img').waitFor()
    await page.keyboard.press('Escape')
    await herdrDialog.waitFor({ state: 'hidden' })

    const herdrCalls = await page.evaluate(
      () => window.__assistantImgTest?.herdrCalls ?? [],
    )
    expect(
      herdrCalls.some(
        (c) =>
          c.terminal === 't-agy-1' &&
          c.path ===
            '/Users/dev/.gemini/antigravity-cli/brain/conv-agy-1/scratch/verify-overlay-loading.png' &&
          c.thumbnail === true,
      ),
    ).toBe(true)
    expect(
      herdrCalls.some(
        (c) =>
          c.terminal === 't-agy-1' &&
          c.path ===
            '/Users/dev/.gemini/antigravity-cli/brain/conv-agy-1/scratch/verify-overlay-loading.png' &&
          c.thumbnail === undefined,
      ),
    ).toBe(true)
    const herdrLeakCheck = await page.evaluate(() => {
      const prose = [...document.querySelectorAll('[data-reading-text]')]
      const proseHtml = prose.map((el) => el.innerHTML).join('\n')
      return {
        proseCount: prose.length,
        proseHasFileUrl: proseHtml.includes('file://'),
        proseHasSentinel: proseHtml.includes('vela-local-img:'),
        bodyHasSentinel: document.body.innerHTML.includes('vela-local-img:'),
        proseFileElements: prose.reduce(
          (sum, el) =>
            sum +
            el.querySelectorAll(
              'a[href^="file:"], a[href^="vela-local-img:"], img[src^="file:"], img[src^="vela-local-img:"]',
            ).length,
          0,
        ),
      }
    })
    expect(herdrLeakCheck).toEqual({
      proseCount: 1,
      proseHasFileUrl: false,
      proseHasSentinel: false,
      bodyHasSentinel: false,
      proseFileElements: 0,
    })
  } finally {
    await script.dispose()
  }
}
