import { expect } from 'bun:test'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { Page } from 'playwright'
import type {
  ContextMenuItem,
  DesktopBridge,
  Project,
  Session,
  SettingsState,
} from '../src/shared/bridge.ts'
import type {
  HerdrAttachOptions,
  HerdrRunInput,
  HerdrSettings,
  HerdrSideChatAskInput,
  HerdrSideChatAskResult,
  HerdrSnapshot,
  HerdrTerminal,
  HerdrTranscriptState,
} from '../src/shared/herdr.ts'
import type {
  HerdrSideChatCancelInput,
  HerdrSideChatCloseInput,
} from '../src/shared/herdr-interactions.ts'

declare global {
  interface Window {
    __herdrUiTest?: {
      runCalls: HerdrRunInput[]
      activeTerminals: Array<string | null>
      openInHerdrCalls: string[]
      attachCalls: HerdrAttachOptions[]
      resizeCalls: Array<{ terminal: string; cols: number; rows: number }>
      focusCalls: Array<{ terminal: string; focused: boolean }>
      writeCalls: Array<{ terminal: string; data: string }>
      sendCalls: Array<{ terminal: string; text: string }>
      renameCalls: Array<{ terminal: string; title: string }>
      lastContextMenuItems: ContextMenuItem[]
      copiedTexts: string[]
      loadEarlierCalls: string[]
      readAttachmentImageCalls: Array<{
        terminal: string
        path: string
        thumbnail?: boolean
      }>
      sideChatAskCalls: HerdrSideChatAskInput[]
      sideChatCancelCalls: HerdrSideChatCancelInput[]
      sideChatCloseCalls: HerdrSideChatCloseInput[]
      saveSettingsCalls: Array<Partial<HerdrSettings>>
      setAttachmentImage(path: string, dataUrl: string | undefined): void
      setNextChosenFiles(
        files: Array<{
          id?: string
          name: string
          mimeType?: string
          size: number
          isImage: boolean
          dataBase64?: string
        }> | null,
      ): void
      getHerdrSettings(): HerdrSettings
      setHerdrSettings(next: HerdrSettings): void
      setDeferSaveSettings(defer: boolean): void
      resolveNextSaveSettings(): void
      rejectNextSaveSettings(message: string): void
      resolveSaveSettingsAt(index: number): void
      setDeferNextGetSettings(defer: boolean): void
      resolvePendingGetSettings(): void
      setNextContextMenuAction(action: string | null): void
      setDeferNextPut(defer: boolean): void
      setDeferNextLoadEarlier(defer: boolean): void
      resolvePendingLoadEarlier(state: HerdrTranscriptState<unknown>): void
      rejectPendingLoadEarlier(message: string): void
      setDeferNextRun(defer: boolean): void
      resolvePendingRun(overrides?: Partial<HerdrTerminal>): void
      rejectPendingRun(message: string): void
      emitTerminalPatch(address: string, patch: Partial<HerdrTerminal>): void
      addTerminal(terminal: HerdrTerminal): void
      removeTerminal(address: string): void
      advanceClockMs(deltaMs: number): void
      resetClockMs(): void
      activeIntervalCount(): number
      setFailNextRename(message: string | null): void
      emitSnapshotTick(patch?: { address: string; title?: string }): void
      resolvePendingPut(result?: { path: string; bytes: number }): void
      rejectPendingPut(message: string): void
      resolvePendingSideChat(
        requestId: string,
        result: HerdrSideChatAskResult,
      ): void
      setDeferNextSideChat(defer: boolean): void
      emitNavigate(address: string): void
      emitTranscript(state: HerdrTranscriptState<unknown>): void
    }
  }
}

async function settleFrames(page: Page) {
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  )
}

async function captureThemePair(
  page: Page,
  shotDir: string | undefined,
  baseName: string,
) {
  if (!shotDir) return
  await mkdir(shotDir, { recursive: true })
  for (const theme of ['light', 'dark'] as const) {
    await page.evaluate((next) => {
      document.documentElement.dataset.theme = next
    }, theme)
    await settleFrames(page)
    await page.screenshot({ path: join(shotDir, `${baseName}-${theme}.png`) })
  }
  await page.evaluate(() => {
    delete document.documentElement.dataset.theme
  })
}

