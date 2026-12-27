import { expect, test } from 'bun:test'
import type { Page } from 'playwright'
import type {
  DesktopBridge,
  Message,
  Project,
  Session,
} from '../src/shared/bridge.ts'
import type {
  HerdrBridge,
  HerdrEnqueueMessageInput,
  HerdrQueueAttachmentInput,
  HerdrQueuedItemSummary,
  HerdrQueuePauseReason,
  HerdrSnapshot,
  HerdrSteerMessageInput,
  HerdrTerminal,
  HerdrTerminalQueueState,
  HerdrTranscriptState,
} from '../src/shared/herdr.ts'
import {
  initialSettings,
  setupRendererHarness,
} from './renderer-test-harness.ts'

let page: Page
const { openRenderer } = setupRendererHarness((p) => {
  page = p
})

declare global {
  interface Window {
    __herdrQueueUiTest?: {
      sendCalls: Array<{ terminal: string; text: string }>
      enqueueCalls: HerdrEnqueueMessageInput[]
      steerCalls: HerdrSteerMessageInput[]
      sendQueuedNowCalls: Array<{ terminal: string; id?: string }>
      interruptCalls: string[]
      sideChatAskCalls: Array<{ terminal: string; question: string }>
      setNextChosenFiles: (
        files: Array<{
          id: string
          name: string
          mimeType?: string
          size: number
          isImage: boolean
          dataBase64: string
        }> | null,
      ) => void
      setFailNextSendQueuedNow: (message: string | null) => void
      setDeferNextSendQueuedNow: (defer: boolean) => void
      resolvePendingSendQueuedNow: () => void
      setTerminalStatus: (
        address: string,
        status: HerdrTerminal['status'],
      ) => void
      setQueuePaused: (
        address: string,
        paused: boolean,
        pausedReason?: HerdrQueuePauseReason,
      ) => void
    }
  }
}

const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='

