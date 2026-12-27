import { afterEach, describe, expect, test } from 'bun:test'
import type { Page } from 'playwright'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  resetLayoutStoreForTest,
  setLayoutInspectorTab,
} from '../src/renderer/frame/layout-store.ts'
import {
  evictInspectorScope,
  getChangePanelState,
  getCommitPanelState,
  getFilesPanelState,
  getHerdrTabState,
  getInspectorScopeKeysForTest,
  getProjectInspectorMaximized,
  getProjectInspectorOpen,
  herdrScopeKey,
  INSPECTOR_STATE_MAX_SCOPES,
  patchChangePanelState,
  patchCommitPanelState,
  patchFilesPanelState,
  pruneHerdrInspectorScopes,
  resetInspectorStateStoreForTest,
  setHerdrTabState,
  setProjectInspectorMaximized,
  setProjectInspectorOpen,
  touchInspectorScope,
} from '../src/renderer/inspector/inspector-state-store.ts'
import { useInspectorNavigation } from '../src/renderer/session/inspector-navigation.ts'
import type {
  DesktopBridge,
  ProjectSummary,
  Session,
} from '../src/shared/bridge.ts'
import type {
  HerdrSnapshot,
  HerdrTerminal,
  HerdrTranscriptState,
} from '../src/shared/herdr.ts'
import type {
  WorkspaceCommitSummary,
  WorkspaceGitStatus,
} from '../src/shared/workspace-inspector.ts'
import {
  initialSettings,
  setupRendererHarness,
} from './renderer-test-harness.ts'

declare global {
  interface Window {
    __preserveTestApi?: {
      vanishSecondCommit(): void
      vanishUnstagedFile(): void
      killShellInSnapshot(address: string): void
    }
  }
}

const originalLocalStorage = Object.getOwnPropertyDescriptor(
  globalThis,
  'localStorage',
)

function installMockLocalStorage(initial?: Record<string, string>) {
  const store = new Map<string, string>(Object.entries(initial ?? {}))
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        store.set(key, value)
      },
      removeItem: (key: string) => {
        store.delete(key)
      },
    },
  })
  return store
}

afterEach(() => {
  resetInspectorStateStoreForTest()
  resetLayoutStoreForTest()
  if (originalLocalStorage) {
    Object.defineProperty(globalThis, 'localStorage', originalLocalStorage)
  } else {
    Reflect.deleteProperty(globalThis, 'localStorage')
  }
})

describe('inspector-state-store LRU and eviction', () => {
  test('enforces 64-scope LRU cap, promotes touched scopes, and never writes to localStorage', () => {
    const storage = installMockLocalStorage()

    for (let i = 0; i < INSPECTOR_STATE_MAX_SCOPES; i++) {
      setHerdrTabState(herdrScopeKey(`t-${i}`), {
        drawer: 'files',
        maximized: false,
        viewMode: 'chat',
        selectedAddress: null,
        lastSpaceTerminalAddress: null,
      })
    }
    expect(getInspectorScopeKeysForTest()).toHaveLength(
      INSPECTOR_STATE_MAX_SCOPES,
    )

    // Promote t-0 to MRU; adding one more scope must evict t-1 (oldest untouched).
    touchInspectorScope(herdrScopeKey('t-0'))
    setProjectInspectorOpen('proj-extra', true)

    expect(getInspectorScopeKeysForTest()).toHaveLength(
      INSPECTOR_STATE_MAX_SCOPES,
    )
    expect(getHerdrTabState(herdrScopeKey('t-0'))?.drawer).toBe('files')
    expect(getHerdrTabState(herdrScopeKey('t-1'))).toBeUndefined()
    expect(getProjectInspectorOpen('proj-extra')).toBe(true)

    // Ephemeral inspector state never touches localStorage.
    expect(storage.size).toBe(0)

    expect(evictInspectorScope(herdrScopeKey('t-0'))).toBe(true)
    expect(getHerdrTabState(herdrScopeKey('t-0'))).toBeUndefined()
    expect(evictInspectorScope(herdrScopeKey('t-0'))).toBe(false)
  })

  test('pruneHerdrInspectorScopes ignores disconnected/empty loading states and prunes only missing herdr scopes', () => {
    setHerdrTabState(herdrScopeKey('t-live'), {
      drawer: 'change',
      maximized: false,
      viewMode: 'terminal',
      selectedAddress: 't-shell',
      lastSpaceTerminalAddress: 't-shell',
    })
    setHerdrTabState(herdrScopeKey('t-launching'), {
      drawer: 'files',
      maximized: false,
      viewMode: 'chat',
      selectedAddress: null,
      lastSpaceTerminalAddress: null,
    })
    setHerdrTabState(herdrScopeKey('t-gone'), {
      drawer: 'commit',
      maximized: true,
      viewMode: 'chat',
      selectedAddress: null,
      lastSpaceTerminalAddress: null,
    })
    setProjectInspectorOpen('hub-proj-a', true)
    patchFilesPanelState('session:hub-proj-a', { selectedPath: 'README.md' })

    // Disconnected, unavailable, disabled, or connected-empty snapshots never wipe cache.
    expect(pruneHerdrInspectorScopes(undefined)).toBe(0)
    expect(
      pruneHerdrInspectorScopes({
        connection: 'disconnected',
        terminals: [{ address: 't-live' }],
      }),
    ).toBe(0)
    expect(
      pruneHerdrInspectorScopes({
        connection: 'connected',
        terminals: [],
      }),
    ).toBe(0)
    expect(getHerdrTabState(herdrScopeKey('t-gone'))?.drawer).toBe('commit')

    // Connected non-empty snapshot prunes only absent herdr scopes while preserving keepAddresses and non-herdr scopes.
    expect(
      pruneHerdrInspectorScopes(
        {
          connection: 'connected',
          terminals: [{ address: 't-live' }],
        },
        ['t-launching'],
      ),
    ).toBe(1)
    expect(getHerdrTabState(herdrScopeKey('t-live'))?.drawer).toBe('change')
    expect(getHerdrTabState(herdrScopeKey('t-launching'))?.drawer).toBe('files')
    expect(getHerdrTabState(herdrScopeKey('t-gone'))).toBeUndefined()
    expect(getProjectInspectorOpen('hub-proj-a')).toBe(true)
    expect(getFilesPanelState('session:hub-proj-a')?.selectedPath).toBe(
      'README.md',
    )

    // Remote machine disconnect preserves cached remote scopes while pruning connected remote stale scopes.
    setHerdrTabState(herdrScopeKey('rohan/t-remote-offline'), {
      drawer: 'files',
      maximized: false,
      viewMode: 'chat',
      selectedAddress: null,
      lastSpaceTerminalAddress: null,
    })
    setHerdrTabState(herdrScopeKey('box/t-remote-gone'), {
      drawer: 'change',
      maximized: false,
      viewMode: 'chat',
      selectedAddress: null,
      lastSpaceTerminalAddress: null,
    })
    expect(
      pruneHerdrInspectorScopes(
        {
          connection: 'connected',
          terminals: [{ address: 't-live' }],
          machines: [
            { name: 'rohan', state: 'disconnected' },
            { name: 'box', state: 'connected' },
          ],
        },
        ['t-launching'],
      ),
    ).toBe(1)
    expect(
      getHerdrTabState(herdrScopeKey('rohan/t-remote-offline'))?.drawer,
    ).toBe('files')
    expect(getHerdrTabState(herdrScopeKey('box/t-remote-gone'))).toBeUndefined()
  })

  test('persists SessionInspector maximized per scope and resets it when inspector closes', () => {
    setProjectInspectorOpen('hub-a', true)
    setProjectInspectorMaximized('hub-a', true)
    setProjectInspectorOpen('hub-b', true)

    expect(getProjectInspectorMaximized('hub-a')).toBe(true)
    expect(getProjectInspectorMaximized('hub-b')).toBe(false)

    setProjectInspectorOpen('hub-a', false)
    expect(getProjectInspectorOpen('hub-a')).toBe(false)
    expect(getProjectInspectorMaximized('hub-a')).toBe(false)
  })

  test('patches Files, Change, and Commit panel states independently per scope', () => {
    const scope = herdrScopeKey('t-1')
    patchFilesPanelState(scope, {
      selectedPath: 'src/app.ts',
      expandedDirs: ['src'],
      fileViewMode: 'code',
      dirtyOnly: true,
      query: 'app',
      treeScrollTop: 42.6,
      codeScrollTop: 180.2,
    })
    patchChangePanelState(scope, {
      selectedKey: 'working:src/app.ts',
      scope: 'branch',
      listScrollTop: 30,
      diffScrollTop: 95,
    })
    patchCommitPanelState(scope, {
      selectedSha: 'abc123',
      selectedFilePath: 'src/app.ts',
      listScrollTop: 55,
      diffScrollTop: 210,
    })

    expect(getFilesPanelState(scope)).toEqual({
      selectedPath: 'src/app.ts',
      expandedDirs: ['src'],
      fileViewMode: 'code',
      dirtyOnly: true,
      query: 'app',
      treeScrollTop: 43,
      codeScrollTop: 180,
    })
    expect(getChangePanelState(scope)).toEqual({
      selectedKey: 'working:src/app.ts',
      scope: 'branch',
      listScrollTop: 30,
      diffScrollTop: 95,
    })
    expect(getCommitPanelState(scope)).toEqual({
      selectedSha: 'abc123',
      selectedFilePath: 'src/app.ts',
      listScrollTop: 55,
      diffScrollTop: 210,
    })
  })
})

