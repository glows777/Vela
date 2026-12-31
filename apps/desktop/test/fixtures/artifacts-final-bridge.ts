/**
 * Renderer `window.vela` bridge seed for `artifacts-final-e2e.test.ts`, combining
 * real `vela-artifact://` + `mcpApps` IPC with a loopback Open Artifacts embed server
 * and realistic Herdr + Project transcripts layered onto `installBaseHerdrBridge`.
 */

import type {
  Message,
  Project,
  Session,
  SettingsState,
} from '../../src/shared/bridge.ts'
import type { HerdrTranscriptState } from '../../src/shared/herdr.ts'
import {
  makeSnapshot as makeBaseSnapshot,
  makeTerminal as makeBaseTerminal,
  makeTranscriptState,
} from '../support/fixtures.ts'
import type { BaseHerdrBridgeSeed } from '../support/herdr-ui-bridge.ts'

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

export function makeFinalBaseSeed(seed: FinalInitArgs): BaseHerdrBridgeSeed {
  const makeTerm = (address: string, title: string) =>
    makeBaseTerminal(address, {
      title,
      cwd: seed.localCwd,
      rows: 36,
      turn: 2,
      status: { state: 'idle', app: 'claude' },
      foreground: {
        pid: 1001,
        name: 'claude',
        argv: ['claude'],
        cwd: seed.localCwd,
      },
      labels: {
        'herdr.space': 'sp-vela',
        'git.branch': 'main',
        'vela.title': title,
      },
    })

  const herdrTerm = makeTerm('t-final', 'Artifact Studio')
  const mcpTerm = makeTerm('t-mcp', 'Vela Workbench')

  const herdrMessages: Message[] = [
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

  const projectMessages: Message[] = [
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

  const project: Project = {
    channel: 'local',
    id: 'proj-final',
    name: 'Vela Workbench',
    cwd: seed.localCwd,
    hubSessionId: 'sess-proj-final',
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
  } as unknown as Session

  const transcripts: Record<string, HerdrTranscriptState<Message>> = {
    't-final': makeTranscriptState('t-final', {
      binding: {
        kind: 'file',
        engine: 'claude',
        sessionId: 'sess-final',
        source: 'label',
      },
      messages: herdrMessages,
    }),
    't-mcp': makeTranscriptState('t-mcp', {
      binding: {
        kind: 'file',
        engine: 'claude',
        sessionId: 'sess-proj-final',
        source: 'label',
      },
      messages: projectMessages,
    }),
  }

  return {
    settings: { ...seed.baseSettings, theme: 'light' },
    snapshot: makeBaseSnapshot([herdrTerm, mcpTerm], {
      socketPath: '/tmp/herdr.sock',
      version: '0.1.23',
      coreName: 'herdr-core',
      features: ['v1'],
      docs: {
        '': {
          machine: null,
          version: 1,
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
    }),
    transcripts,
    legacyProjects: [project],
    sessions: [projectSession],
    messagesBySession: { 'sess-proj-final': projectMessages },
    withDefaultWorkspaceInspector: true,
    skipSubframes: true,
    clearSidebarCollapsed: false,
  }
}

export function installFinalRendererBridge(seed: FinalInitArgs) {
  if (window.top !== window) return
  const api = window.__velaTestBridge!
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

  const applyOaAgentAction = (id: string, action: string) => {
    log.oaAgentManageCalls.push({ id, action })
    const entry = oaAgents.find((a) => a.id === id)
    if (!entry) return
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
  const okIntegration = async () => ({
    ok: true,
    snapshot: buildIntegrationsSnapshot(),
  })

  api.patchHerdr({
    send: async (address: string, text: string) => {
      log.herdrSends.push({ address, text })
      return { terminal: address, sent: true, bytes: text.length, turn: 3 }
    },
  })

  api.patchBridge({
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
        applyOaAgentAction(id, action)
        return { ok: true, snapshot: buildIntegrationsSnapshot() }
      },
      installMissingOpenArtifacts: async () => ({
        ok: true,
        appliedCount: 0,
        results: [],
        snapshot: buildIntegrationsSnapshot(),
      }),
      manageCliLauncher: okIntegration,
      updateAll: async () => ({
        ok: true,
        updatedCount: 0,
        results: [],
        snapshot: buildIntegrationsSnapshot(),
      }),
    },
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
    openMessageLink: async (url: string) => {
      log.openedLinks.push(url)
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
        applyOaAgentAction(id, action)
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
  })
}
