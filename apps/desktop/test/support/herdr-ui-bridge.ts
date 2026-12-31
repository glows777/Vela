/**
 * Shared Playwright `addInitScript` base `window.vela` bridge installer for
 * Desktop Electron renderer tests. Eliminates hundreds of lines of copy-pasted
 * mock bridge boilerplate and cleanly disposes between tests in merged Electron
 * suites so multiple domain tests share a single Electron cold start.
 */

import type { Page } from 'playwright'
import type {
  DesktopBridge,
  Message,
  Project,
  Session,
  SettingsState,
} from '../../src/shared/bridge.ts'
import type {
  HerdrLivePreview,
  HerdrSnapshot,
  HerdrTranscriptState,
} from '../../src/shared/herdr.ts'

export interface BaseHerdrBridgeSeed {
  settings: SettingsState
  snapshot: HerdrSnapshot
  transcripts?: Record<string, HerdrTranscriptState<Message>>
  homeDir?: string
  clearSidebarCollapsed?: boolean
  legacyProjects?: Project[]
  sessions?: Session[]
  messagesBySession?: Record<string, Message[]>
  defaultBypassPermissions?: boolean
  withDefaultWorkspaceInspector?: boolean
  withDefaultTerminalProfile?: boolean
  skipSubframes?: boolean
}

export interface VelaTestBridgeHandle {
  getSnapshot(): HerdrSnapshot
  setSnapshot(next: HerdrSnapshot): void
  emitSnapshot(next?: HerdrSnapshot): void
  getSettings(): SettingsState
  setSettings(next: SettingsState): void
  getTranscript(addr: string): HerdrTranscriptState<Message> | undefined
  setTranscript(addr: string, state: HerdrTranscriptState<Message>): void
  emitTranscript(
    addrOrState: string | HerdrTranscriptState<Message>,
    maybeState?: HerdrTranscriptState<Message>,
  ): void
  emitLivePreview(preview: HerdrLivePreview): void
  emitNavigateTerminal(addr: string): void
  patchHerdr(overrides: Record<string, unknown>): void
  patchBridge(overrides: Record<string, unknown>): void
  herdrBridge: Record<string, unknown>
  bridge: Record<string, unknown>
}

declare global {
  interface Window {
    __velaTestBridge?: VelaTestBridgeHandle
  }
}

/**
 * Pure browser-context init script (must remain self-contained with zero
 * runtime closure imports because Playwright serializes it via `.toString()`).
 */