describe('Projects useInspectorNavigation preservation', () => {
  test('restores Artifacts tab and per-scope inspectorOpen across scopes', () => {
    installMockLocalStorage()
    setLayoutInspectorTab('hub-a', 'Artifacts')
    setProjectInspectorOpen('hub-a', true)
    setLayoutInspectorTab('hub-b', 'Files')
    setProjectInspectorOpen('hub-b', false)

    const sessions: Record<string, Session> = {
      'hub-a': {
        channel: 'local',
        sessionId: 'hub-a',
        chatKind: 'direct',
        chatId: null,
        projectId: 'proj-a',
        isHub: true,
        task: 'Project A',
        state: 'done',
        requester: { id: 'u', name: 'You' },
        updatedAt: '2026-12-22T00:00:00.000Z',
      },
      'hub-b': {
        channel: 'local',
        sessionId: 'hub-b',
        chatKind: 'direct',
        chatId: null,
        projectId: 'proj-b',
        isHub: true,
        task: 'Project B',
        state: 'done',
        requester: { id: 'u', name: 'You' },
        updatedAt: '2026-12-22T00:00:00.000Z',
      },
    }

    function Probe({ projectId }: { projectId?: string }) {
      const { inspectorOpen, navigation } = useInspectorNavigation(
        projectId,
        () => {},
        sessions,
      )
      return createElement(
        'span',
        null,
        `${String(inspectorOpen)}:${navigation.tab}`,
      )
    }

    expect(
      renderToStaticMarkup(createElement(Probe, { projectId: 'proj-a' })),
    ).toBe('<span>true:Artifacts</span>')
    expect(
      renderToStaticMarkup(createElement(Probe, { projectId: 'proj-b' })),
    ).toBe('<span>false:Files</span>')
    expect(renderToStaticMarkup(createElement(Probe, {}))).toBe(
      '<span>false:Overview</span>',
    )
  })

  test('closeProjectInspector closes only the destination hub scope without clobbering a full-view thread scope', () => {
    installMockLocalStorage()
    setProjectInspectorOpen('hub-a', true)
    setProjectInspectorMaximized('hub-a', true)
    setProjectInspectorOpen('thread-a', true)
    setProjectInspectorMaximized('thread-a', true)

    const sessions: Record<string, Session> = {
      'hub-a': {
        channel: 'local',
        sessionId: 'hub-a',
        chatKind: 'direct',
        chatId: null,
        projectId: 'proj-a',
        isHub: true,
        task: 'Project A',
        state: 'done',
        requester: { id: 'u', name: 'You' },
        updatedAt: '2026-12-22T00:00:00.000Z',
      },
      'thread-a': {
        channel: 'local',
        sessionId: 'thread-a',
        chatKind: 'direct',
        chatId: null,
        projectId: 'proj-a',
        isHub: false,
        task: 'Thread A',
        state: 'done',
        requester: { id: 'u', name: 'You' },
        updatedAt: '2026-12-22T00:00:00.000Z',
      },
    }

    let closeFn:
      | ((
          targetProjectId: string,
          targetHubId?: string,
          openingSessionId?: string,
        ) => void)
      | undefined

    function Capture() {
      const { closeProjectInspector } = useInspectorNavigation(
        'proj-a',
        () => {},
        sessions,
      )
      closeFn = closeProjectInspector
      return createElement('span')
    }

    renderToStaticMarkup(createElement(Capture))
    closeFn?.('proj-a', 'hub-a')

    expect(getProjectInspectorOpen('hub-a')).toBe(false)
    expect(getProjectInspectorMaximized('hub-a')).toBe(false)
    expect(getProjectInspectorOpen('thread-a')).toBe(true)
    expect(getProjectInspectorMaximized('thread-a')).toBe(true)
  })
})