async function installQueueUiFixture() {
  const now = Date.UTC(2026, 11, 21, 12, 0, 0)
  const project: Project = {
    id: 'proj-vela',
    channel: 'local',
    name: 'Vela',
    cwd: '/fixture/vela',
    hubSessionId: 'hub-vela',
  }
  const hubSession: Session = {
    channel: 'local',
    sessionId: 'hub-vela',
    source: 'Desktop',
    chatId: project.id,
    chatKind: 'direct',
    projectId: project.id,
    isHub: true,
    task: '',
    state: 'done',
    requester: { id: 'local-user', name: 'You' },
    updatedAt: '2026-12-21T12:00:00.000Z',
  }
  const agyTerminal: HerdrTerminal = {
    address: 't-agy',
    machine: null,
    engine: 'agy',
    name: null,
    title: 'Agy Refactor',
    labels: { 'herdr.space': 'sp-vela' },
    argv: ['agy'],
    cwd: '/fixture/vela',
    state: 'live',
    created_ms: now - 60_000,
    finished_ms: null,
    pid: 2001,
    parent: null,
    cols: 120,
    rows: 40,
    keep: true,
    reason: null,
    exit_code: null,
    signal: null,
    turn: 1,
    reported: true,
    status: { state: 'working', app: 'agy', msg: 'Analyzing code' },
    status_ms: now - 5_000,
    records: {},
    foreground: {
      pid: 2001,
      name: 'agy',
      argv: ['agy'],
      cwd: '/fixture/vela',
    },
    first_message: { sent: true, started: true, turn: 1 },
    template: null,
    identity: 'id-t-agy',
  }
  const claudeTerminal: HerdrTerminal = {
    ...agyTerminal,
    address: 't-claude',
    engine: 'claude',
    title: 'Claude API',
    argv: ['claude'],
    pid: 2002,
    status: { state: 'working', app: 'claude-code', msg: 'Editing API' },
    foreground: {
      pid: 2002,
      name: 'claude',
      argv: ['claude'],
      cwd: '/fixture/vela',
    },
    identity: 'id-t-claude',
  }
  const initialHerdr: HerdrSnapshot = {
    connection: 'connected',
    socketPath: '/tmp/herdr-queue-ui.sock',
    version: '0.1.23',
    coreName: 'default',
    features: ['automatic_input'],
    herdrAppAvailable: false,
    sessionTitles: {},
    machines: [],
    templates: [],
    docs: {
      '': {
        machine: null,
        version: 1,
        spaces: [
          {
            id: 'sp-vela',
            name: 'vela',
            folder: '/fixture/vela',
            tabs: [
              { id: 'tab-1', name: '1', terminals: ['t-agy'] },
              { id: 'tab-2', name: '2', terminals: ['t-claude'] },
            ],
          },
        ],
      },
    },
    terminals: [agyTerminal, claudeTerminal],
  }

  return page.addInitScript(
    ({ settings, project, hubSession, initialHerdr }) => {
      type StoredItem = {
        id: string
        text: string
        createdAt: number
        attachments: HerdrQueueAttachmentInput[]
      }
      const sendCalls: Array<{ terminal: string; text: string }> = []
      const enqueueCalls: HerdrEnqueueMessageInput[] = []
      const steerCalls: HerdrSteerMessageInput[] = []
      const sendQueuedNowCalls: Array<{ terminal: string; id?: string }> = []
      const interruptCalls: string[] = []
      const sideChatAskCalls: Array<{ terminal: string; question: string }> = []

      let nextChosenFiles: Array<{
        id: string
        name: string
        mimeType?: string
        size: number
        isImage: boolean
        dataBase64: string
      }> | null = null
      let failNextSendQueuedNow: string | null = null
      let deferNextSendQueuedNow = false
      let pendingSendQueuedNowResolve: (() => void) | null = null
      let nextQueueId = 0

      let currentHerdr: HerdrSnapshot = structuredClone(initialHerdr)
      const storedQueues = new Map<
        string,
        {
          items: StoredItem[]
          paused: boolean
          pausedReason?: HerdrQueuePauseReason
          lastError?: string
        }
      >()
      const snapshotListeners = new Set<(s: HerdrSnapshot) => void>()

      const projectQueues = (): Record<string, HerdrTerminalQueueState> => {
        const out: Record<string, HerdrTerminalQueueState> = {}
        for (const [addr, entry] of storedQueues) {
          if (entry.items.length === 0) continue
          out[addr] = {
            paused: entry.paused,
            ...(entry.pausedReason ? { pausedReason: entry.pausedReason } : {}),
            ...(entry.lastError ? { lastError: entry.lastError } : {}),
            items: entry.items.map(
              (item): HerdrQueuedItemSummary => ({
                id: item.id,
                text: item.text,
                createdAt: item.createdAt,
                attachments: item.attachments.map(
                  ({ name, isImage, size }) => ({
                    name,
                    isImage,
                    size,
                  }),
                ),
              }),
            ),
          }
        }
        return out
      }

      const emitSnapshot = () => {
        const q = projectQueues()
        currentHerdr = {
          ...currentHerdr,
          ...(Object.keys(q).length > 0
            ? { queues: q }
            : { queues: undefined }),
        }
        const clone = structuredClone(currentHerdr)
        for (const listener of snapshotListeners) listener(clone)
      }

      const transcript: HerdrTranscriptState<Message> = {
        terminal: 't-agy',
        binding: {
          kind: 'file',
          engine: 'agy',
          sessionId: 'sess-agy-1',
          source: 'pid',
        },
        messages: [
          {
            id: 'u1',
            sessionId: 'sess-agy-1',
            role: 'user',
            text: 'Refactor the scheduler loop',
            createdAt: '2026-12-21T11:59:00.000Z',
          },
          {
            id: 'a1',
            sessionId: 'sess-agy-1',
            role: 'assistant',
            text: 'Working on the scheduler refactor now.',
            createdAt: '2026-12-21T11:59:10.000Z',
          },
        ],
        hasEarlier: false,
        totalLines: 2,
      }

      window.__herdrQueueUiTest = {
        sendCalls,
        enqueueCalls,
        steerCalls,
        sendQueuedNowCalls,
        interruptCalls,
        sideChatAskCalls,
        setNextChosenFiles(files) {
          nextChosenFiles = files
        },
        setFailNextSendQueuedNow(message) {
          failNextSendQueuedNow = message
        },
        setDeferNextSendQueuedNow(defer) {
          deferNextSendQueuedNow = defer
        },
        resolvePendingSendQueuedNow() {
          const fn = pendingSendQueuedNowResolve
          pendingSendQueuedNowResolve = null
          fn?.()
        },
        setTerminalStatus(address, status) {
          currentHerdr = {
            ...currentHerdr,
            terminals: currentHerdr.terminals.map((t) =>
              t.address === address ? { ...t, status } : t,
            ),
          }
          emitSnapshot()
        },
        setQueuePaused(address, paused, pausedReason) {
          const entry = storedQueues.get(address)
          if (!entry) return
          entry.paused = paused
          entry.pausedReason = pausedReason
          emitSnapshot()
        },
      }

      const herdrBridge: HerdrBridge<Message> = {
        getSnapshot: async () => structuredClone(currentHerdr),
        onSnapshot(listener) {
          snapshotListeners.add(listener)
          return () => snapshotListeners.delete(listener)
        },
        reconnect: async () => {},
        run: async () => currentHerdr.terminals[0]!,
        get: async (addr) =>
          currentHerdr.terminals.find((t) => t.address === addr) ??
          currentHerdr.terminals[0]!,
        kill: async () => currentHerdr.terminals[0]!,
        rm: async () => {},
        label: async () => currentHerdr.terminals[0]!,
        rename: async () => currentHerdr.terminals[0]!,
        markSeen: async () => {},
        markUnread: async () => {},
        setPinned: async () => currentHerdr.terminals[0]!,
        send: async (terminal, text) => {
          sendCalls.push({ terminal, text })
          return { turn: 2, started: true, status: 'working' }
        },
        keys: async () => ({ turn: 1, status: 'working' }),
        interrupt: async (terminal) => {
          interruptCalls.push(terminal)
          const entry = storedQueues.get(terminal)
          if (entry && entry.items.length > 0) {
            entry.paused = true
            entry.pausedReason = 'interrupted'
          }
          currentHerdr = {
            ...currentHerdr,
            terminals: currentHerdr.terminals.map((t) =>
              t.address === terminal
                ? { ...t, status: { state: 'idle', app: 'agy' } }
                : t,
            ),
          }
          emitSnapshot()
          return { outcome: 'interrupted', key: 'esc' }
        },
        put: async (_terminal, name) => ({ path: `/tmp/${name}`, bytes: 4 }),
        readAttachmentImage: async () => undefined,
        readScreen: async () => ({
          text: '',
          complete: true,
          how: 'screen',
          why: null,
        }),
        openInHerdr: async () => {},
        renameSpace: async () => {},
        machineConnect: async () => ({
          name: 'm',
          target: 'm',
          id: 'm',
          host: 'm',
          version: '0.1.23',
          state: 'connected',
          session: null,
          temporary: false,
          via: false,
          since_ms: null,
          why: null,
        }),
        machineAdd: async () => ({
          name: 'm',
          target: 'm',
          id: 'm',
          host: 'm',
          version: '0.1.23',
          state: 'connected',
          session: null,
          temporary: false,
          via: false,
          since_ms: null,
          why: null,
        }),
        machineRename: async () => ({
          name: 'm',
          target: 'm',
          id: 'm',
          host: 'm',
          version: '0.1.23',
          state: 'connected',
          session: null,
          temporary: false,
          via: false,
          since_ms: null,
          why: null,
        }),
        machineRm: async () => {},
        attach: async (opts) => ({
          terminal:
            currentHerdr.terminals.find((t) => t.address === opts.terminal) ??
            currentHerdr.terminals[0]!,
          automaticInput: true,
          resizeNotifications: false,
          write: () => {},
          resize: () => {},
          focus: () => {},
          ack: () => {},
          close: async () => {},
        }),
        getTranscript: async (terminal) =>
          structuredClone({
            ...transcript,
            terminal,
            binding:
              terminal === 't-claude'
                ? {
                    kind: 'file',
                    engine: 'claude',
                    sessionId: 'sess-claude-1',
                    source: 'pid',
                  }
                : transcript.binding,
          }),
        unwatchTranscript: async () => {},
        loadEarlierTranscript: async () => structuredClone(transcript),
        listTranscriptCandidates: async () => [],
        bindTranscript: async () => structuredClone(transcript),
        onTranscriptUpdate: () => () => {},
        onLivePreview: () => () => {},
        getApproval: async () => null,
        resolveApproval: async () => ({ ok: true, via: 'keys' }),
        setActiveTerminal: async () => {},
        onNavigateTerminal: () => () => {},
        getSettings: async () => ({
          suppressWhenHerdrFrontmost: true,
          bypassPermissionsByDefault: true,
          notifyOnTurnComplete: true,
          mutedTerminals: [],
          mutedSpaces: [],
        }),
        saveSettings: async () => ({
          suppressWhenHerdrFrontmost: true,
          bypassPermissionsByDefault: true,
          notifyOnTurnComplete: true,
          mutedTerminals: [],
          mutedSpaces: [],
        }),
        askSideChat: async (input) => {
          sideChatAskCalls.push({
            terminal: input.terminal,
            question: input.question,
          })
          return {
            ok: true,
            answer: `Side answer: ${input.question}`,
            via: 'summary',
            thread: null,
          }
        },
        cancelSideChat: async () => {},
        closeSideChat: async () => {},
        getModelControl: async () => null,
        applyModelChange: async () => ({
          ok: false,
          code: 'unsupported',
          message: 'unused',
        }),
        listCommands: async () => [
          {
            name: 'clear',
            description: 'Clear history',
            source: 'builtin',
          },
          {
            name: 'login',
            description: 'Sign in',
            source: 'builtin',
            opensTerminal: true,
          },
        ],
        enqueueMessage: async (input) => {
          enqueueCalls.push(structuredClone(input))
          let entry = storedQueues.get(input.terminal)
          if (!entry) {
            entry = { items: [], paused: false }
            storedQueues.set(input.terminal, entry)
          }
          const item: StoredItem = {
            id: `hq-${++nextQueueId}`,
            text: input.text,
            createdAt: Date.now(),
            attachments: structuredClone(input.attachments ?? []),
          }
          entry.items.push(item)
          emitSnapshot()
          return {
            id: item.id,
            text: item.text,
            createdAt: item.createdAt,
            attachments: item.attachments.map(({ name, isImage, size }) => ({
              name,
              isImage,
              size,
            })),
          }
        },
        steerMessage: async (input) => {
          steerCalls.push(structuredClone(input))
          return {
            dispatched: true,
            steered: true,
            engine: 'agy',
            uploadedPaths: [],
          }
        },
        sendQueuedNow: async (input) => {
          sendQueuedNowCalls.push(structuredClone(input))
          if (deferNextSendQueuedNow) {
            deferNextSendQueuedNow = false
            await new Promise<void>((resolve) => {
              pendingSendQueuedNowResolve = resolve
            })
          }
          if (failNextSendQueuedNow) {
            const msg = failNextSendQueuedNow
            failNextSendQueuedNow = null
            const entry = storedQueues.get(input.terminal)
            if (entry) {
              entry.paused = true
              entry.pausedReason = 'error'
              entry.lastError = msg
              emitSnapshot()
            }
            throw new Error(msg)
          }
          const entry = storedQueues.get(input.terminal)
          if (!entry || entry.items.length === 0) {
            return { dispatched: false, steered: false, uploadedPaths: [] }
          }
          const idx = input.id
            ? entry.items.findIndex((i) => i.id === input.id)
            : 0
          if (idx < 0) {
            return { dispatched: false, steered: false, uploadedPaths: [] }
          }
          const [popped] = entry.items.splice(idx, 1)
          const live = currentHerdr.terminals.find(
            (t) => t.address === input.terminal,
          )
          const isWorking = live?.status?.state === 'working'
          if (!isWorking) {
            entry.paused = false
            entry.pausedReason = undefined
            entry.lastError = undefined
          }
          if (entry.items.length === 0) storedQueues.delete(input.terminal)
          emitSnapshot()
          return {
            dispatched: true,
            steered: isWorking,
            item: popped
              ? {
                  id: popped.id,
                  text: popped.text,
                  createdAt: popped.createdAt,
                  attachments: popped.attachments.map(
                    ({ name, isImage, size }) => ({ name, isImage, size }),
                  ),
                }
              : undefined,
            uploadedPaths: [],
          }
        },
        takeQueuedMessage: async (input) => {
          const entry = storedQueues.get(input.terminal)
          if (!entry) return null
          const idx = entry.items.findIndex((i) => i.id === input.id)
          if (idx < 0) return null
          const [taken] = entry.items.splice(idx, 1)
          if (entry.items.length === 0) storedQueues.delete(input.terminal)
          emitSnapshot()
          return taken ? structuredClone(taken) : null
        },
        removeQueuedMessage: async (input) => {
          const entry = storedQueues.get(input.terminal)
          if (!entry) return false
          const idx = entry.items.findIndex((i) => i.id === input.id)
          if (idx < 0) return false
          entry.items.splice(idx, 1)
          if (entry.items.length === 0) storedQueues.delete(input.terminal)
          emitSnapshot()
          return true
        },
        clearQueue: async (terminal) => {
          storedQueues.delete(terminal)
          emitSnapshot()
        },
      }

      const bridge: Partial<DesktopBridge> = {
        settings: async () => ({ ...settings, homeDir: '/fixture/home' }),
        savePreferences: async (patch) => ({ ...settings, ...patch }),
        channels: async () => [{ name: 'local', description: 'Local' }],
        connection: async (channel) => ({
          channel,
          connected: channel === 'local',
        }),
        legacyProjects: async () => [project],
        sessions: async () => [hubSession],
        messages: async () => ({ messages: [] }),
        inspectSession: async (sessionId) => ({
          sessionId,
          cwd: '/fixture/vela',
          modelLabel: 'test-provider/original',
          thinkingLevel: 'off',
          availableThinkingLevels: ['off'],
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
        listDrivers: async () => [
          { id: 'vela', label: 'Vela', available: true },
        ],
        driverModels: async () => ({
          driver: 'vela',
          models: [{ id: 'test-provider/original', name: 'Original' }],
          thinkingLevels: ['off'],
        }),
        listApprovals: async () => [],
        listEnvironments: async () => [],
        listRoutines: async () => ({ timezone: 'UTC', routines: [] }),
        listMemory: async () => [],
        branchInfo: async () => ({
          native: false,
          busy: false,
          leafId: null,
          canClone: false,
          entries: [],
        }),
        forkPreview: async () => null,
        copyMessageCode: async () => {},
        onEvent: () => () => {},
        onStatus: () => () => {},
        onFocus: () => () => {},
        onStateChanged: () => () => {},
        onNavigateSession: () => () => {},
        onOpenSettings: () => () => {},
        chooseFiles: async () => nextChosenFiles ?? [],
        herdr: herdrBridge,
        workspaceInspector: {
          gitStatus: async () => ({
            isRepo: true,
            branch: 'main',
            ahead: 0,
            behind: 0,
            files: [],
            totalAdditions: 0,
            totalDeletions: 0,
          }),
        } as DesktopBridge['workspaceInspector'],
      }
      window.vela = { ...window.vela, ...bridge } as DesktopBridge
    },
    { settings: initialSettings, project, hubSession, initialHerdr },
  )
}

test('HerdrChatView Queue Dock & Composer: busy Enter queues cleanly, ⌘↩/Steer steers immediately, Stop pauses, Edit restores draft + attachment, and /btw + /clear bypass queue', async () => {
  await installQueueUiFixture()
  await page.setViewportSize({ width: 1200, height: 780 })
  await openRenderer()

  const sidebar = page.getByLabel('Sidebar')
  await sidebar.getByRole('button', { name: /Agy Refactor/ }).click()

  const composer = page.getByRole('textbox', {
    name: 'Message Agy Refactor',
    exact: true,
  })
  await composer.waitFor()

  // 1. Busy working state shows Queue placeholder and Stop only while draft is empty.
  const placeholder = await composer.getAttribute('placeholder')
  expect(placeholder).toContain('Queue a follow-up…')
  expect(placeholder).toContain('to steer')
  expect(await page.locator('[data-composer-stop="true"]').count()).toBe(1)
  expect(await page.locator('[data-composer-steer="true"]').count()).toBe(0)

  // 2. Typing while working surfaces Stop + Steer + Queue submit; Enter queues WITHOUT phantom optimistic bubble or PTY send.
  await composer.fill('Queued follow-up one')
  await page.locator('[data-composer-steer="true"]').waitFor()
  expect(
    await page.locator('[data-composer-submit-mode="queue"]').count(),
  ).toBe(1)

  await composer.press('Enter')
  const dock = page.locator('[data-herdr-queue-dock="true"]')
  await dock.waitFor()
  await dock.getByText('Queued · 1', { exact: true }).waitFor()
  await dock.getByText('Queued follow-up one', { exact: true }).waitFor()
  expect(await page.locator('[data-optimistic="true"]').count()).toBe(0)
  expect(
    await page.evaluate(() => window.__herdrQueueUiTest?.sendCalls.length ?? 0),
  ).toBe(0)
  expect(
    await page.evaluate(
      () => window.__herdrQueueUiTest?.enqueueCalls.length ?? 0,
    ),
  ).toBe(1)

  // 3. Attach an image and queue a 2nd item -> shows `1 image` badge in Queue Dock.
  await page.evaluate((b64) => {
    window.__herdrQueueUiTest?.setNextChosenFiles([
      {
        id: 'att-1',
        name: 'shot.png',
        mimeType: 'image/png',
        size: 68,
        isImage: true,
        dataBase64: b64,
      },
    ])
  }, TINY_PNG_BASE64)
  await page.getByRole('button', { name: 'Attach image or file' }).click()
  await page.getByText('shot.png', { exact: true }).waitFor()
  await composer.fill('Second queued item with image')
  await composer.press('Enter')
  await dock.getByText('Queued · 2', { exact: true }).waitFor()
  await dock.getByText('1 image', { exact: true }).waitFor()

  // 4. Side chat (/btw) and built-in slash command (/clear) bypass Queue while working!
  await composer.fill('/btw Quick side check')
  await composer.press('Enter')
  await page
    .getByRole('region', { name: 'Side question' })
    .getByText('Side answer: Quick side check')
    .waitFor()
  expect(
    await page.evaluate(
      () => window.__herdrQueueUiTest?.enqueueCalls.length ?? 0,
    ),
  ).toBe(2)

  await composer.fill('/clear')
  await composer.press('Enter')
  await page.waitForFunction(
    () => (window.__herdrQueueUiTest?.sendCalls.length ?? 0) === 1,
  )
  expect(
    await page.evaluate(() => window.__herdrQueueUiTest?.sendCalls[0]),
  ).toEqual({ terminal: 't-agy', text: '/clear' })

  // 5. Steer via Alt+Enter (works cross-platform) and via Steer button adds optimistic bubble + calls steerMessage!
  await composer.fill('Urgent steer via shortcut')
  await composer.press('Alt+Enter')
  await page
    .locator('[data-optimistic="true"]')
    .filter({ hasText: 'Urgent steer via shortcut' })
    .waitFor()
  expect(
    await page.evaluate(
      () => window.__herdrQueueUiTest?.steerCalls.length ?? 0,
    ),
  ).toBe(1)

  await composer.fill('Urgent steer via button')
  await page.locator('[data-composer-steer="true"]').click()
  await page
    .locator('[data-optimistic="true"]')
    .filter({ hasText: 'Urgent steer via button' })
    .waitFor()
  expect(
    await page.evaluate(
      () => window.__herdrQueueUiTest?.steerCalls.length ?? 0,
    ),
  ).toBe(2)

  // 5b. Clicking row Steer inside Queue Dock while working dispatches sendQueuedNow + optimistic bubble.
  await composer.fill('Row steer candidate')
  await composer.press('Enter')
  await dock.getByText('Queued · 3', { exact: true }).waitFor()
  await dock
    .locator('[data-herdr-queue-item="hq-3"] [data-queue-action="steer"]')
    .click()
  await page
    .locator('[data-optimistic="true"]')
    .filter({ hasText: 'Row steer candidate' })
    .waitFor()
  await dock.getByText('Queued · 2', { exact: true }).waitFor()
  expect(
    await page.evaluate(() =>
      window.__herdrQueueUiTest?.sendQueuedNowCalls.at(-1),
    ),
  ).toEqual({ terminal: 't-agy', id: 'hq-3' })

  // 5c. Narrow 800x600 viewport check: Queue Dock never overflows main pane horizontally.
  await page.setViewportSize({ width: 800, height: 600 })
  const dockOverflow = await page.evaluate(() => {
    const main = document.querySelector('main')
    const el = document.querySelector('[data-herdr-queue-dock="true"]')
    if (!main || !el) return 999
    return Math.max(
      0,
      Math.ceil(
        el.getBoundingClientRect().right - main.getBoundingClientRect().right,
      ),
    )
  })
  expect(dockOverflow).toBe(0)
  await page.setViewportSize({ width: 1200, height: 780 })

  // 6. Clicking Stop pauses Queue Dock ("Paused after stop · 2 queued") with Send now + Clear!
  await page.locator('[data-composer-stop="true"]').click()
  await dock
    .getByText('Paused after stop · 2 queued', { exact: true })
    .waitFor()
  expect(await dock.getAttribute('data-queue-paused')).toBe('true')
  await dock.locator('[data-queue-action="header-send-now"]').waitFor()
  await dock.locator('[data-queue-action="clear"]').waitFor()

  // 7. Clicking Edit on item 2 removes it from Queue Dock and restores text + image thumbnail into Composer!
  await dock
    .locator('[data-herdr-queue-item="hq-2"] [data-queue-action="edit"]')
    .click()
  await dock
    .getByText('Paused after stop · 1 queued', { exact: true })
    .waitFor()
  expect(await composer.inputValue()).toBe('Second queued item with image')
  await page.locator('img[alt="shot.png"]').waitFor()
  expect(await composer.evaluate((el) => document.activeElement === el)).toBe(
    true,
  )

  // Clear restored composer draft before testing Send now failure rollback & Clear.
  await composer.fill('')
  await page.getByRole('button', { name: 'Remove shot.png' }).click()

  // 8. Failed Send now rolls back optimistic bubble and shows alert notice.
  await page.evaluate(() =>
    window.__herdrQueueUiTest?.setFailNextSendQueuedNow('Terminal busy'),
  )
  await dock.locator('[data-queue-action="header-send-now"]').click()
  await page.getByRole('alert').filter({ hasText: 'Terminal busy' }).waitFor()
  expect(
    await page
      .locator('[data-optimistic="true"]')
      .filter({ hasText: 'Queued follow-up one' })
      .count(),
  ).toBe(0)
  await dock
    .getByText('Paused (send failed) · 1 queued', { exact: true })
    .waitFor()

  // 9. Remove / Clear unmounts Queue Dock cleanly.
  await dock.locator('[data-queue-action="clear"]').click()
  await dock.waitFor({ state: 'hidden' })

  // 10. Blocker #6 UI: `/ui <request>` while working displays clean `/ui ...` in Queue Dock,
  //     passes expanded wireText to enqueueMessage, and restores clean `/ui ...` on Edit!
  await page.evaluate(() => {
    window.__herdrQueueUiTest?.setTerminalStatus('t-agy', {
      state: 'working',
      app: 'agy',
    })
  })
  await composer.fill('/ui latency estimator')
  await composer.press('Enter')
  await dock.waitFor()
  await dock.getByText('/ui latency estimator', { exact: true }).waitFor()
  const uiEnqueue = await page.evaluate(() =>
    window.__herdrQueueUiTest?.enqueueCalls.at(-1),
  )
  expect(uiEnqueue?.text).toBe('/ui latency estimator')
  expect(uiEnqueue?.wireText).toContain('vela-ui')
  await dock.locator('[data-queue-action="edit"]').first().click()
  await dock.waitFor({ state: 'hidden' })
  expect(await composer.inputValue()).toBe('/ui latency estimator')
  await composer.fill('')

  // 11. Hardening #8 UI: stale `pausedReason: 'blocked'` once terminal leaves blocked renders calm `Paused · 1 queued`!
  await composer.fill('After approval follow-up')
  await composer.press('Enter')
  await dock.waitFor()
  await page.evaluate(() => {
    window.__herdrQueueUiTest?.setTerminalStatus('t-agy', {
      state: 'blocked',
      app: 'agy',
      kind: 'permission',
    })
    window.__herdrQueueUiTest?.setQueuePaused('t-agy', true, 'blocked')
  })
  await dock
    .getByText('Paused (needs approval) · 1 queued', { exact: true })
    .waitFor()
  await page.evaluate(() => {
    window.__herdrQueueUiTest?.setTerminalStatus('t-agy', {
      state: 'idle',
      app: 'agy',
    })
  })
  await dock.getByText('Paused · 1 queued', { exact: true }).waitFor()
  expect(
    await dock.locator('[data-queue-action="header-send-now"]').isDisabled(),
  ).toBe(false)

  // 12. Blocker #4 UI: switching terminals while `sendQueuedNow` is in flight MUST NOT brick Queue Dock!
  await page.evaluate(() => {
    window.__herdrQueueUiTest?.setTerminalStatus('t-agy', {
      state: 'working',
      app: 'agy',
    })
  })
  await composer.fill('Second agy item')
  await composer.press('Enter')
  await dock.getByText('Paused · 2 queued', { exact: true }).waitFor()

  // Seed a queued item on t-claude as well so we can verify t-claude is not busy while t-agy sends.
  await sidebar.getByRole('button', { name: /Claude API/ }).click()
  const claudeComposer = page.getByRole('textbox', {
    name: 'Message Claude API',
    exact: true,
  })
  await claudeComposer.fill('Claude queued item')
  await claudeComposer.press('Enter')
  await dock.getByText('Queued · 1', { exact: true }).waitFor()

  // Switch back to t-agy, start deferred Send now, switch to t-claude mid-flight, resolve, and switch back.
  await sidebar.getByRole('button', { name: /Agy Refactor/ }).click()
  await page.evaluate(() => {
    window.__herdrQueueUiTest?.setDeferNextSendQueuedNow(true)
  })
  await dock.locator('[data-queue-action="steer"]').first().click()
  expect(
    await dock.locator('[data-queue-action="steer"]').first().isDisabled(),
  ).toBe(true)

  await sidebar.getByRole('button', { name: /Claude API/ }).click()
  expect(
    await dock.locator('[data-queue-action="steer"]').first().isDisabled(),
  ).toBe(false)

  await page.evaluate(() => {
    window.__herdrQueueUiTest?.resolvePendingSendQueuedNow()
  })
  await sidebar.getByRole('button', { name: /Agy Refactor/ }).click()
  await dock.getByText('Paused · 1 queued', { exact: true }).waitFor()
  expect(
    await dock.locator('[data-queue-action="steer"]').first().isDisabled(),
  ).toBe(false)
}, 30_000)