export function installBaseHerdrBridge(seed: BaseHerdrBridgeSeed): void {
  if (seed.skipSubframes && window.top !== window) return
  let liveSnap = structuredClone(seed.snapshot)
  let currentSettings = structuredClone(seed.settings)
  const transcripts: Record<
    string,
    HerdrTranscriptState<Message>
  > = structuredClone(seed.transcripts ?? {})
  const homeDir = seed.homeDir ?? seed.settings.homeDir ?? '/fixture/home'
  const legacyProjects = structuredClone(seed.legacyProjects ?? [])
  const sessions = structuredClone(seed.sessions ?? [])
  const messagesBySession = structuredClone(seed.messagesBySession ?? {})
  const snapListeners = new Set<(snap: HerdrSnapshot) => void>()
  const transcriptListeners = new Set<
    (state: HerdrTranscriptState<Message>) => void
  >()
  const livePreviewListeners = new Set<(preview: HerdrLivePreview) => void>()
  const navigateListeners = new Set<(addr: string) => void>()

  const emitSnapshot = (next?: HerdrSnapshot) => {
    if (next) liveSnap = structuredClone(next)
    const payload = structuredClone(liveSnap)
    for (const fn of snapListeners) fn(payload)
  }

  const emitTranscript = (
    addrOrState: string | HerdrTranscriptState<Message>,
    maybeState?: HerdrTranscriptState<Message>,
  ) => {
    const state = typeof addrOrState === 'string' ? maybeState! : addrOrState
    const addr = typeof addrOrState === 'string' ? addrOrState : state.terminal
    transcripts[addr] = structuredClone(state)
    const payload = structuredClone(state)
    for (const fn of transcriptListeners) fn(payload)
  }

  const emitLivePreview = (preview: HerdrLivePreview) => {
    const payload = structuredClone(preview)
    for (const fn of livePreviewListeners) fn(payload)
  }

  const findTerminal = (addr: string) =>
    liveSnap.terminals.find((t) => t.address === addr) ?? liveSnap.terminals[0]

  const defaultHerdrSettings = {
    suppressWhenHerdrFrontmost: true,
    bypassPermissionsByDefault: seed.defaultBypassPermissions ?? false,
    injectHostContext: false,
    notifyOnTurnComplete: true,
    mutedTerminals: [] as string[],
    mutedSpaces: [] as string[],
  }

  const herdrBridge: Record<string, unknown> = {
    getSnapshot: async () => structuredClone(liveSnap),
    onSnapshot: (listener: (snap: HerdrSnapshot) => void) => {
      snapListeners.add(listener)
      return () => snapListeners.delete(listener)
    },
    reconnect: async () => structuredClone(liveSnap),
    run: async () => structuredClone(liveSnap.terminals[0]!),
    get: async (addr: string) => structuredClone(findTerminal(addr)!),
    kill: async (addr: string) => structuredClone(findTerminal(addr)!),
    rm: async () => {},
    label: async (addr: string) => structuredClone(findTerminal(addr)!),
    rename: async (addr: string) => structuredClone(findTerminal(addr)!),
    markSeen: async () => {},
    markUnread: async () => {},
    setPinned: async (addr: string) => structuredClone(findTerminal(addr)!),
    send: async () => ({ turn: 2, started: true, status: 'working' }),
    keys: async () => ({ turn: 2, status: 'idle' }),
    interrupt: async () => ({ outcome: 'sent', key: 'ctrl+c' }),
    put: async (_t: string, name: string) => ({
      path: `/tmp/${name}`,
      bytes: 8,
    }),
    readAttachmentImage: async () => undefined,
    readScreen: async () => ({
      text: '',
      complete: true,
      how: 'screen',
      why: null,
    }),
    openInHerdr: async () => {},
    renameSpace: async () => {},
    machineConnect: async () => {
      throw new Error('unused')
    },
    machineAdd: async () => {
      throw new Error('unused')
    },
    machineRename: async () => {
      throw new Error('unused')
    },
    machineRm: async () => {},
    attach: async (opts: { terminal: string }) => ({
      terminal: structuredClone(findTerminal(opts.terminal)!),
      automaticInput: true,
      resizeNotifications: true,
      write: () => {},
      resize: () => {},
      focus: () => {},
      ack: () => {},
      close: async () => {},
    }),
    getTranscript: async (addr: string) =>
      structuredClone(
        transcripts[addr] ?? {
          terminal: addr,
          binding: { kind: 'pending', engine: 'claude' },
          messages: [],
          totalLines: 0,
          hasEarlier: false,
        },
      ),
    unwatchTranscript: async () => {},
    loadEarlierTranscript: async (addr: string) =>
      structuredClone(
        transcripts[addr] ?? {
          terminal: addr,
          binding: { kind: 'pending', engine: 'claude' },
          messages: [],
          totalLines: 0,
          hasEarlier: false,
        },
      ),
    listTranscriptCandidates: async () => [],
    bindTranscript: async (addr: string) =>
      structuredClone(
        transcripts[addr] ?? {
          terminal: addr,
          binding: { kind: 'pending', engine: 'claude' },
          messages: [],
          totalLines: 0,
          hasEarlier: false,
        },
      ),
    onTranscriptUpdate: (
      listener: (state: HerdrTranscriptState<Message>) => void,
    ) => {
      transcriptListeners.add(listener)
      return () => transcriptListeners.delete(listener)
    },
    onLivePreview: (listener: (preview: HerdrLivePreview) => void) => {
      livePreviewListeners.add(listener)
      return () => livePreviewListeners.delete(listener)
    },
    onReplySuggestions: () => () => {},
    onStepSummary: () => () => {},
    getApproval: async () => null,
    resolveApproval: async () => ({
      ok: true as const,
      via: 'keys' as const,
    }),
    setActiveTerminal: async () => {},
    onNavigateTerminal: (listener: (addr: string) => void) => {
      navigateListeners.add(listener)
      return () => navigateListeners.delete(listener)
    },
    getSettings: async () => structuredClone(defaultHerdrSettings),
    saveSettings: async (patch?: Record<string, unknown>) =>
      structuredClone({ ...defaultHerdrSettings, ...(patch ?? {}) }),
    askSideChat: async () => ({
      ok: true as const,
      answer: 'ok',
      via: 'fork' as const,
      thread: null,
    }),
    cancelSideChat: async () => {},
    closeSideChat: async () => {},
    getModelControl: async () => null,
    applyModelChange: async () => ({
      ok: false as const,
      code: 'unsupported' as const,
      message: 'none',
    }),
    listCommands: async () => [],
    enqueueMessage: async (input: { text: string }) => ({
      id: 'q1',
      text: input.text,
      createdAt: Date.now(),
      attachments: [],
    }),
    steerMessage: async () => ({
      dispatched: true,
      steered: true,
      engine: 'claude',
      uploadedPaths: [],
    }),
    sendQueuedNow: async () => ({
      dispatched: false,
      steered: false,
      uploadedPaths: [],
    }),
    takeQueuedMessage: async () => null,
    removeQueuedMessage: async () => false,
    clearQueue: async () => {},
  }

  const emptyGit = {
    isRepo: true,
    branch: 'main',
    ahead: 0,
    behind: 0,
    files: [],
    totalAdditions: 0,
    totalDeletions: 0,
  }

  const bridge: Record<string, unknown> = {
    channels: async () => [{ name: 'local', description: 'Local' }],
    connection: async (channel: string) => ({
      channel,
      connected: channel === 'local',
    }),
    legacyProjects: async () => structuredClone(legacyProjects),
    sessions: async () => structuredClone(sessions),
    messages: async (sessionId: string) => ({
      messages: structuredClone(messagesBySession[sessionId] ?? []),
    }),
    inspectSession: async (sessionId: string) => ({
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
    branchInfo: async () => ({
      native: false,
      busy: false,
      leafId: null,
      canClone: false,
      entries: [],
    }),
    forkPreview: async () => null,
    listApprovals: async () => [],
    settings: async () => ({
      ...structuredClone(currentSettings),
      homeDir,
    }),
    savePreferences: async (patch: Partial<SettingsState>) => {
      currentSettings = { ...currentSettings, ...patch }
      return { ...structuredClone(currentSettings), homeDir }
    },
    listRoutines: async () => ({ timezone: 'UTC', routines: [] }),
    listMemory: async () => [],
    listDrivers: async () => [{ id: 'vela', label: 'Vela', available: true }],
    driverModels: async () => ({
      driver: 'vela',
      models: [{ id: 'test-provider/original', name: 'Original' }],
      thinkingLevels: ['off', 'medium', 'high'],
    }),
    listEnvironments: async () => [],
    showContextMenu: async () => null,
    searchMessages: async () => [],
    copyMessageCode: async () => {},
    openMessageLink: async () => {},
    onEvent: () => () => {},
    onNavigateSession: () => () => {},
    onOpenSettings: () => () => {},
    ...(seed.withDefaultWorkspaceInspector
      ? {
          workspaceInspector: {
            gitStatus: async () => emptyGit,
            gitDiff: async () => ({
              path: '',
              text: '',
              binary: false,
              truncated: false,
            }),
            stage: async () => emptyGit,
            unstage: async () => emptyGit,
            discard: async () => emptyGit,
            commit: async () => ({
              sha: 'abc',
              shortSha: 'abc',
              subject: 'test',
            }),
            push: async () => ({ pushed: true }),
            gitLog: async () => ({
              isRepo: true,
              branch: 'main',
              ahead: 0,
              behind: 0,
              commits: [],
            }),
            gitCommitDetail: async () => ({
              commit: {
                sha: 'abc',
                shortSha: 'abc',
                subject: 'test',
                body: '',
                author: 'Liam',
                relativeTime: 'now',
                unpushed: false,
              },
              files: [],
            }),
            gitCommitDiff: async () => ({
              path: '',
              text: '',
              binary: false,
              truncated: false,
            }),
            listDir: async () => ({
              rootName: 'vela',
              dir: '',
              entries: [],
              truncated: false,
            }),
            searchFiles: async () => ({
              rootName: 'vela',
              entries: [],
              truncated: false,
            }),
            readFile: async (_t: unknown, relPath: string) => ({
              path: relPath,
              content: '',
              size: 0,
              binary: false,
              truncated: false,
              lineCount: 0,
            }),
          },
        }
      : {}),
    ...(seed.withDefaultTerminalProfile
      ? {
          getTerminalProfile: async () => ({
            configuredApp:
              (currentSettings as { defaultTerminal?: string })
                .defaultTerminal ?? 'auto',
            appearanceMode:
              (currentSettings as { terminalAppearance?: string })
                .terminalAppearance ?? 'system',
            detectedDefaultApp: {
              id: 'kaku',
              name: 'Kaku',
              bundleId: 'fun.tw93.kaku',
              path: '/Applications/Kaku.app',
              installed: true,
            },
            resolvedApp: {
              id: 'kaku',
              name: 'Kaku',
              bundleId: 'fun.tw93.kaku',
              path: '/Applications/Kaku.app',
              installed: true,
            },
            resolutionSource: 'launchservices',
            installedApps: [
              {
                id: 'kaku',
                name: 'Kaku',
                bundleId: 'fun.tw93.kaku',
                path: '/Applications/Kaku.app',
                installed: true,
              },
            ],
            profile: {
              sourceAppId: 'kaku',
              sourceAppName: 'Kaku',
              configPaths: ['/fixture/.config/kaku/kaku.lua'],
              fontFamilies: ['JetBrains Mono'],
              nerdFontFamily: 'Symbols Nerd Font Mono',
              fontSize: 13,
              lineHeight: 1.25,
              cursorStyle: 'bar',
              cursorBlink: false,
              scrollback: 12_000,
              optionAsMeta: 'left',
              colorSchemeName: 'Kaku',
              lightPalette: {
                background: '#f7f7f5',
                foreground: '#1c2423',
                cursor: '#2b6369',
              },
              darkPalette: {
                background: '#16181a',
                foreground: '#ebedf0',
                cursor: '#82d9b0',
              },
            },
          }),
        }
      : {}),
    herdr: herdrBridge,
  }

  window.vela = {
    ...(window.vela as unknown as Record<string, unknown> | undefined),
    ...bridge,
  } as unknown as DesktopBridge

  window.__velaTestBridge = {
    getSnapshot: () => liveSnap,
    setSnapshot: (next) => {
      liveSnap = structuredClone(next)
    },
    emitSnapshot,
    getSettings: () => currentSettings,
    setSettings: (next) => {
      currentSettings = structuredClone(next)
    },
    getTranscript: (addr) => transcripts[addr],
    setTranscript: (addr, state) => {
      transcripts[addr] = structuredClone(state)
    },
    emitTranscript,
    emitLivePreview,
    emitNavigateTerminal: (addr) => {
      for (const fn of navigateListeners) fn(addr)
    },
    patchHerdr: (overrides) => {
      Object.assign(herdrBridge, overrides)
    },
    patchBridge: (overrides) => {
      Object.assign(bridge, overrides)
      Object.assign(
        window.vela as unknown as Record<string, unknown>,
        overrides,
      )
    },
    herdrBridge,
    bridge,
  }

  if (seed.clearSidebarCollapsed !== false) {
    localStorage.removeItem('vela:herdr-sidebar-collapsed')
  }
}

/** Waits two animation frames in Playwright to let React/CSS settle. */
export async function settleFrames(page: Page): Promise<void> {
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  )
}

/**
 * Installs `installBaseHerdrBridge` plus an optional test-specific patch script
 * and returns a single `dispose()` handle for `try { ... } finally { await handle.dispose() }`.
 */
export async function installHerdrUiBridge<T = undefined>(
  page: Page,
  seed: BaseHerdrBridgeSeed,
  patchFn?: (arg: T) => void,
  patchArg?: T,
): Promise<{ dispose: () => Promise<void> }> {
  const baseScript = await page.addInitScript(installBaseHerdrBridge, seed)
  const patchScript = patchFn
    ? await page.addInitScript(patchFn, patchArg as T)
    : undefined
  return {
    dispose: async () => {
      await patchScript?.dispose()
      await baseScript.dispose()
    },
  }
}
