/**
 * Shared Playwright `addInitScript` base `window.vela` bridge installer for
 * Desktop Electron renderer tests. Eliminates hundreds of lines of copy-pasted
 * mock bridge boilerplate and cleanly disposes between tests in merged Electron
 * suites so multiple domain tests share a single Electron cold start.
 */

import type { Page } from 'playwright'
import type { DesktopBridge, SettingsState } from '../../src/shared/bridge.ts'
import type {
  HerdrSnapshot,
  HerdrTranscriptState,
} from '../../src/shared/herdr.ts'

export interface BaseHerdrBridgeSeed {
  settings: SettingsState
  snapshot: HerdrSnapshot
  transcripts?: Record<string, HerdrTranscriptState>
  homeDir?: string
  clearSidebarCollapsed?: boolean
}

export interface VelaTestBridgeHandle {
  getSnapshot(): HerdrSnapshot
  setSnapshot(next: HerdrSnapshot): void
  emitSnapshot(next?: HerdrSnapshot): void
  getSettings(): SettingsState
  setSettings(next: SettingsState): void
  getTranscript(addr: string): HerdrTranscriptState | undefined
  setTranscript(addr: string, state: HerdrTranscriptState): void
  emitTranscript(addr: string, state: HerdrTranscriptState): void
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
  let liveSnap = structuredClone(seed.snapshot)
  let currentSettings = structuredClone(seed.settings)
  const transcripts: Record<string, HerdrTranscriptState> = structuredClone(
    seed.transcripts ?? {},
  )
  const homeDir = seed.homeDir ?? seed.settings.homeDir ?? '/fixture/home'
  const snapListeners = new Set<(snap: HerdrSnapshot) => void>()
  const transcriptListeners = new Set<
    (addr: string, state: HerdrTranscriptState) => void
  >()
  const navigateListeners = new Set<(addr: string) => void>()

  const emitSnapshot = (next?: HerdrSnapshot) => {
    if (next) liveSnap = structuredClone(next)
    const payload = structuredClone(liveSnap)
    for (const fn of snapListeners) fn(payload)
  }

  const emitTranscript = (addr: string, state: HerdrTranscriptState) => {
    transcripts[addr] = structuredClone(state)
    const payload = structuredClone(state)
    for (const fn of transcriptListeners) fn(addr, payload)
  }

  const findTerminal = (addr: string) =>
    liveSnap.terminals.find((t) => t.address === addr) ?? liveSnap.terminals[0]

  const defaultHerdrSettings = {
    suppressWhenHerdrFrontmost: true,
    bypassPermissionsByDefault: false,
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
      listener: (addr: string, state: HerdrTranscriptState) => void,
    ) => {
      transcriptListeners.add(listener)
      return () => transcriptListeners.delete(listener)
    },
    onLivePreview: () => () => {},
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
  }

  const bridge: Record<string, unknown> = {
    channels: async () => [{ name: 'local', description: 'Local' }],
    connection: async (channel: string) => ({
      channel,
      connected: channel === 'local',
    }),
    legacyProjects: async () => [],
    sessions: async () => [],
    messages: async () => ({ messages: [] }),
    listApprovals: async () => [],
    settings: async () => ({
      ...structuredClone(currentSettings),
      homeDir,
    }),
    savePreferences: async (patch: Partial<SettingsState>) => {
      currentSettings = { ...currentSettings, ...patch }
      return structuredClone(currentSettings)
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
    onEvent: () => () => {},
    onNavigateSession: () => () => {},
    onOpenSettings: () => () => {},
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
