/**
 * Renderer `window.vela` bridge seed for `artifacts-slice2-ui.test.ts`, combining
 * real `vela-artifact://` IPC with realistic Herdr (local + remote) and Project transcripts.
 */

import type { SettingsState } from '../../src/shared/bridge.ts'

export type Slice2InitArgs = {
  baseSettings: SettingsState
  localCwd: string
  htmlContent: string
  mdContent: string
  svgContent: string
}

export function installSlice2RendererBridge({
  baseSettings,
  localCwd,
  htmlContent,
  mdContent,
  svgContent,
}: Slice2InitArgs) {
  const herdrSends: Array<{ address: string; text: string }> = []
  const sessionSubmits: Array<{ sessionId: string; text: string }> = []
  const copiedTexts: string[] = []
  const openPopoutCalls: Array<{ token: string; title?: string }> = []
  const setNetworkCalls: Array<{ token: string; allowNetwork: boolean }> = []
  const openInBrowserCalls: string[] = []
  const saveFileCalls: unknown[] = []
  const copyImageCalls: unknown[] = []

  const w = window as unknown as {
    __s2Log: Record<string, unknown>
    __s2Api: Record<string, unknown>
    __realArtifactsBridge: Record<
      string,
      (...args: unknown[]) => Promise<unknown>
    >
    __s2PopoutProbe: () => Promise<{
      count: number
      hasPreloadExposed: boolean
    }>
    vela: unknown
  }

  w.__s2Log = {
    herdrSends,
    sessionSubmits,
    copiedTexts,
    openPopoutCalls,
    setNetworkCalls,
    openInBrowserCalls,
    saveFileCalls,
    copyImageCalls,
  }

  const realArtifacts = w.__realArtifactsBridge
  const popoutProbe = w.__s2PopoutProbe

  w.__s2Api = {
    setTheme(theme: 'light' | 'dark') {
      document.documentElement.dataset.theme = theme
    },
    async getPopoutCount() {
      return (await popoutProbe()).count
    },
    getPopoutSecurityCheck: () => popoutProbe(),
  }

  const project = {
    channel: 'local' as const,
    id: 'proj-vela',
    name: 'Vela Workbench',
    cwd: localCwd,
    location: { environment: 'local', cwd: localCwd },
    hubSessionId: 'sess-proj-main',
    defaultDriver: 'vela',
  }

  const projSession = {
    channel: 'local',
    sessionId: 'sess-proj-main',
    chatId: 'proj-vela',
    chatKind: 'direct',
    projectId: 'proj-vela',
    isHub: true,
    workspaceCwd: localCwd,
    location: { environment: 'local', cwd: localCwd },
    task: 'Main session',
    state: 'done',
    requester: { id: 'u1', name: 'Liam' },
    updatedAt: '2026-12-20T10:00:00.000Z',
    hasActivity: true,
  }

  const makeTerm = (
    address: string,
    title: string,
    cwd: string,
    machine: string | null,
    spaceId: string,
  ) => ({
    address,
    machine,
    id: address,
    name: null,
    title,
    state: 'live',
    cwd,
    argv: ['claude'],
    pid: 1001,
    cols: 120,
    rows: 36,
    parent: null,
    created_ms: 1700000000000,
    exit_code: null,
    turn: 3,
    engine: 'claude',
    status: { state: 'idle', app: 'claude' },
    status_ms: 1700000010000,
    foreground: { name: 'claude', argv: ['claude'], cwd },
    labels: {
      'herdr.space': spaceId,
      'git.branch': 'main',
      'vela.title': title,
    },
    records: {},
    unread: false,
  })

  const emptyAgent = makeTerm(
    't-empty',
    'Plain Chat',
    localCwd,
    null,
    'sp-vela',
  )
  const richAgent = makeTerm(
    't-artifacts',
    'Release Dashboard',
    localCwd,
    null,
    'sp-vela',
  )
  const remoteAgent = makeTerm(
    'rohan/t-remote',
    'Remote Build',
    '/remote/repo',
    'rohan',
    'sp-remote',
  )

  const herdrSnapshot = {
    connection: 'connected',
    socketPath: '/tmp/herdr.sock',
    version: '0.1.23',
    coreName: 'herdr-core',
    features: ['v1'],
    herdrAppAvailable: false,
    machines: [{ name: 'rohan', status: 'online' }],
    templates: [],
    docs: {
      '': {
        machine: null,
        spaces: [
          {
            id: 'sp-vela',
            name: 'Vela',
            folder: localCwd,
            tabs: [
              { id: 'tab-1', name: '1', terminals: ['t-empty'] },
              { id: 'tab-2', name: '2', terminals: ['t-artifacts'] },
            ],
          },
        ],
      },
      rohan: {
        machine: 'rohan',
        spaces: [
          {
            id: 'sp-remote',
            name: 'Remote App',
            folder: '/remote/repo',
            tabs: [{ id: 'tab-r1', name: '1', terminals: ['rohan/t-remote'] }],
          },
        ],
      },
    },
    terminals: [emptyAgent, richAgent, remoteAgent],
    sessionTitles: {},
  }

  const richMessages = [
    {
      id: 'u1',
      sessionId: 'sess-rich',
      role: 'user',
      text: 'Diagram the pipeline and build our interactive launch readiness board plus vector schematic.',
      createdAt: '2026-12-20T10:00:00.000Z',
    },
    {
      id: 'a1',
      sessionId: 'sess-rich',
      role: 'assistant',
      createdAt: '2026-12-20T10:00:08.000Z',
      text: [
        'Here is the end-to-end rendering flow:',
        '',
        '```mermaid',
        '%% title: Artifact Render Flow',
        'flowchart LR',
        '  A[Agent Turn] --> B[Card & Diagram]',
        '  B --> C[Preview Stage]',
        '  C --> D[Feedback Loop]',
        '```',
        '',
        'I also created the interactive prototype and updated the workspace deliverables:',
        '',
        '```html',
        htmlContent,
        '```',
      ].join('\n'),
      tools: [
        {
          id: 'tool-1',
          name: 'Write',
          input: { file_path: `${localCwd}/demo/board.html` },
          status: 'done',
        },
        {
          id: 'tool-2',
          name: 'Write',
          input: { file_path: `${localCwd}/assets/isolation.svg` },
          status: 'done',
        },
        {
          id: 'tool-3',
          name: 'Write',
          input: { file_path: `${localCwd}/docs/summary.pdf` },
          status: 'done',
        },
      ],
    },
    {
      id: 'u2',
      sessionId: 'sess-rich',
      role: 'user',
      text: 'Polish the board spacing and save a second revision.',
      createdAt: '2026-12-20T10:00:45.000Z',
    },
    {
      id: 'a2',
      sessionId: 'sess-rich',
      role: 'assistant',
      createdAt: '2026-12-20T10:01:02.000Z',
      text: 'Polished the board spacing and saved a second revision.',
      tools: [
        {
          id: 'tool-4',
          name: 'Edit',
          input: { file_path: `${localCwd}/demo/board.html` },
          status: 'done',
        },
      ],
    },
  ]

  const projMessages = [
    {
      id: 'pu1',
      sessionId: 'sess-proj-main',
      role: 'user',
      text: 'Build the release readiness board.',
      createdAt: '2026-12-20T10:05:00.000Z',
    },
    {
      id: 'pa1',
      sessionId: 'sess-proj-main',
      role: 'assistant',
      createdAt: '2026-12-20T10:05:05.000Z',
      text: `Built the interactive board:\n\n\`\`\`html\n${htmlContent}\n\`\`\``,
    },
  ]

  const localFiles: Record<
    string,
    { content: string; binary: boolean; size: number }
  > = {
    'docs/architecture.md': {
      content: mdContent,
      binary: false,
      size: mdContent.length,
    },
    'demo/board.html': {
      content: htmlContent,
      binary: false,
      size: htmlContent.length,
    },
    'assets/isolation.svg': {
      content: svgContent,
      binary: false,
      size: svgContent.length,
    },
    'assets/preview.png': { content: '', binary: true, size: 68 },
    'docs/summary.pdf': { content: '', binary: true, size: 320 },
    'src/index.ts': {
      content: 'export const version = "0.14.14"\n',
      binary: false,
      size: 32,
    },
  }

  const remoteFiles: Record<
    string,
    { content: string; binary: boolean; size: number }
  > = {
    'assets/remote-shot.png': { content: '', binary: true, size: 68 },
    'docs/remote-report.pdf': { content: '', binary: true, size: 320 },
    'demo/remote-app.html': {
      content: htmlContent,
      binary: false,
      size: htmlContent.length,
    },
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
  const noop = async () => {}
  const noopSub = () => () => {}

  w.vela = {
    update: async () => ({ status: 'idle' }),
    restoreUpdate: async () => undefined,
    onUpdate: noopSub,
    onUpdateSnapshot: noopSub,
    branchInfo: async () => ({
      native: false,
      busy: false,
      leafId: null,
      canClone: false,
      entries: [],
    }),
    forkPreview: async () => ({ messages: [] }),
    branchAction: async () => ({ ok: true }),
    channels: async () => [
      { name: 'local', description: 'Work on this computer' },
    ],
    settings: async () => baseSettings,
    terminal: async () => undefined,
    saveModel: async () => baseSettings,
    saveLark: async () => baseSettings,
    savePreferences: async () => baseSettings,
    pinWorkspace: async (cwd: string) => ({ cwd, settings: baseSettings }),
    sessions: async () => [projSession],
    createSession: async () => projSession,
    renameSession: async () => projSession,
    deleteSession: async () => true,
    sessionDiff: async () => ({ files: [] }),
    previewWorktree: async () => ({ branch: 'main', files: [], clean: true }),
    setSessionArchived: async () => projSession,
    ensureProjectHub: async () => project,
    mainSessionPreflight: async () => ({
      ok: true,
      fingerprint: 'fp',
      dirty: false,
      running: false,
    }),
    restartMainSession: async () => projSession,
    listPreviousMainConversations: async () => ({ conversations: [] }),
    readPreviousMainConversation: async () => ({ messages: [] }),
    connection: async () => ({ connected: true }),
    submit: async (
      _channel: string,
      msg: { sessionId?: string; text?: string },
    ) => {
      sessionSubmits.push({
        sessionId: msg.sessionId ?? '',
        text: msg.text ?? '',
      })
      return { outcome: 'posted', sessionId: msg.sessionId }
    },
    stop: async () => true,
    discoverLarkGroup: async () => undefined,
    confirmLarkGroup: noop,
    cancelLarkSetup: noop,
    legacyProjects: async () => [project],
    openProject: async () => project,
    removeProject: async () => true,
    chooseFolder: async () => undefined,
    chooseFiles: async () => [],
    workspaceActivity: async () => [],
    searchMessages: async () => [],
    openMessage: async () => ({ session: projSession, messages: projMessages }),
    messages: async () => ({ messages: projMessages }),
    readUserImage: async () => undefined,
    readOutputImage: async () => undefined,
    loadExternalImage: async () => '',
    openLarkChat: noop,
    openMessageLink: noop,
    copyMessageCode: async (text: string) => {
      copiedTexts.push(text)
    },
    showContextMenu: async () => null,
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
    updateProject: async () => project,
    inspectSession: async () => ({
      sessionId: 'sess-proj-main',
      modelLabel: 'claude-sonnet',
      thinkingLevel: 'medium',
      cwd: localCwd,
      skills: [],
      activeTools: [],
      runningJobs: [],
      usage: {
        tokens: 12000,
        contextWindow: 200000,
        percent: 6,
        costTotal: 0.02,
      },
    }),
    compactSession: async () => false,
    listDrivers: async () => [],
    driverModels: async () => [],
    applySessionEngine: async () => projSession,
    setSessionModel: async () => ({ modelLabel: 'claude-sonnet' }),
    setSessionThinkingLevel: async () => ({ thinkingLevel: 'medium' }),
    runSessionCommand: async () => ({ ok: true }),
    exportSession: async () => '',
    cloneSession: async () => ({}),
    revealPath: noop,
    databaseSize: async () => 1024,
    restartDaemon: noop,
    openFolderInApp: noop,
    listApprovals: async () => [],
    resolveApproval: async () => true,
    trayState: async () => ({ needsAttention: 0, active: 0 }),
    setActiveSessions: noop,
    onEvent: noopSub,
    herdr: {
      getSnapshot: async () => herdrSnapshot,
      onSnapshot: noopSub,
      reconnect: noop,
      run: async () => richAgent,
      get: async () => richAgent,
      kill: async () => richAgent,
      rm: noop,
      label: async () => richAgent,
      rename: async () => richAgent,
      markSeen: noop,
      markUnread: noop,
      setPinned: async () => richAgent,
      send: async (address: string, text: string) => {
        herdrSends.push({ address, text })
        return { terminal: address, sent: true, bytes: text.length, turn: 4 }
      },
      keys: async () => ({ terminal: 't-artifacts', sent: true }),
      interrupt: async () => ({ terminal: 't-artifacts', interrupted: true }),
      put: async (_a: string, name: string) => ({
        path: `/tmp/${name}`,
        bytes: 0,
      }),
      readAttachmentImage: async () => undefined,
      readScreen: async () => ({
        terminal: 't-artifacts',
        lines: ['$ ready'],
        cols: 120,
        rows: 36,
      }),
      openInHerdr: noop,
      renameSpace: noop,
      machineConnect: async () => {
        throw new Error('unused')
      },
      machineAdd: async () => {
        throw new Error('unused')
      },
      machineRename: async () => {
        throw new Error('unused')
      },
      machineRm: noop,
      attach: async () => ({
        terminal: richAgent,
        automaticInput: false,
        resizeNotifications: false,
        write: () => {},
        resize: () => {},
        focus: () => {},
        ack: () => {},
        close: noop,
      }),
      getTranscript: async (address: string) => {
        if (address === 't-artifacts') {
          return {
            terminal: address,
            binding: {
              kind: 'file',
              engine: 'claude',
              sessionId: 'sess-rich',
              source: 'label',
            },
            messages: richMessages,
            hasEarlier: false,
            totalLines: richMessages.length,
          }
        }
        if (address === 't-empty') {
          return {
            terminal: address,
            binding: {
              kind: 'file',
              engine: 'claude',
              sessionId: 'sess-empty',
              source: 'label',
            },
            messages: [
              {
                id: 'eu1',
                sessionId: 'sess-empty',
                role: 'user',
                text: 'Hi there',
                createdAt: '2026-12-20T10:00:00.000Z',
              },
              {
                id: 'ea1',
                sessionId: 'sess-empty',
                role: 'assistant',
                text: 'Hello! How can I help?',
                createdAt: '2026-12-20T10:00:01.000Z',
              },
            ],
            hasEarlier: false,
            totalLines: 2,
          }
        }
        return {
          terminal: address,
          binding: {
            kind: 'file',
            engine: 'claude',
            sessionId: 'sess-remote',
            source: 'label',
          },
          messages: [
            {
              id: 'ra1',
              sessionId: 'sess-remote',
              role: 'assistant',
              text: 'Remote workspace is ready.',
              createdAt: '2026-12-20T10:00:01.000Z',
            },
          ],
          hasEarlier: false,
          totalLines: 1,
        }
      },
      loadEarlierTranscript: async () => ({
        terminal: 't-artifacts',
        binding: { kind: 'unbound', engine: 'claude' },
        messages: [],
        hasEarlier: false,
        totalLines: 0,
      }),
      unwatchTranscript: noop,
      listTranscriptCandidates: async () => [],
      bindTranscript: async () => ({
        terminal: 't-artifacts',
        binding: { kind: 'unbound', engine: 'claude' },
        messages: [],
        hasEarlier: false,
        totalLines: 0,
      }),
      onTranscriptUpdate: noopSub,
      onLivePreview: noopSub,
      getApproval: async () => null,
      resolveApproval: async () => ({ ok: true }),
      setActiveTerminal: noop,
      onNavigateTerminal: noopSub,
      getSettings: async () => ({
        notificationsEnabled: true,
        suppressWhenHerdrFrontmost: true,
        defaultBypassPermissions: false,
        mutedTerminals: [],
      }),
      saveSettings: async () => ({
        notificationsEnabled: true,
        suppressWhenHerdrFrontmost: true,
        defaultBypassPermissions: false,
        mutedTerminals: [],
      }),
      askSideChat: async () => ({
        ok: true,
        answer: 'ok',
        via: 'fork',
        thread: null,
      }),
      cancelSideChat: noop,
      closeSideChat: noop,
      getModelControl: async () => null,
      applyModelChange: async () => ({ ok: true, applied: false }),
      listCommands: async () => [],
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
      listDir: async (
        target: { kind: string; address?: string },
        dir?: string,
      ) => {
        const isRemote =
          target.kind === 'herdr' && target.address === 'rohan/t-remote'
        const rootName = isRemote ? 'remote-repo' : 'vela'
        if (isRemote) {
          const entries = !dir
            ? [
                { name: 'assets', path: 'assets', kind: 'dir' },
                { name: 'demo', path: 'demo', kind: 'dir' },
                { name: 'docs', path: 'docs', kind: 'dir' },
              ]
            : dir === 'assets'
              ? [
                  {
                    name: 'remote-shot.png',
                    path: 'assets/remote-shot.png',
                    kind: 'file',
                  },
                ]
              : dir === 'docs'
                ? [
                    {
                      name: 'remote-report.pdf',
                      path: 'docs/remote-report.pdf',
                      kind: 'file',
                    },
                  ]
                : [
                    {
                      name: 'remote-app.html',
                      path: 'demo/remote-app.html',
                      kind: 'file',
                    },
                  ]
          return { rootName, dir: dir ?? '', truncated: false, entries }
        }
        const entries = !dir
          ? [
              { name: 'assets', path: 'assets', kind: 'dir' },
              { name: 'demo', path: 'demo', kind: 'dir' },
              { name: 'docs', path: 'docs', kind: 'dir' },
              { name: 'src', path: 'src', kind: 'dir' },
            ]
          : dir === 'docs'
            ? [
                {
                  name: 'architecture.md',
                  path: 'docs/architecture.md',
                  kind: 'file',
                },
                { name: 'summary.pdf', path: 'docs/summary.pdf', kind: 'file' },
              ]
            : dir === 'assets'
              ? [
                  {
                    name: 'isolation.svg',
                    path: 'assets/isolation.svg',
                    kind: 'file',
                  },
                  {
                    name: 'preview.png',
                    path: 'assets/preview.png',
                    kind: 'file',
                  },
                ]
              : dir === 'demo'
                ? [
                    {
                      name: 'board.html',
                      path: 'demo/board.html',
                      kind: 'file',
                    },
                  ]
                : [{ name: 'index.ts', path: 'src/index.ts', kind: 'file' }]
        return { rootName, dir: dir ?? '', truncated: false, entries }
      },
      searchFiles: async () => ({
        rootName: 'vela',
        entries: [],
        truncated: false,
      }),
      readFile: async (
        target: { kind: string; address?: string },
        relPath: string,
      ) => {
        const map =
          target.kind === 'herdr' && target.address === 'rohan/t-remote'
            ? remoteFiles
            : localFiles
        const entry = map[relPath]
        if (!entry) throw new Error(`File not found: ${relPath}`)
        return {
          path: relPath,
          content: entry.content,
          size: entry.size,
          binary: entry.binary,
          truncated: false,
          lineCount: entry.binary ? 0 : entry.content.split('\n').length,
        }
      },
    },
    artifacts: {
      register: (input: unknown) => realArtifacts.register!(input),
      update: (input: unknown) => realArtifacts.update!(input),
      setNetwork: (token: string, allowNetwork: boolean) => {
        setNetworkCalls.push({ token, allowNetwork })
        return realArtifacts.setNetwork!(token, allowNetwork)
      },
      revoke: (token: string) => realArtifacts.revoke!(token),
      revokeScope: (scope: string) => realArtifacts.revokeScope!(scope),
      list: (scope?: string) => realArtifacts.list!(scope),
      openPopout: (token: string, title?: string) => {
        openPopoutCalls.push({ token, title })
        return realArtifacts.openPopout!(token, title)
      },
      openPopoutUrl: (input: unknown) => realArtifacts.openPopoutUrl!(input),
      openMcpAppPopout: (input: unknown) =>
        realArtifacts.openMcpAppPopout!(input),
      openInBrowser: (token: string) => {
        openInBrowserCalls.push(token)
        return realArtifacts.openInBrowser!(token)
      },
      readText: (token: string) => realArtifacts.readText!(token),
      saveFile: (input: unknown) => {
        saveFileCalls.push(input)
        return realArtifacts.saveFile!(input)
      },
      copyImage: (input: unknown) => {
        copyImageCalls.push(input)
        return realArtifacts.copyImage!(input)
      },
    },
  }
}
