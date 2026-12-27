import { expect } from 'bun:test'
import type { Page } from 'playwright'
import type {
  DesktopBridge,
  Event,
  LocalSubmit,
  Message,
  Project,
  Session,
  SettingsState,
  StreamEvent,
} from '../src/shared/bridge.ts'

type UserSendProbe = {
  distinctNodes: number
  seenIds: string[]
  finalId: string
  animationStarts: number
  sawEnterAttr: boolean
  opacities: number[]
}

declare global {
  interface Window {
    __m1Fixture?: {
      deliver: (event: Event) => void
      startUserProbe: (needle: string) => void
      stopUserProbe: () => UserSendProbe
      committedCount: () => number
    }
  }
}

export async function verifyM1Streaming(
  page: Page,
  initialSettings: SettingsState,
  openRenderer: () => Promise<void>,
) {
  const project: Project = {
    id: 'proj-m1',
    channel: 'local',
    name: 'M1Proj',
    cwd: '/Users/tester/code/m1',
    hubSessionId: 'hub-m1',
  }
  const initialSessions: Session[] = [
    {
      channel: 'local',
      sessionId: 'hub-m1',
      chatId: 'proj-m1',
      chatKind: 'direct',
      projectId: 'proj-m1',
      isHub: true,
      task: '',
      state: 'done',
      hasActivity: true,
      requester: { id: 'local-user', name: 'You' },
      updatedAt: '2026-12-16T10:00:00.000Z',
    },
    {
      channel: 'local',
      sessionId: 's-fresh',
      chatId: 'proj-fresh',
      chatKind: 'direct',
      projectId: 'proj-fresh',
      isHub: true,
      task: '',
      blank: true,
      state: 'done',
      requester: { id: 'local-user', name: 'You' },
      updatedAt: '2026-12-16T10:06:00.000Z',
    },
    {
      channel: 'local',
      sessionId: 's-code',
      chatId: null,
      chatKind: 'direct',
      projectId: 'proj-code',
      isHub: true,
      task: 'Code handoff session',
      state: 'done',
      requester: { id: 'local-user', name: 'You' },
      updatedAt: '2026-12-16T10:05:00.000Z',
    },
    {
      channel: 'local',
      sessionId: 's-history',
      chatId: null,
      chatKind: 'direct',
      projectId: 'proj-history',
      isHub: true,
      task: 'Historical session',
      state: 'done',
      requester: { id: 'local-user', name: 'You' },
      updatedAt: '2026-12-16T10:02:00.000Z',
    },
  ]

  const script = await page.addInitScript(
    ({ baseSettings, proj, seededSessions }) => {
      const settings: SettingsState = {
        ...baseSettings,
        pinnedWorkspaces: ['/Users/tester/code/m1'],
        theme: 'light',
      }
      const listeners = new Set<(event: Event) => void>()
      const sessions: Session[] = seededSessions.map((s: Session) => ({ ...s }))
      const bySession = new Map<string, Message[]>([
        [
          'hub-m1',
          [
            {
              id: 'hub-m1-old-0',
              sessionId: 'hub-m1',
              role: 'user',
              text: 'Earlier hub prompt',
              createdAt: '2026-12-16T10:00:00.000Z',
            },
            {
              id: 'hub-m1-old-1',
              sessionId: 'hub-m1',
              role: 'assistant',
              text: 'Earlier hub reply',
              createdAt: '2026-12-16T10:00:05.000Z',
            },
          ],
        ],
        ['s-code', []],
        [
          's-history',
          [
            {
              id: 'hist-0',
              sessionId: 's-history',
              role: 'user',
              text: 'Old historical user message',
              createdAt: '2026-12-16T09:50:00.000Z',
            },
            {
              id: 'hist-1',
              sessionId: 's-history',
              role: 'assistant',
              text: 'Old historical reply',
              createdAt: '2026-12-16T09:50:04.000Z',
            },
          ],
        ],
      ])
      const deliver = (event: Event) => {
        for (const listener of listeners) listener(event)
      }
      let createdSeq = 0
      let committedSeq = 0

      let probeCleanup: (() => UserSendProbe) | undefined

      const bridge: Partial<DesktopBridge> = {
        settings: async () => settings,
        channels: async () => [{ name: 'local', description: 'Local' }],
        connection: async () => ({ connected: true }),
        legacyProjects: async () => [
          proj,
          {
            channel: 'local',
            id: 'proj-fresh',
            name: 'Fresh project',
            cwd: '/Users/tester/code/m1-fresh',
            hubSessionId: 's-fresh',
          },
          {
            channel: 'local',
            id: 'proj-code',
            name: 'Code handoff session',
            cwd: '/Users/tester/code/m1-code',
            hubSessionId: 's-code',
          },
          {
            channel: 'local',
            id: 'proj-history',
            name: 'Historical session',
            cwd: '/Users/tester/code/m1-history',
            hubSessionId: 's-history',
          },
        ],
        sessions: async (channel, projectId) =>
          sessions.filter((s) => {
            if (s.channel !== channel) return false
            if (!projectId) return true
            if (projectId === 'quick') return s.projectId === null
            return s.projectId === projectId || s.chatId === projectId
          }),
        messages: async ({ sessionId }) => ({
          messages: [...(bySession.get(sessionId) ?? [])],
        }),
        createSession: async (input) => {
          createdSeq += 1
          const session: Session = {
            channel: 'local',
            sessionId: `quick-new-${createdSeq}`,
            source: 'Desktop',
            chatId: input.projectId ?? null,
            chatKind: input.projectId ? 'direct' : 'quick',
            projectId: input.projectId ?? null,
            workspaceCwd: input.cwd,
            task: '',
            blank: true,
            state: 'done',
            requester: { id: 'local-user', name: 'You' },
            updatedAt: new Date().toISOString(),
          }
          sessions.unshift(session)
          bySession.set(session.sessionId, [])
          return session
        },
        submit: async (_channel, rawPayload) => {
          const payload = rawPayload as LocalSubmit
          const sessionId = payload.sessionId ?? ''
          committedSeq += 1
          const messageId = `msg-user-${committedSeq}`
          const createdAt = new Date().toISOString()
          const committed: Message = {
            id: messageId,
            sessionId,
            role: 'user',
            text: payload.text,
            createdAt,
            ...(payload.clientMessageId
              ? { clientMessageId: payload.clientMessageId }
              : {}),
          }
          const session = sessions.find((s) => s.sessionId === sessionId)
          if (session) {
            session.blank = false
            session.hasActivity = true
            session.updatedAt = createdAt
          }
          setTimeout(() => {
            const list = bySession.get(sessionId) ?? []
            list.push(committed)
            bySession.set(sessionId, list)
            deliver({
              type: 'local',
              channel: 'local',
              value: {
                version: 1,
                id: `evt-${messageId}`,
                time: createdAt,
                type: 'message',
                sessionId,
                data: committed,
              },
            })
          }, 35)
          return { outcome: 'posted', sessionId, messageId }
        },
        branchInfo: async () => ({
          native: false,
          busy: false,
          leafId: null,
          canClone: false,
          entries: [],
        }),
        inspectSession: async (sessionId) => ({
          sessionId,
          cwd: '/Users/tester/code/m1',
          modelLabel: 'test-provider/original',
          thinkingLevel: 'off',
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
        onEvent: (listener) => {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
        onNavigateSession: () => () => {},
        onOpenSettings: () => () => {},
      }
      window.vela = { ...window.vela, ...bridge } as DesktopBridge
      window.__m1Fixture = {
        deliver,
        committedCount: () => committedSeq,
        startUserProbe: (needle) => {
          probeCleanup?.()
          const nodes = new Set<Element>()
          const seenIds: string[] = []
          const opacities: number[] = []
          let animationStarts = 0
          let sawEnterAttr = false
          let finalId = ''
          let rafId = 0
          let active = true

          const findMatch = () => {
            const all = document.querySelectorAll('[data-role="user"]')
            for (let i = all.length - 1; i >= 0; i--) {
              const el = all[i]!
              if (el.textContent?.includes(needle)) return el
            }
            return null
          }
          const sample = (el: Element | null) => {
            if (!el) return
            nodes.add(el)
            const id = el.getAttribute('data-reading-id') ?? ''
            if (id && seenIds[seenIds.length - 1] !== id) seenIds.push(id)
            if (id) finalId = id
            if (el.hasAttribute('data-enter')) sawEnterAttr = true
            opacities.push(Number(getComputedStyle(el).opacity))
          }
          const onAnimStart = (event: AnimationEvent) => {
            if (event.animationName !== 'vela-message-in') return
            const target = event.target
            if (
              target instanceof Element &&
              target.matches('[data-role="user"]') &&
              target.textContent?.includes(needle)
            ) {
              animationStarts += 1
              sample(target)
            }
          }
          document.addEventListener('animationstart', onAnimStart, true)
          const observer = new MutationObserver(() => sample(findMatch()))
          observer.observe(document.body, {
            childList: true,
            subtree: true,
            attributes: true,
            attributeFilter: ['data-reading-id', 'data-enter'],
          })
          const tick = () => {
            if (!active) return
            sample(findMatch())
            rafId = requestAnimationFrame(tick)
          }
          rafId = requestAnimationFrame(tick)

          probeCleanup = () => {
            active = false
            cancelAnimationFrame(rafId)
            observer.disconnect()
            document.removeEventListener('animationstart', onAnimStart, true)
            sample(findMatch())
            return {
              distinctNodes: nodes.size,
              seenIds,
              finalId,
              animationStarts,
              sawEnterAttr,
              opacities,
            }
          }
        },
        stopUserProbe: () => {
          const result = probeCleanup?.() ?? {
            distinctNodes: 0,
            seenIds: [],
            finalId: '',
            animationStarts: 0,
            sawEnterAttr: false,
            opacities: [],
          }
          probeCleanup = undefined
          return result
        },
      }
      localStorage.removeItem('vela:rail-width')
      localStorage.removeItem('vela:theme')
    },
    {
      baseSettings: initialSettings,
      proj: project,
      seededSessions: initialSessions,
    },
  )

  const settle = () =>
    page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
          ),
        ),
    )

  const emitStream = (value: StreamEvent) =>
    page.evaluate((event) => window.__m1Fixture!.deliver(event), {
      type: 'stream',
      channel: 'local',
      value,
    } as Event)

  const emitLocalMessage = (
    message: Message,
    eventRunId?: string,
  ): Promise<void> =>
    page.evaluate((event) => window.__m1Fixture!.deliver(event), {
      type: 'local',
      channel: 'local',
      value: {
        version: 1,
        id: `evt-${message.id}`,
        time: message.createdAt,
        type: 'message',
        sessionId: message.sessionId,
        ...(eventRunId ? { runId: eventRunId } : {}),
        data: message,
      },
    } as Event)

  const assertMonotonicSend = (
    label: string,
    probe: UserSendProbe,
    reduced: boolean,
  ) => {
    const detail = JSON.stringify({ label, reduced, ...probe })
    expect(probe.distinctNodes, detail).toBe(1)
    expect(
      probe.seenIds.some((id) => id.startsWith('pending:')),
      detail,
    ).toBe(true)
    expect(probe.finalId.startsWith('msg-user-'), detail).toBe(true)
    expect(probe.opacities.length, detail).toBeGreaterThan(0)
    if (reduced) {
      expect(probe.sawEnterAttr, detail).toBe(false)
      expect(probe.animationStarts, detail).toBe(0)
      for (const value of probe.opacities) {
        expect(value, detail).toBe(1)
      }
      return
    }
    expect(probe.animationStarts, detail).toBe(1)
    let maxSeen = 0
    for (const value of probe.opacities) {
      expect(value, detail).toBeGreaterThanOrEqual(maxSeen - 0.001)
      if (value > maxSeen) maxSeen = value
    }
    expect(
      probe.opacities[probe.opacities.length - 1],
      detail,
    ).toBeGreaterThanOrEqual(0.99)
  }

  const sendAndProbe = async (label: string, text: string, reduced = false) => {
    const beforeCount = await page.evaluate(() =>
      window.__m1Fixture!.committedCount(),
    )
    const composer = page.locator('textarea[data-draft]').first()
    await composer.waitFor()
    await composer.fill(text)
    await page.evaluate(
      (needle) => window.__m1Fixture!.startUserProbe(needle),
      text,
    )
    await composer.press('Enter')
    const expectedId = `msg-user-${beforeCount + 1}`
    await page.locator(`[data-reading-id="${expectedId}"]`).waitFor()
    await page.waitForTimeout(reduced ? 60 : 320)
    const probe = await page.evaluate(() => window.__m1Fixture!.stopUserProbe())
    assertMonotonicSend(label, probe, reduced)
  }

  try {
    await page.setViewportSize({ width: 1280, height: 800 })
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    await openRenderer()

    const sidebar = page.getByLabel('Sidebar')

    // #972 (1/5): Brand-new empty project session (first message -> commit).
    await sidebar.getByRole('button', { name: 'Fresh project Local' }).click()
    await page.locator('textarea[data-draft="session:s-fresh"]').waitFor()
    await sendAndProbe('brand-new project session', 'Brand new quick message')

    // #972 (2/5): Follow-up in the same session.
    await sendAndProbe('session follow-up', 'Quick chat follow-up message')

    // #972 (3/5): Existing project session (also starts with historical messages).
    await sidebar.getByRole('button', { name: 'M1Proj Local' }).click()
    await page.locator('[data-reading-id="hub-m1-old-0"]').waitFor()
    const oldHubAnim = await page
      .locator('[data-reading-id="hub-m1-old-0"]')
      .evaluate((el) => ({
        enter: el.hasAttribute('data-enter'),
        anim: getComputedStyle(el).animationName,
      }))
    expect(oldHubAnim).toEqual({ enter: false, anim: 'none' })
    await sendAndProbe('existing project session', 'Existing project prompt')

    // #972 (4/5): Reopening a historical session must not replay vela-message-in.
    await page.evaluate(() =>
      window.__m1Fixture!.startUserProbe('Old historical user message'),
    )
    await sidebar
      .getByRole('button', { name: 'Historical session Local' })
      .click()
    const oldHist = page.locator('[data-reading-id="hist-0"]')
    await oldHist.waitFor()
    await settle()
    const histProbe = await page.evaluate(() =>
      window.__m1Fixture!.stopUserProbe(),
    )
    expect(histProbe.sawEnterAttr).toBe(false)
    expect(histProbe.animationStarts).toBe(0)
    expect(
      await oldHist.evaluate((el) => getComputedStyle(el).animationName),
    ).toBe('none')

    // #972 (5/5): Reduced motion keeps sent user message immediately visible with no data-enter.
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await settle()
    await sendAndProbe('reduced-motion send', 'Reduced motion prompt', true)

    // Streaming ink reveal skipped under reduced motion.
    await sidebar
      .getByRole('button', { name: 'Code handoff session Local' })
      .click()
    await page.locator('textarea[data-draft="session:s-code"]').waitFor()
    const liveTurn = page.locator('article[data-streaming="true"]')
    await emitStream({
      type: 'run_started',
      sessionId: 's-code',
      runId: 'run-ink-reduced',
    })
    await liveTurn.waitFor()
    await liveTurn
      .getByText('Waiting for response…')
      .waitFor({ state: 'visible' })
    expect(await liveTurn.evaluate((el) => getComputedStyle(el).opacity)).toBe(
      '1',
    )
    await emitStream({
      type: 'text_delta',
      sessionId: 's-code',
      runId: 'run-ink-reduced',
      contentIndex: 0,
      delta: 'alpha beta gamma delta epsilon zeta',
    })
    await liveTurn.getByText('alpha beta gamma delta epsilon zeta').waitFor()
    expect(await liveTurn.locator('.vela-ink-chunk').count()).toBe(0)
    await emitStream({
      type: 'run_finished',
      sessionId: 's-code',
      runId: 'run-ink-reduced',
    })
    await liveTurn.waitFor({ state: 'detached' })

    // Streaming ink reveal emits inline spans for bursty 2..40-segment delta when motion allowed.
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    await settle()
    await emitStream({
      type: 'run_started',
      sessionId: 's-code',
      runId: 'run-ink-live',
    })
    await emitStream({
      type: 'text_delta',
      sessionId: 's-code',
      runId: 'run-ink-live',
      contentIndex: 0,
      delta: 'alpha beta gamma delta epsilon zeta',
    })
    const chunks = liveTurn.locator('.vela-ink-chunk')
    await chunks.first().waitFor()
    expect(await chunks.count()).toBeGreaterThanOrEqual(2)
    expect(
      await chunks.first().evaluate((el) => getComputedStyle(el).display),
    ).toBe('inline')
    await emitStream({
      type: 'run_finished',
      sessionId: 's-code',
      runId: 'run-ink-live',
    })
    await liveTurn.waitFor({ state: 'detached' })

    // #1188 + #1202: indented-fence holdback contraction preserves settled `.vela-ink-chunk` DOM nodes,
    // and pre-signal MDX `{expr}` / `<vela-js` masks raw braces/tags before `<vela-js>` completes.
    await emitStream({
      type: 'run_started',
      sessionId: 's-code',
      runId: 'run-ink-holdback',
    })
    await emitStream({
      type: 'text_delta',
      sessionId: 's-code',
      runId: 'run-ink-holdback',
      contentIndex: 0,
      delta: '- First bullet item\n- Run tests:\n  ',
    })
    const firstBulletChunk = liveTurn.locator('.vela-ink-chunk').first()
    await firstBulletChunk.waitFor()
    await firstBulletChunk.evaluate((el) => {
      ;(el as HTMLElement).dataset.keepIdentity = '1'
    })
    await emitStream({
      type: 'text_delta',
      sessionId: 's-code',
      runId: 'run-ink-holdback',
      contentIndex: 0,
      delta: '`',
    })
    await settle()
    expect(await liveTurn.innerText()).not.toContain('`')
    expect(
      await liveTurn.locator('.vela-ink-chunk[data-keep-identity="1"]').count(),
    ).toBe(1)
    await emitStream({
      type: 'text_delta',
      sessionId: 's-code',
      runId: 'run-ink-holdback',
      contentIndex: 0,
      delta: '``ts\n  const ok = 1\n  ```\n\nAt **{qps} QPS**\n<vela-j',
    })
    await liveTurn.locator('strong', { hasText: '… QPS' }).waitFor()
    const holdbackVisible = await liveTurn.innerText()
    expect(holdbackVisible).not.toContain('{qps}')
    expect(holdbackVisible).not.toContain('<vela-j')
    expect(
      await liveTurn.locator('.vela-ink-chunk[data-keep-identity="1"]').count(),
    ).toBe(1)
    await emitStream({
      type: 'run_finished',
      sessionId: 's-code',
      runId: 'run-ink-holdback',
    })
    await liveTurn.waitFor({ state: 'detached' })

    // #932: 2 separate fenced code blocks keep Wrap and scrollLeft across live -> commit (blocks: undefined).
    const longLine1 = `const firstBlock = "${'a'.repeat(240)}"`
    const longLine2 = `const secondBlock = "${'b'.repeat(240)}"`
    const twoBlockMarkdown = [
      'Intro paragraph before the first snippet.',
      '',
      '```ts',
      longLine1,
      '```',
      '',
      'Middle paragraph between the two snippets.',
      '',
      '```ts',
      longLine2,
      '```',
    ].join('\n')

    await emitStream({
      type: 'run_started',
      sessionId: 's-code',
      runId: 'run-code-1',
    })
    await emitStream({
      type: 'text_delta',
      sessionId: 's-code',
      runId: 'run-code-1',
      contentIndex: 0,
      delta: twoBlockMarkdown,
    })
    await liveTurn.locator('pre').nth(1).waitFor()
    expect(await liveTurn.locator('pre').count()).toBe(2)
    const liveWrapButtons = liveTurn.getByRole('button', {
      name: /^(Wrap|No wrap)$/,
    })
    await liveWrapButtons.nth(0).click()
    expect(await liveWrapButtons.nth(0).getAttribute('aria-pressed')).toBe(
      'true',
    )
    expect((await liveWrapButtons.nth(0).textContent())?.trim()).toBe('No wrap')

    const livePre2 = liveTurn.locator('pre').nth(1)
    const scrolled = await livePre2.evaluate(async (el) => {
      const target = Math.min(260, el.scrollWidth - el.clientWidth)
      el.scrollLeft = target
      el.dispatchEvent(new globalThis.Event('scroll'))
      await new Promise<void>((r) => requestAnimationFrame(() => r()))
      return el.scrollLeft
    })
    expect(scrolled).toBeGreaterThanOrEqual(200)
    await settle()

    await emitLocalMessage(
      {
        id: 'msg-code-1',
        sessionId: 's-code',
        runId: 'run-code-1',
        role: 'assistant',
        text: twoBlockMarkdown,
        createdAt: '2026-12-16T10:12:00.000Z',
      },
      'run-code-1',
    )
    await emitStream({
      type: 'message_committed',
      sessionId: 's-code',
      runId: 'run-code-1',
      role: 'assistant',
      messageId: 'msg-code-1',
    })
    await emitStream({
      type: 'run_finished',
      sessionId: 's-code',
      runId: 'run-code-1',
    })
    await liveTurn.waitFor({ state: 'detached' })

    const committed = page.locator('[data-reading-id="msg-code-1"]')
    await committed.waitFor()
    await settle()
    const committedWraps = committed.getByRole('button', {
      name: /^(Wrap|No wrap)$/,
    })
    expect(await committedWraps.nth(0).getAttribute('aria-pressed')).toBe(
      'true',
    )
    expect((await committedWraps.nth(0).textContent())?.trim()).toBe('No wrap')
    expect(
      await committed
        .locator('pre')
        .nth(0)
        .evaluate((el) => getComputedStyle(el).whiteSpace),
    ).toBe('pre-wrap')
    expect(await committedWraps.nth(1).getAttribute('aria-pressed')).toBe(
      'false',
    )
    expect((await committedWraps.nth(1).textContent())?.trim()).toBe('Wrap')
    const committedBlock2 = await committed
      .locator('pre')
      .nth(1)
      .evaluate((el) => ({
        scrollLeft: el.scrollLeft,
        whiteSpace: getComputedStyle(el).whiteSpace,
      }))
    expect(committedBlock2.whiteSpace).toBe('pre')
    expect(committedBlock2.scrollLeft).toBeGreaterThanOrEqual(200)

    // #932: Failed/uncommitted run must not leak Wrap onto a later run or a runId-less message.
    const singleBlock = '```ts\nconst isolated = "same offset zero"\n```'
    await emitStream({
      type: 'run_started',
      sessionId: 's-code',
      runId: 'run-code-fail',
    })
    await emitStream({
      type: 'text_delta',
      sessionId: 's-code',
      runId: 'run-code-fail',
      contentIndex: 0,
      delta: singleBlock,
    })
    await liveTurn.getByRole('button', { name: 'Wrap', exact: true }).click()
    expect(
      await liveTurn
        .getByRole('button', { name: 'No wrap', exact: true })
        .getAttribute('aria-pressed'),
    ).toBe('true')
    await emitStream({
      type: 'run_finished',
      sessionId: 's-code',
      runId: 'run-code-fail',
    })
    await liveTurn.waitFor({ state: 'detached' })

    await emitLocalMessage({
      id: 'msg-code-legacy',
      sessionId: 's-code',
      role: 'assistant',
      text: singleBlock,
      createdAt: '2026-12-16T10:13:00.000Z',
    })
    const legacy = page.locator('[data-reading-id="msg-code-legacy"]')
    await legacy.waitFor()
    expect(
      await legacy
        .getByRole('button', { name: 'Wrap', exact: true })
        .getAttribute('aria-pressed'),
    ).toBe('false')

    await emitStream({
      type: 'run_started',
      sessionId: 's-code',
      runId: 'run-code-next',
    })
    await emitStream({
      type: 'text_delta',
      sessionId: 's-code',
      runId: 'run-code-next',
      contentIndex: 0,
      delta: singleBlock,
    })
    await emitLocalMessage(
      {
        id: 'msg-code-next',
        sessionId: 's-code',
        runId: 'run-code-next',
        role: 'assistant',
        text: singleBlock,
        createdAt: '2026-12-16T10:14:00.000Z',
      },
      'run-code-next',
    )
    await emitStream({
      type: 'message_committed',
      sessionId: 's-code',
      runId: 'run-code-next',
      role: 'assistant',
      messageId: 'msg-code-next',
    })
    await emitStream({
      type: 'run_finished',
      sessionId: 's-code',
      runId: 'run-code-next',
    })
    await liveTurn.waitFor({ state: 'detached' })
    const nextCommitted = page.locator('[data-reading-id="msg-code-next"]')
    await nextCommitted.waitFor()
    expect(
      await nextCommitted
        .getByRole('button', { name: 'Wrap', exact: true })
        .getAttribute('aria-pressed'),
    ).toBe('false')

    // #205 HC dragOver regression check: unfocused composer keeps 2.5px accent drop ring in HC.
    const hcRing = await page.evaluate(async () => {
      const root = document.documentElement
      const prevTheme = root.dataset.theme
      const form = document.querySelector<HTMLFormElement>(
        'form.vela-composer-anchor',
      )!
      const dt = new DataTransfer()
      dt.items.add(new File(['hi'], 'note.txt', { type: 'text/plain' }))
      root.classList.add('theme-switching')
      root.dataset.theme = 'high-contrast'
      ;(document.activeElement as HTMLElement | null)?.blur()
      try {
        await new Promise<void>((r) => requestAnimationFrame(() => r()))
        const before = getComputedStyle(form).boxShadow
        form.dispatchEvent(
          new DragEvent('dragover', {
            bubbles: true,
            cancelable: true,
            dataTransfer: dt,
          }),
        )
        await new Promise<void>((r) =>
          requestAnimationFrame(() => requestAnimationFrame(() => r())),
        )
        const during = getComputedStyle(form).boxShadow
        form.dispatchEvent(
          new DragEvent('dragleave', {
            bubbles: true,
            cancelable: true,
            dataTransfer: dt,
          }),
        )
        return { before, during }
      } finally {
        root.classList.remove('theme-switching')
        if (prevTheme === undefined) delete root.dataset.theme
        else root.dataset.theme = prevTheme
      }
    })
    expect(hcRing.during).toContain('2.5px')
    expect(hcRing.during).not.toBe(hcRing.before)
  } finally {
    await script.dispose()
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    await page.setViewportSize({ width: 1280, height: 800 })
  }
}