export async function verifyHerdrUi(
  page: Page,
  initialSettings: SettingsState,
  openRenderer: () => Promise<void>,
  shotDirOverride?: string,
) {
  const shotDir = shotDirOverride ?? process.env.VELA_HERDR_SHOT_DIR
  const mod = process.platform === 'darwin' ? 'Meta' : 'Control'
  const now = Date.UTC(2026, 11, 17, 15, 0, 0)

  const project: Project = {
    id: 'proj-vela',
    channel: 'local',
    name: 'Vela',
    cwd: '/fixture/vela',
    hubSessionId: 'hub-vela',
  }

  const waitingSession: Session = {
    channel: 'local',
    sessionId: 'thread-vela-1',
    source: 'Desktop',
    chatId: project.id,
    chatKind: 'direct',
    projectId: project.id,
    task: 'Confirm release checklist',
    state: 'waiting',
    waitingReason: 'Approve shipping the nightly build?',
    pendingApproval: {
      id: 'ap-1',
      sessionId: 'thread-vela-1',
      kind: 'question',
      question: 'Approve shipping the nightly build?',
      createdAt: '2026-12-17T14:55:00.000Z',
    },
    requester: { id: 'local-user', name: 'You' },
    updatedAt: '2026-12-17T14:55:00.000Z',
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
    updatedAt: '2026-12-17T14:40:00.000Z',
  }

  const baseTerminal = (
    address: string,
    overrides: Partial<HerdrTerminal>,
  ): HerdrTerminal => {
    const slash = address.indexOf('/')
    return {
      address,
      machine: slash > 0 ? address.slice(0, slash) : null,
      engine: 'claude',
      name: null,
      title: '',
      labels: {},
      argv: ['claude'],
      cwd: '/fixture/vela',
      state: 'live',
      created_ms: now - 300_000,
      finished_ms: null,
      pid: 2000,
      parent: null,
      cols: 120,
      rows: 40,
      keep: true,
      reason: null,
      exit_code: null,
      signal: null,
      turn: 2,
      reported: true,
      status: null,
      status_ms: now - 60_000,
      records: {},
      foreground: null,
      first_message: null,
      template: null,
      identity: `id-${address}`,
      ...overrides,
    }
  }

  const initialHerdr: HerdrSnapshot = {
    connection: 'connected',
    socketPath: '/tmp/herdr-fixture.sock',
    version: '0.1.23',
    coreName: 'default',
    features: ['automatic_input'],
    herdrAppAvailable: true,
    sessionTitles: {},
    machines: [
      {
        name: 'buildbox',
        target: 'dev@buildbox',
        id: 'm-buildbox',
        host: 'buildbox.internal',
        version: '0.1.23',
        state: 'connected',
        session: 'default',
        temporary: false,
        via: false,
        since_ms: now - 900_000,
        why: null,
      },
    ],
    templates: [
      {
        name: 'reviewer',
        description: 'Read-only reviewer',
        command: 'claude',
        error: null,
      },
    ],
    docs: {
      '': {
        machine: null,
        version: 1,
        spaces: [
          {
            id: 'sp-vela',
            name: 'vela-app',
            folder: '/fixture/vela',
            tabs: [{ id: 'tab-1', name: 'main', terminals: ['t1', 't2'] }],
          },
        ],
      },
      buildbox: {
        machine: 'buildbox',
        version: 1,
        spaces: [
          {
            id: 'sp-api',
            name: 'api-server',
            folder: '/srv/api',
            tabs: [
              {
                id: 'tab-r1',
                name: 'oauth',
                terminals: ['buildbox/t10', 'buildbox/t11'],
              },
            ],
          },
        ],
      },
    },
    terminals: [
      baseTerminal('t1', {
        title: 'Refactor sidebar navigation',
        engine: 'agy',
        argv: ['agy'],
        labels: { 'herdr.space': 'sp-vela', 'herdr.pinned': '1' },
        status: {
          state: 'working',
          app: 'agy',
          msg: 'Updating sidebar layout',
        },
        status_ms: now - 15_000,
      }),
      baseTerminal('t2', {
        title: 'Audit diff parser',
        engine: 'codex',
        argv: ['codex', '--no-daemon'],
        labels: { 'herdr.space': 'sp-vela', 'herdr.seen': '3' },
        turn: 4,
        status: { state: 'done', app: 'codex' },
        status_ms: now - 45_000,
      }),
      baseTerminal('buildbox/t10', {
        title: 'Fix OAuth refresh race',
        engine: 'claude',
        cwd: '/srv/api',
        labels: { 'herdr.space': 'sp-api', 'git.branch': 'fix/oauth-race' },
        status: {
          state: 'blocked',
          app: 'claude',
          kind: 'permission',
          msg: 'Allow running cargo test?',
        },
        status_ms: now - 10_000,
      }),
      baseTerminal('buildbox/t11', {
        title: 'Verify token tests',
        engine: 'pi',
        parent: 'buildbox/t10',
        cwd: '/srv/api',
        labels: { 'herdr.space': 'sp-api' },
        status: { state: 'working', app: 'pi', msg: 'Running test matrix' },
        status_ms: now - 20_000,
      }),
      baseTerminal('t20', {
        title: 'Nightly lint sweep',
        engine: 'claude',
        labels: {},
        status: { state: 'working', app: 'claude' },
        status_ms: now - 30_000,
      }),
      baseTerminal('t30', {
        title: 'zsh',
        engine: 'shell',
        argv: ['/bin/zsh', '-l'],
        labels: { 'herdr.space': 'sp-vela' },
        status: null,
        status_ms: now - 120_000,
      }),
      baseTerminal('t31', {
        title: '',
        engine: 'nr',
        argv: ['/bin/zsh', '-l'],
        foreground: {
          pid: 4200,
          name: 'node',
          argv: ['node', '/Users/dev/.nvm/versions/node/v22/bin/nr', 'dev'],
          cwd: '/fixture/vela',
        },
        labels: {},
        cwd: '/fixture/vela',
        status: null,
        status_ms: now - 90_000,
      }),
    ],
  }

  const script = await page.addInitScript(
    ({ settings, projects, sessions, herdrSnapshot }) => {
      let currentHerdr: HerdrSnapshot = structuredClone(herdrSnapshot)
      const snapshotListeners = new Set<(snap: HerdrSnapshot) => void>()
      const navigateListeners = new Set<(address: string) => void>()
      const transcriptListeners = new Set<
        (state: HerdrTranscriptState<unknown>) => void
      >()
      const runCalls: HerdrRunInput[] = []
      const activeTerminals: Array<string | null> = []
      const openInHerdrCalls: string[] = []
      const attachCalls: HerdrAttachOptions[] = []
      const resizeCalls: Array<{
        terminal: string
        cols: number
        rows: number
      }> = []
      const focusCalls: Array<{ terminal: string; focused: boolean }> = []
      const writeCalls: Array<{ terminal: string; data: string }> = []
      const sendCalls: Array<{ terminal: string; text: string }> = []
      const renameCalls: Array<{ terminal: string; title: string }> = []
      let lastContextMenuItems: ContextMenuItem[] = []
      let nextContextMenuAction: string | null = null
      let deferNextPut = false
      let deferNextLoadEarlier = false
      let deferNextRun = false
      const loadEarlierCalls: string[] = []
      let pendingLoadEarlier:
        | {
            resolve: (state: HerdrTranscriptState<unknown>) => void
            reject: (err: Error) => void
          }
        | undefined
      let pendingRun:
        | {
            input: HerdrRunInput
            resolve: (term: HerdrTerminal) => void
            reject: (err: Error) => void
          }
        | undefined
      let clockOffsetMs = 0
      const realDateNow = Date.now.bind(Date)
      Date.now = () => realDateNow() + clockOffsetMs
      const trackedIntervals = new Set<number>()
      const realSetInterval = window.setInterval.bind(window)
      const realClearInterval = window.clearInterval.bind(window)
      window.setInterval = ((
        handler: TimerHandler,
        timeout?: number,
        ...args: unknown[]
      ) => {
        const id = realSetInterval(handler, timeout, ...args)
        trackedIntervals.add(id)
        return id
      }) as typeof window.setInterval
      window.clearInterval = ((id?: number) => {
        if (typeof id === 'number') trackedIntervals.delete(id)
        return realClearInterval(id)
      }) as typeof window.clearInterval
      let failNextRename: string | null = null
      let pendingPut:
        | {
            resolve: (res: { path: string; bytes: number }) => void
            reject: (err: Error) => void
          }
        | undefined
      const copiedTexts: string[] = []
      const sideChatAskCalls: HerdrSideChatAskInput[] = []
      const sideChatCancelCalls: HerdrSideChatCancelInput[] = []
      const sideChatCloseCalls: HerdrSideChatCloseInput[] = []
      const pendingSideChats = new Map<
        string,
        (result: HerdrSideChatAskResult) => void
      >()
      let deferNextSideChat = false
      let sideThreadSeq = 0
      let herdrSettings: HerdrSettings = {
        suppressWhenHerdrFrontmost: true,
        bypassPermissionsByDefault: true,
        notifyOnTurnComplete: true,
        mutedTerminals: [],
        mutedSpaces: [],
      }
      const saveSettingsCalls: Array<Partial<HerdrSettings>> = []
      let deferSaveSettings = false
      const pendingSaveSettings: Array<{
        resolve: () => void
        reject: (message: string) => void
      }> = []
      let deferNextGetSettings = false
      let pendingGetSettings: (() => void) | undefined
      let nextCreatedId = 50
      const readAttachmentImageCalls: Array<{
        terminal: string
        path: string
        thumbnail?: boolean
      }> = []
      const attachmentImages = new Map<string, string>()
      let nextChosenFiles: Array<{
        id?: string
        name: string
        mimeType?: string
        size: number
        isImage: boolean
        dataBase64?: string
      }> | null = null

      const emitSnapshot = () => {
        const copy = structuredClone(currentHerdr)
        for (const listener of snapshotListeners) listener(copy)
      }

      const createRunTerminal = (
        input: HerdrRunInput,
        overrides?: Partial<HerdrTerminal>,
      ): HerdrTerminal => {
        const id = `t${nextCreatedId++}`
        const address = input.on ? `${input.on}/${id}` : id
        const engine = input.argv?.[0] ?? 'claude'
        const isAiEngine = ['claude', 'agy', 'codex', 'pi', 'vela'].includes(
          engine,
        )
        const trustPromptFail =
          input.name === 'pr-audit' &&
          Boolean(input.argv && input.argv.length > 1)
        const created: HerdrTerminal = {
          address,
          machine: input.on ?? null,
          engine,
          name: input.name ?? null,
          title: input.name ?? engine,
          labels: {
            'herdr.space': input.spaceId ?? 'sp-vela',
            'herdr.seen': '0',
            ...(isAiEngine ? { 'vela.gui': '1' } : {}),
          },
          argv: input.argv ?? ['claude'],
          cwd: input.cwd ?? '/fixture/vela',
          state: 'live',
          created_ms: Date.now(),
          finished_ms: null,
          pid: 9001,
          parent: null,
          cols: 120,
          rows: 40,
          keep: input.keep ?? true,
          reason: null,
          exit_code: null,
          signal: null,
          turn: 0,
          reported: false,
          status: { state: 'idle', app: engine },
          status_ms: Date.now(),
          records: {},
          foreground: null,
          first_message: trustPromptFail
            ? { sent: false, reason: 'trust_prompt' }
            : input.argv && input.argv.length > 1
              ? { sent: true }
              : null,
          template: null,
          identity: `id-${address}`,
          ...overrides,
        }
        currentHerdr = {
          ...currentHerdr,
          terminals: [...currentHerdr.terminals, created],
        }
        emitSnapshot()
        return created
      }

      window.__herdrUiTest = {
        runCalls,
        activeTerminals,
        openInHerdrCalls,
        attachCalls,
        resizeCalls,
        focusCalls,
        writeCalls,
        sendCalls,
        renameCalls,
        get lastContextMenuItems() {
          return lastContextMenuItems
        },
        copiedTexts,
        loadEarlierCalls,
        readAttachmentImageCalls,
        sideChatAskCalls,
        sideChatCancelCalls,
        sideChatCloseCalls,
        saveSettingsCalls,
        setAttachmentImage(path: string, dataUrl: string | undefined) {
          if (dataUrl === undefined) attachmentImages.delete(path)
          else attachmentImages.set(path, dataUrl)
        },
        setNextChosenFiles(files) {
          nextChosenFiles = files
        },
        getHerdrSettings: () => ({ ...herdrSettings }),
        setHerdrSettings(next: HerdrSettings) {
          herdrSettings = { ...next }
        },
        setDeferSaveSettings(defer: boolean) {
          deferSaveSettings = defer
        },
        resolveNextSaveSettings() {
          const next = pendingSaveSettings.shift()
          next?.resolve()
        },
        rejectNextSaveSettings(message: string) {
          const next = pendingSaveSettings.shift()
          next?.reject(message)
        },
        resolveSaveSettingsAt(index: number) {
          const [item] = pendingSaveSettings.splice(index, 1)
          item?.resolve()
        },
        setDeferNextGetSettings(defer: boolean) {
          deferNextGetSettings = defer
        },
        resolvePendingGetSettings() {
          const next = pendingGetSettings
          pendingGetSettings = undefined
          next?.()
        },
        setNextContextMenuAction(action: string | null) {
          nextContextMenuAction = action
        },
        setDeferNextPut(defer: boolean) {
          deferNextPut = defer
        },
        setDeferNextLoadEarlier(defer: boolean) {
          deferNextLoadEarlier = defer
        },
        resolvePendingLoadEarlier(state: HerdrTranscriptState<unknown>) {
          const cur = pendingLoadEarlier
          pendingLoadEarlier = undefined
          cur?.resolve(state)
        },
        rejectPendingLoadEarlier(message: string) {
          const cur = pendingLoadEarlier
          pendingLoadEarlier = undefined
          cur?.reject(new Error(message))
        },
        setDeferNextRun(defer: boolean) {
          deferNextRun = defer
        },
        resolvePendingRun(overrides?: Partial<HerdrTerminal>) {
          const cur = pendingRun
          pendingRun = undefined
          if (!cur) return
          cur.resolve(createRunTerminal(cur.input, overrides))
        },
        rejectPendingRun(message: string) {
          const cur = pendingRun
          pendingRun = undefined
          cur?.reject(new Error(message))
        },
        emitTerminalPatch(address: string, patch: Partial<HerdrTerminal>) {
          currentHerdr = {
            ...currentHerdr,
            terminals: currentHerdr.terminals.map((t) =>
              t.address === address ? { ...t, ...patch } : t,
            ),
          }
          emitSnapshot()
        },
        addTerminal(terminal: HerdrTerminal) {
          currentHerdr = {
            ...currentHerdr,
            terminals: [...currentHerdr.terminals, terminal],
          }
          emitSnapshot()
        },
        removeTerminal(address: string) {
          currentHerdr = {
            ...currentHerdr,
            terminals: currentHerdr.terminals.filter(
              (t) => t.address !== address,
            ),
          }
          emitSnapshot()
        },
        advanceClockMs(deltaMs: number) {
          clockOffsetMs += deltaMs
        },
        resetClockMs() {
          clockOffsetMs = 0
        },
        activeIntervalCount() {
          return trackedIntervals.size
        },
        setFailNextRename(message: string | null) {
          failNextRename = message
        },
        emitSnapshotTick(patch?: { address: string; title?: string }) {
          currentHerdr = {
            ...currentHerdr,
            terminals: currentHerdr.terminals.map((t) => ({
              ...t,
              status_ms: (t.status_ms ?? now) + 1000,
              ...(patch &&
              t.address === patch.address &&
              patch.title !== undefined
                ? { title: patch.title }
                : {}),
            })),
          }
          emitSnapshot()
        },
        resolvePendingPut(result = { path: '/tmp/note.txt', bytes: 16 }) {
          const cur = pendingPut
          pendingPut = undefined
          cur?.resolve(result)
        },
        rejectPendingPut(message: string) {
          const cur = pendingPut
          pendingPut = undefined
          cur?.reject(new Error(message))
        },
        resolvePendingSideChat(
          requestId: string,
          result: HerdrSideChatAskResult,
        ) {
          const resolve = pendingSideChats.get(requestId)
          if (!resolve) return
          pendingSideChats.delete(requestId)
          resolve(result)
        },
        setDeferNextSideChat(defer: boolean) {
          deferNextSideChat = defer
        },
        emitNavigate(address: string) {
          for (const listener of navigateListeners) listener(address)
        },
        emitTranscript(state: HerdrTranscriptState<unknown>) {
          for (const listener of transcriptListeners) listener(state)
        },
      }

      const bridge: Partial<DesktopBridge> = {
        channels: async () => [{ name: 'local', description: 'Local' }],
        connection: async (channel) => ({
          channel,
          connected: channel === 'local',
        }),
        legacyProjects: async () => projects,
        sessions: async () => sessions,
        messages: async () => ({ messages: [] }),
        searchMessages: async () => [],
        listApprovals: async () => [],
        settings: async () => ({ ...settings, homeDir: '/fixture/home' }),
        savePreferences: async (patch) => ({ ...settings, ...patch }),
        listRoutines: async () => ({ timezone: 'UTC', routines: [] }),
        listMemory: async () => [],
        listDrivers: async () => [
          { id: 'vela', label: 'Vela', available: true },
        ],
        driverModels: async () => ({
          driver: 'vela',
          models: [{ id: 'test-provider/original', name: 'Original' }],
          thinkingLevels: ['off', 'medium', 'high'],
        }),
        listEnvironments: async () => [],
        chooseFolder: async () => '/fixture/picked',
        chooseFiles: async () => {
          const override = nextChosenFiles
          nextChosenFiles = null
          return (
            override ?? [
              {
                name: 'note.txt',
                mimeType: 'text/plain',
                size: 16,
                isImage: false,
                dataBase64: 'aGVsbG8=',
              },
            ]
          )
        },
        showContextMenu: async (items) => {
          lastContextMenuItems = items
          const action = nextContextMenuAction
          nextContextMenuAction = null
          return action
        },
        copyMessageCode: async (text: string) => {
          copiedTexts.push(text)
        },
        onEvent: () => () => {},
        onNavigateSession: () => () => {},
        onOpenSettings: () => () => {},
        herdr: {
          getSnapshot: async () => structuredClone(currentHerdr),
          onSnapshot(listener) {
            snapshotListeners.add(listener)
            return () => snapshotListeners.delete(listener)
          },
          reconnect: async () => {},
          run: async (input) => {
            runCalls.push(input)
            if (deferNextRun) {
              deferNextRun = false
              return new Promise<HerdrTerminal>((resolve, reject) => {
                pendingRun = { input, resolve, reject }
              })
            }
            return createRunTerminal(input)
          },
          get: async (addr) => {
            const found = currentHerdr.terminals.find((t) => t.address === addr)
            if (!found) throw new Error(`Not found: ${addr}`)
            return found
          },
          kill: async (addr) => {
            const found = currentHerdr.terminals.find((t) => t.address === addr)
            currentHerdr = {
              ...currentHerdr,
              terminals: currentHerdr.terminals.filter(
                (t) => t.address !== addr,
              ),
            }
            emitSnapshot()
            return found!
          },
          rm: async () => {},
          label: async (addr) =>
            currentHerdr.terminals.find((t) => t.address === addr)!,
          rename: async (addr, title) => {
            if (failNextRename) {
              const msg = failNextRename
              failNextRename = null
              throw new Error(msg)
            }
            const trimmed = title.trim()
            renameCalls.push({ terminal: addr, title: trimmed })
            let updated: HerdrTerminal | undefined
            currentHerdr = {
              ...currentHerdr,
              terminals: currentHerdr.terminals.map((t) => {
                if (t.address !== addr) return t
                updated = {
                  ...t,
                  labels: { ...t.labels, 'vela.title': trimmed },
                }
                return updated
              }),
            }
            emitSnapshot()
            return updated!
          },
          markSeen: async () => {},
          markUnread: async () => {},
          setPinned: async (addr) =>
            currentHerdr.terminals.find((t) => t.address === addr)!,
          send: async (terminal, text) => {
            sendCalls.push({ terminal, text })
            return { turn: 1, started: true, status: 'working' }
          },
          keys: async () => ({ turn: 1, status: 'working' }),
          interrupt: async () => ({ outcome: 'sent', key: 'ctrl+c' }),
          put: async (_t, name) => {
            if (deferNextPut) {
              deferNextPut = false
              return new Promise<{ path: string; bytes: number }>(
                (resolve, reject) => {
                  pendingPut = { resolve, reject }
                },
              )
            }
            return { path: `/tmp/${name}`, bytes: 10 }
          },
          readAttachmentImage: async (terminal, path, opts) => {
            readAttachmentImageCalls.push({
              terminal,
              path,
              ...(opts?.thumbnail !== undefined
                ? { thumbnail: opts.thumbnail }
                : {}),
            })
            return attachmentImages.get(path)
          },
          readScreen: async () => ({
            text: 'Allow running cargo test?',
            complete: true,
            how: 'screen',
            why: null,
          }),
          openInHerdr: async (addr) => {
            openInHerdrCalls.push(addr)
          },
          renameSpace: async () => {},
          machineConnect: async () => currentHerdr.machines[0]!,
          machineAdd: async () => currentHerdr.machines[0]!,
          machineRename: async () => currentHerdr.machines[0]!,
          machineRm: async () => {},
          attach: async (opts) => {
            attachCalls.push(opts)
            const found = currentHerdr.terminals.find(
              (t) => t.address === opts.terminal,
            )!
            return {
              terminal: found,
              automaticInput: true,
              resizeNotifications: true,
              write: (data) => {
                writeCalls.push({
                  terminal: opts.terminal,
                  data:
                    typeof data === 'string'
                      ? data
                      : new TextDecoder().decode(data),
                })
              },
              resize: (cols, rows) => {
                resizeCalls.push({ terminal: opts.terminal, cols, rows })
              },
              focus: (focused) => {
                focusCalls.push({ terminal: opts.terminal, focused })
              },
              ack: () => {},
              close: async () => {},
            }
          },
          getTranscript: async (addr) => {
            if (addr === 'buildbox/t10') {
              return {
                terminal: addr,
                binding: {
                  kind: 'file',
                  engine: 'claude',
                  sessionId: 'sess-oauth',
                  source: 'pid',
                },
                messages: [
                  {
                    id: 'hm-1',
                    sessionId: 'sess-oauth',
                    role: 'user',
                    text: 'Investigate the OAuth token refresh race.',
                    createdAt: '2026-12-17T14:50:00.000Z',
                  },
                  {
                    id: 'hm-2',
                    sessionId: 'sess-oauth',
                    role: 'assistant',
                    text: 'Found concurrent refresh callers in `auth/refresh.ts`. Running `cargo test` to verify the mutex fix.',
                    createdAt: '2026-12-17T14:52:00.000Z',
                  },
                ],
                model: 'claude-sonnet-4-6',
                hasEarlier: false,
                totalLines: 2,
              }
            }
            const term = currentHerdr.terminals.find((t) => t.address === addr)
            if (term?.labels['vela.gui'] === '1') {
              return {
                terminal: addr,
                binding: {
                  kind: 'pending',
                  engine: term.engine ?? 'claude',
                  reason: 'awaiting_transcript',
                },
                messages: [],
                hasEarlier: false,
                totalLines: 0,
              }
            }
            return {
              terminal: addr,
              binding: {
                kind: 'unbound',
                engine: term?.engine ?? 'claude',
                reason: 'fresh',
              },
              messages: [],
              hasEarlier: false,
              totalLines: 0,
            }
          },
          unwatchTranscript: async () => {},
          loadEarlierTranscript: async (addr) => {
            loadEarlierCalls.push(addr)
            if (deferNextLoadEarlier) {
              deferNextLoadEarlier = false
              return new Promise<HerdrTranscriptState<unknown>>(
                (resolve, reject) => {
                  pendingLoadEarlier = { resolve, reject }
                },
              )
            }
            return {
              terminal: addr,
              binding: { kind: 'unbound', engine: 'claude', reason: 'fresh' },
              messages: [],
              hasEarlier: false,
              totalLines: 0,
            }
          },
          listTranscriptCandidates: async () => [],
          bindTranscript: async (addr) => ({
            terminal: addr,
            binding: { kind: 'unbound', engine: 'claude', reason: 'fresh' },
            messages: [],
            hasEarlier: false,
            totalLines: 0,
          }),
          onTranscriptUpdate(listener) {
            transcriptListeners.add(listener)
            return () => transcriptListeners.delete(listener)
          },
          onLivePreview: () => () => {},
          getApproval: async (addr) =>
            addr === 'buildbox/t10'
              ? {
                  address: addr,
                  foregroundPid: 2000,
                  turn: 2,
                  statusKind: 'permission',
                  observedAtMs: Date.now(),
                  parsed: {
                    kind: 'permission',
                    mode: 'numbered',
                    title: 'Permission requested',
                    screen: 'Allow running cargo test?\n1. Yes\n2. No',
                    options: [
                      { label: '1. Yes', keys: ['1', 'enter'], primary: true },
                      { label: '2. No', keys: ['2', 'enter'] },
                    ],
                  },
                }
              : null,
          resolveApproval: async () => ({ ok: true, via: 'automatic_input' }),
          setActiveTerminal: async (addr) => {
            activeTerminals.push(addr)
          },
          onNavigateTerminal(listener) {
            navigateListeners.add(listener)
            return () => navigateListeners.delete(listener)
          },
          getSettings: async () => {
            if (deferNextGetSettings) {
              deferNextGetSettings = false
              return new Promise<HerdrSettings>((resolve) => {
                pendingGetSettings = () => resolve({ ...herdrSettings })
              })
            }
            return { ...herdrSettings }
          },
          saveSettings: async (patch) => {
            saveSettingsCalls.push({ ...patch })
            if (deferSaveSettings) {
              const nextPatch = { ...patch }
              return new Promise<HerdrSettings>((resolve, reject) => {
                pendingSaveSettings.push({
                  resolve: () => {
                    herdrSettings = { ...herdrSettings, ...nextPatch }
                    resolve({ ...herdrSettings })
                  },
                  reject: (message) => reject(new Error(message)),
                })
              })
            }
            herdrSettings = { ...herdrSettings, ...patch }
            return { ...herdrSettings }
          },
          askSideChat: async (input) => {
            sideChatAskCalls.push(input)
            if (deferNextSideChat) {
              deferNextSideChat = false
              return new Promise<HerdrSideChatAskResult>((resolve) => {
                pendingSideChats.set(input.requestId, resolve)
              })
            }
            const thread = input.thread ?? `side-thread-${++sideThreadSeq}`
            if (input.question.includes('summary check')) {
              return {
                ok: true,
                answer: 'Answered from **summary** context.',
                via: 'summary',
                thread,
              }
            }
            if (input.thread) {
              return {
                ok: true,
                answer: `Follow-up answer for: ${input.question}`,
                via: 'fork',
                thread,
              }
            }
            return {
              ok: true,
              answer: 'The mutex in `auth/refresh.ts` guards token refreshes.',
              via: 'fork',
              thread,
            }
          },
          cancelSideChat: async (input) => {
            sideChatCancelCalls.push(input)
            const resolve = pendingSideChats.get(input.requestId)
            if (resolve) {
              pendingSideChats.delete(input.requestId)
              resolve({
                ok: false,
                code: 'side_question_cancelled',
                message: 'Side question cancelled.',
              })
            }
          },
          closeSideChat: async (input) => {
            sideChatCloseCalls.push(input)
          },
        },
        workspaceInspector: {
          gitStatus: async () => ({
            isRepo: true,
            branch: 'main',
            ahead: 1,
            behind: 0,
            files: [
              {
                path: 'auth/refresh.ts',
                status: 'M' as const,
                staged: false,
                additions: 8,
                deletions: 2,
                binary: false,
              },
            ],
            totalAdditions: 8,
            totalDeletions: 2,
          }),
          gitDiff: async (_target, options) => ({
            path: options.path,
            text: `--- a/${options.path}\n+++ b/${options.path}\n@@ -1 +1,2 @@\n export const ok = true\n+export const locked = true\n`,
            binary: false,
            truncated: false,
          }),
          stage: async () => ({
            isRepo: true,
            branch: 'main',
            ahead: 1,
            behind: 0,
            files: [],
            totalAdditions: 0,
            totalDeletions: 0,
          }),
          unstage: async () => ({
            isRepo: true,
            branch: 'main',
            ahead: 1,
            behind: 0,
            files: [],
            totalAdditions: 0,
            totalDeletions: 0,
          }),
          discard: async () => ({
            isRepo: true,
            branch: 'main',
            ahead: 1,
            behind: 0,
            files: [],
            totalAdditions: 0,
            totalDeletions: 0,
          }),
          commit: async () => ({
            sha: 'deadbeef1234',
            status: {
              isRepo: true,
              branch: 'main',
              ahead: 2,
              behind: 0,
              files: [],
              totalAdditions: 0,
              totalDeletions: 0,
            },
          }),
          push: async () => ({ summary: 'Pushed to origin/main' }),
          gitLog: async () => ({
            isRepo: true,
            branch: 'main',
            ahead: 1,
            behind: 0,
            commits: [
              {
                sha: 'deadbeef1234',
                shortSha: 'deadbee',
                subject: 'Fix OAuth refresh race',
                author: 'Dev',
                relativeTime: '2m ago',
                unpushed: true,
              },
            ],
          }),
          gitCommitDetail: async (_target, sha) => ({
            commit: {
              sha,
              shortSha: sha.slice(0, 7),
              subject: 'Fix OAuth refresh race',
              author: 'Dev',
              relativeTime: '2m ago',
              unpushed: true,
            },
            files: [
              {
                path: 'auth/refresh.ts',
                status: 'M' as const,
                additions: 8,
                deletions: 2,
                binary: false,
              },
            ],
          }),
          gitCommitDiff: async (_target, _sha, path) => ({
            path,
            text: `--- a/${path}\n+++ b/${path}\n@@ -1 +1,2 @@\n export const ok = true\n+export const locked = true\n`,
            binary: false,
            truncated: false,
          }),
          listDir: async (_target, dir) => ({
            rootName: 'api',
            dir: dir ?? '',
            entries: [
              {
                name: 'refresh.ts',
                path: 'auth/refresh.ts',
                kind: 'file' as const,
                size: 120,
              },
            ],
            truncated: false,
          }),
          searchFiles: async () => ({
            rootName: 'api',
            entries: [
              {
                name: 'refresh.ts',
                path: 'auth/refresh.ts',
                kind: 'file' as const,
                size: 120,
              },
            ],
            truncated: false,
          }),
          readFile: async (_target, path) => ({
            path,
            content: 'export const ok = true\n',
            size: 23,
            binary: false,
            truncated: false,
            lineCount: 1,
          }),
        },
      }
      window.vela = { ...window.vela, ...bridge } as DesktopBridge
      localStorage.removeItem('vela:herdr-sidebar-collapsed')
      localStorage.removeItem('vela:rail-width')
      localStorage.removeItem('vela:theme')
    },
    {
      settings: initialSettings,
      projects: [project],
      sessions: [hubSession, waitingSession],
      herdrSnapshot: initialHerdr,
    },
  )

  const pageErrors: string[] = []
  const onPageError = (err: Error) => {
    pageErrors.push(err.stack ?? err.message)
  }
  page.on('pageerror', onPageError)

  try {
    await page.setViewportSize({ width: 1280, height: 800 })
    await openRenderer()

    const sidebar = page.getByLabel('Sidebar')
    const agentsSection = sidebar.getByRole('region', { name: 'Agents' })
    await agentsSection.waitFor({ timeout: 10_000 })

    // 1. Unified Home Needs you badge (1 Vela + 1 Herdr = 2), non-shell agent count, and deduped Active & recent.
    await page
      .getByRole('heading', { name: 'Two things need you', exact: true })
      .waitFor()
    await page.getByText('1 project · 5 agents live', { exact: true }).waitFor()
    await page.getByText('Approve shipping the nightly build?').waitFor()
    await page.getByText('Allow running cargo test?').waitFor()
    await page
      .getByRole('heading', { name: 'Active & recent', exact: true })
      .waitFor()
    const activeRegion = page.getByRole('region', { name: 'Active & recent' })
    expect(await activeRegion.getByText('Fix OAuth refresh race').count()).toBe(
      0,
    )

    // Selecting a Herdr launcher target (incl. pi · Herdr and Vela · Herdr) updates the Home composer placeholder.
    await page.getByRole('combobox', { name: 'Project' }).click()
    await page
      .getByRole('option', { name: 'pi · Herdr', exact: true })
      .waitFor()
    await page
      .getByRole('option', { name: 'Vela · Herdr', exact: true })
      .waitFor()
    await page
      .getByRole('option', { name: 'Claude Code · Herdr', exact: true })
      .click()
    await page
      .getByRole('textbox', {
        name: 'Start a Claude Code session…',
        exact: true,
      })
      .waitFor()
    await page.getByRole('combobox', { name: 'Project' }).click()
    await page
      .getByRole('option', { name: 'Vela · Local', exact: true })
      .click()
    await page
      .getByRole('textbox', { name: 'Message Vela', exact: true })
      .waitFor()

    // 2. Refined 1A Workspace > Session > Pane hierarchy & inline `>_ N` Terminals Popover:
    // no detached Background/Shells buckets, no inline Terminals sub-section, spaceless cwd-matched t20 sits inside vela-app.
    await agentsSection.getByText('vela-app', { exact: true }).waitFor()
    expect(await agentsSection.getByText('This computer').count()).toBe(0)
    await agentsSection.getByText('buildbox', { exact: true }).waitFor()
    await agentsSection
      .getByRole('button', { name: /Refactor sidebar navigation/ })
      .waitFor()
    // Strict DOM typographic & spatial hierarchy: Workspace (13.5px semibold) > Session (12.5px) > Split Pane 2 (12px),
    // with indented left-guided tree list and >= 16px pane indent.
    const hierarchy = await page.evaluate(() => {
      const spaceGroup = document.querySelector('[data-space-id="sp-vela"]')
      const spaceRow = spaceGroup?.querySelector('[data-space-row="true"]')
      const spaceToggle = spaceGroup?.querySelector(
        '[data-space-toggle="true"]',
      )
      const spaceName = spaceToggle?.querySelector('span')
      const treeList = spaceGroup?.querySelector('ul')
      const t1Row = document.querySelector(
        'li[data-pane-depth="0"] button[title*="Refactor sidebar navigation"]',
      )
      const t1Title = t1Row?.querySelector('span:nth-of-type(2)')
      const t2Li = document.querySelector(
        'li[data-pane-depth="1"]',
      ) as HTMLElement | null
      const t2Btn = t2Li?.querySelector('button[title*="Audit diff parser"]')
      if (
        !spaceRow ||
        !spaceName ||
        !treeList ||
        !t1Row ||
        !t1Title ||
        !t2Btn
      ) {
        return { found: false }
      }
      return {
        found: true,
        workspaceFontSize: Number.parseFloat(
          getComputedStyle(spaceName).fontSize,
        ),
        workspaceFontWeight: Number.parseInt(
          getComputedStyle(spaceName).fontWeight,
          10,
        ),
        sessionFontSize: Number.parseFloat(getComputedStyle(t1Row).fontSize),
        sessionFontWeight: Number.parseInt(
          getComputedStyle(t1Row).fontWeight,
          10,
        ),
        pane2FontSize: Number.parseFloat(getComputedStyle(t2Btn).fontSize),
        treeBorderLeftPx: Number.parseFloat(
          getComputedStyle(treeList).borderLeftWidth,
        ),
        rowIndentFromSpacePx: Math.round(
          t1Row.getBoundingClientRect().left -
            spaceRow.getBoundingClientRect().left,
        ),
        titleIndentFromSpaceNamePx: Math.round(
          t1Title.getBoundingClientRect().left -
            spaceName.getBoundingClientRect().left,
        ),
        paneIndentPx: Math.round(
          t2Btn.getBoundingClientRect().left -
            t1Row.getBoundingClientRect().left,
        ),
      }
    })
    expect(hierarchy.found).toBe(true)
    expect(hierarchy.workspaceFontSize).toBeGreaterThan(
      hierarchy.sessionFontSize!,
    )
    expect(hierarchy.sessionFontSize).toBeGreaterThan(hierarchy.pane2FontSize!)
    expect(hierarchy.workspaceFontWeight).toBeGreaterThan(
      hierarchy.sessionFontWeight!,
    )
    expect(hierarchy.treeBorderLeftPx).toBeGreaterThanOrEqual(1)
    expect(hierarchy.rowIndentFromSpacePx).toBeGreaterThanOrEqual(16)
    expect(hierarchy.titleIndentFromSpaceNamePx).toBeGreaterThan(0)
    expect(hierarchy.paneIndentPx).toBeGreaterThanOrEqual(16)

    // 2A Sidebar icon swap & Pack A StatusMark check: AgentIcon left of title, StatusMark right of title,
    // semantic `text-live-dot` / `text-accent` classes (never `text-teal` / `bg-teal` Mono collision).
    const sidebarMarks = await page.evaluate(() => {
      const inspectRow = (substr: string) => {
        const btn = document.querySelector<HTMLButtonElement>(
          `section[aria-label="Agents"] button[title*="${substr}"]`,
        )
        const icon = btn?.querySelector<HTMLElement>('[data-agent-icon]')
        const titleSpan = btn?.querySelector<HTMLElement>('span:nth-of-type(2)')
        const mark = btn?.querySelector<HTMLElement>('[data-status-mark]')
        const innerThinking = mark?.querySelector<HTMLElement>(
          '[data-thinking-mark]',
        )
        const iconRect = icon?.getBoundingClientRect()
        const titleRect = titleSpan?.getBoundingClientRect()
        const markRect = mark?.getBoundingClientRect()
        return {
          status: btn?.getAttribute('data-agent-status') ?? null,
          icon: icon?.getAttribute('data-agent-icon') ?? null,
          markState: mark?.getAttribute('data-status-mark') ?? null,
          markClasses: `${mark?.className ?? ''} ${innerThinking?.className ?? ''}`,
          iconBeforeTitle: Boolean(
            iconRect && titleRect && iconRect.right <= titleRect.left + 1,
          ),
          titleBeforeMark: Boolean(
            titleRect && markRect && titleRect.right <= markRect.left + 1,
          ),
        }
      }
      return {
        thinking: inspectRow('Nightly lint sweep'),
        working: inspectRow('Refactor sidebar navigation'),
        blocked: inspectRow('Fix OAuth refresh race'),
        done: inspectRow('Audit diff parser'),
      }
    })
    expect(sidebarMarks.thinking.status).toBe('thinking')
    expect(sidebarMarks.thinking.icon).toBe('claude')
    expect(sidebarMarks.thinking.markState).toBe('thinking')
    expect(sidebarMarks.thinking.markClasses).toContain('text-live-dot')
    expect(sidebarMarks.thinking.iconBeforeTitle).toBe(true)
    expect(sidebarMarks.thinking.titleBeforeMark).toBe(true)

    expect(sidebarMarks.working.status).toBe('working')
    expect(sidebarMarks.working.icon).toBe('agy')
    expect(sidebarMarks.working.markState).toBe('working')
    expect(sidebarMarks.working.markClasses).toContain('text-live-dot')
    expect(sidebarMarks.working.markClasses).not.toContain('text-teal')
    expect(sidebarMarks.working.iconBeforeTitle).toBe(true)
    expect(sidebarMarks.working.titleBeforeMark).toBe(true)

    expect(sidebarMarks.blocked.status).toBe('blocked')
    expect(sidebarMarks.blocked.icon).toBe('claude')
    expect(sidebarMarks.blocked.markState).toBe('blocked')
    expect(sidebarMarks.blocked.markClasses).toContain('text-accent')
    expect(sidebarMarks.blocked.iconBeforeTitle).toBe(true)
    expect(sidebarMarks.blocked.titleBeforeMark).toBe(true)

    expect(sidebarMarks.done.status).toBe('done')
    expect(sidebarMarks.done.icon).toBe('codex')
    expect(sidebarMarks.done.markState).toBe('done')
    expect(sidebarMarks.done.markClasses).toContain('text-live-dot')
    expect(sidebarMarks.done.markClasses).not.toContain('text-teal')
    expect(sidebarMarks.done.iconBeforeTitle).toBe(true)
    expect(sidebarMarks.done.titleBeforeMark).toBe(true)

    await agentsSection
      .getByRole('button', { name: /Nightly lint sweep/ })
      .waitFor()
    await agentsSection
      .getByRole('button', { name: /Fix OAuth refresh race/ })
      .waitFor()
    await agentsSection
      .getByRole('button', { name: /Verify token tests/ })
      .waitFor()
    // Zero detached global Background / Shells buckets and zero inline Terminals tree section.
    expect(
      await agentsSection.getByRole('button', { name: /Background/ }).count(),
    ).toBe(0)
    expect(
      await agentsSection.getByRole('button', { name: /Shells/ }).count(),
    ).toBe(0)
    expect(
      await agentsSection
        .getByRole('button', { name: /^Terminals\s*\d/ })
        .count(),
    ).toBe(0)
    // Inline `>_ 2` chip sits on vela-app (and is absent on api-server with 0 terminals).
    const terminalsChip = agentsSection.locator(
      '[data-terminals-chip="sp-vela"]',
    )
    await terminalsChip.waitFor()
    expect(await terminalsChip.getAttribute('aria-label')).toBe(
      'Terminals in vela-app (2)',
    )
    expect(await terminalsChip.getAttribute('aria-expanded')).toBe('false')
    expect(await terminalsChip.getAttribute('data-has-active')).toBeNull()
    expect(
      await agentsSection.locator('[data-terminals-chip="sp-api"]').count(),
    ).toBe(0)
    // Footer shows Herdr · 2 hosts · 7 (5 agents + 1 process + 1 shell).
    await sidebar.getByRole('button', { name: /Herdr.*2 hosts · 7/ }).waitFor()

    // Capture Light + Dark full-window screenshots of Home + live Agents sidebar.
    await captureThemePair(page, shotDir, 'slice2b-herdr')

    // Click `>_ 2` chip -> floating viewport-clamped popover shows `nr dev` (`node`) BEFORE `zsh`.
    await terminalsChip.click()
    expect(await terminalsChip.getAttribute('aria-expanded')).toBe('true')
    const terminalsPopover = page.getByRole('dialog', {
      name: 'Terminals in vela-app',
    })
    await terminalsPopover.waitFor()
    await terminalsPopover.getByText('Terminals · 2', { exact: true }).waitFor()
    await terminalsPopover
      .getByRole('button', { name: /nr dev.*node/ })
      .waitFor()
    await terminalsPopover.getByRole('button', { name: /zsh/ }).waitFor()
    const popoverMetrics = await page.evaluate(() => {
      const pop = document.querySelector('[data-terminals-popover="sp-vela"]')
      const rows = [
        ...(pop?.querySelectorAll('[data-popover-terminal-row]') ?? []),
      ].map((el) => el.textContent ?? '')
      const rect = pop?.getBoundingClientRect()
      return {
        rows,
        inBounds: Boolean(
          rect &&
            rect.left >= 0 &&
            rect.top >= 0 &&
            rect.right <= window.innerWidth &&
            rect.bottom <= window.innerHeight &&
            rect.width >= 200,
        ),
      }
    })
    expect(popoverMetrics.inBounds).toBe(true)
    expect(popoverMetrics.rows[0]).toContain('nr dev')
    expect(popoverMetrics.rows[1]).toContain('zsh')
    await captureThemePair(page, shotDir, 'terminals-popover')

    // Right-click inside popover exposes full context menu (`Open in Herdr ↗`, `Rename…`, `Pin`, ..., `Close / Kill`).
    await terminalsPopover
      .getByRole('button', { name: /nr dev.*node/ })
      .click({ button: 'right' })
    const popoverMenuIds = await page.evaluate(() =>
      (window.__herdrUiTest?.lastContextMenuItems ?? []).map((item) =>
        'id' in item ? item.id : 'sep',
      ),
    )
    expect(popoverMenuIds).toEqual([
      'open-herdr',
      'rename',
      'pin',
      'mute',
      'mark-unread',
      'sep',
      'copy-address',
      'interrupt',
      'sep',
      'kill',
    ])

    // Escape dismisses popover and restores focus to `>_ 2` chip; re-clicking chip toggles closed without flicker; outside click dismisses cleanly.
    expect(await terminalsPopover.getAttribute('data-update-blocked')).toBe(
      'false',
    )
    await page.keyboard.press('Escape')
    await terminalsPopover.waitFor({ state: 'hidden' })
    expect(await terminalsChip.getAttribute('aria-expanded')).toBe('false')
    expect(
      await page.evaluate(() =>
        document.activeElement?.getAttribute('data-terminals-chip'),
      ),
    ).toBe('sp-vela')
    await terminalsChip.click()
    await terminalsPopover.waitFor()
    await terminalsChip.click()
    await terminalsPopover.waitFor({ state: 'hidden' })
    expect(await terminalsChip.getAttribute('aria-expanded')).toBe('false')
    await terminalsChip.click()
    await terminalsPopover.waitFor()
    await page.mouse.click(900, 120)
    await terminalsPopover.waitFor({ state: 'hidden' })

    // Scrolling the sidebar inner container so the anchor scrolls behind the fixed Sidebar header dismisses the popover!
    await terminalsChip.click()
    await terminalsPopover.waitFor()
    const scrollDismissed = await page.evaluate(() => {
      const chip = document.querySelector<HTMLElement>(
        '[data-terminals-chip="sp-vela"]',
      )
      const aside = chip?.closest<HTMLElement>('aside[aria-label="Sidebar"]')
      let scroller = chip?.parentElement ?? null
      while (scroller && scroller !== aside) {
        if (/auto|scroll|overlay/.test(getComputedStyle(scroller).overflowY))
          break
        scroller = scroller.parentElement
      }
      if (!chip || !scroller || scroller === aside) return false
      scroller.dataset.testPrevPad = scroller.style.paddingBottom
      scroller.style.paddingBottom = '1200px'
      const chipTop = chip.getBoundingClientRect().top
      const scrollerTop = scroller.getBoundingClientRect().top
      scroller.scrollTop = Math.max(0, chipTop - scrollerTop + 80)
      scroller.dispatchEvent(new Event('scroll'))
      return true
    })
    expect(scrollDismissed).toBe(true)
    await terminalsPopover.waitFor({ state: 'hidden' })
    expect(await terminalsChip.getAttribute('aria-expanded')).toBe('false')
    await page.evaluate(() => {
      const chip = document.querySelector<HTMLElement>(
        '[data-terminals-chip="sp-vela"]',
      )
      const aside = chip?.closest<HTMLElement>('aside[aria-label="Sidebar"]')
      let scroller = chip?.parentElement ?? null
      while (scroller && scroller !== aside) {
        if (/auto|scroll|overlay/.test(getComputedStyle(scroller).overflowY))
          break
        scroller = scroller.parentElement
      }
      if (!scroller || scroller === aside) return
      scroller.scrollTop = 0
      scroller.style.paddingBottom = scroller.dataset.testPrevPad ?? ''
      delete scroller.dataset.testPrevPad
    })
    await settleFrames(page)

    // Re-open popover and click non-AI process (`t31`) -> opens clean Tier 2 TerminalPane, closes popover, highlights chip!
    await terminalsChip.click()
    await terminalsPopover.waitFor()
    await terminalsPopover.getByRole('button', { name: /nr dev.*node/ }).click()
    await terminalsPopover.waitFor({ state: 'hidden' })
    await page.getByRole('heading', { name: 'nr dev', exact: true }).waitFor()
    await page
      .locator('[data-terminal-address="t31"][data-terminal-status="attached"]')
      .waitFor()
    expect(await page.locator('textarea[data-draft]').count()).toBe(0)
    expect(
      await page.getByRole('button', { name: 'Bind transcript' }).count(),
    ).toBe(0)
    expect(await terminalsChip.getAttribute('data-has-active')).toBe('true')
    expect(await terminalsChip.getAttribute('aria-expanded')).toBe('false')

    // Navigating via notification to t30 does NOT pop open popover unsolicited; chip stays highlighted and active inside popover!
    await page.evaluate(() => window.__herdrUiTest?.emitNavigate('t30'))
    await page
      .locator('[data-terminal-address="t30"][data-terminal-status="attached"]')
      .waitFor()
    expect(await terminalsChip.getAttribute('aria-expanded')).toBe('false')
    expect(await terminalsChip.getAttribute('data-has-active')).toBe('true')
    expect(await page.locator('[data-terminals-popover]').count()).toBe(0)
    await terminalsChip.click()
    await terminalsPopover.waitFor()
    expect(
      await terminalsPopover
        .getByRole('button', { name: /zsh/ })
        .getAttribute('aria-current'),
    ).toBe('page')
    await page.keyboard.press('Escape')
    await terminalsPopover.waitFor({ state: 'hidden' })

    // Manually collapsing `vela-app` persists across snapshot ticks; selecting an AI agent in it auto-expands it!
    const collapseSpaceBtn = agentsSection.getByRole('button', {
      name: 'Collapse vela-app',
      exact: true,
    })
    await collapseSpaceBtn.click()
    const expandSpaceBtn = agentsSection.getByRole('button', {
      name: 'Expand vela-app',
      exact: true,
    })
    expect(await expandSpaceBtn.getAttribute('aria-expanded')).toBe('false')
    await page.evaluate(() => window.__herdrUiTest?.emitSnapshotTick())
    await settleFrames(page)
    expect(await expandSpaceBtn.getAttribute('aria-expanded')).toBe('false')
    await page.evaluate(() => window.__herdrUiTest?.emitNavigate('t1'))
    await page
      .getByRole('heading', {
        name: 'Refactor sidebar navigation',
        exact: true,
      })
      .waitFor()
    expect(await collapseSpaceBtn.getAttribute('aria-expanded')).toBe('true')
    // Manual collapse while t1 is active MUST also persist across snapshot ticks!
    await collapseSpaceBtn.click()
    expect(await expandSpaceBtn.getAttribute('aria-expanded')).toBe('false')
    await page.evaluate(() => window.__herdrUiTest?.emitSnapshotTick())
    await settleFrames(page)
    expect(await expandSpaceBtn.getAttribute('aria-expanded')).toBe('false')
    await expandSpaceBtn.click()
    expect(await collapseSpaceBtn.getAttribute('aria-expanded')).toBe('true')

    // 2b. Rename via sidebar right-click context menu (`Rename…` right below `Open in Herdr ↗`) updates sidebar + topbar live,
    // and live Herdr snapshot ticks while open do NOT wipe user input or clear inline error state.
    await page.evaluate(() =>
      window.__herdrUiTest?.setNextContextMenuAction('rename'),
    )
    await agentsSection
      .getByRole('button', { name: /Refactor sidebar navigation/ })
      .click({ button: 'right' })
    const menuIds = await page.evaluate(() =>
      (window.__herdrUiTest?.lastContextMenuItems ?? []).map((item) =>
        'id' in item ? item.id : 'sep',
      ),
    )
    expect(menuIds.slice(0, 3)).toEqual(['open-herdr', 'rename', 'pin'])
    const renameDlg = page.getByRole('dialog', { name: 'Rename agent' })
    await renameDlg.waitFor()
    const titleInput = renameDlg.getByLabel('Title')
    expect(await titleInput.inputValue()).toBe('Refactor sidebar navigation')
    await titleInput.fill('Sidebar polish')
    // Trigger snapshot tick with new terminal object identity & changed OSC title -> must NOT overwrite draft!
    await page.evaluate(() =>
      window.__herdrUiTest?.emitSnapshotTick({
        address: 't1',
        title: 'Live OSC update',
      }),
    )
    await settleFrames(page)
    expect(await titleInput.inputValue()).toBe('Sidebar polish')
    // Trigger a rename error, then fire a snapshot tick -> inline error must survive the tick!
    await page.evaluate(() =>
      window.__herdrUiTest?.setFailNextRename('Temporary label error'),
    )
    await renameDlg.getByRole('button', { name: 'Save' }).click()
    await renameDlg
      .getByRole('alert')
      .filter({ hasText: 'Temporary label error' })
      .waitFor()
    await page.evaluate(() =>
      window.__herdrUiTest?.emitSnapshotTick({
        address: 't1',
        title: 'Refactor sidebar navigation',
      }),
    )
    await settleFrames(page)
    expect(await titleInput.inputValue()).toBe('Sidebar polish')
    expect(
      await renameDlg
        .getByRole('alert')
        .filter({ hasText: 'Temporary label error' })
        .count(),
    ).toBe(1)
    // Submitting again succeeds and updates sidebar + topbar live.
    await renameDlg.getByRole('button', { name: 'Save' }).click()
    await renameDlg.waitFor({ state: 'hidden' })
    await agentsSection
      .getByRole('button', { name: /Sidebar polish/ })
      .waitFor()

    // Open renamed agent and double-click topbar title to clear custom rename back to automatic title.
    await agentsSection.getByRole('button', { name: /Sidebar polish/ }).click()
    await page
      .getByRole('heading', { name: 'Sidebar polish', exact: true })
      .waitFor()
    await page
      .getByRole('heading', { name: 'Sidebar polish', exact: true })
      .dblclick()
    await renameDlg.waitFor()
    await renameDlg.getByLabel('Title').fill('')
    await renameDlg.getByRole('button', { name: 'Save' }).click()
    await renameDlg.waitFor({ state: 'hidden' })
    await page
      .getByRole('heading', {
        name: 'Refactor sidebar navigation',
        exact: true,
      })
      .waitFor()
    await agentsSection
      .getByRole('button', { name: /Refactor sidebar navigation/ })
      .waitFor()

    // 3. Clicking a remote blocked agent opens HerdrChatView with <main>, Claude label, Tier 1 transcript + approval card.
    await agentsSection
      .getByRole('button', { name: /Fix OAuth refresh race/ })
      .click()
    await page
      .getByRole('main', { name: 'Fix OAuth refresh race', exact: true })
      .waitFor()
    await page
      .getByRole('heading', { name: 'Fix OAuth refresh race', exact: true })
      .waitFor()
    await page
      .getByText('Found concurrent refresh callers', { exact: false })
      .waitFor()
    expect(
      await page.evaluate(
        () =>
          document.querySelector('main [data-turn-header] span')?.textContent,
      ),
    ).toBe('Claude')
    await page.getByRole('button', { name: /1\. Yes/ }).waitFor()

    // 800x600 with Changes drawer open keeps topbar [ 1 | 2 ] pane switcher and all buttons inside header bounds with zero overlap.
    const paneSwitcher = page.getByRole('group', { name: 'Tab panes' })
    await paneSwitcher.waitFor()
    const pane1Btn = paneSwitcher.getByRole('button', {
      name: '1',
      exact: true,
    })
    const pane2Btn = paneSwitcher.getByRole('button', {
      name: '2',
      exact: true,
    })
    expect(await pane1Btn.getAttribute('aria-pressed')).toBe('true')
    expect(await pane2Btn.getAttribute('aria-pressed')).toBe('false')
    expect(await pane1Btn.getAttribute('title')).toBe(
      'Pane 1: Fix OAuth refresh race',
    )
    expect(await pane2Btn.getAttribute('title')).toBe(
      'Pane 2: Verify token tests',
    )

    await page.setViewportSize({ width: 800, height: 600 })
    await page.getByRole('button', { name: 'Changes', exact: true }).click()
    await page.getByRole('complementary', { name: 'Changes drawer' }).waitFor()
    const topbarMetrics = await page.evaluate(() => {
      const header = document.querySelector('main header')
      if (!header) return { overflow: 999, overlap: 999 }
      const hRect = header.getBoundingClientRect()
      const buttons = [...header.querySelectorAll('button')]
      const overflow = Math.max(
        0,
        ...buttons.map((b) =>
          Math.ceil(b.getBoundingClientRect().right - hRect.right),
        ),
      )
      const left = header.children[0]
      const right = header.children[1]
      const overlap =
        left && right
          ? Math.max(
              0,
              Math.ceil(
                left.getBoundingClientRect().right -
                  right.getBoundingClientRect().left,
              ),
            )
          : 999
      return { overflow, overlap }
    })
    expect(topbarMetrics).toEqual({ overflow: 0, overlap: 0 })
    await page
      .getByRole('button', { name: 'Close drawer', exact: true })
      .click()
    await page.setViewportSize({ width: 1280, height: 800 })

    // Clicking Pane 2 in topbar switches immediately to buildbox/t11 and back to buildbox/t10.
    await pane2Btn.click()
    await page
      .getByRole('heading', { name: 'Verify token tests', exact: true })
      .waitFor()
    expect(
      await page
        .getByRole('group', { name: 'Tab panes' })
        .getByRole('button', { name: '2', exact: true })
        .getAttribute('aria-pressed'),
    ).toBe('true')
    await page
      .getByRole('group', { name: 'Tab panes' })
      .getByRole('button', { name: '1', exact: true })
      .click()
    await page
      .getByRole('heading', { name: 'Fix OAuth refresh race', exact: true })
      .waitFor()

    await page
      .getByRole('button', { name: 'More actions', exact: true })
      .click()
    await page.getByRole('menuitem', { name: 'Open in Herdr' }).click()
    expect(
      await page.evaluate(() => window.__herdrUiTest?.openInHerdrCalls),
    ).toEqual(['buildbox/t10'])

    // 3b. Unified GUI /btw & /side Side Chat on buildbox/t10 (toolbar prefill, interception, follow-up, copy, add-to-message, folding, /compact passthrough, cancel, close, narrow + Light/Dark).
    const t10Composer = page.getByRole('textbox', {
      name: 'Message Fix OAuth refresh race',
      exact: true,
    })
    await page.getByRole('button', { name: 'Side question (/btw)' }).click()
    expect(await t10Composer.inputValue()).toBe('/btw ')
    await page.waitForFunction(
      () =>
        document.activeElement?.getAttribute('aria-label') ===
        'Message Fix OAuth refresh race',
    )
    // Clicking the toolbar button again when a /btw question is already typed preserves it
    await t10Composer.fill('/btw keep this draft')
    await page.getByRole('button', { name: 'Side question (/btw)' }).click()
    expect(await t10Composer.inputValue()).toBe('/btw keep this draft')
    await t10Composer.fill('/btw ')

    // Empty /btw shows clean notice and never sends to terminal.send or askSideChat
    await t10Composer.press('Enter')
    await page
      .getByRole('alert')
      .filter({ hasText: /Type a question after \/btw/ })
      .waitFor()
    expect(
      await page.evaluate(() => window.__herdrUiTest?.sendCalls.length ?? 0),
    ).toBe(0)
    expect(
      await page.evaluate(
        () => window.__herdrUiTest?.sideChatAskCalls.length ?? 0,
      ),
    ).toBe(0)

    // Attachment + /btw shows attachment rejection notice and never calls send or askSideChat
    await page.getByRole('button', { name: 'Attach image or file' }).click()
    await page.getByText('note.txt', { exact: true }).waitFor()
    await t10Composer.fill('/btw check attached')
    await t10Composer.press('Enter')
    await page
      .getByRole('alert')
      .filter({ hasText: /Side questions do not support file attachments\./ })
      .waitFor()
    expect(
      await page.evaluate(() => window.__herdrUiTest?.sendCalls.length ?? 0),
    ).toBe(0)
    await page.getByRole('button', { name: 'Remove note.txt' }).click()

    // /btw question is intercepted: zero terminal.send, zero optimistic main bubble, card renders answer + follow-up
    await t10Composer.fill('/btw What mutex protects OAuth refresh?')
    await t10Composer.press('Enter')
    const sideCard = page.getByRole('region', { name: 'Side question' })
    await sideCard.waitFor()
    await sideCard
      .getByText('The mutex in auth/refresh.ts guards token refreshes.')
      .waitFor()
    expect(
      await page.evaluate(() => window.__herdrUiTest?.sendCalls.length ?? 0),
    ).toBe(0)
    expect(await t10Composer.inputValue()).toBe('')

    // Multi-turn follow-up inside the side chat card
    const followInput = sideCard.getByRole('textbox', {
      name: 'Ask a follow-up',
      exact: true,
    })
    await followInput.fill('Does it timeout?')
    await sideCard.getByRole('button', { name: 'Send follow-up' }).click()
    await sideCard.getByText('Follow-up answer for: Does it timeout?').waitFor()

    // Copy & Add to message actions
    await sideCard.getByRole('button', { name: 'Copy answer' }).click()
    await sideCard.getByRole('button', { name: 'Copied answer' }).waitFor()
    expect(
      await page.evaluate(() => window.__herdrUiTest?.copiedTexts),
    ).toEqual(['Follow-up answer for: Does it timeout?'])

    await sideCard.getByRole('button', { name: 'Add to message' }).click()
    expect(await t10Composer.inputValue()).toContain(
      '> **Side question:** What mutex protects OAuth refresh?',
    )
    expect(await t10Composer.inputValue()).toContain(
      '> Follow-up answer for: Does it timeout?',
    )

    // /side alias opens a 2nd card (via summary) and folds the 1st card into a pill chip
    await t10Composer.fill('/side Run a summary check')
    await t10Composer.press('Enter')
    await page.locator('[data-side-chat-pill]').first().waitFor()
    await sideCard.getByText('via summary', { exact: true }).waitFor()
    await sideCard.getByText('Answered from summary context.').waitFor()

    // Verify clean rendering at narrow 800x600 with Changes drawer open (252px card): zero horizontal overflow AND zero header text/button overlap
    await page.setViewportSize({ width: 800, height: 600 })
    await page.getByRole('button', { name: 'Changes', exact: true }).click()
    await page.getByRole('complementary', { name: 'Changes drawer' }).waitFor()
    await settleFrames(page)
    await captureThemePair(page, shotDir, 'side-chat-narrow')
    const narrowSideCheck = await page.evaluate(() => {
      const main = document.querySelector('main')
      const card = document.querySelector('[data-side-chat-card]')
      if (!main || !card) return { overflow: 999, headerOverlap: 999 }
      const overflow = Math.max(
        0,
        Math.ceil(
          card.getBoundingClientRect().right -
            main.getBoundingClientRect().right,
        ),
      )
      const header = card.firstElementChild
      const left = header?.children[0]
      const right = header?.children[1]
      if (!left || !right) return { overflow, headerOverlap: 999 }
      const headerOverlap = Math.max(
        0,
        Math.ceil(
          left.getBoundingClientRect().right -
            right.getBoundingClientRect().left,
        ),
      )
      return { overflow, headerOverlap }
    })
    expect(narrowSideCheck).toEqual({ overflow: 0, headerOverlap: 0 })
    await page
      .getByRole('button', { name: 'Close drawer', exact: true })
      .click()
    await page.setViewportSize({ width: 1280, height: 800 })

    // Unfolding the 1st pill re-expands card 1 and folds card 2
    await page.locator('[data-side-chat-pill]').first().click()
    await sideCard.getByText('Follow-up answer for: Does it timeout?').waitFor()

    // Agent slash command /compact STILL passes straight through to terminal.send!
    await t10Composer.fill('/compact')
    await t10Composer.press('Enter')
    expect(await page.evaluate(() => window.__herdrUiTest?.sendCalls)).toEqual([
      { terminal: 'buildbox/t10', text: '/compact' },
    ])

    // Deferred /btw request can be cancelled mid-flight and closed cleanly
    await page.evaluate(() => window.__herdrUiTest?.setDeferNextSideChat(true))
    await t10Composer.fill('/btw Long running check')
    await t10Composer.press('Enter')
    await sideCard.getByText('Thinking…', { exact: true }).waitFor()
    expect(
      await sideCard.locator('[data-thinking-mark="active"]').count(),
    ).toBeGreaterThan(0)
    await sideCard.getByRole('button', { name: 'Cancel', exact: true }).click()
    await sideCard.getByText('Cancelled.', { exact: true }).waitFor()
    expect(
      await page.evaluate(
        () => window.__herdrUiTest?.sideChatCancelCalls.length ?? 0,
      ),
    ).toBe(1)

    // Close expanded card and remaining folded cards
    await sideCard.getByRole('button', { name: 'Close side question' }).click()
    while ((await page.locator('[data-side-chat-pill]').count()) > 0) {
      await page.locator('[data-side-chat-pill]').first().click()
      await page.getByRole('button', { name: 'Close side question' }).click()
    }
    expect(
      await page.evaluate(
        () => window.__herdrUiTest?.sideChatCloseCalls.length ?? 0,
      ),
    ).toBe(2)

    // 4. Clicking footer Herdr row opens Settings > Herdr with independent, concurrency-safe switches.
    await sidebar.getByRole('button', { name: /Herdr.*2 hosts · 7/ }).click()
    await page
      .getByText('Connected · herdr-core 0.1.23 (default)', { exact: true })
      .waitFor()
    const bypassDefaultSwitch = page.getByRole('switch', {
      name: 'Bypass permissions by default',
      exact: true,
    })
    const dedupSwitch = page.getByRole('switch', {
      name: 'Suppress Herdr alerts while Herdr.app is active',
      exact: true,
    })
    await bypassDefaultSwitch.waitFor()
    expect(await bypassDefaultSwitch.getAttribute('aria-checked')).toBe('true')
    expect(await dedupSwitch.getAttribute('aria-checked')).toBe('true')

    // Concurrent toggles: toggle dedup off, then toggle bypass off before the first save resolves.
    // Resolving the first (stale-snapshot) save must NOT overwrite the second switch!
    await page.evaluate(() => window.__herdrUiTest?.setDeferSaveSettings(true))
    await dedupSwitch.click()
    await bypassDefaultSwitch.click()
    expect(await dedupSwitch.getAttribute('aria-checked')).toBe('false')
    expect(await bypassDefaultSwitch.getAttribute('aria-checked')).toBe('false')
    await page.evaluate(() => window.__herdrUiTest?.resolveNextSaveSettings())
    await settleFrames(page)
    expect(await dedupSwitch.getAttribute('aria-checked')).toBe('false')
    expect(await bypassDefaultSwitch.getAttribute('aria-checked')).toBe('false')
    await page.evaluate(() => {
      window.__herdrUiTest?.resolveNextSaveSettings()
      window.__herdrUiTest?.setDeferSaveSettings(false)
    })
    await settleFrames(page)
    expect(await dedupSwitch.getAttribute('aria-checked')).toBe('false')
    expect(await bypassDefaultSwitch.getAttribute('aria-checked')).toBe('false')
    expect(
      await page.evaluate(() => window.__herdrUiTest?.getHerdrSettings()),
    ).toEqual({
      suppressWhenHerdrFrontmost: false,
      bypassPermissionsByDefault: false,
      notifyOnTurnComplete: true,
      mutedTerminals: [],
      mutedSpaces: [],
    })

    // Rapid double-toggle when both writes fail must roll back to last persisted state (`false`), never unconfirmed optimistic `true`.
    await page.evaluate(() => window.__herdrUiTest?.setDeferSaveSettings(true))
    await bypassDefaultSwitch.click() // false -> true (seq 1)
    await bypassDefaultSwitch.click() // true -> false (seq 2)
    expect(await bypassDefaultSwitch.getAttribute('aria-checked')).toBe('false')
    await page.evaluate(() => {
      window.__herdrUiTest?.rejectNextSaveSettings('EACCES seq 1')
      window.__herdrUiTest?.rejectNextSaveSettings('EACCES seq 2')
    })
    await settleFrames(page)
    expect(await bypassDefaultSwitch.getAttribute('aria-checked')).toBe('false')
    await page.getByRole('alert').filter({ hasText: 'EACCES seq 2' }).waitFor()

    // Stale rejection from an earlier toggle (seq 1) arriving AFTER a newer toggle (seq 2) succeeded must NOT roll back or flash an error.
    await bypassDefaultSwitch.click() // false -> true (seq 1, will reject)
    await bypassDefaultSwitch.click() // true -> false (seq 2, will succeed)
    await page.evaluate(() => {
      window.__herdrUiTest?.resolveSaveSettingsAt(1)
    })
    await settleFrames(page)
    await page.evaluate(() => {
      window.__herdrUiTest?.rejectNextSaveSettings('stale seq 1 error')
      window.__herdrUiTest?.setDeferSaveSettings(false)
    })
    await settleFrames(page)
    expect(await bypassDefaultSwitch.getAttribute('aria-checked')).toBe('false')
    expect(
      await page
        .getByRole('alert')
        .filter({ hasText: 'stale seq 1 error' })
        .count(),
    ).toBe(0)

    // 5. ⌘K palette lists Agents group and New agent…
    await page.keyboard.press(`${mod}+k`)
    const palette = page.getByRole('dialog', { name: 'Command palette' })
    await palette.waitFor()
    await palette.getByRole('combobox').fill('buildbox')
    await palette
      .getByRole('option', { name: /Fix OAuth refresh race/ })
      .waitFor()
    await page.keyboard.press('Escape')
    await palette.waitFor({ state: 'hidden' })

    // 6. Clicking + opens NewAgentDialog with machine-grouped Space selector (1B + 2A + active/first default),
    // supports switching across machines and custom folder expansion, and submits herdr.run keeping GUI chat intact when first_message.sent === false.
    await agentsSection
      .getByRole('button', { name: 'New agent', exact: true })
      .click()
    const newAgentDlg = page.getByRole('dialog', { name: 'New agent' })
    await newAgentDlg.waitFor()
    await newAgentDlg
      .getByText('Start a local or remote agent chat via herdr-core.', {
        exact: true,
      })
      .waitFor()
    const spaceCombo = newAgentDlg.getByRole('combobox', { name: 'Space' })
    await newAgentDlg
      .getByText('Opens a new tab in this space · /fixture/vela', {
        exact: true,
      })
      .waitFor()
    expect(await spaceCombo.textContent()).toContain('vela-app')
    expect(await spaceCombo.textContent()).toContain('This computer')
    expect(
      await newAgentDlg.getByRole('combobox', { name: 'Machine' }).count(),
    ).toBe(0)
    expect(await newAgentDlg.getByLabel('Folder').count()).toBe(0)
    await captureThemePair(page, shotDir, 'new-agent-space-dialog')

    // Open Space menu to verify machine-grouped sections (This computer + buildbox), valid listbox ARIA (no role="separator"/<hr>), and New space option.
    await spaceCombo.click()
    const spaceList = page.getByRole('listbox', { name: 'Space' })
    await spaceList.waitFor()
    expect(await spaceList.locator('[role="separator"], hr').count()).toBe(0)
    await spaceList.getByText('This computer', { exact: true }).waitFor()
    await spaceList.getByText('buildbox', { exact: true }).waitFor()
    await spaceList.getByRole('option', { name: /vela-app/ }).waitFor()
    await spaceList.getByRole('option', { name: /api-server/ }).waitFor()
    await captureThemePair(page, shotDir, 'new-agent-space-menu')

    // Picking New space (custom folder)… reveals Machine + Folder + Choose folder, re-selecting it preserves typed Folder, and switching Machine clears stale folder.
    await spaceList
      .getByRole('option', { name: 'New space (custom folder)…' })
      .click()
    const machineCombo = newAgentDlg.getByRole('combobox', { name: 'Machine' })
    await machineCombo.waitFor()
    const folderInput = newAgentDlg.getByLabel('Folder')
    await folderInput.waitFor()
    await newAgentDlg
      .getByRole('button', { name: 'Choose folder', exact: true })
      .waitFor()
    await folderInput.fill('/tmp/local-stale')
    // Re-picking New space (custom folder)… while already in custom mode must NOT wipe Folder.
    await spaceCombo.click()
    await spaceList
      .getByRole('option', { name: 'New space (custom folder)…' })
      .click()
    expect(await folderInput.inputValue()).toBe('/tmp/local-stale')
    await machineCombo.click()
    await page
      .getByRole('option', { name: /buildbox \(buildbox\.internal\)/ })
      .click()
    expect(await folderInput.inputValue()).toBe('')
    expect(
      await newAgentDlg
        .getByRole('button', { name: 'Choose folder', exact: true })
        .count(),
    ).toBe(0)

    // Switch Space to remote api-server in one click -> collapses Machine + Folder and targets buildbox.
    await spaceCombo.click()
    await spaceList.getByRole('option', { name: /api-server/ }).click()
    await newAgentDlg
      .getByText('Opens a new tab in this space on buildbox · /srv/api', {
        exact: true,
      })
      .waitFor()
    expect(await spaceCombo.textContent()).toContain('api-server')
    expect(await spaceCombo.textContent()).toContain('buildbox')
    expect(
      await newAgentDlg.getByRole('combobox', { name: 'Machine' }).count(),
    ).toBe(0)
    expect(await newAgentDlg.getByLabel('Folder').count()).toBe(0)

    // Switch back to local vela-app, verify engine-specific Bypass permissions switch visibility + override, and submit launch.
    await spaceCombo.click()
    await spaceList.getByRole('option', { name: /vela-app/ }).click()

    // Persisted setting from section 4 is `bypassPermissionsByDefault: false`; Claude shows switch unchecked + claude flag hint.
    const dlgBypassSwitch = newAgentDlg.getByRole('switch', {
      name: 'Bypass permissions',
      exact: true,
    })
    await dlgBypassSwitch.waitFor()
    await newAgentDlg
      .locator('#new-agent-bypass-permissions[aria-checked="false"]')
      .waitFor()
    await newAgentDlg
      .getByText('--dangerously-skip-permissions', { exact: true })
      .waitFor()

    // Codex shows --dangerously-bypass-approvals-and-sandbox; agy shows --dangerously-skip-permissions; pi/vela/zsh/template hide the switch.
    const agentCombo = newAgentDlg.getByRole('combobox', {
      name: 'Agent / Template',
    })
    await agentCombo.click()
    await page.getByRole('option', { name: 'Codex (codex)' }).click()
    await dlgBypassSwitch.waitFor()
    await newAgentDlg
      .getByText('--dangerously-bypass-approvals-and-sandbox', { exact: true })
      .waitFor()

    await agentCombo.click()
    await page.getByRole('option', { name: 'Antigravity (agy)' }).click()
    await dlgBypassSwitch.waitFor()
    await newAgentDlg
      .getByText('--dangerously-skip-permissions', { exact: true })
      .waitFor()

    await agentCombo.click()
    await page.getByRole('option', { name: 'pi', exact: true }).click()
    await dlgBypassSwitch.waitFor()
    await newAgentDlg
      .getByText(/Runs in Bypass mode.*Default is Ask/i)
      .waitFor()

    for (const nonBypassOption of [
      'Vela CLI (vela)',
      'Terminal shell (zsh)',
      'reviewer · Read-only reviewer',
    ]) {
      await agentCombo.click()
      await page
        .getByRole('option', { name: nonBypassOption, exact: true })
        .click()
      expect(await dlgBypassSwitch.count()).toBe(0)
    }

    // Return to Claude, override Bypass permissions ON for this launch, and submit.
    await agentCombo.click()
    await page.getByRole('option', { name: 'Claude Code (claude)' }).click()
    await dlgBypassSwitch.waitFor()
    expect(await dlgBypassSwitch.getAttribute('aria-checked')).toBe('false')
    await dlgBypassSwitch.click()
    expect(await dlgBypassSwitch.getAttribute('aria-checked')).toBe('true')

    await newAgentDlg.getByLabel('Name').fill('pr-audit')
    await newAgentDlg.getByLabel('First message').fill('Audit slice 2b changes')
    await newAgentDlg.getByRole('button', { name: 'Launch agent' }).click()
    await newAgentDlg.waitFor({ state: 'hidden' })

    await page.getByRole('heading', { name: 'pr-audit', exact: true }).waitFor()
    await page
      .getByRole('alert')
      .filter({ hasText: /First message was not delivered.*trust_prompt/ })
      .waitFor()
    // Main stage opens in Terminal mode with autoFocus (non-resizing cols:0/rows:0, resumed:true), strict single-input hides Composer, and alert stays visible.
    await page.locator('[data-herdr-terminal-stage="true"]').waitFor()
    expect(
      await page
        .getByRole('textbox', { name: 'Message pr-audit', exact: true })
        .count(),
    ).toBe(0)
    const t50Attaches = await page.evaluate(
      () =>
        window.__herdrUiTest?.attachCalls.filter((c) => c.terminal === 't50') ??
        [],
    )
    expect(t50Attaches.length).toBeGreaterThanOrEqual(1)
    expect(t50Attaches.at(-1)).toMatchObject({
      terminal: 't50',
      cols: 0,
      rows: 0,
      observe: false,
      resizeNotifications: true,
      resumed: true,
    })
    // Switching back to Chat reveals the GUI chat composer cleanly.
    await page
      .getByRole('radiogroup', { name: 'View mode' })
      .getByText('Chat', { exact: true })
      .click()
    await page
      .getByRole('textbox', { name: 'Message pr-audit', exact: true })
      .waitFor()
    const runCalls = await page.evaluate(
      () => window.__herdrUiTest?.runCalls ?? [],
    )
    expect(runCalls).toEqual([
      {
        argv: ['claude', '--', 'Audit slice 2b changes'],
        keep: true,
        cwd: '/fixture/vela',
        name: 'pr-audit',
        spaceId: 'sp-vela',
        bypassPermissions: true,
      },
    ])

    // 6b. Async getSettings() resolve must NOT clobber an immediate user toggle right after opening NewAgentDialog.
    await page.evaluate(() => {
      window.__herdrUiTest?.setHerdrSettings({
        suppressWhenHerdrFrontmost: true,
        bypassPermissionsByDefault: false,
        notifyOnTurnComplete: true,
        mutedTerminals: [],
        mutedSpaces: [],
      })
      window.__herdrUiTest?.setDeferNextGetSettings(true)
    })
    await agentsSection
      .getByRole('button', { name: 'New agent', exact: true })
      .click()
    await newAgentDlg.waitFor()
    expect(await dlgBypassSwitch.getAttribute('aria-checked')).toBe('false')
    await dlgBypassSwitch.click()
    expect(await dlgBypassSwitch.getAttribute('aria-checked')).toBe('true')
    await page.evaluate(() => window.__herdrUiTest?.resolvePendingGetSettings())
    await settleFrames(page)
    expect(await dlgBypassSwitch.getAttribute('aria-checked')).toBe('true')
    await newAgentDlg.getByRole('button', { name: 'Cancel' }).click()
    await newAgentDlg.waitFor({ state: 'hidden' })

    // 7. Tier 2 unbound terminal (t2) has strict single input (zero Composer), zero Observe/Interactive toggle, and single attach with unfocused resize guard.
    await agentsSection
      .getByRole('button', { name: /Audit diff parser/ })
      .click()
    await page
      .getByRole('heading', { name: 'Audit diff parser', exact: true })
      .waitFor()
    await page.getByRole('button', { name: 'Bind transcript' }).waitFor()
    await page
      .locator('[data-terminal-address="t2"][data-terminal-status="attached"]')
      .waitFor()
    expect(await page.locator('textarea[data-draft]').count()).toBe(0)
    expect(await page.getByRole('button', { name: 'Observe' }).count()).toBe(0)
    expect(
      await page.getByRole('button', { name: 'Interactive' }).count(),
    ).toBe(0)
    expect(await page.getByText('Click to interact').count()).toBe(0)
    const t2AttachesBefore = await page.evaluate(
      () =>
        window.__herdrUiTest?.attachCalls.filter((c) => c.terminal === 't2') ??
        [],
    )
    expect(t2AttachesBefore.length).toBeGreaterThanOrEqual(1)
    for (const call of t2AttachesBefore) {
      expect(call).toMatchObject({
        terminal: 't2',
        cols: 0,
        rows: 0,
        observe: false,
        resizeNotifications: true,
        resumed: true,
      })
    }
    // Resizing window while unfitted must NOT send RESIZE to herdr-core.
    await page.setViewportSize({ width: 1100, height: 760 })
    await settleFrames(page)
    expect(
      await page.evaluate(() =>
        window.__herdrUiTest?.resizeCalls.filter((c) => c.terminal === 't2'),
      ),
    ).toEqual([])
    await page.setViewportSize({ width: 1280, height: 800 })
    await settleFrames(page)

    // Clicking viewport focuses directly on the same attach handle (no reconnect, 0 RESIZE!) and forwards keystrokes + blur FOCUS(0).
    await page.getByRole('application', { name: 'Terminal' }).click()
    await page.keyboard.type('x')
    await settleFrames(page)
    const engagedState = await page.evaluate(() => ({
      attaches: window.__herdrUiTest?.attachCalls.filter(
        (c) => c.terminal === 't2',
      ).length,
      resizes:
        window.__herdrUiTest?.resizeCalls.filter((c) => c.terminal === 't2')
          .length ?? 0,
      focuses: window.__herdrUiTest?.focusCalls.filter(
        (c) => c.terminal === 't2',
      ),
      writes: window.__herdrUiTest?.writeCalls
        .filter((c) => c.terminal === 't2')
        .map((w) => w.data)
        .join(''),
    }))
    expect(engagedState.attaches).toBe(t2AttachesBefore.length)
    expect(engagedState.resizes).toBe(0)
    expect(engagedState.focuses).toEqual([{ terminal: 't2', focused: true }])
    expect(engagedState.writes).toBe('x')
    await page.evaluate(() => {
      ;(document.activeElement as HTMLElement | null)?.blur()
    })
    await settleFrames(page)
    // After blur, resizing window again must NOT send any new RESIZE.
    const resizesAfterBlur = await page.evaluate(
      () =>
        window.__herdrUiTest?.resizeCalls.filter((c) => c.terminal === 't2')
          .length ?? 0,
    )
    await page.setViewportSize({ width: 1120, height: 760 })
    await settleFrames(page)
    await page.setViewportSize({ width: 1280, height: 800 })
    await settleFrames(page)
    expect(
      await page.evaluate(
        () =>
          window.__herdrUiTest?.resizeCalls.filter((c) => c.terminal === 't2')
            .length ?? 0,
      ),
    ).toBe(resizesAfterBlur)
    expect(
      await page.evaluate(() =>
        window.__herdrUiTest?.focusCalls.filter((c) => c.terminal === 't2'),
      ),
    ).toEqual([
      { terminal: 't2', focused: true },
      { terminal: 't2', focused: false },
    ])

    // 8. Pure shell terminal (t30) selected via `>_ 2` Terminals Popover renders TerminalPane with zero Composer and zero Bind banner.
    await terminalsChip.click()
    await terminalsPopover.waitFor()
    await terminalsPopover.getByRole('button', { name: /zsh/ }).click()
    await terminalsPopover.waitFor({ state: 'hidden' })
    await page
      .locator('[data-terminal-address="t30"][data-terminal-status="attached"]')
      .waitFor()
    expect(await terminalsChip.getAttribute('data-has-active')).toBe('true')
    expect(await page.locator('textarea[data-draft]').count()).toBe(0)
    expect(
      await page.getByRole('button', { name: 'Bind transcript' }).count(),
    ).toBe(0)

    // 9. Blank GUI-first launch opens directly in GUI chat, shows calm empty state, auto-focuses Composer,
    // stays scrollable without top clipping at narrow 800x600 with drawer open, and supports starter pill clicks.
    await agentsSection
      .getByRole('button', { name: 'New agent', exact: true })
      .click()
    await newAgentDlg.waitFor()
    await newAgentDlg.getByLabel('Name').fill('fresh-chat')
    await newAgentDlg.getByRole('button', { name: 'Launch agent' }).click()
    await newAgentDlg.waitFor({ state: 'hidden' })
    await page
      .getByRole('heading', { name: 'fresh-chat', exact: true })
      .waitFor()
    await page.locator('[data-herdr-empty-stage="true"]').waitFor()
    await page
      .getByRole('heading', { name: 'Start with Claude', exact: true })
      .waitFor()
    expect(
      await page.locator('header [data-agent-icon="claude"]').count(),
    ).toBeGreaterThan(0)
    expect(
      await agentsSection.locator('[data-agent-icon="claude"]').count(),
    ).toBeGreaterThan(0)
    expect(await page.getByText(/\/btw/).count()).toBe(0)
    expect(await page.locator('main [data-terminal-address]').count()).toBe(0)
    const freshComposer = page.getByRole('textbox', {
      name: 'Message fresh-chat',
      exact: true,
    })
    await page.waitForFunction(
      () =>
        document.activeElement?.getAttribute('aria-label') ===
        'Message fresh-chat',
    )

    // Verify 800x600 narrow viewport with Changes drawer open never clips hero top or wrapped starter pills.
    await page.setViewportSize({ width: 800, height: 600 })
    await page.getByRole('button', { name: 'Changes', exact: true }).click()
    await page.getByRole('complementary', { name: 'Changes drawer' }).waitFor()
    await settleFrames(page)
    const emptyNarrowCheck = await page.evaluate(() => {
      const hero = document.querySelector('[data-herdr-empty-stage="true"]')
      const stage = hero?.parentElement?.parentElement
      const pill = [...document.querySelectorAll('main button')].find((b) =>
        b.textContent?.includes('Summarize this repository'),
      )
      if (!hero || !stage || !pill) {
        return { topClipped: true, pillOverflowY: 999 }
      }
      stage.scrollTop = 0
      const topClipped =
        hero.getBoundingClientRect().top < stage.getBoundingClientRect().top - 1
      const pillOverflowY = Math.max(0, pill.scrollHeight - pill.clientHeight)
      return { topClipped, pillOverflowY }
    })
    expect(emptyNarrowCheck).toEqual({ topClipped: false, pillOverflowY: 0 })
    await page
      .getByRole('button', { name: 'Close drawer', exact: true })
      .click()
    await page.setViewportSize({ width: 1280, height: 800 })
    await settleFrames(page)

    // Clicking a starter prompt pill sends it directly and docks out of empty launch stage.
    await page
      .getByRole('button', { name: 'Review the current git diff', exact: true })
      .click()
    await page
      .getByText('Review the current git diff', { exact: true })
      .waitFor()
    expect(await page.locator('[data-herdr-empty-stage="true"]').count()).toBe(
      0,
    )
    // Once transcript echoes the user message + reply, optimistic entry clears cleanly (no duplicate user bubble).
    await page.evaluate(() => {
      window.__herdrUiTest?.emitTranscript({
        terminal: 't51',
        binding: {
          kind: 'file',
          engine: 'claude',
          sessionId: 'sess-51',
          source: 'label',
        },
        messages: [
          {
            id: 'u1',
            sessionId: 'sess-51',
            role: 'user',
            text: 'Review the current git diff',
            createdAt: '2026-12-17T15:01:00.000Z',
          },
          {
            id: 'a1',
            sessionId: 'sess-51',
            role: 'assistant',
            text: 'Here is the summary.',
            createdAt: '2026-12-17T15:01:05.000Z',
          },
        ],
        hasEarlier: false,
        totalLines: 2,
      })
    })
    await page.getByText('Here is the summary.', { exact: true }).waitFor()
    expect(
      await page
        .getByText('Review the current git diff', { exact: true })
        .count(),
    ).toBe(1)
    expect(await freshComposer.isVisible()).toBe(true)

    // 10. Launching a pi agent with a first message from Home renders the optimistic bubble immediately in GUI chat.
    await sidebar.getByRole('button', { name: 'Home', exact: true }).click()
    await page.getByRole('combobox', { name: 'Project' }).click()
    await page.getByRole('option', { name: 'pi · Herdr', exact: true }).click()
    const homePiComposer = page.getByRole('textbox', {
      name: 'Start a pi session…',
      exact: true,
    })
    await homePiComposer.fill('Inspect parser diffs')
    await homePiComposer.press('Enter')
    await page.getByText('Inspect parser diffs', { exact: true }).waitFor()
    expect(await page.locator('main [data-terminal-address]').count()).toBe(0)
    await page.evaluate(() => {
      window.__herdrUiTest?.emitTranscript({
        terminal: 't52',
        binding: {
          kind: 'file',
          engine: 'pi',
          sessionId: 'sess-52',
          source: 'label',
        },
        messages: [
          {
            id: 'pu1',
            sessionId: 'sess-52',
            role: 'user',
            text: 'Inspect parser diffs',
            createdAt: '2026-12-17T15:02:00.000Z',
          },
          {
            id: 'pa1',
            sessionId: 'sess-52',
            role: 'assistant',
            text: 'Parser diffs look clean.',
            createdAt: '2026-12-17T15:02:05.000Z',
          },
        ],
        hasEarlier: false,
        totalLines: 2,
      })
    })
    await page.getByText('Parser diffs look clean.', { exact: true }).waitFor()
    expect(
      await page.getByText('Inspect parser diffs', { exact: true }).count(),
    ).toBe(1)

    // 11. Revisiting pr-audit (t50) after navigating away does NOT re-enter stale Terminal mode or show stale launch alert.
    await agentsSection.getByRole('button', { name: /pr-audit/ }).click()
    await page.getByRole('heading', { name: 'pr-audit', exact: true }).waitFor()
    await settleFrames(page)
    expect(
      await page.locator('[data-herdr-terminal-stage="true"]').count(),
    ).toBe(0)
    expect(
      await page
        .getByRole('alert')
        .filter({ hasText: /First message was not delivered/ })
        .count(),
    ).toBe(0)

    // 11b. 4A instant optimistic send feedback: scrolled-up conversation jumps to bottom on send,
    // and attachment send shows optimistic bubble IMMEDIATELY before `put` resolves and rolls back cleanly on `put` failure.
    await agentsSection
      .getByRole('button', { name: /Fix OAuth refresh race/ })
      .click()
    await page
      .getByRole('heading', { name: 'Fix OAuth refresh race', exact: true })
      .waitFor()
    // Emit a long transcript so the conversation overflows and can be scrolled up.
    await page.evaluate(() => {
      const many = Array.from({ length: 24 }, (_, idx) => ({
        id: `long-${idx}`,
        sessionId: 'sess-oauth',
        role: idx % 2 === 0 ? 'user' : 'assistant',
        text: `History line ${idx + 1}: ${'context '.repeat(24)}`,
        createdAt: `2026-12-17T14:${String(10 + idx).padStart(2, '0')}:00.000Z`,
      }))
      window.__herdrUiTest?.emitTranscript({
        terminal: 'buildbox/t10',
        binding: {
          kind: 'file',
          engine: 'claude',
          sessionId: 'sess-oauth',
          source: 'pid',
        },
        messages: many,
        model: 'claude-sonnet-4-6',
        hasEarlier: false,
        totalLines: many.length,
      })
    })
    await page.getByText('History line 24:', { exact: false }).waitFor()
    await settleFrames(page)
    // Scroll to the very top of the conversation so follow=false.
    const scrolledMetrics = await page.evaluate(() => {
      const box = document.querySelector(
        'section[aria-label="Transcript for Fix OAuth refresh race"]',
      ) as HTMLElement | null
      if (!box) return { maxScroll: 0, topAfter: -1 }
      box.scrollTop = 0
      box.dispatchEvent(new Event('scroll'))
      return {
        maxScroll: box.scrollHeight - box.clientHeight,
        topAfter: box.scrollTop,
      }
    })
    expect(scrolledMetrics.maxScroll).toBeGreaterThan(100)
    expect(scrolledMetrics.topAfter).toBe(0)

    // Defer `put`, attach a file, send -> optimistic bubble + compact chip MUST appear cleanly on Frame 0
    // with ZERO `Sending…` / `Waiting for idle…` clutter AND scroll snaps to bottom!
    const sendCountBefore = await page.evaluate(
      () => window.__herdrUiTest?.sendCalls.length ?? 0,
    )
    await page.evaluate(() => window.__herdrUiTest?.setDeferNextPut(true))
    await page.getByRole('button', { name: 'Attach image or file' }).click()
    await page.getByText('note.txt', { exact: true }).waitFor()
    const scrollComposer = page.getByRole('textbox', {
      name: 'Message Fix OAuth refresh race',
      exact: true,
    })
    await scrollComposer.fill('Upload while scrolled up')
    await scrollComposer.press('Enter')

    const optRow = page
      .locator('[data-optimistic="true"]')
      .filter({ hasText: 'Upload while scrolled up' })
    await optRow.waitFor()
    await optRow
      .locator('[data-herdr-attachment-chip="true"]')
      .filter({ hasText: 'note.txt' })
      .waitFor()
    expect(await page.getByText('Sending…').count()).toBe(0)
    expect(await page.getByText('Waiting for idle…').count()).toBe(0)
    // `terminal.send` has NOT been called yet because `put` is still pending!
    expect(
      await page.evaluate(() => window.__herdrUiTest?.sendCalls.length ?? 0),
    ).toBe(sendCountBefore)
    await settleFrames(page)
    const distFromBottom = await page.evaluate(() => {
      const box = document.querySelector(
        'section[aria-label="Transcript for Fix OAuth refresh race"]',
      ) as HTMLElement | null
      if (!box) return 999
      return Math.round(box.scrollHeight - box.clientHeight - box.scrollTop)
    })
    expect(distFromBottom).toBeLessThanOrEqual(8)

    // Rejecting `put` rolls back the optimistic bubble + chip cleanly and shows an alert.
    await page.evaluate(() =>
      window.__herdrUiTest?.rejectPendingPut('Upload rejected in test'),
    )
    await page
      .getByRole('alert')
      .filter({ hasText: /Upload rejected in test/ })
      .waitFor()
    expect(
      await page
        .locator('[data-optimistic="true"]')
        .filter({ hasText: 'Upload while scrolled up' })
        .count(),
    ).toBe(0)

    // Opening Agents `+` while viewing a remote agent (buildbox/t10) defaults Space to that active agent's space (api-server on buildbox).
    await agentsSection
      .getByRole('button', { name: 'New agent', exact: true })
      .click()
    await newAgentDlg.waitFor()
    await newAgentDlg
      .getByText('Opens a new tab in this space on buildbox · /srv/api', {
        exact: true,
      })
      .waitFor()
    expect(await spaceCombo.textContent()).toContain('api-server')
    expect(await spaceCombo.textContent()).toContain('buildbox')
    await page.keyboard.press('Escape')
    await newAgentDlg.waitFor({ state: 'hidden' })

    // 11c. 5A compact attachment chips on persisted Herdr upload paths + 3A auto-load on upward scroll,
    // cross-page split-turn anchor stability, quiet delayed spinner, and inline error retry.
    const uploadedImgPath =
      '/Users/dev/.local/state/herdr-core/default/files/t10/image-8.png'
    await page.evaluate((imgPath) => {
      const tailMessages = [
        {
          id: 'split-step-2',
          sessionId: 'sess-oauth',
          role: 'assistant',
          text: 'Running checks on trailing step.',
          tools: [
            {
              id: 'tc-split-2',
              name: 'run_command',
              input: { CommandLine: 'bun test' },
              output: 'ok',
              status: 'done',
            },
          ],
          blocks: [
            { type: 'text', text: 'Running checks on trailing step.' },
            { type: 'tool', id: 'tc-split-2' },
          ],
          createdAt: '2026-12-17T14:20:02.000Z',
        },
        {
          id: 'split-step-3',
          sessionId: 'sess-oauth',
          role: 'assistant',
          text: 'Anchor target answer after split step.',
          blocks: [
            { type: 'text', text: 'Anchor target answer after split step.' },
          ],
          createdAt: '2026-12-17T14:20:05.000Z',
        },
        ...Array.from({ length: 22 }, (_, idx) => ({
          id: `tail-msg-${idx}`,
          sessionId: 'sess-oauth',
          role: idx % 2 === 0 ? 'user' : 'assistant',
          text:
            idx === 20
              ? `Inspect screenshot\n${imgPath}`
              : `Tail line ${idx + 1}: ${'context '.repeat(24)}`,
          createdAt: `2026-12-17T14:${String(21 + idx).padStart(2, '0')}:00.000Z`,
        })),
      ]
      window.__herdrUiTest?.emitTranscript({
        terminal: 'buildbox/t10',
        binding: {
          kind: 'file',
          engine: 'claude',
          sessionId: 'sess-oauth',
          source: 'pid',
        },
        messages: tailMessages,
        model: 'claude-sonnet-4-6',
        hasEarlier: true,
        totalLines: 60,
      })
    }, uploadedImgPath)

    // Compact chip renders cleanly for persisted upload path (never raw path in bubble text) and copies full path on click.
    const imgChip = page.locator(
      `[data-herdr-attachment-chip="true"][data-attachment-path="${uploadedImgPath}"]`,
    )
    await imgChip.waitFor()
    expect(await imgChip.textContent()).toBe('image-8.png')
    expect(await imgChip.getAttribute('title')).toBe(uploadedImgPath)
    expect(await imgChip.getAttribute('data-attachment-kind')).toBe('image')
    expect(
      await page
        .locator('.vela-bubble')
        .filter({ hasText: uploadedImgPath })
        .count(),
    ).toBe(0)
    await imgChip.click()
    expect(
      await page.evaluate(() => window.__herdrUiTest?.copiedTexts.at(-1)),
    ).toBe(uploadedImgPath)
    expect(await imgChip.getAttribute('data-copied')).toBe('true')

    // Zero manual Load earlier button AND zero auto-load calls while bottom-anchored (`follow === true`).
    await settleFrames(page)
    expect(
      await page.getByRole('button', { name: 'Load earlier' }).count(),
    ).toBe(0)
    expect(
      await page.evaluate(
        () => window.__herdrUiTest?.loadEarlierCalls.length ?? 0,
      ),
    ).toBe(0)

    // Scroll up within 600px of top -> triggers automatic loadEarlier once (deduplicated while in-flight),
    // shows quiet delayed hairline spinner while uncached, and preserves anchor across split-turn merge!
    await page.evaluate(() =>
      window.__herdrUiTest?.setDeferNextLoadEarlier(true),
    )
    const preAnchorTop = await page.evaluate(() => {
      const box = document.querySelector(
        'section[aria-label="Transcript for Fix OAuth refresh race"]',
      ) as HTMLElement | null
      if (!box) return -1
      box.scrollTop = 10
      box.dispatchEvent(new Event('scroll'))
      // Second scroll while in-flight must NOT fire a duplicate call.
      box.scrollTop = 5
      box.dispatchEvent(new Event('scroll'))
      const row = box.querySelector('[data-reading-id="split-step-2"]')
      const p = row?.querySelector('[data-reading-text] p')
      return p ? Math.round(p.getBoundingClientRect().top) : -1
    })
    expect(preAnchorTop).toBeGreaterThan(0)
    expect(
      await page.evaluate(
        () => window.__herdrUiTest?.loadEarlierCalls.length ?? 0,
      ),
    ).toBe(1)
    await page.locator('[data-loading-earlier="true"]').waitFor()
    await page.getByText('Loading earlier…', { exact: true }).waitFor()

    // Resolve earlier page prepending older messages + `split-step-1` (merges with `split-step-2` + `split-step-3` -> id changes to `split-step-1`).
    await page.evaluate((imgPath) => {
      const earlierMessages = [
        ...Array.from({ length: 13 }, (_, idx) => ({
          id: `earlier-msg-${idx}`,
          sessionId: 'sess-oauth',
          role: idx % 2 === 0 ? 'user' : 'assistant',
          text: `Earlier history ${idx + 1}: ${'older '.repeat(26)}`,
          createdAt: `2026-12-17T14:${String(1 + idx).padStart(2, '0')}:00.000Z`,
        })),
        {
          id: 'split-step-1',
          sessionId: 'sess-oauth',
          role: 'assistant',
          text: 'Inspecting files in prepended step.',
          tools: [
            {
              id: 'tc-split-1',
              name: 'read_file',
              input: { Path: '/repo/auth.ts' },
              output: 'ok',
              status: 'done',
            },
          ],
          blocks: [
            { type: 'text', text: 'Inspecting files in prepended step.' },
            { type: 'tool', id: 'tc-split-1' },
          ],
          createdAt: '2026-12-17T14:20:00.000Z',
        },
        {
          id: 'split-step-2',
          sessionId: 'sess-oauth',
          role: 'assistant',
          text: 'Running checks on trailing step.',
          tools: [
            {
              id: 'tc-split-2',
              name: 'run_command',
              input: { CommandLine: 'bun test' },
              output: 'ok',
              status: 'done',
            },
          ],
          blocks: [
            { type: 'text', text: 'Running checks on trailing step.' },
            { type: 'tool', id: 'tc-split-2' },
          ],
          createdAt: '2026-12-17T14:20:02.000Z',
        },
        {
          id: 'split-step-3',
          sessionId: 'sess-oauth',
          role: 'assistant',
          text: 'Anchor target answer after split step.',
          blocks: [
            { type: 'text', text: 'Anchor target answer after split step.' },
          ],
          createdAt: '2026-12-17T14:20:05.000Z',
        },
        ...Array.from({ length: 22 }, (_, idx) => ({
          id: `tail-msg-${idx}`,
          sessionId: 'sess-oauth',
          role: idx % 2 === 0 ? 'user' : 'assistant',
          text:
            idx === 20
              ? `Inspect screenshot\n${imgPath}`
              : `Tail line ${idx + 1}: ${'context '.repeat(24)}`,
          createdAt: `2026-12-17T14:${String(21 + idx).padStart(2, '0')}:00.000Z`,
        })),
      ]
      window.__herdrUiTest?.resolvePendingLoadEarlier({
        terminal: 'buildbox/t10',
        binding: {
          kind: 'file',
          engine: 'claude',
          sessionId: 'sess-oauth',
          source: 'pid',
        },
        messages: earlierMessages,
        model: 'claude-sonnet-4-6',
        hasEarlier: true,
        totalLines: 60,
      })
    }, uploadedImgPath)

    await page
      .locator('[data-reading-id="split-step-1"][data-reading-ids]')
      .waitFor()
    await settleFrames(page)
    expect(await page.locator('[data-loading-earlier="true"]').count()).toBe(0)
    const postAnchorMetrics = await page.evaluate(() => {
      const box = document.querySelector(
        'section[aria-label="Transcript for Fix OAuth refresh race"]',
      ) as HTMLElement | null
      const row = box?.querySelector('[data-reading-id="split-step-1"]')
      const p = row?.querySelector('[data-reading-text] p')
      return {
        scrollTop: box ? Math.round(box.scrollTop) : -1,
        anchorTop: p ? Math.round(p.getBoundingClientRect().top) : -1,
      }
    })
    expect(postAnchorMetrics.scrollTop).toBeGreaterThan(600)
    expect(
      Math.abs(postAnchorMetrics.anchorTop - preAnchorTop),
    ).toBeLessThanOrEqual(4)

    // Scroll near top again -> simulate earlier load failure -> shows Retry loading earlier and pauses auto-retry.
    await page.evaluate(() =>
      window.__herdrUiTest?.setDeferNextLoadEarlier(true),
    )
    await page.evaluate(() => {
      const box = document.querySelector(
        'section[aria-label="Transcript for Fix OAuth refresh race"]',
      ) as HTMLElement | null
      if (!box) return
      box.scrollTop = 40
      box.dispatchEvent(new Event('scroll'))
    })
    expect(
      await page.evaluate(
        () => window.__herdrUiTest?.loadEarlierCalls.length ?? 0,
      ),
    ).toBe(2)
    await page.evaluate(() =>
      window.__herdrUiTest?.rejectPendingLoadEarlier('Remote SSH timeout'),
    )
    await page
      .locator('[data-load-earlier-error="true"]')
      .filter({ hasText: 'Remote SSH timeout' })
      .waitFor()
    const retryEarlierBtn = page.getByRole('button', {
      name: 'Retry loading earlier',
      exact: true,
    })
    await retryEarlierBtn.waitFor()
    // Further upward scroll while errored must NOT spin auto-retries.
    await page.evaluate(() => {
      const box = document.querySelector(
        'section[aria-label="Transcript for Fix OAuth refresh race"]',
      ) as HTMLElement | null
      if (!box) return
      box.scrollTop = 10
      box.dispatchEvent(new Event('scroll'))
    })
    await settleFrames(page)
    expect(
      await page.evaluate(
        () => window.__herdrUiTest?.loadEarlierCalls.length ?? 0,
      ),
    ).toBe(2)
    // Clicking Retry loading earlier invokes loadEarlierTranscript and clears the error cleanly.
    await page.evaluate(() =>
      window.__herdrUiTest?.setDeferNextLoadEarlier(true),
    )
    await retryEarlierBtn.click()
    expect(
      await page.evaluate(
        () => window.__herdrUiTest?.loadEarlierCalls.length ?? 0,
      ),
    ).toBe(3)
    await page.evaluate(() => {
      window.__herdrUiTest?.resolvePendingLoadEarlier({
        terminal: 'buildbox/t10',
        binding: {
          kind: 'file',
          engine: 'claude',
          sessionId: 'sess-oauth',
          source: 'pid',
        },
        messages: [
          {
            id: 'oldest-1',
            sessionId: 'sess-oauth',
            role: 'user',
            text: 'Earliest prompt.',
            createdAt: '2026-12-17T14:00:00.000Z',
          },
        ],
        model: 'claude-sonnet-4-6',
        hasEarlier: false,
        totalLines: 60,
      })
    })
    await page.getByText('Earliest prompt.', { exact: true }).waitFor()
    expect(await page.locator('[data-load-earlier-error="true"]').count()).toBe(
      0,
    )

    // 11c-img. Herdr image attachment thumbnails, click-to-lightbox, graceful pill fallback,
    // non-image PDF pill, and Frame-0 optimistic -> committed zero-flash handoff.
    const tinyPngBase64 =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC'
    const tinyPngDataUrl = `data:image/png;base64,${tinyPngBase64}`
    const availableImgPath =
      '/Users/dev/.local/state/herdr-core/default/files/t10/preview-ok.png'
    const missingImgPath =
      '/Users/dev/.local/state/herdr-core/default/files/t10/expired-shot.png'
    const reportPdfPath =
      '/Users/dev/.local/state/herdr-core/default/files/t10/design-spec.pdf'
    const optimisticImgPath =
      '/Users/dev/.local/state/herdr-core/default/files/t10/pasted-shot.png'

    await page.evaluate(
      ({ okPath, missingPath, pdfPath, dataUrl }) => {
        window.__herdrUiTest?.setAttachmentImage(okPath, dataUrl)
        window.__herdrUiTest?.setAttachmentImage(missingPath, undefined)
        window.__herdrUiTest?.emitTranscript({
          terminal: 'buildbox/t10',
          binding: {
            kind: 'file',
            engine: 'claude',
            sessionId: 'sess-oauth',
            source: 'pid',
          },
          messages: [
            {
              id: 'img-preview-msg',
              sessionId: 'sess-oauth',
              role: 'user',
              text: [
                'Check all three attachments',
                okPath,
                missingPath,
                pdfPath,
              ].join('\n'),
              createdAt: '2026-12-17T14:55:00.000Z',
            },
          ],
          model: 'claude-sonnet-4-6',
          hasEarlier: false,
          totalLines: 1,
        })
      },
      {
        okPath: availableImgPath,
        missingPath: missingImgPath,
        pdfPath: reportPdfPath,
        dataUrl: tinyPngDataUrl,
      },
    )

    // Available PNG renders thumbnail `<img>`, opens Radix lightbox dialog on click, and closes on Escape.
    const previewCard = page.locator(
      `[data-herdr-attachment-image="true"][data-attachment-path="${availableImgPath}"]`,
    )
    const previewImg = previewCard.locator('img[alt="preview-ok.png"]')
    await previewImg.waitFor()
    await previewCard
      .getByRole('button', { name: 'View preview-ok.png' })
      .click()
    const lightbox = page.getByRole('dialog', { name: 'preview-ok.png' })
    await lightbox.waitFor()
    await lightbox.locator('img[alt="preview-ok.png"]').waitFor()
    await page.keyboard.press('Escape')
    await lightbox.waitFor({ state: 'hidden' })

    // Missing/expired PNG gracefully falls back to a copy-path pill (zero broken "Image unavailable" box).
    const fallbackPill = page.locator(
      `[data-herdr-attachment-chip="true"][data-attachment-path="${missingImgPath}"]`,
    )
    await fallbackPill.waitFor()
    expect(await fallbackPill.textContent()).toBe('expired-shot.png')
    expect(await page.getByText('Image unavailable').count()).toBe(0)

    // Non-image PDF renders directly as a file pill without ever calling `readAttachmentImage`.
    const pdfPill = page.locator(
      `[data-herdr-attachment-chip="true"][data-attachment-path="${reportPdfPath}"]`,
    )
    await pdfPill.waitFor()
    expect(await pdfPill.getAttribute('data-attachment-kind')).toBe('file')
    const pdfCalls = await page.evaluate(
      (pdf) =>
        window.__herdrUiTest?.readAttachmentImageCalls.filter(
          (call) => call.path === pdf,
        ).length ?? 0,
      reportPdfPath,
    )
    expect(pdfCalls).toBe(0)

    // Frame-0 optimistic image send: thumbnail appears BEFORE `put` resolves and hands off
    // to the committed transcript message with zero thumbnail IPC fetch or loading blink.
    // Clear the restored `note.txt` draft attachment left over from the earlier rejected-put check.
    const leftoverRemove = page.getByRole('button', {
      name: 'Remove note.txt',
      exact: true,
    })
    if ((await leftoverRemove.count()) > 0) {
      await leftoverRemove.click()
    }
    await page.evaluate(
      ({ b64 }) => {
        window.__herdrUiTest?.setNextChosenFiles([
          {
            id: 'opt-img-1',
            name: 'pasted-shot.png',
            mimeType: 'image/png',
            size: 68,
            isImage: true,
            dataBase64: b64,
          },
        ])
        window.__herdrUiTest?.setDeferNextPut(true)
      },
      { b64: tinyPngBase64 },
    )
    await page.getByRole('button', { name: 'Attach image or file' }).click()
    await page.getByText('pasted-shot.png', { exact: true }).waitFor()
    const imgComposer = page.getByRole('textbox', {
      name: 'Message Fix OAuth refresh race',
      exact: true,
    })
    await imgComposer.fill('Optimistic screenshot check')
    await imgComposer.press('Enter')

    const optImgRow = page
      .locator('[data-optimistic="true"]')
      .filter({ hasText: 'Optimistic screenshot check' })
    await optImgRow.waitFor()
    const optThumb = optImgRow.locator(
      '[data-herdr-attachment-image="true"] img[alt="pasted-shot.png"]',
    )
    await optThumb.waitFor()
    expect(await optThumb.getAttribute('src')).toBe(tinyPngDataUrl)

    // Clicking the optimistic image while `put` is still pending opens the lightbox cleanly.
    await optImgRow
      .getByRole('button', { name: 'View pasted-shot.png' })
      .click()
    const optDialog = page.getByRole('dialog', { name: 'pasted-shot.png' })
    await optDialog.waitFor()
    await optDialog.locator('img[alt="pasted-shot.png"]').waitFor()
    await page.keyboard.press('Escape')
    await optDialog.waitFor({ state: 'hidden' })

    // Resolve `put` -> seeds warm preview cache before `send` -> committed transcript message renders `<img>`
    // immediately with zero thumbnail IPC call (`readAttachmentImage` not invoked for thumbnail).
    const sendCountBeforeOptImg = await page.evaluate(
      () => window.__herdrUiTest?.sendCalls.length ?? 0,
    )
    await page.evaluate((uploadedPath) => {
      window.__herdrUiTest?.resolvePendingPut({
        path: uploadedPath,
        bytes: 68,
      })
    }, optimisticImgPath)
    await page.waitForFunction(
      (prevCount) => (window.__herdrUiTest?.sendCalls.length ?? 0) > prevCount,
      sendCountBeforeOptImg,
    )
    await page.evaluate(
      ({ uploadedPath, okPath, missingPath, pdfPath }) => {
        window.__herdrUiTest?.emitTranscript({
          terminal: 'buildbox/t10',
          binding: {
            kind: 'file',
            engine: 'claude',
            sessionId: 'sess-oauth',
            source: 'pid',
          },
          messages: [
            {
              id: 'img-preview-msg',
              sessionId: 'sess-oauth',
              role: 'user',
              text: [
                'Check all three attachments',
                okPath,
                missingPath,
                pdfPath,
              ].join('\n'),
              createdAt: '2026-12-17T14:55:00.000Z',
            },
            {
              id: 'img-committed-msg',
              sessionId: 'sess-oauth',
              role: 'user',
              text: `Optimistic screenshot check\n${uploadedPath}`,
              createdAt: '2026-12-17T14:56:00.000Z',
            },
          ],
          model: 'claude-sonnet-4-6',
          hasEarlier: false,
          totalLines: 2,
        })
      },
      {
        uploadedPath: optimisticImgPath,
        okPath: availableImgPath,
        missingPath: missingImgPath,
        pdfPath: reportPdfPath,
      },
    )
    const committedImg = page.locator(
      `[data-herdr-attachment-image="true"][data-attachment-path="${optimisticImgPath}"] img[alt="pasted-shot.png"]`,
    )
    await committedImg.waitFor()
    expect(await committedImg.getAttribute('src')).toBe(tinyPngDataUrl)
    await settleFrames(page)
    const optimisticThumbIpcCalls = await page.evaluate(
      (uploadedPath) =>
        window.__herdrUiTest?.readAttachmentImageCalls.filter(
          (call) => call.path === uploadedPath && call.thumbnail === true,
        ).length ?? 0,
      optimisticImgPath,
    )
    expect(optimisticThumbIpcCalls).toBe(0)

    // 11d. Short non-scrollable page (`scrollHeight <= clientHeight + 4`) with `hasEarlier: true`:
    // zero unsolicited load on mount, quiet fallback appears, and upward wheel triggers auto-load cleanly.
    await page.evaluate(() => {
      window.__herdrUiTest?.emitTranscript({
        terminal: 'buildbox/t10',
        binding: {
          kind: 'file',
          engine: 'claude',
          sessionId: 'sess-oauth',
          source: 'pid',
        },
        messages: [
          {
            id: 'short-u1',
            sessionId: 'sess-oauth',
            role: 'user',
            text: 'Compact trailing turn',
            createdAt: '2026-12-17T14:58:00.000Z',
          },
          {
            id: 'short-a1',
            sessionId: 'sess-oauth',
            role: 'assistant',
            text: 'Short collapsed summary.',
            createdAt: '2026-12-17T14:59:00.000Z',
          },
        ],
        model: 'claude-sonnet-4-6',
        hasEarlier: true,
        totalLines: 240,
      })
    })
    await page.getByText('Short collapsed summary.', { exact: true }).waitFor()
    await settleFrames(page)
    // Non-scrollable short page must NOT fire unsolicited loadEarlier while idle,
    // and surfaces the quiet fallback link until scrollable.
    expect(
      await page.evaluate(
        () => window.__herdrUiTest?.loadEarlierCalls.length ?? 0,
      ),
    ).toBe(3)
    const nonScrollCheck = await page.evaluate(() => {
      const box = document.querySelector(
        'section[aria-label="Transcript for Fix OAuth refresh race"]',
      ) as HTMLElement | null
      return box ? box.scrollHeight <= box.clientHeight + 4 : false
    })
    expect(nonScrollCheck).toBe(true)
    await page.locator('[data-earlier-fallback="true"]').waitFor()

    // Explicit upward wheel gesture breaks follow and invokes loadEarlier immediately.
    await page.evaluate(() =>
      window.__herdrUiTest?.setDeferNextLoadEarlier(true),
    )
    await page.evaluate(() => {
      const box = document.querySelector(
        'section[aria-label="Transcript for Fix OAuth refresh race"]',
      ) as HTMLElement | null
      box?.dispatchEvent(
        new WheelEvent('wheel', { deltaY: -120, bubbles: true }),
      )
    })
    expect(
      await page.evaluate(
        () => window.__herdrUiTest?.loadEarlierCalls.length ?? 0,
      ),
    ).toBe(4)
    await page.evaluate(() => {
      const expanded = [
        ...Array.from({ length: 18 }, (_, idx) => ({
          id: `short-older-${idx}`,
          sessionId: 'sess-oauth',
          role: idx % 2 === 0 ? 'user' : 'assistant',
          text: `Loaded older turn ${idx + 1}: ${'history '.repeat(24)}`,
          createdAt: `2026-12-17T14:${String(10 + idx).padStart(2, '0')}:00.000Z`,
        })),
        {
          id: 'short-u1',
          sessionId: 'sess-oauth',
          role: 'user',
          text: 'Compact trailing turn',
          createdAt: '2026-12-17T14:58:00.000Z',
        },
        {
          id: 'short-a1',
          sessionId: 'sess-oauth',
          role: 'assistant',
          text: 'Short collapsed summary.',
          createdAt: '2026-12-17T14:59:00.000Z',
        },
      ]
      window.__herdrUiTest?.resolvePendingLoadEarlier({
        terminal: 'buildbox/t10',
        binding: {
          kind: 'file',
          engine: 'claude',
          sessionId: 'sess-oauth',
          source: 'pid',
        },
        messages: expanded,
        model: 'claude-sonnet-4-6',
        hasEarlier: true,
        totalLines: 240,
      })
    })
    await page.getByText('Loaded older turn 18:', { exact: false }).waitFor()
    await settleFrames(page)
    // Once scrollable again, the quiet fallback hides cleanly.
    expect(await page.locator('[data-earlier-fallback="true"]').count()).toBe(0)

    // 12. Desktop notification click navigation jumps directly to target agent.
    await page.evaluate(() => window.__herdrUiTest?.emitNavigate('t1'))
    await page
      .getByRole('heading', {
        name: 'Refactor sidebar navigation',
        exact: true,
      })
      .waitFor()

    // 13. Space `+` expands leftward of `>_ N` so the terminal chip stays 0px stationary on hover, passes `spaceId`, modal closes immediately on Frame 0, HerdrStartupCard steps through real stages + >8s Open Terminal escape hatch, Retry/Dismiss, and mid-launch switch-away.
    await page.evaluate(() => window.__herdrUiTest?.setDeferNextRun(true))
    const velaSpaceRow = agentsSection.locator(
      '[data-space-id="sp-vela"] [data-space-row="true"]',
    )
    const velaSpaceAdd = agentsSection.getByRole('button', {
      name: 'New agent in vela-app',
      exact: true,
    })
    await page.mouse.move(0, 0)
    await page.waitForFunction(() => {
      const add = document.querySelector<HTMLElement>(
        '[data-space-id="sp-vela"] button[aria-label="New agent in vela-app"]',
      )
      return add !== null && add.getBoundingClientRect().width < 0.5
    })
    const chipRightBeforeHover = await page.evaluate(() => {
      const chip = document.querySelector<HTMLElement>(
        '[data-terminals-chip="sp-vela"]',
      )
      return chip ? Math.round(chip.getBoundingClientRect().right) : null
    })
    await velaSpaceRow.hover()
    await page.waitForFunction(() => {
      const add = document.querySelector<HTMLElement>(
        '[data-space-id="sp-vela"] button[aria-label="New agent in vela-app"]',
      )
      return add !== null && add.getBoundingClientRect().width >= 19
    })
    const afterHoverLayout = await page.evaluate(() => {
      const chip = document.querySelector<HTMLElement>(
        '[data-terminals-chip="sp-vela"]',
      )
      const add = document.querySelector<HTMLElement>(
        '[data-space-id="sp-vela"] button[aria-label="New agent in vela-app"]',
      )
      if (!chip || !add) return null
      const chipRect = chip.getBoundingClientRect()
      const addRect = add.getBoundingClientRect()
      return {
        chipRight: Math.round(chipRect.right),
        addLeftOfChip: addRect.right <= chipRect.left + 1,
      }
    })
    expect(chipRightBeforeHover).not.toBeNull()
    expect(afterHoverLayout).toEqual({
      chipRight: chipRightBeforeHover,
      addLeftOfChip: true,
    })
    await velaSpaceAdd.click()
    await newAgentDlg.waitFor()
    await newAgentDlg
      .getByText('Opens a new tab in this space · /fixture/vela', {
        exact: true,
      })
      .waitFor()
    expect(await spaceCombo.textContent()).toContain('vela-app')
    expect(await spaceCombo.textContent()).toContain('This computer')
    expect(await newAgentDlg.getByLabel('Folder').count()).toBe(0)
    await newAgentDlg.getByLabel('Name').fill('staged-run')
    await newAgentDlg
      .getByLabel('First message')
      .fill('Walk through startup stages')
    await newAgentDlg.getByRole('button', { name: 'Launch agent' }).click()
    // Modal closes immediately on Frame 0 while `run` is still deferred!
    await newAgentDlg.waitFor({ state: 'hidden' })
    await page.locator('[data-herdr-startup-card="opening"]').waitFor()
    await page
      .locator('[data-startup-prompt="true"]')
      .filter({ hasText: 'Walk through startup stages' })
      .waitFor()
    expect(
      await page.evaluate(() => window.__herdrUiTest?.runCalls.at(-1)),
    ).toEqual({
      argv: ['claude', '--', 'Walk through startup stages'],
      keep: true,
      cwd: '/fixture/vela',
      name: 'staged-run',
      spaceId: 'sp-vela',
      bypassPermissions: false,
    })
    await captureThemePair(page, shotDir, 'startup-card')

    // Resolve `run` with booting terminal (`status: null`, `first_message: null`) -> advances to `starting`!
    await page.evaluate(() =>
      window.__herdrUiTest?.resolvePendingRun({
        status: null,
        first_message: null,
      }),
    )
    const startingCard = page.locator('[data-herdr-startup-card="starting"]')
    await startingCard.waitFor()
    expect(
      await startingCard
        .locator('[data-step-id="opening"]')
        .getAttribute('data-step-state'),
    ).toBe('done')
    expect(
      await startingCard
        .locator('[data-step-id="starting"]')
        .getAttribute('data-step-state'),
    ).toBe('active')
    expect(
      await startingCard.getByRole('button', { name: 'Open Terminal' }).count(),
    ).toBe(0)

    // Terminal reports idle readiness -> advances to `sending`!
    await page.evaluate(() =>
      window.__herdrUiTest?.emitTerminalPatch('t53', {
        status: { state: 'idle', app: 'claude' },
      }),
    )
    const sendingCard = page.locator('[data-herdr-startup-card="sending"]')
    await sendingCard.waitFor()
    expect(
      await sendingCard
        .locator('[data-step-id="starting"]')
        .getAttribute('data-step-state'),
    ).toBe('done')
    expect(
      await sendingCard
        .locator('[data-step-id="sending"]')
        .getAttribute('data-step-state'),
    ).toBe('active')

    // Advance wall clock > 8s and wait for real 1s interval tick -> quiet Open Terminal escape hatch switches main stage to Terminal mode!
    await page.evaluate(() => window.__herdrUiTest?.advanceClockMs(9_000))
    const openTermBtn = sendingCard.getByRole('button', {
      name: 'Open Terminal',
    })
    await openTermBtn.waitFor({ timeout: 3_000 })
    await openTermBtn.click()
    await page.locator('[data-herdr-terminal-stage="true"]').waitFor()
    await page
      .getByRole('radiogroup', { name: 'View mode' })
      .getByText('Chat', { exact: true })
      .click()
    await page.evaluate(() => window.__herdrUiTest?.resetClockMs())

    // First assistant message arrives -> HerdrStartupCard disappears cleanly!
    await page.evaluate(() => {
      window.__herdrUiTest?.emitTranscript({
        terminal: 't53',
        binding: {
          kind: 'file',
          engine: 'claude',
          sessionId: 'sess-53',
          source: 'label',
        },
        messages: [
          {
            id: 'su1',
            sessionId: 'sess-53',
            role: 'user',
            text: 'Walk through startup stages',
            createdAt: '2026-12-18T00:01:00.000Z',
          },
          {
            id: 'sa1',
            sessionId: 'sess-53',
            role: 'assistant',
            text: 'Startup complete and ready.',
            createdAt: '2026-12-18T00:01:05.000Z',
          },
        ],
        hasEarlier: false,
        totalLines: 2,
      })
    })
    await page
      .getByText('Startup complete and ready.', { exact: true })
      .waitFor()
    expect(await page.locator('[data-herdr-startup-card]').count()).toBe(0)

    // Blank launch (no first message) renders HerdrStartupCard while booting (NOT HerdrEmptyStage),
    // then hands off cleanly to HerdrEmptyStage once the agent reports idle readiness.
    await page.evaluate(() => window.__herdrUiTest?.setDeferNextRun(true))
    await agentsSection
      .getByRole('button', { name: 'New agent', exact: true })
      .click()
    await newAgentDlg.waitFor()
    await newAgentDlg.getByLabel('Name').fill('booting-empty')
    await newAgentDlg.getByRole('button', { name: 'Launch agent' }).click()
    await page.locator('[data-herdr-startup-card="opening"]').waitFor()
    expect(await page.locator('[data-herdr-empty-stage="true"]').count()).toBe(
      0,
    )
    await page.evaluate(() =>
      window.__herdrUiTest?.resolvePendingRun({
        status: null,
        first_message: null,
      }),
    )
    await page.locator('[data-herdr-startup-card="starting"]').waitFor()
    expect(await page.locator('[data-herdr-empty-stage="true"]').count()).toBe(
      0,
    )
    const bootingAddr = await page
      .locator('[data-herdr-terminal]')
      .getAttribute('data-herdr-terminal')
    expect(bootingAddr).toBeTruthy()
    await page.evaluate((addr) => {
      window.__herdrUiTest?.emitTerminalPatch(addr!, {
        status: { state: 'idle', app: 'claude' },
      })
    }, bootingAddr)
    await page.locator('[data-herdr-empty-stage="true"]').waitFor()
    expect(await page.locator('[data-herdr-startup-card]').count()).toBe(0)

    // Launch failure during opening shows inline error + Retry + Dismiss.
    await page.evaluate(() => window.__herdrUiTest?.setDeferNextRun(true))
    await agentsSection
      .getByRole('button', { name: 'New agent', exact: true })
      .click()
    await newAgentDlg.waitFor()
    await newAgentDlg.getByLabel('Name').fill('fail-launch')
    await newAgentDlg.getByRole('button', { name: 'Launch agent' }).click()
    await page.locator('[data-herdr-startup-card="opening"]').waitFor()
    await page.evaluate(() =>
      window.__herdrUiTest?.rejectPendingRun('herdr-core timed out'),
    )
    const failedCard = page.locator('[data-herdr-startup-card="failed"]')
    await failedCard.waitFor()
    await failedCard
      .getByRole('alert')
      .filter({ hasText: 'herdr-core timed out' })
      .waitFor()
    // Retry re-enters opening stage cleanly and rapid double-click on Retry spawns only ONCE!
    const runCountBeforeRetry = await page.evaluate(
      () => window.__herdrUiTest?.runCalls.length ?? 0,
    )
    await page.evaluate(() => window.__herdrUiTest?.setDeferNextRun(true))
    await failedCard.getByRole('button', { name: 'Retry' }).evaluate((btn) => {
      ;(btn as HTMLButtonElement).click()
      ;(btn as HTMLButtonElement).click()
    })
    await page.locator('[data-herdr-startup-card="opening"]').waitFor()
    expect(
      await page.evaluate(() => window.__herdrUiTest?.runCalls.length ?? 0),
    ).toBe(runCountBeforeRetry + 1)
    await page.evaluate(() =>
      window.__herdrUiTest?.rejectPendingRun('still offline'),
    )
    await failedCard.waitFor()
    await failedCard.getByRole('button', { name: 'Dismiss' }).click()
    await page
      .getByRole('heading', { name: 'Two things need you', exact: true })
      .waitFor()

    // Unbound Tier-2 template launch with initial prompt drops cleanly out of HerdrStartupCard into TerminalPane!
    await agentsSection
      .getByRole('button', { name: 'New agent', exact: true })
      .click()
    await newAgentDlg.waitFor()
    await newAgentDlg
      .getByRole('combobox', { name: 'Agent / Template' })
      .click()
    await page
      .getByRole('option', { name: /reviewer · Read-only reviewer/ })
      .click()
    await newAgentDlg.getByLabel('Name').fill('tpl-review')
    await newAgentDlg.getByLabel('First message').fill('Audit template launch')
    await newAgentDlg.getByRole('button', { name: 'Launch agent' }).click()
    await newAgentDlg.waitFor({ state: 'hidden' })
    await page
      .getByRole('heading', { name: 'tpl-review', exact: true })
      .waitFor()
    await page.locator('[data-terminal-status="attached"]').waitFor()
    expect(await page.locator('[data-herdr-startup-card]').count()).toBe(0)

    // Switching away mid-launch cleans up timer and NEVER hijacks navigation when run later resolves!
    const intervalsBeforeLaunch = await page.evaluate(
      () => window.__herdrUiTest?.activeIntervalCount() ?? 0,
    )
    await page.evaluate(() => window.__herdrUiTest?.setDeferNextRun(true))
    await agentsSection
      .getByRole('button', { name: 'New agent', exact: true })
      .click()
    await newAgentDlg.waitFor()
    await newAgentDlg.getByLabel('Name').fill('abandoned-run')
    await newAgentDlg.getByRole('button', { name: 'Launch agent' }).click()
    await page.locator('[data-herdr-startup-card="opening"]').waitFor()
    // Switch away to t1 while launch is still in flight.
    await agentsSection
      .getByRole('button', { name: /Refactor sidebar navigation/ })
      .click()
    await page
      .getByRole('heading', {
        name: 'Refactor sidebar navigation',
        exact: true,
      })
      .waitFor()
    await settleFrames(page)
    expect(
      await page.evaluate(
        () => window.__herdrUiTest?.activeIntervalCount() ?? 999,
      ),
    ).toBeLessThanOrEqual(intervalsBeforeLaunch)
    // Late resolution must NOT hijack navigation away from t1!
    await page.evaluate(() => window.__herdrUiTest?.resolvePendingRun())
    await settleFrames(page)
    await page
      .getByRole('heading', {
        name: 'Refactor sidebar navigation',
        exact: true,
      })
      .waitFor()
    expect(
      await page
        .getByRole('heading', { name: 'abandoned-run', exact: true })
        .count(),
    ).toBe(0)

    // 14. Terminal-only workspace renders no dead chevron; clicking either the workspace row or `>_ 1` opens the popover directly,
    // and its `+` button still launches an AI agent prefilled with that workspace folder.
    await page.evaluate(
      (term) => window.__herdrUiTest?.addTerminal(term),
      baseTerminal('t99', {
        title: 'ops-shell',
        engine: 'shell',
        argv: ['/bin/zsh', '-l'],
        cwd: '/fixture/scripts',
        labels: {},
        status: null,
      }),
    )
    const scriptsGroup = agentsSection.locator(
      '[data-space-id="folder:/fixture/scripts"]',
    )
    await scriptsGroup.waitFor()
    expect(
      await scriptsGroup
        .getByRole('button', { name: /(Expand|Collapse) scripts/ })
        .count(),
    ).toBe(0)
    const scriptsRowBtn = scriptsGroup.locator('[data-space-toggle="true"]')
    const scriptsChip = scriptsGroup.locator(
      '[data-terminals-chip="folder:/fixture/scripts"]',
    )
    await scriptsRowBtn.click()
    const scriptsPopover = page.getByRole('dialog', {
      name: 'Terminals in scripts',
    })
    await scriptsPopover.waitFor()
    await scriptsPopover.getByText('Terminals · 1', { exact: true }).waitFor()
    await page.keyboard.press('Escape')
    await scriptsPopover.waitFor({ state: 'hidden' })

    // Direct space-to-space popover switch (`sp-vela` -> `scripts`) must NOT clobber panelRef after exit animation (>160ms)!
    await terminalsChip.click()
    await terminalsPopover.waitFor()
    await scriptsChip.click()
    await scriptsPopover.waitFor()
    await page.waitForTimeout(220)
    await scriptsPopover.getByRole('button', { name: /ops-shell/ }).click()
    await scriptsPopover.waitFor({ state: 'hidden' })
    await page
      .locator('[data-terminal-address="t99"][data-terminal-status="attached"]')
      .waitFor()
    expect(await scriptsChip.getAttribute('data-has-active')).toBe('true')

    // Context-menu `Close / Kill` from popover closes popover, opens ConfirmDialog, and restores focus to live chip on Cancel;
    // removing the last terminal while popover is open auto-closes the popover cleanly.
    await scriptsChip.click()
    await scriptsPopover.waitFor()
    await page.evaluate(() =>
      window.__herdrUiTest?.setNextContextMenuAction('kill'),
    )
    await scriptsPopover
      .getByRole('button', { name: /ops-shell/ })
      .click({ button: 'right' })
    await scriptsPopover.waitFor({ state: 'hidden' })
    const killDialog = page.getByRole('dialog', { name: 'Close agent' })
    await killDialog.waitFor()
    await killDialog.getByRole('button', { name: 'Cancel' }).click()
    await killDialog.waitFor({ state: 'hidden' })
    await page.waitForFunction(
      () =>
        document.activeElement?.getAttribute('data-terminals-chip') ===
        'folder:/fixture/scripts',
    )

    await scriptsGroup.locator('[data-space-row="true"]').hover()
    await scriptsGroup
      .getByRole('button', { name: 'New agent in scripts', exact: true })
      .click()
    await newAgentDlg.waitFor()
    await newAgentDlg
      .getByText('Starts in this folder group · /fixture/scripts', {
        exact: true,
      })
      .waitFor()
    expect(await spaceCombo.textContent()).toContain('scripts')
    expect(await spaceCombo.textContent()).toContain('This computer')
    expect(await newAgentDlg.getByLabel('Folder').count()).toBe(0)

    // Regression (#1): If the selected space disappears mid-dialog and the user edits custom Folder,
    // re-adding that space must NOT hijack the user's custom Folder edit back to the old space.
    await page.evaluate(() => window.__herdrUiTest?.removeTerminal('t99'))
    const fallbackFolder = newAgentDlg.getByLabel('Folder')
    await fallbackFolder.waitFor()
    await fallbackFolder.fill('/fixture/custom-override')
    await page.evaluate(() =>
      window.__herdrUiTest?.addTerminal({
        address: 't99',
        machine: null,
        engine: 'shell',
        name: null,
        title: 'ops-shell',
        labels: {},
        argv: ['/bin/zsh', '-l'],
        cwd: '/fixture/scripts',
        state: 'live',
        created_ms: Date.now() - 5_000,
        finished_ms: null,
        pid: 4999,
        parent: null,
        cols: 120,
        rows: 40,
        keep: true,
        reason: null,
        exit_code: null,
        signal: null,
        turn: 0,
        reported: false,
        status: null,
        status_ms: null,
        records: {},
        foreground: null,
        first_message: null,
        template: null,
        identity: 'id-t99',
      }),
    )
    await settleFrames(page)
    expect(await fallbackFolder.inputValue()).toBe('/fixture/custom-override')

    // Regression (#4): A very long space path detail must truncate the path FIRST without shrinking short space names.
    await page.evaluate(() =>
      window.__herdrUiTest?.addTerminal({
        address: 't98',
        machine: null,
        engine: 'shell',
        name: null,
        title: 'deep-shell',
        labels: {},
        argv: ['/bin/zsh', '-l'],
        cwd: '/Users/developer/workspace/organization/monorepo/packages/nested/very-long-directory-segment/Vela',
        state: 'live',
        created_ms: Date.now() - 4_000,
        finished_ms: null,
        pid: 4998,
        parent: null,
        cols: 120,
        rows: 40,
        keep: true,
        reason: null,
        exit_code: null,
        signal: null,
        turn: 0,
        reported: false,
        status: null,
        status_ms: null,
        records: {},
        foreground: null,
        first_message: null,
        template: null,
        identity: 'id-t98',
      }),
    )
    await spaceCombo.click()
    const longPathOption = spaceList.getByRole('option', {
      name: /very-long-directory-segment\/Vela/,
    })
    await longPathOption.waitFor()
    const labelNotClipped = await longPathOption.evaluate((btn) => {
      const labelSpan = btn.querySelector('span > span:nth-of-type(2)')
      return labelSpan
        ? labelSpan.scrollWidth <= labelSpan.clientWidth + 1
        : false
    })
    expect(labelNotClipped).toBe(true)
    await page.keyboard.press('Escape')
    await spaceList.waitFor({ state: 'hidden' })

    // Verify custom folder submit omits spaceId and preserves the user's custom cwd.
    await newAgentDlg.getByLabel('Name').fill('custom-dir-run')
    await newAgentDlg.getByRole('button', { name: 'Launch agent' }).click()
    await newAgentDlg.waitFor({ state: 'hidden' })
    expect(
      await page.evaluate(() => window.__herdrUiTest?.runCalls.at(-1)),
    ).toEqual({
      argv: ['claude'],
      keep: true,
      cwd: '/fixture/custom-override',
      name: 'custom-dir-run',
      bypassPermissions: false,
    })

    // Verify remote space submit forwards `on: 'buildbox'`, `cwd: '/srv/api'`, and `spaceId: 'sp-api'`.
    await agentsSection
      .getByRole('button', { name: 'New agent', exact: true })
      .click()
    await newAgentDlg.waitFor()
    await spaceCombo.click()
    await spaceList.getByRole('option', { name: /api-server/ }).click()
    await newAgentDlg
      .getByText('Opens a new tab in this space on buildbox · /srv/api', {
        exact: true,
      })
      .waitFor()
    await newAgentDlg.getByLabel('Name').fill('remote-api-run')
    await newAgentDlg.getByRole('button', { name: 'Launch agent' }).click()
    await newAgentDlg.waitFor({ state: 'hidden' })
    expect(
      await page.evaluate(() => window.__herdrUiTest?.runCalls.at(-1)),
    ).toEqual({
      argv: ['claude'],
      keep: true,
      on: 'buildbox',
      cwd: '/srv/api',
      name: 'remote-api-run',
      spaceId: 'sp-api',
      bypassPermissions: false,
    })

    await page.evaluate(() => window.__herdrUiTest?.removeTerminal('t98'))
    await scriptsChip.click()
    await scriptsPopover.waitFor()
    await page.evaluate(() => window.__herdrUiTest?.removeTerminal('t99'))
    await scriptsPopover.waitFor({ state: 'hidden' })
    expect(await page.locator('[data-terminals-popover]').count()).toBe(0)

    // 15. Live sidebar status transitions on `t20` (thinking -> working -> blocked -> unread done -> seen done/idle),
    // verifying clean absence of right-side StatusMark on idle/seen rows even while selected.
    const t20Row = agentsSection.locator('button[title*="Nightly lint sweep"]')
    expect(await t20Row.getAttribute('data-agent-status')).toBe('thinking')
    expect(await t20Row.locator('[data-status-mark="thinking"]').count()).toBe(
      1,
    )

    await page.evaluate(() =>
      window.__herdrUiTest?.emitTerminalPatch('t20', {
        status: { state: 'working', app: 'claude', msg: 'Running bun test' },
      }),
    )
    await t20Row.locator('[data-status-mark="working"]').waitFor()
    expect(await t20Row.getAttribute('data-agent-status')).toBe('working')

    await page.evaluate(() =>
      window.__herdrUiTest?.emitTerminalPatch('t20', {
        status: { state: 'blocked', app: 'claude', kind: 'permission' },
      }),
    )
    await t20Row.locator('[data-status-mark="blocked"]').waitFor()
    expect(await t20Row.getAttribute('data-agent-status')).toBe('blocked')

    await page.evaluate(() =>
      window.__herdrUiTest?.emitTerminalPatch('t20', {
        turn: 5,
        labels: { 'herdr.seen': '4' },
        status: { state: 'done', app: 'claude' },
      }),
    )
    await t20Row.locator('[data-status-mark="done"]').waitFor()
    expect(await t20Row.getAttribute('data-agent-status')).toBe('done')

    await page.evaluate(() =>
      window.__herdrUiTest?.emitTerminalPatch('t20', {
        turn: 5,
        labels: { 'herdr.seen': '5' },
        status: { state: 'done', app: 'claude' },
      }),
    )
    await page.waitForFunction(
      () =>
        document
          .querySelector('button[title*="Nightly lint sweep"]')
          ?.getAttribute('data-agent-status') === 'idle',
    )
    expect(await t20Row.locator('[data-status-mark]').count()).toBe(0)

    // Selecting the idle/seen row must keep the right side completely clean (zero status mark).
    await t20Row.click()
    await page.waitForFunction(
      () =>
        document
          .querySelector('button[title*="Nightly lint sweep"]')
          ?.getAttribute('aria-current') === 'page',
    )
    expect(await t20Row.getAttribute('data-agent-status')).toBe('idle')
    expect(await t20Row.locator('[data-status-mark]').count()).toBe(0)

    expect(pageErrors).toEqual([])
  } finally {
    page.off('pageerror', onPageError)
    await script.dispose()
  }
}