let page!: Page
const { openRenderer } = setupRendererHarness((readyPage) => {
  page = readyPage
})

test('preserves Herdr drawer/stage, Projects inspector, and Files/Change/Commit/Artifacts state across switches', async () => {
  const projAlpha: ProjectSummary = {
    channel: 'local',
    id: 'proj-alpha',
    name: 'Alpha Workspace',
    cwd: '/fixture/alpha',
    hubSessionId: 'hub-alpha',
    defaultEngine: { driver: 'vela' },
  }
  const projBeta: ProjectSummary = {
    channel: 'local',
    id: 'proj-beta',
    name: 'Beta Workspace',
    cwd: '/fixture/beta',
    hubSessionId: 'hub-beta',
    defaultEngine: { driver: 'vela' },
  }
  const hubAlpha: Session = {
    channel: 'local',
    sessionId: 'hub-alpha',
    chatKind: 'direct',
    chatId: 'proj-alpha',
    projectId: 'proj-alpha',
    isHub: true,
    workspaceCwd: '/fixture/alpha',
    task: 'Alpha Main',
    state: 'done',
    requester: { id: 'owner', name: 'You' },
    updatedAt: '2026-12-22T01:00:00.000Z',
  }
  const threadAlpha: Session = {
    channel: 'local',
    sessionId: 'thread-alpha',
    chatKind: 'direct',
    chatId: 'proj-alpha',
    projectId: 'proj-alpha',
    isHub: false,
    workspaceCwd: '/fixture/alpha',
    task: 'Alpha Worker Thread',
    state: 'done',
    requester: { id: 'owner', name: 'You' },
    updatedAt: '2026-12-22T01:05:00.000Z',
  }
  const hubBeta: Session = {
    channel: 'local',
    sessionId: 'hub-beta',
    chatKind: 'direct',
    chatId: 'proj-beta',
    projectId: 'proj-beta',
    isHub: true,
    workspaceCwd: '/fixture/beta',
    task: 'Beta Main',
    state: 'done',
    requester: { id: 'owner', name: 'You' },
    updatedAt: '2026-12-22T01:00:00.000Z',
  }

  const makeTerm = (
    address: string,
    overrides: Partial<HerdrTerminal> = {},
  ): HerdrTerminal => ({
    address,
    machine: null,
    id: address,
    name: null,
    title: address,
    state: 'live',
    cwd: '/fixture/vela',
    argv: ['claude'],
    pid: 1001,
    cols: 120,
    rows: 36,
    parent: null,
    created_ms: 1_700_000_000_000,
    exit_code: null,
    turn: 2,
    engine: 'claude',
    status: { state: 'idle', app: 'claude' },
    status_ms: 1_700_000_010_000,
    foreground: { name: 'claude', argv: ['claude'], cwd: '/fixture/vela' },
    labels: { 'herdr.space': 'sp-vela', 'git.branch': 'main' },
    records: {},
    unread: false,
    ...overrides,
  })

  const tabAlpha = makeTerm('t-alpha', {
    title: 'Agent Alpha',
    labels: {
      'herdr.space': 'sp-vela',
      'git.branch': 'main',
      'vela.title': 'Agent Alpha',
    },
  })
  const tabBeta = makeTerm('t-beta', {
    title: 'Agent Beta',
    labels: {
      'herdr.space': 'sp-vela',
      'git.branch': 'main',
      'vela.title': 'Agent Beta',
    },
  })
  const spaceShell = makeTerm('t-shell', {
    title: 'zsh',
    argv: ['zsh'],
    engine: null,
    status: null,
    foreground: { name: 'zsh', argv: ['zsh'], cwd: '/fixture/vela' },
    labels: { 'herdr.space': 'sp-vela' },
  })

  const snapshot: HerdrSnapshot = {
    connection: 'connected',
    socketPath: '/tmp/herdr.sock',
    version: '0.1.23',
    coreName: 'herdr-core',
    features: ['v1'],
    herdrAppAvailable: true,
    machines: [],
    templates: [],
    docs: {
      '': {
        machine: null,
        spaces: [
          {
            id: 'sp-vela',
            name: 'Vela',
            folder: '/fixture/vela',
            tabs: [
              { id: 'tab-1', name: '1', terminals: ['t-alpha'] },
              { id: 'tab-2', name: '2', terminals: ['t-beta'] },
              { id: 'tab-3', name: '3', terminals: ['t-shell'] },
            ],
          },
        ],
      },
    },
    terminals: [tabAlpha, tabBeta, spaceShell],
    sessionTitles: {},
  }

  const script = await page.addInitScript(
    ({ baseSettings, projects, sessions, seed }) => {
      const longLines = (prefix: string, count: number) =>
        Array.from(
          { length: count },
          (_, i) => `export const ${prefix}_${i + 1} = ${i + 1}`,
        ).join('\n')

      const longDiff = (prefix: string, count: number) =>
        [
          `@@ -1,${count} +1,${count} @@`,
          ...Array.from(
            { length: count },
            (_, i) => `+export const ${prefix}_line_${i + 1} = ${i + 1}`,
          ),
        ].join('\n')

      let currentSeed = structuredClone(seed) as HerdrSnapshot
      const snapshotListeners = new Set<(s: HerdrSnapshot) => void>()

      let gitStatus: WorkspaceGitStatus = {
        isRepo: true,
        branch: 'main',
        ahead: 2,
        behind: 0,
        files: [
          {
            path: 'src/first.ts',
            status: 'M',
            staged: true,
            additions: 10,
            deletions: 1,
            binary: false,
          },
          {
            path: 'src/second.ts',
            status: 'M',
            staged: false,
            additions: 80,
            deletions: 0,
            binary: false,
          },
        ],
        totalAdditions: 90,
        totalDeletions: 1,
      }

      let commits: WorkspaceCommitSummary[] = [
        {
          sha: 'aaa11110000',
          shortSha: 'aaa1111',
          subject: 'First commit',
          author: 'Liam',
          relativeTime: '5m ago',
          unpushed: true,
        },
        {
          sha: 'bbb22220000',
          shortSha: 'bbb2222',
          subject: 'Second commit',
          author: 'Vela',
          relativeTime: '1h ago',
          unpushed: false,
        },
      ]

      window.__preserveTestApi = {
        vanishSecondCommit() {
          commits = [commits[0]!]
        },
        vanishUnstagedFile() {
          gitStatus = {
            ...gitStatus,
            files: gitStatus.files.filter((f) => f.path !== 'src/second.ts'),
          }
        },
        killShellInSnapshot(address: string) {
          currentSeed = {
            ...currentSeed,
            terminals: currentSeed.terminals.filter(
              (t) => t.address !== address,
            ),
          }
          for (const listener of snapshotListeners) listener(currentSeed)
        },
      }

      const transcriptFor = (address: string): HerdrTranscriptState => {
        if (address === 't-alpha' || address === 't-beta') {
          return {
            terminal: address,
            binding: {
              kind: 'file',
              engine: 'claude',
              sessionId: `sess-${address}`,
              source: 'label',
            },
            messages: [
              {
                id: `${address}-u1`,
                sessionId: `sess-${address}`,
                role: 'user',
                text: `Work on ${address}`,
                createdAt: '2026-12-22T01:00:00.000Z',
              },
              {
                id: `${address}-a1`,
                sessionId: `sess-${address}`,
                role: 'assistant',
                text:
                  address === 't-alpha'
                    ? [
                        'First artifact:',
                        '```html',
                        '<!doctype html><title>Artifact One</title><h1>One</h1>',
                        '```',
                        'Second artifact:',
                        '```html',
                        '<!doctype html><title>Artifact Two</title><h1>Two</h1>',
                        '```',
                      ].join('\n')
                    : 'Ready.',
                createdAt: '2026-12-22T01:00:02.000Z',
              },
            ],
            hasEarlier: false,
            totalLines: 2,
          }
        }
        return {
          terminal: address,
          binding: { kind: 'unbound', engine: 'shell' },
          messages: [],
          hasEarlier: false,
          totalLines: 0,
        }
      }

      const noopAsync = async () => {}
      const noopSub = () => () => {}
      const fail = async () => {
        throw new Error('unused')
      }
      const defaultHerdrSettings = {
        notificationsEnabled: true,
        suppressWhenHerdrFrontmost: true,
        defaultBypassPermissions: false,
        mutedTerminals: [] as string[],
      }
      let tokenSeq = 0

      const rootEntries = [
        { name: 'src', path: 'src', kind: 'dir' as const },
        { name: 'README.md', path: 'README.md', kind: 'file' as const },
        ...Array.from({ length: 30 }, (_, i) => ({
          name: `file-${String(i + 1).padStart(2, '0')}.ts`,
          path: `file-${String(i + 1).padStart(2, '0')}.ts`,
          kind: 'file' as const,
        })),
      ]

      const liveSessions: Session[] = structuredClone(sessions) as Session[]
      let createdThreadSeq = 0

      const bridge: Partial<DesktopBridge> = {
        settings: async () => ({ ...baseSettings, homeDir: '/fixture/home' }),
        savePreferences: async (patch) => ({ ...baseSettings, ...patch }),
        channels: async () => [{ name: 'local', description: 'Local' }],
        legacyProjects: async () => projects,
        sessions: async (_channel, projectId) =>
          liveSessions.filter(
            (s: Session) => !projectId || s.projectId === projectId,
          ),
        createSession: async (input) => {
          createdThreadSeq += 1
          const created: Session = {
            channel: 'local',
            sessionId: `created-thread-${createdThreadSeq}`,
            chatKind: 'direct',
            chatId: input.projectId ?? null,
            projectId: input.projectId ?? null,
            isHub: false,
            workspaceCwd: '/fixture/alpha',
            task: `Created Thread ${createdThreadSeq}`,
            blank: true,
            state: 'done',
            requester: { id: 'owner', name: 'You' },
            updatedAt: '2026-12-22T01:10:00.000Z',
          }
          liveSessions.unshift(created)
          return created
        },
        messages: async ({ sessionId }) => ({
          messages:
            sessionId === 'hub-alpha' || sessionId === 'thread-alpha'
              ? [
                  {
                    id: `${sessionId}-m1`,
                    sessionId,
                    role: 'assistant',
                    text: [
                      'Here is a report:',
                      '```html',
                      `<!doctype html><title>${sessionId} Report</title><p>${sessionId} Artifact</p>`,
                      '```',
                    ].join('\n'),
                    createdAt: '2026-12-22T01:00:00.000Z',
                  },
                ]
              : [],
        }),
        searchMessages: async () => [],
        connection: async (channel) => ({
          channel,
          connected: channel === 'local',
        }),
        inspectSession: async (sessionId) => ({
          sessionId,
          cwd: '/fixture/alpha',
          modelLabel: 'claude-sonnet',
          thinkingLevel: 'medium',
          availableThinkingLevels: ['off', 'low', 'medium', 'high'],
          usage: {
            tokens: 500,
            contextWindow: 100000,
            percent: 1,
            costTotal: 0.01,
          },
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
        getProjectUsage: async () => ({
          runs: 0,
          records: 0,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          knownCostUsd: 0,
          unknownCostRecords: 0,
        }),
        onEvent: noopSub,
        onNavigateSession: noopSub,
        onOpenSettings: noopSub,
        copyMessageCode: noopAsync,
        artifacts: {
          register: async () => {
            tokenSeq += 1
            return {
              token: `tok-${tokenSeq}`,
              url: 'about:blank',
              allowNetwork: false,
            }
          },
          revoke: noopAsync,
          revokeScope: noopAsync,
          setNetwork: async (token, allowNetwork) => ({
            token,
            url: 'about:blank',
            allowNetwork,
          }),
          openPopout: noopAsync,
          openPopoutUrl: noopAsync,
          openMcpAppPopout: noopAsync,
          openInBrowser: noopAsync,
          readText: async () => '',
          saveFile: async () => ({ saved: false }),
          copyImage: async () => true,
        },
        workspaceInspector: {
          gitStatus: async () => ({
            ...gitStatus,
            files: [...gitStatus.files],
          }),
          gitDiff: async (_target, options) => ({
            path: options.path,
            text: longDiff(options.path.replaceAll(/[^a-z0-9]/gi, '_'), 90),
            binary: false,
            truncated: false,
          }),
          stage: async () => ({ ...gitStatus }),
          unstage: async () => ({ ...gitStatus }),
          discard: async () => ({ ...gitStatus }),
          commit: fail,
          push: async () => ({ summary: 'Pushed' }),
          gitLog: async () => ({
            isRepo: true,
            branch: 'main',
            ahead: 1,
            behind: 0,
            commits: [...commits],
          }),
          gitCommitDetail: async (_target, sha) => ({
            commit: commits.find((c) => c.sha === sha) ?? commits[0]!,
            files:
              sha === 'bbb22220000'
                ? [
                    {
                      path: 'src/first.ts',
                      status: 'M' as const,
                      additions: 2,
                      deletions: 1,
                      binary: false,
                    },
                    {
                      path: 'src/second.ts',
                      status: 'A' as const,
                      additions: 80,
                      deletions: 0,
                      binary: false,
                    },
                  ]
                : [
                    {
                      path: 'src/first.ts',
                      status: 'M' as const,
                      additions: 2,
                      deletions: 1,
                      binary: false,
                    },
                  ],
          }),
          gitCommitDiff: async (_target, sha, path) => ({
            path,
            text: longDiff(
              `${sha.slice(0, 7)}_${path.replaceAll(/[^a-z0-9]/gi, '_')}`,
              90,
            ),
            binary: false,
            truncated: false,
          }),
          listDir: async (_target, dir) => ({
            rootName: 'vela',
            dir: dir ?? '',
            entries:
              dir === 'src'
                ? [
                    { name: 'first.ts', path: 'src/first.ts', kind: 'file' },
                    { name: 'second.ts', path: 'src/second.ts', kind: 'file' },
                  ]
                : rootEntries,
            truncated: false,
          }),
          searchFiles: async (_target, query) => ({
            rootName: 'vela',
            entries: rootEntries.filter((e) =>
              e.path.toLowerCase().includes(query.toLowerCase()),
            ),
            truncated: false,
          }),
          readFile: async (_target, path) => ({
            path,
            content:
              path === 'README.md'
                ? `# README\n${longLines('readme', 120)}`
                : longLines(path.replaceAll(/[^a-z0-9]/gi, '_'), 120),
            size: 2048,
            binary: false,
            truncated: false,
            lineCount: 121,
          }),
        },
        herdr: {
          getSnapshot: async () => currentSeed,
          onSnapshot: (listener) => {
            snapshotListeners.add(listener)
            return () => snapshotListeners.delete(listener)
          },
          reconnect: noopAsync,
          run: fail,
          get: async () => currentSeed.terminals[0]!,
          kill: async (address) => {
            const killed =
              currentSeed.terminals.find((t) => t.address === address) ??
              currentSeed.terminals[0]!
            window.__preserveTestApi?.killShellInSnapshot(address)
            return killed
          },
          rm: noopAsync,
          label: fail,
          rename: fail,
          markSeen: noopAsync,
          markUnread: noopAsync,
          setPinned: fail,
          send: async () => ({
            terminal: 't-alpha',
            sent: true,
            bytes: 0,
            turn: 2,
          }),
          keys: async () => ({ terminal: 't-alpha', sent: true }),
          interrupt: async () => ({ terminal: 't-alpha', interrupted: true }),
          put: fail,
          readAttachmentImage: async () => undefined,
          readScreen: async () => ({
            terminal: 't-alpha',
            lines: ['$ ready'],
            cols: 120,
            rows: 36,
          }),
          openInHerdr: noopAsync,
          renameSpace: noopAsync,
          machineConnect: fail,
          machineAdd: fail,
          machineRename: fail,
          machineRm: noopAsync,
          attach: async (opts, onEvent) => {
            const matched =
              currentSeed.terminals.find((t) => t.address === opts.terminal) ??
              currentSeed.terminals[0]!
            queueMicrotask(() => {
              onEvent({
                type: 'data',
                data: new TextEncoder().encode('$ ready\r\n'),
              })
            })
            return {
              terminal: matched,
              automaticInput: false,
              resizeNotifications: Boolean(opts.resizeNotifications),
              write: () => {},
              resize: () => {},
              focus: () => {},
              ack: () => {},
              close: async () => {},
            }
          },
          getTranscript: async (address) => transcriptFor(address),
          unwatchTranscript: noopAsync,
          loadEarlierTranscript: async (address) => transcriptFor(address),
          listTranscriptCandidates: async () => [],
          bindTranscript: async (address) => transcriptFor(address),
          onTranscriptUpdate: noopSub,
          onLivePreview: noopSub,
          getApproval: async () => null,
          resolveApproval: async () => ({ ok: true }),
          setActiveTerminal: noopAsync,
          onNavigateTerminal: noopSub,
          getSettings: async () => defaultHerdrSettings,
          saveSettings: async () => defaultHerdrSettings,
          askSideChat: fail,
          cancelSideChat: noopAsync,
          closeSideChat: noopAsync,
          getModelControl: async () => null,
          applyModelChange: async () => ({ ok: true, applied: false }),
          listCommands: async () => [],
        },
      }
      window.vela = { ...window.vela, ...bridge } as DesktopBridge
    },
    {
      baseSettings: initialSettings,
      projects: [projAlpha, projBeta],
      sessions: [hubAlpha, threadAlpha, hubBeta],
      seed: snapshot,
    },
  )

  const pageErrors: string[] = []
  const onPageError = (err: Error) => pageErrors.push(err.message)
  page.on('pageerror', onPageError)

  try {
    await openRenderer()
    const sidebar = page.getByLabel('Sidebar')

    // 1. Open Agent Alpha -> configure Files panel (expand src, select README.md, Code mode, scroll) + Terminal mode (t-shell) + Maximize drawer.
    await sidebar.getByRole('button', { name: /Agent Alpha/ }).click()
    await page
      .getByRole('heading', { name: 'Agent Alpha', exact: true })
      .waitFor()

    await page.locator('[data-inspector-trigger="files"]').click()
    const filesDrawer = page.getByRole('complementary', {
      name: 'Files drawer',
    })
    await filesDrawer.waitFor()

    // Expand `src` and select `README.md`, then switch `[Preview | Code]` -> `Code`.
    await filesDrawer.locator('button[title="src"]').click()
    await filesDrawer.getByRole('button', { name: /first\.ts/ }).waitFor()
    await filesDrawer.locator('button[title="README.md"]').click()
    await filesDrawer.locator('[data-files-rich-preview="markdown"]').waitFor()
    await filesDrawer.locator('label', { hasText: /^Code$/ }).click()
    await filesDrawer.getByText('readme_1 = 1').waitFor()

    // Scroll both the tree list and code preview.
    await filesDrawer.evaluate((drawerEl) => {
      const scrollers = drawerEl.querySelectorAll<HTMLElement>(
        '.overflow-y-auto, .overflow-auto',
      )
      for (const el of scrollers) {
        if (el.querySelector('table')) {
          el.scrollTop = 180
          el.dispatchEvent(new Event('scroll'))
        } else if (el.querySelector('ul[aria-label="Workspace files"]')) {
          el.scrollTop = 90
          el.dispatchEvent(new Event('scroll'))
        }
      }
    })

    // Switch Agent Alpha to Terminal mode, pick `zsh` (`t-shell`), then maximize the Files drawer.
    await page
      .getByRole('radiogroup', { name: 'View mode' })
      .getByText('Terminal', { exact: true })
      .click()
    const shellTab = page.locator('[data-drawer-terminal-tab="t-shell"]')
    await shellTab.waitFor()
    await shellTab.click()
    expect(await shellTab.getAttribute('aria-selected')).toBe('true')

    await filesDrawer.getByRole('button', { name: 'Expand drawer' }).click()
    expect(await filesDrawer.getAttribute('data-drawer-maximized')).toBe('true')

    // 2. Switch to Agent Beta (first visit: clean defaults, drawer closed, Chat mode).
    await sidebar.getByRole('button', { name: /Agent Beta/ }).click()
    await page
      .getByRole('heading', { name: 'Agent Beta', exact: true })
      .waitFor()
    expect(await page.locator('aside[data-drawer-tab]').count()).toBe(0)
    expect(
      await page
        .locator('[data-herdr-terminal="t-beta"] > main')
        .getAttribute('data-view-mode'),
    ).toBe('chat')

    // Open Changes drawer on Agent Beta, select unstaged `src/second.ts`, and scroll its diff.
    await page.locator('[data-inspector-trigger="change"]').click()
    const betaChanges = page.getByRole('complementary', {
      name: 'Changes drawer',
    })
    await betaChanges.waitFor()
    await betaChanges.locator('button[title="src/second.ts"]').click()
    await betaChanges.getByText('src_second_ts_line_1 = 1').waitFor()
    await betaChanges.evaluate((drawerEl) => {
      const codeEl = drawerEl.querySelector<HTMLElement>(
        'table[aria-label="Unified diff"]',
      )?.parentElement
      if (codeEl) {
        codeEl.scrollTop = 140
        codeEl.dispatchEvent(new Event('scroll'))
      }
    })

    // 3. Switch BACK to Agent Alpha -> restores maximized Files drawer, Terminal mode + t-shell, src expanded, README.md in Code mode, and scroll positions!
    await sidebar.getByRole('button', { name: /Agent Alpha/ }).click()
    const restoredAlphaFiles = page.getByRole('complementary', {
      name: 'Files drawer',
    })
    await restoredAlphaFiles.waitFor()
    expect(await restoredAlphaFiles.getAttribute('data-drawer-maximized')).toBe(
      'true',
    )
    await restoredAlphaFiles
      .getByRole('button', { name: 'Restore split view' })
      .click()
    expect(
      await page
        .locator('[data-herdr-terminal="t-alpha"] > main')
        .getAttribute('data-view-mode'),
    ).toBe('terminal')
    expect(
      await page
        .locator('[data-drawer-terminal-tab="t-shell"]')
        .getAttribute('aria-selected'),
    ).toBe('true')
    expect(
      await restoredAlphaFiles
        .locator('button[title="src"]')
        .getAttribute('aria-expanded'),
    ).toBe('true')
    await restoredAlphaFiles.getByText('readme_1 = 1').waitFor()
    expect(
      await restoredAlphaFiles
        .locator('[data-files-rich-preview="markdown"]')
        .count(),
    ).toBe(0)
    await page.waitForFunction(() => {
      const drawerEl = document.querySelector(
        'aside[aria-label="Files drawer"]',
      )
      const codeEl = drawerEl?.querySelector('table')?.parentElement
      const treeEl = drawerEl?.querySelector(
        'ul[aria-label="Workspace files"]',
      )?.parentElement
      return (codeEl?.scrollTop ?? 0) >= 100 && (treeEl?.scrollTop ?? 0) >= 50
    })

    // Kill space-terminal sub-tab `zsh` (`t-shell`) -> active tab falls back to Agent Alpha (`t-alpha`).
    await page.getByRole('button', { name: 'Close zsh' }).click()
    const closeDialog = page.getByRole('dialog', { name: 'Close terminal' })
    await closeDialog.waitFor()
    await closeDialog
      .getByRole('button', { name: 'Close terminal', exact: true })
      .click()
    await closeDialog.waitFor({ state: 'hidden' })
    expect(
      await page
        .locator('[data-drawer-terminal-tab="t-alpha"]')
        .getAttribute('aria-selected'),
    ).toBe('true')

    // 4. Verify CommitPanel preservation + vanished SHA fallback on Agent Alpha.
    await page.locator('[data-inspector-trigger="commit"]').click()
    const alphaCommits = page.getByRole('complementary', {
      name: 'Commits drawer',
    })
    await alphaCommits.waitFor()
    await alphaCommits.getByRole('button', { name: /Second commit/ }).click()
    await alphaCommits.getByRole('button', { name: /second\.ts/ }).click()
    await alphaCommits.getByText('bbb2222_src_second_ts_line_1 = 1').waitFor()

    await sidebar.getByRole('button', { name: /Agent Beta/ }).click()
    const restoredBetaChanges = page.getByRole('complementary', {
      name: 'Changes drawer',
    })
    await restoredBetaChanges.waitFor()
    await restoredBetaChanges.getByText('src_second_ts_line_1 = 1').waitFor()
    await page.waitForFunction(() => {
      const codeEl = document.querySelector(
        'aside[aria-label="Changes drawer"] table[aria-label="Unified diff"]',
      )?.parentElement
      return (codeEl?.scrollTop ?? 0) >= 100
    })

    // One-shot jump hint check: Changes -> Open file -> pick README.md -> switch away & back keeps README.md.
    await restoredBetaChanges.getByRole('button', { name: 'Open file' }).click()
    const betaFiles = page.getByRole('complementary', { name: 'Files drawer' })
    await betaFiles.waitFor()
    await betaFiles.getByText('src_second_ts_1 = 1').waitFor()
    await betaFiles.getByRole('button', { name: 'README.md' }).click()
    await betaFiles.locator('[data-files-rich-preview="markdown"]').waitFor()

    await sidebar.getByRole('button', { name: /Agent Alpha/ }).click()
    await alphaCommits.waitFor()
    await alphaCommits.getByText('bbb2222_src_second_ts_line_1 = 1').waitFor()

    await sidebar.getByRole('button', { name: /Agent Beta/ }).click()
    await betaFiles.waitFor()
    await betaFiles.locator('[data-files-rich-preview="markdown"]').waitFor()

    // Vanished commit SHA & vanished changed file fall back cleanly.
    await page.evaluate(() => {
      window.__preserveTestApi?.vanishSecondCommit()
      window.__preserveTestApi?.vanishUnstagedFile()
    })
    await page.locator('[data-inspector-trigger="change"]').click()
    await restoredBetaChanges.waitFor()
    await restoredBetaChanges.getByText('src_first_ts_line_1 = 1').waitFor()

    await sidebar.getByRole('button', { name: /Agent Alpha/ }).click()
    await alphaCommits.waitFor()
    await alphaCommits.getByText('aaa1111_src_first_ts_line_1 = 1').waitFor()

    // 5. ArtifactsPanel selection preserves non-default selected artifact per scope.
    await page.locator('[data-inspector-trigger="artifacts"]').click()
    const alphaArtifacts = page.getByRole('complementary', {
      name: 'Artifacts drawer',
    })
    await alphaArtifacts.waitFor()
    await alphaArtifacts
      .locator('[data-artifact-switcher-trigger="true"]')
      .click()
    await page.getByRole('option', { name: /Artifact One/ }).click()
    await alphaArtifacts
      .locator('[data-artifact-switcher-trigger="true"]')
      .getByText('Artifact One')
      .waitFor()

    await sidebar.getByRole('button', { name: /Agent Beta/ }).click()
    await restoredBetaChanges.waitFor()
    await sidebar.getByRole('button', { name: /Agent Alpha/ }).click()
    await alphaArtifacts.waitFor()
    await alphaArtifacts
      .locator('[data-artifact-switcher-trigger="true"]')
      .getByText('Artifact One')
      .waitFor()

    // 6. Projects inspector preservation: Alpha (Artifacts) -> Herdr -> Alpha -> Beta (closed) -> Alpha -> Explicit close -> stays closed.
    await sidebar.getByRole('button', { name: /Alpha Workspace/ }).click()
    const artifactCard = page.locator('[data-artifact-card]').first()
    await artifactCard.waitFor()
    await artifactCard.click()
    const projectInspector = page.getByRole('complementary', {
      name: 'Inspector',
    })
    await projectInspector.waitFor()
    expect(
      await projectInspector
        .getByRole('tab', { name: /Artifacts/ })
        .getAttribute('aria-selected'),
    ).toBe('true')

    // Maximize Projects SessionInspector -> Project A -> Herdr -> Project A restores open + maximized + Artifacts!
    await projectInspector
      .getByRole('button', { name: 'Expand inspector' })
      .click()
    expect(
      await projectInspector.getAttribute('data-inspector-maximized'),
    ).toBe('true')

    await sidebar.getByRole('button', { name: /Agent Alpha/ }).click()
    await alphaArtifacts.waitFor()
    await sidebar.getByRole('button', { name: /Alpha Workspace/ }).click()
    await projectInspector.waitFor()
    expect(
      await projectInspector.getAttribute('data-inspector-maximized'),
    ).toBe('true')
    expect(
      await projectInspector
        .getByRole('tab', { name: /Artifacts/ })
        .getAttribute('aria-selected'),
    ).toBe('true')
    await projectInspector
      .getByRole('button', { name: 'Restore inspector' })
      .click()
    expect(
      await projectInspector.getAttribute('data-inspector-maximized'),
    ).toBeNull()

    // Project A -> Project B (never opened -> closed) -> Project A (still open on Artifacts!).
    await sidebar.getByRole('button', { name: /Beta Workspace/ }).click()
    await page
      .getByRole('heading', { name: 'Beta Workspace', exact: true })
      .waitFor()
    expect(await projectInspector.count()).toBe(0)
    await sidebar.getByRole('button', { name: /Alpha Workspace/ }).click()
    await projectInspector.waitFor()
    expect(
      await projectInspector
        .getByRole('tab', { name: /Artifacts/ })
        .getAttribute('aria-selected'),
    ).toBe('true')

    // Session 1 (Main hub) -> Session 2 (Full-view thread on Files) -> ⌘N creates new thread in ThreadsDrawer cleanly!
    await page.getByRole('button', { name: /threads/i }).click()
    const threadsDrawer = page.getByRole('complementary', { name: 'Threads' })
    await threadsDrawer.waitFor()
    await threadsDrawer
      .getByRole('button', { name: /Alpha Worker Thread/ })
      .click()
    await threadsDrawer.locator('[data-artifact-card]').first().click()
    await projectInspector.waitFor()
    await projectInspector
      .getByRole('tab', { name: 'Files', exact: true })
      .click()
    expect(
      await projectInspector
        .getByRole('tab', { name: 'Files', exact: true })
        .getAttribute('aria-selected'),
    ).toBe('true')

    // Blocking #2 regression: ⌘N from full-view thread opens newly created thread in ThreadsDrawer without leaving inspector stuck open.
    const isMac = await page.evaluate(() =>
      navigator.platform.startsWith('Mac'),
    )
    const mod = isMac ? 'Meta' : 'Control'
    await page.keyboard.press(`${mod}+n`)
    await threadsDrawer.waitFor()
    await projectInspector.waitFor({ state: 'detached' })

    // Re-open Inspector on Main hub (`hub-alpha`) on Artifacts.
    await page.getByRole('button', { name: 'Toggle Inspector' }).click()
    await projectInspector.waitFor()
    expect(
      await projectInspector
        .getByRole('tab', { name: /Artifacts/ })
        .getAttribute('aria-selected'),
    ).toBe('true')

    // Blocking #1A regression: opening a thread via ⌘K while hub inspector is open MUST open ThreadsDrawer and preserve thread-alpha's saved 'Files' tab!
    await page.keyboard.press(`${mod}+k`)
    const palette = page.getByRole('dialog', { name: 'Command palette' })
    await palette.waitFor()
    await palette.getByRole('combobox').fill('Alpha Worker Thread')
    await palette.getByRole('option', { name: /Alpha Worker Thread/ }).click()
    await threadsDrawer.waitFor()
    expect(await projectInspector.count()).toBe(0)
    const savedThreadTab = await page.evaluate(() => {
      const raw = localStorage.getItem('vela:layout:v1')
      if (!raw) return null
      const parsed = JSON.parse(raw) as {
        inspectorTabByScope?: Record<string, string>
      }
      return parsed.inspectorTabByScope?.['thread-alpha'] ?? null
    })
    expect(savedThreadTab).toBe('Files')

    // Blocking #1B regression: ⌘[ history back to a thread entry opens ThreadsDrawer even after hub inspector was reopened.
    await sidebar.getByRole('button', { name: /Beta Workspace/ }).click()
    await page
      .getByRole('heading', { name: 'Beta Workspace', exact: true })
      .waitFor()
    await sidebar.getByRole('button', { name: /Alpha Workspace/ }).click()
    await page.getByRole('button', { name: 'Toggle Inspector' }).click()
    await projectInspector.waitFor()
    await sidebar.getByRole('button', { name: /Beta Workspace/ }).click()
    await page
      .getByRole('heading', { name: 'Beta Workspace', exact: true })
      .waitFor()
    // Back once -> Alpha hub (inspector restores open!).
    await page.keyboard.press(`${mod}+[`)
    await projectInspector.waitFor()
    // Back twice -> Alpha thread history entry (ThreadsDrawer opens, hub inspector closes cleanly!).
    await page.keyboard.press(`${mod}+[`)
    await page
      .getByRole('heading', { name: 'Beta Workspace', exact: true })
      .waitFor()
    await page.keyboard.press(`${mod}+[`)
    await threadsDrawer.waitFor()
    expect(await projectInspector.count()).toBe(0)

    // Re-open + maximize, then explicit close resets maximized and persists closed state across switches.
    await page.getByRole('button', { name: 'Toggle Inspector' }).click()
    await projectInspector.waitFor()
    await projectInspector
      .getByRole('button', { name: 'Expand inspector' })
      .click()
    expect(
      await projectInspector.getAttribute('data-inspector-maximized'),
    ).toBe('true')
    await projectInspector
      .getByRole('button', { name: 'Close inspector' })
      .click()
    await projectInspector.waitFor({ state: 'detached' })
    await sidebar.getByRole('button', { name: /Beta Workspace/ }).click()
    await page
      .getByRole('heading', { name: 'Beta Workspace', exact: true })
      .waitFor()
    await sidebar.getByRole('button', { name: /Alpha Workspace/ }).click()
    await page
      .getByRole('heading', { name: 'Alpha Workspace', exact: true })
      .waitFor()
    expect(await projectInspector.count()).toBe(0)
    await page.getByRole('button', { name: 'Toggle Inspector' }).click()
    await projectInspector.waitFor()
    expect(
      await projectInspector.getAttribute('data-inspector-maximized'),
    ).toBeNull()

    expect(pageErrors).toEqual([])
  } finally {
    page.off('pageerror', onPageError)
    if (pageErrors.length > 0) {
      console.error('[inspector-state-preservation pageErrors]', pageErrors)
    }
    await script.dispose()
    await page.evaluate(() => {
      localStorage.removeItem('vela.herdr.drawerWidth')
      localStorage.removeItem('vela:layout:v1')
    })
  }
}, 60_000)
