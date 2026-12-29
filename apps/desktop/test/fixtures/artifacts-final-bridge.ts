/**
 * Renderer `window.vela` bridge seed for `artifacts-final-e2e.test.ts`, combining
 * real `vela-artifact://` + `mcpApps` IPC with a loopback Open Artifacts embed server
 * and realistic Herdr + Project transcripts.
 */

import type { SettingsState } from '../../src/shared/bridge.ts'

export type FinalTestLog = {
  herdrSends: Array<{ address: string; text: string }>
  sessionSubmits: Array<{ sessionId: string; text: string }>
  oaAttachCalls: Array<{ session?: string | null; workspace?: string | null }>
  oaDetachCalls: Array<{ session?: string | null }>
  oaShellCommands: Array<{ view: string; command: unknown }>
  oaGetContextCalls: Array<{ url: string }>
  oaReconnectCalls: Array<{ start?: boolean }>
  oaListCalls: number
  oaAgentManageCalls: Array<{ id: string; action: string }>
  openedLinks: string[]
}

export type FinalInitArgs = {
  baseSettings: SettingsState
  localCwd: string
  jsxSource: string
}

export function installFinalRendererBridge(seed: FinalInitArgs) {
  if (window.top !== window) return
  const w = window as unknown as {
    __finalLog: FinalTestLog
    __finalApi: {
      setTheme: (theme: 'light' | 'dark') => void
      emitOaShellEvent: (view: string, event: unknown) => void
      emitOaStatus: (status: Record<string, unknown>) => void
    }
    __realArtifactsBridge: Record<
      string,
      (...args: unknown[]) => Promise<unknown>
    >
    __realMcpAppsBridge: Record<
      string,
      (...args: unknown[]) => Promise<unknown>
    >
    __oaServerConfig: { embedUrl: string; viewUrl: string }
    vela: unknown
  }

  const realArtifacts = w.__realArtifactsBridge
  const realMcpApps = w.__realMcpAppsBridge
  const oaCfg = w.__oaServerConfig

  const log: FinalTestLog = {
    herdrSends: [],
    sessionSubmits: [],
    oaAttachCalls: [],
    oaDetachCalls: [],
    oaShellCommands: [],
    oaGetContextCalls: [],
    oaReconnectCalls: [],
    oaListCalls: 0,
    oaAgentManageCalls: [],
    openedLinks: [],
  }
  w.__finalLog = log

  const oaListeners = new Set<(ev: unknown) => void>()
  let currentSettings = { ...seed.baseSettings, theme: 'light' as const }

  w.__finalApi = {
    setTheme(theme) {
      document.documentElement.dataset.theme = theme
    },
    emitOaShellEvent(view, event) {
      for (const fn of oaListeners) {
        fn({ type: 'shell', view, session: 'herdr:t-final', event })
      }
    },
    emitOaStatus(status) {
      for (const fn of oaListeners) {
        fn({ type: 'status', status })
      }
    },
  }

  const herdrTerm = {
    address: 't-final',
    machine: null,
    id: 't-final',
    name: null,
    title: 'Artifact Studio',
    state: 'live',
    cwd: seed.localCwd,
    argv: ['claude'],
    pid: 1001,
    cols: 120,
    rows: 36,
    parent: null,
    created_ms: 1700000000000,
    exit_code: null,
    turn: 2,
    engine: 'claude',
    status: { state: 'idle', app: 'claude' },
    status_ms: 1700000010000,
    foreground: { name: 'claude', argv: ['claude'], cwd: seed.localCwd },
    labels: {
      'herdr.space': 'sp-vela',
      'git.branch': 'main',
      'vela.title': 'Artifact Studio',
    },
    records: {},
    unread: false,
  }

  const mcpTerm = {
    ...herdrTerm,
    address: 't-mcp',
    id: 't-mcp',
    title: 'Vela Workbench',
    labels: {
      'herdr.space': 'sp-vela',
      'git.branch': 'main',
      'vela.title': 'Vela Workbench',
    },
  }

  const herdrSnapshot = {
    connection: 'connected',
    socketPath: '/tmp/herdr.sock',
    version: '0.1.23',
    coreName: 'herdr-core',
    features: ['v1'],
    herdrAppAvailable: false,
    machines: [],
    templates: [],
    docs: {
      '': {
        machine: null,
        spaces: [
          {
            id: 'sp-vela',
            name: 'Vela',
            folder: seed.localCwd,
            tabs: [
              { id: 'tab-1', name: '1', terminals: ['t-final'] },
              { id: 'tab-2', name: '2', terminals: ['t-mcp'] },
            ],
          },
        ],
      },
    },
    terminals: [herdrTerm, mcpTerm],
    sessionTitles: {},
  }

  const herdrMessages = [
    {
      id: 'hu1',
      sessionId: 'sess-final',
      role: 'user',
      text: 'Build a live React release readiness counter and sync our roadmap.',
      createdAt: '2026-12-20T14:00:00.000Z',
    },
    {
      id: 'ha1',
      sessionId: 'sess-final',
      role: 'assistant',
      createdAt: '2026-12-20T14:00:05.000Z',
      text: `Here is your offline interactive counter component:\n\n\`\`\`tsx\n${seed.jsxSource}\n\`\`\``,
    },
  ]

  const project = {
    channel: 'local' as const,
    id: 'proj-final',
    name: 'Vela Workbench',
    cwd: seed.localCwd,
    location: { environment: 'local', cwd: seed.localCwd },
    hubSessionId: 'sess-proj-final',
    defaultDriver: 'vela',
  }

  const projectSession = {
    channel: 'local',
    sessionId: 'sess-proj-final',
    chatId: 'proj-final',
    chatKind: 'direct',
    projectId: 'proj-final',
    isHub: true,
    workspaceCwd: seed.localCwd,
    location: { environment: 'local', cwd: seed.localCwd },
    task: 'Telemetry Dashboard',
    state: 'done',
    requester: { id: 'u1', name: 'Liam' },
    updatedAt: '2026-12-20T14:00:00.000Z',
    hasActivity: true,
  }

  const projectMessages = [
    {
      id: 'pu1',
      sessionId: 'sess-proj-final',
      role: 'user',
      text: 'Open live service telemetry.',
      createdAt: '2026-12-20T14:01:00.000Z',
    },
    {
      id: 'pa1',
      sessionId: 'sess-proj-final',
      role: 'assistant',
      createdAt: '2026-12-20T14:01:05.000Z',
      text: 'Opened the live telemetry dashboard app below.',
      tools: [
        {
          id: 'call-mcp-1',
          name: 'mcp__analytics__inspect_metrics',
          input: { window: '1h' },
          output: 'p95 latency: 18 ms',
          status: 'done',
          mcpApp: {
            server: 'analytics',
            tool: 'inspect_metrics',
            resourceUri: 'ui://analytics/dashboard.html',
            prefersBorder: false,
            toolResult: {
              content: [{ type: 'text', text: 'p95 latency: 18 ms' }],
              structuredContent: { p95Ms: 18 },
            },
          },
        },
      ],
    },
    {
      id: 'pu2',
      sessionId: 'sess-proj-final',
      role: 'user',
      text: 'Refresh metrics over the 24h window.',
      createdAt: '2026-12-20T14:01:20.000Z',
    },
    {
      id: 'pa2',
      sessionId: 'sess-proj-final',
      role: 'assistant',
      createdAt: '2026-12-20T14:01:25.000Z',
      text: 'Updated live service telemetry over 24h.',
      tools: [
        {
          id: 'call-mcp-2',
          name: 'mcp__analytics__inspect_metrics',
          input: { window: '24h' },
          output: 'p95 latency: 42 ms',
          status: 'done',
          mcpApp: {
            server: 'analytics',
            tool: 'inspect_metrics',
            resourceUri: 'ui://analytics/dashboard.html',
            prefersBorder: false,
            toolResult: {
              content: [{ type: 'text', text: 'p95 latency: 42 ms' }],
              structuredContent: { p95Ms: 42 },
            },
          },
        },
      ],
    },
  ]

  const oaCards = [
    {
      id: 'oa-roadmap-1',
      url: 'open-artifacts://artifact/oa-roadmap-1',
      title: 'Q4 Release Roadmap',
      type: 'deck',
      viewUrl: oaCfg.viewUrl,
      publicUrl: null,
      thumbnail: null,
      updatedAt: '2026-12-20T14:02:00.000Z',
      session: 'herdr:t-final',
      workspace: seed.localCwd,
    },
  ]

  const oaStatus = {
    state: 'connected',
    version: '0.4.2',
    daemonUrl: new URL(oaCfg.embedUrl).origin,
    features: ['embed', 'wake'],
    embedOrigins: [new URL(oaCfg.embedUrl).origin],
  }

  const oaAgents = [
    {
      id: 'vela',
      title: 'Vela',
      found: true,
      state: 'not_installed',
      version: null as string | null,
      actions: ['install'],
    },
    {
      id: 'claude-code',
      title: 'Claude Code',
      found: true,
      state: 'installed',
      version: '0.32.1' as string | null,
      actions: ['uninstall'],
    },
    {
      id: 'codex',
      title: 'Codex',
      found: true,
      state: 'not_installed',
      version: null as string | null,
      actions: ['install'],
    },
    {
      id: 'antigravity',
      title: 'Antigravity',
      found: true,
      state: 'outdated',
      version: '0.31.0' as string | null,
      actions: ['update', 'uninstall'],
    },
    {
      id: 'pi',
      title: 'Pi',
      found: false,
      state: 'not_found',
      version: null as string | null,
      actions: [],
    },
  ]

  const emptyGit = {
    isRepo: true,
    branch: 'main',
    ahead: 0,
    behind: 0,
    files: [],
    totalAdditions: 0,
    totalDeletions: 0,
  }

  const buildIntegrationsSnapshot = () => {
    const oaOutdated = oaAgents.filter(
      (a) => a.state === 'outdated' || a.state === 'broken',
    )
    const badge = {
      outdatedCount: oaOutdated.filter((a) => a.state === 'outdated').length,
      brokenCount: oaOutdated.filter((a) => a.state === 'broken').length,
      items: oaOutdated.map((a) => ({
        id: `oa:${a.id}`,
        category: 'open-artifacts' as const,
        state:
          a.state === 'broken' ? ('broken' as const) : ('outdated' as const),
      })),
    }
    const makeAbsentSkill = (skillId: string, hash: string) => {
      const path = `/Users/test/.agents/skills/${skillId}`
      const base = {
        path,
        state: 'absent' as const,
        managed: false,
        actions: ['install' as const],
      }
      return {
        available: true,
        bundledPath: `/app/examples/skills/${skillId}/SKILL.md`,
        bundledHash: hash,
        bundledShortHash: hash.slice(0, 8),
        shared: { ...base, installedHash: null, installedAppVersion: null },
        engines: [
          { id: 'vela' as const, title: 'Vela', nativeShared: true, ...base },
        ],
        hasOutdatedManaged: false,
      }
    }
    return {
      intelligentUi: makeAbsentSkill('intelligent-ui', '0123456789abcdef'),
      hooks: {
        agy: {
          state: 'absent' as const,
          path: '/Users/test/.gemini/config/plugins/vela-desktop-host',
          pluginVersion: '1.2.0',
          installedVersion: null,
        },
        external: [],
        hasOutdatedManaged: false,
      },
      openArtifacts: {
        runtimeVersion: '0.32.1',
        available: true,
        agents: oaAgents.map((a) => ({ ...a, actions: [...a.actions] })),
      },
      projectMcp: {
        id: 'vela-project-mcp' as const,
        isolationMode: 'per-session' as const,
        sessionDirMode: '0700' as const,
        secretFileMode: '0600' as const,
        sessionRootPath: '/Users/test/.vela/projects-sessions',
        touchesGlobalConfig: false as const,
        engines: [],
      },
      hostContextPreview: 'Vela Desktop host context preview',
      cliLauncher: null,
      managedScripts: [
        {
          id: 'pi-telemetry' as const,
          path: '/Users/test/.vela/desktop/vela-pi-telemetry.mjs',
          exists: false,
          sizeBytes: null,
        },
      ],
      badge,
    }
  }

  const noop = async () => {}
  const noopSub = () => () => {}
  const okIntegration = async () => ({
    ok: true,
    snapshot: buildIntegrationsSnapshot(),
  })

  w.vela = {
    platform: 'darwin',
    integrations: {
      getBadge: async () => buildIntegrationsSnapshot().badge,
      getSnapshot: async () => buildIntegrationsSnapshot(),
      manageSkill: okIntegration,
      installMissingSkill: async () => ({
        ok: true,
        appliedCount: 0,
        results: [],
        snapshot: buildIntegrationsSnapshot(),
      }),
      manageHook: okIntegration,
      manageOpenArtifacts: async (id: string, action: string) => {
        log.oaAgentManageCalls.push({ id, action })
        const entry = oaAgents.find((a) => a.id === id)
        if (entry) {
          if (action === 'install' || action === 'update') {
            entry.state = 'installed'
            entry.version = '0.32.1'
            entry.actions = ['uninstall']
          } else if (action === 'uninstall') {
            entry.state = 'not_installed'
            entry.version = null
            entry.actions = ['install']
          }
        }
        return { ok: true, snapshot: buildIntegrationsSnapshot() }
      },
      installMissingOpenArtifacts: async () => ({
        ok: true,
        appliedCount: 0,
        results: [],
        snapshot: buildIntegrationsSnapshot(),
      }),
      manageCliLauncher: async () => ({
        ok: true,
        snapshot: buildIntegrationsSnapshot(),
      }),
      updateAll: async () => ({
        ok: true,
        updatedCount: 0,
        results: [],
        snapshot: buildIntegrationsSnapshot(),
      }),
    },
    update: noop,
    restoreUpdate: async () => undefined,
    onUpdate: noopSub,
    onUpdateSnapshot: noopSub,
    onEvent: noopSub,
    channels: async () => [{ name: 'local', description: 'Local' }],
    settings: async () => currentSettings,
    terminal: async () => undefined,
    saveModel: async () => currentSettings,
    saveLark: async () => currentSettings,
    savePreferences: async (patch: Record<string, unknown>) => {
      currentSettings = { ...currentSettings, ...patch }
      return currentSettings
    },
    pinWorkspace: async (cwd: string) => ({ cwd, settings: currentSettings }),
    legacyProjects: async () => [project],
    openProject: async () => project,
    removeProject: async () => true,
    updateProject: async () => project,
    ensureProjectHub: async () => project,
    sessions: async () => [projectSession],
    createSession: async () => projectSession,
    renameSession: async () => projectSession,
    deleteSession: async () => true,
    setSessionArchived: async () => projectSession,
    sessionDiff: async () => ({ files: [] }),
    previewWorktree: async () => ({ branch: 'main', files: [], clean: true }),
    mainSessionPreflight: async () => ({
      ok: true,
      fingerprint: 'fp',
      dirty: false,
      running: false,
    }),
    restartMainSession: async () => projectSession,
    listPreviousMainConversations: async () => ({ conversations: [] }),
    readPreviousMainConversation: async () => ({ messages: [] }),
    connection: async () => ({ connected: true }),
    messages: async () => ({ messages: projectMessages }),
    openMessage: async () => ({
      session: projectSession,
      messages: projectMessages,
    }),
    searchMessages: async () => [],
    submit: async (
      _channel: string,
      msg: { sessionId?: string; text?: string },
    ) => {
      log.sessionSubmits.push({
        sessionId: msg.sessionId ?? '',
        text: msg.text ?? '',
      })
      return { outcome: 'posted', sessionId: msg.sessionId }
    },
    stop: async () => true,
    discoverLarkGroup: async () => undefined,
    confirmLarkGroup: noop,
    cancelLarkSetup: noop,
    chooseFolder: async () => undefined,
    chooseFiles: async () => [],
    readUserImage: async () => undefined,
    readOutputImage: async () => undefined,
    loadExternalImage: async () => '',
    openLarkChat: noop,
    openMessageLink: async (url: string) => {
      log.openedLinks.push(url)
    },
    copyMessageCode: noop,
    showContextMenu: async () => null,
    listApprovals: async () => [],
    resolveApproval: async () => true,
    trayState: async () => ({ needsAttention: 0, active: 0 }),
    setActiveSessions: noop,
    listRoutines: async () => ({ timezone: 'UTC', routines: [] }),
    createRoutine: async () => ({}),
    editRoutine: async () => undefined,
    cancelRoutine: async () => false,
    listMemory: async () => [],
    getMemory: async () => null,
    saveMemory: async () => 'ok',
    deleteMemory: async () => false,
    lintMemory: async () => [],
    listEnvironments: async () => [],
    saveEnvironment: noop,
    deleteEnvironment: noop,
    restartEnvironment: noop,
    hostCatalog: async () => ({ models: [], drivers: [] }),
    listDrivers: async () => [],
    driverModels: async () => [],
    applySessionEngine: async () => projectSession,
    setSessionModel: async () => ({ modelLabel: 'claude-sonnet' }),
    setSessionThinkingLevel: async () => ({ thinkingLevel: 'medium' }),
    runSessionCommand: async () => ({ ok: true }),
    compactSession: async () => false,
    exportSession: async () => '',
    cloneSession: async () => ({}),
    revealPath: noop,
    databaseSize: async () => 1024,
    restartDaemon: noop,
    openFolderInApp: noop,
    workspaceActivity: async () => [],
    getProjectInstructions: async () => ({
      content: '',
      exists: false,
      path: '',
    }),
    saveProjectInstructions: async () => ({
      content: '',
      exists: true,
      path: '',
    }),
    getProjectUsage: async () => ({
      totalCost: 0,
      totalTokens: 0,
      sessions: 1,
    }),
    inspectSession: async (sessionId: string) => ({
      sessionId,
      cwd: seed.localCwd,
      modelLabel: 'claude-sonnet',
      thinkingLevel: 'medium',
      usage: { tokens: 1200, contextWindow: 100_000, percent: 1, costTotal: 0 },
      activeTools: [],
      skills: [],
      runningJobs: [],
    }),
    herdr: {
      getSnapshot: async () => herdrSnapshot,
      onSnapshot: noopSub,
      reconnect: noop,
      run: async () => herdrTerm,
      get: async () => herdrTerm,
      kill: async () => herdrTerm,
      rm: noop,
      label: async () => herdrTerm,
      rename: async () => herdrTerm,
      markSeen: noop,
      markUnread: noop,
      setPinned: async () => herdrTerm,
      renameSpace: noop,
      openInHerdr: noop,
      setActiveTerminal: noop,
      onNavigateTerminal: noopSub,
      onTranscriptUpdate: noopSub,
      onLivePreview: noopSub,
      getApproval: async () => null,
      resolveApproval: async () => ({ ok: true }),
      getSettings: async () => ({
        notificationsEnabled: true,
        suppressWhenHerdrFrontmost: true,
        defaultBypassPermissions: false,
        mutedTerminals: [],
      }),
      saveSettings: async (s: unknown) => s,
      getTranscript: async (address?: string) =>
        address === 't-mcp'
          ? {
              terminal: 't-mcp',
              binding: {
                kind: 'file',
                engine: 'claude',
                sessionId: 'sess-proj-final',
                source: 'label',
              },
              messages: projectMessages,
              hasEarlier: false,
              totalLines: projectMessages.length,
            }
          : {
              terminal: 't-final',
              binding: {
                kind: 'file',
                engine: 'claude',
                sessionId: 'sess-final',
                source: 'label',
              },
              messages: herdrMessages,
              hasEarlier: false,
              totalLines: herdrMessages.length,
            },
      unwatchTranscript: noop,
      loadEarlierTranscript: async () => ({
        terminal: 't-final',
        binding: { kind: 'unbound', engine: 'claude' },
        messages: [],
        hasEarlier: false,
        totalLines: 0,
      }),
      listTranscriptCandidates: async () => [],
      bindTranscript: async () => ({
        terminal: 't-final',
        binding: { kind: 'unbound', engine: 'claude' },
        messages: [],
        hasEarlier: false,
        totalLines: 0,
      }),
      send: async (address: string, text: string) => {
        log.herdrSends.push({ address, text })
        return { terminal: address, sent: true, bytes: text.length, turn: 3 }
      },
      keys: async () => ({ terminal: 't-final', sent: true }),
      interrupt: async () => ({ terminal: 't-final', interrupted: true }),
      put: async (_a: string, name: string) => ({
        path: `/tmp/${name}`,
        bytes: 0,
      }),
      readAttachmentImage: async () => undefined,
      readScreen: async () => ({
        terminal: 't-final',
        lines: ['$'],
        cols: 120,
        rows: 36,
      }),
      getModelControl: async () => null,
      applyModelChange: async () => ({ ok: true, applied: false }),
      listCommands: async () => [],
      askSideChat: async () => ({
        ok: true,
        answer: '',
        via: 'fork',
        thread: null,
      }),
      cancelSideChat: noop,
      closeSideChat: noop,
      attach: async () => ({
        terminal: herdrTerm,
        automaticInput: false,
        resizeNotifications: false,
        write: () => {},
        resize: () => {},
        focus: () => {},
        ack: () => {},
        close: noop,
      }),
    },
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
      commit: async () => ({ sha: 'abc', shortSha: 'abc', subject: 'test' }),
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
    artifacts: realArtifacts,
    mcpApps: realMcpApps,
    openArtifacts: {
      getStatus: async () => oaStatus,
      listArtifacts: async () => {
        log.oaListCalls += 1
        return oaCards
      },
      view: async (url: string) => ({
        session: 'herdr:t-final',
        url,
        viewUrl: oaCfg.viewUrl,
        embedUrl: oaCfg.embedUrl,
        view: 'ticket-1',
        title: 'Q4 Release Roadmap',
      }),
      sendShellCommand: async (view: string, command: unknown) => {
        log.oaShellCommands.push({ view, command })
      },
      getContext: async (url: string) => {
        log.oaGetContextCalls.push({ url })
        return {
          url,
          at: 'slide-2',
          context: { slide: 2 },
          changed: true,
          promptBlock: '[Active artifact selection: Slide 2 — Launch Gates]',
        }
      },
      reconnect: async (options?: { start?: boolean }) => {
        log.oaReconnectCalls.push(options ?? {})
        return oaStatus
      },
      attachSession: async (caller: {
        session?: string | null
        workspace?: string | null
      }) => {
        log.oaAttachCalls.push(caller)
        return { key: caller.session ?? '', inboxCount: 0 }
      },
      detachSession: async (caller: { session?: string | null }) => {
        log.oaDetachCalls.push(caller)
      },
      setSessionStatus: noop,
      setTheme: noop,
      listAgentIntegrations: async () => ({
        runtimeVersion: '0.32.1',
        available: true,
        agents: oaAgents.map((a) => ({ ...a, actions: [...a.actions] })),
      }),
      manageAgentIntegration: async (id: string, action: string) => {
        log.oaAgentManageCalls.push({ id, action })
        const entry = oaAgents.find((a) => a.id === id)
        if (entry) {
          if (action === 'install' || action === 'update') {
            entry.state = 'installed'
            entry.version = '0.32.1'
            entry.actions = ['uninstall']
          } else if (action === 'uninstall') {
            entry.state = 'not_installed'
            entry.version = null
            entry.actions = ['install']
          }
        }
        return {
          ok: true,
          id,
          action,
          snapshot: {
            runtimeVersion: '0.32.1',
            available: true,
            agents: oaAgents.map((a) => ({ ...a, actions: [...a.actions] })),
          },
        }
      },
      onEvent: (fn: (ev: unknown) => void) => {
        oaListeners.add(fn)
        return () => oaListeners.delete(fn)
      },
    },
  }
}
