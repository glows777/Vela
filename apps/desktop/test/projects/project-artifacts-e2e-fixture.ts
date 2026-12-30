import type { ProjectMessage } from '../../src/shared/projects.ts'

export type ParityProbeApi = {
  registeredTokens: Array<{ scope: string; title: string; token: string }>
  revokedScopes: string[]
  disposedIuiScopes: string[]
  oaAttachedSessions: string[]
  emitOaOpen: (url: string, session?: string) => void
}

declare global {
  interface Window {
    __parityProbe?: ParityProbeApi
  }
}

/**
 * Init-script overlay layered atop `installProjectsE2EBridge` providing sandbox
 * artifact registration, connected Open Artifacts daemon simulation, QuickJS IUI
 * bridge, remote-host suppression fixture, and local project transcripts.
 */
export function installParityProbeOverlay(): void {
  const oaEventListeners = new Set<(event: unknown) => void>()
  const probe: ParityProbeApi = {
    registeredTokens: [],
    revokedScopes: [],
    disposedIuiScopes: [],
    oaAttachedSessions: [],
    emitOaOpen: (url: string, session?: string) => {
      const event = {
        type: 'open',
        request: {
          url,
          ...(session ? { session } : {}),
          view: 'view-open',
          embedUrl: 'http://127.0.0.1:4800/a/art_thread_deck?oa_view=t2',
          viewUrl: 'http://127.0.0.1:4800/a/art_thread_deck',
          title: 'Thread Parity Deck',
        },
      }
      for (const listener of oaEventListeners) listener(event)
    },
  }
  window.__parityProbe = probe

  let tokenSeq = 0
  const velaRef = window.vela as unknown as Record<string, unknown>

  velaRef.artifacts = {
    register: async (input: {
      scope: string
      title?: string
      mime?: string
      source: unknown
    }) => {
      const token = String(++tokenSeq).padStart(32, '0')
      probe.registeredTokens.push({
        scope: input.scope,
        title: input.title ?? 'Artifact',
        token,
      })
      return {
        token,
        scope: input.scope,
        url: 'about:blank',
        origin: 'null',
        kind: 'html',
        title: input.title ?? 'Artifact',
        mime: input.mime ?? 'text/html; charset=utf-8',
        allowNetwork: false,
        source: input.source,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      }
    },
    update: async (input: { token: string }) => ({
      token: input.token,
      scope: 'updated',
      url: 'about:blank',
      origin: 'null',
      kind: 'html',
      title: 'Updated',
      mime: 'text/html; charset=utf-8',
      allowNetwork: false,
      source: {
        kind: 'inline',
        messageId: 'm',
        blockIndex: 0,
        language: 'html',
      },
      createdAt: Date.now(),
      updatedAt: Date.now(),
    }),
    revoke: async () => {},
    revokeScope: async (scope: string) => {
      probe.revokedScopes.push(scope)
    },
    setNetwork: async () => {
      throw new Error('not needed')
    },
    openPopout: async () => {},
    openInBrowser: async () => {},
    saveFile: async () => ({ saved: true }),
  }

  const oaCards = [
    {
      id: 'art_main_deck',
      url: 'open-artifacts://artifact/art_main_deck',
      type: 'slides',
      title: 'Main Parity Review Deck',
      session: 'herdr:main-vela-core',
      updatedAt: '2026-12-30T14:00:00Z',
      viewUrl: 'http://127.0.0.1:4800/a/art_main_deck',
    },
    {
      id: 'art_thread_deck',
      url: 'open-artifacts://artifact/art_thread_deck',
      type: 'slides',
      title: 'Thread Parity Deck',
      session: 'herdr:proj-vela-core-th-1',
      updatedAt: '2026-12-30T14:01:00Z',
      viewUrl: 'http://127.0.0.1:4800/a/art_thread_deck',
    },
  ]
  velaRef.openArtifacts = {
    getStatus: async () => ({
      state: 'connected',
      version: '0.32.1',
      daemonUrl: 'http://127.0.0.1:4800',
      features: ['embed'],
      embedOrigins: ['http://127.0.0.1:4800'],
    }),
    listArtifacts: async () => oaCards,
    attachSession: async (caller: { session: string }) => {
      probe.oaAttachedSessions.push(caller.session)
    },
    detachSession: async () => {},
    setSessionStatus: async () => {},
    getView: async (url: string) => ({
      url,
      view: 'view-1',
      embedUrl: url.includes('art_thread_deck')
        ? 'http://127.0.0.1:4800/a/art_thread_deck?oa_view=t2'
        : 'http://127.0.0.1:4800/a/art_main_deck?oa_view=t1',
      viewUrl: url.includes('art_thread_deck')
        ? 'http://127.0.0.1:4800/a/art_thread_deck'
        : 'http://127.0.0.1:4800/a/art_main_deck',
      title: url.includes('art_thread_deck')
        ? 'Thread Parity Deck'
        : 'Main Parity Review Deck',
    }),
    sendShellCommand: async () => {},
    getContext: async () => null,
    onEvent: (cb: (event: unknown) => void) => {
      oaEventListeners.add(cb)
      return () => {
        oaEventListeners.delete(cb)
      }
    },
  }

  const iuiTree = {
    version: 1,
    nodeCount: 2,
    maxDepth: 2,
    root: {
      type: 'Card',
      key: 'card-1',
      props: { title: 'Thread Quick Action' },
      children: [
        {
          type: 'Button',
          key: 'btn-1',
          props: {
            variant: 'primary',
            onClick: { __velaHandler: 'steer_now' },
          },
          children: ['Steer via IUI'],
        },
      ],
    },
  }
  velaRef.intelligentUi = {
    render: async (input: { instanceId: string }) => ({
      instanceId: input.instanceId,
      status: 'ready',
      tree: iuiTree,
    }),
    dispatch: async (input: { instanceId: string; handlerId: string }) => ({
      instanceId: input.instanceId,
      status: 'ready',
      tree: iuiTree,
      actions:
        input.handlerId === 'steer_now'
          ? [{ type: 'sendToAgent', text: 'Run live IUI steer check' }]
          : [],
    }),
    dispose: async () => {},
    disposeScope: async (scope: string) => {
      probe.disposedIuiScopes.push(scope)
    },
    onEvent: () => () => {},
  }

  const projectsBridge = velaRef.projects as Record<string, unknown>
  const origListProjects = projectsBridge.listProjects as () => Promise<
    Array<Record<string, unknown>>
  >
  const origInfo = projectsBridge.info as (input: {
    projectSlug: string
    hostId?: string
  }) => Promise<Record<string, unknown>>
  const origListMessages = projectsBridge.listMessages as (input: {
    projectSlug: string
    target: string
    hostId?: string
  }) => Promise<{ messages: ProjectMessage[]; hasMore: boolean }>

  const remoteProject = {
    schemaVersion: 1,
    id: 'proj-remote-1',
    slug: 'remote-proj',
    hostId: 'remote-1',
    hostName: 'mbp',
    name: 'Remote Parity',
    goal: 'Verify remote OA suppression',
    repos: [
      {
        id: 'r-rem',
        path: '/srv/remote-proj',
        machine: 'mbp',
        defaultBranch: 'main',
      },
    ],
    engineDefaults: {
      coordinator: { engine: 'claude', model: 'claude-sonnet-4-6' },
      defaultThread: { engine: 'codex', model: 'gpt-5.4' },
    },
    useAccountMemory: true,
    p2pEnabled: false,
    autoSleepIdleThreads: true,
    worktreeSetupScript: '',
    pinned: false,
    archived: false,
    mainTerminalAddress: 'bridge:remote-1:main-remote',
    createdAt: Date.now() - 10_000,
    updatedAt: Date.now(),
  }

  projectsBridge.listProjects = async () => {
    const list = await origListProjects()
    return [...list, remoteProject]
  }
  projectsBridge.info = async (input: {
    projectSlug: string
    hostId?: string
  }) => {
    if (input.hostId === 'remote-1' || input.projectSlug === 'remote-proj') {
      return {
        project: remoteProject,
        instructions: '',
        threads: [],
        pendingProposals: [],
        pendingP2PApprovals: [],
        p2pGrants: [],
        todosByThreadId: {},
      }
    }
    return origInfo(input)
  }
  projectsBridge.listMessages = async (input: {
    projectSlug: string
    target: string
    hostId?: string
  }) => {
    if (input.hostId === 'remote-1' || input.projectSlug === 'remote-proj') {
      return {
        messages: [
          {
            id: 'msg_remote_1',
            projectSlug: 'remote-proj',
            target: 'channel',
            author: { kind: 'coordinator' },
            content: 'Remote coordinator status update.',
            timestamp: Date.now(),
          },
        ],
        hasMore: false,
      }
    }
    return origListMessages(input)
  }

  const libNodes = [
    {
      path: 'Artifacts',
      name: 'Artifacts',
      kind: 'directory',
      sizeBytes: 0,
      updatedAt: Date.now(),
      children: [
        {
          path: 'Artifacts/thread-guide.html',
          name: 'thread-guide.html',
          kind: 'file',
          sizeBytes: 128,
          updatedAt: Date.now(),
          fileCategory: 'code',
          mimeType: 'text/html',
          sourceThreadId: 'th-1',
        },
        {
          path: 'Artifacts/main-overview.html',
          name: 'main-overview.html',
          kind: 'file',
          sizeBytes: 128,
          updatedAt: Date.now(),
          fileCategory: 'code',
          mimeType: 'text/html',
        },
      ],
    },
    {
      path: 'config.json',
      name: 'config.json',
      kind: 'file',
      sizeBytes: 32,
      updatedAt: Date.now(),
      fileCategory: 'json',
      mimeType: 'application/json',
    },
  ]
  const origLib = projectsBridge.library as (
    req: Record<string, unknown>,
  ) => Promise<unknown>
  projectsBridge.library = async (req: Record<string, unknown>) => {
    if (req.action === 'listTree') {
      return {
        rootPath: '/fixture/library',
        totalFiles: 3,
        totalFolders: 1,
        linkedFolderCount: 0,
        brokenLinkedFolders: 0,
        nodes: libNodes,
      }
    }
    return origLib(req)
  }

  velaRef.remoteHosts = {
    list: async () => [
      {
        id: 'remote-1',
        name: 'mbp',
        baseUrl: 'https://mbp.tail.ts.net',
        status: { state: 'connected', latencyMs: 12 },
      },
    ],
    onEvent: () => () => {},
  }

  const herdrBridge = velaRef.herdr as Record<string, unknown>
  const origGetSnapshot = herdrBridge.getSnapshot as () => Promise<{
    terminals: Array<Record<string, unknown>>
  }>
  const origOnSnapshot = herdrBridge.onSnapshot as (
    cb: (s: { terminals: Array<Record<string, unknown>> }) => void,
  ) => () => void
  const withLocalProjectTerminals = (snap: {
    terminals: Array<Record<string, unknown>>
  }) => {
    const base = snap.terminals[0] ?? {}
    const ensure = (
      addr: string,
      engine: string,
      title: string,
      projectSlug = 'vela-core',
    ): Record<string, unknown> => ({
      ...structuredClone(base),
      address: addr,
      machine: null,
      engine,
      name: title,
      title,
      argv: [engine],
      cwd: '/Users/dev/codes/Vela',
      state: 'live',
      status: { state: 'idle', app: engine },
      labels: { 'vela.project': projectSlug, 'vela.gui': '1' },
      identity: `id-${addr}`,
    })
    const existing = new Set(snap.terminals.map((t) => String(t.address ?? '')))
    const extra: Array<Record<string, unknown>> = []
    if (!existing.has('main-vela-core')) {
      extra.push(ensure('main-vela-core', 'claude', 'Vela Core Main'))
    }
    if (!existing.has('proj-vela-core-th-1')) {
      extra.push(ensure('proj-vela-core-th-1', 'codex', 'Desktop Drawer Audit'))
    }
    if (!existing.has('bridge:remote-1:main-remote')) {
      extra.push(
        ensure(
          'bridge:remote-1:main-remote',
          'claude',
          'Remote Main',
          'remote-proj',
        ),
      )
    }
    return extra.length > 0
      ? { ...snap, terminals: [...snap.terminals, ...extra] }
      : snap
  }
  herdrBridge.getSnapshot = async () =>
    withLocalProjectTerminals(await origGetSnapshot())
  herdrBridge.onSnapshot = (
    cb: (s: { terminals: Array<Record<string, unknown>> }) => void,
  ) => origOnSnapshot((snap) => cb(withLocalProjectTerminals(snap)))

  const origGetTranscript = herdrBridge.getTranscript as (
    addr: string,
  ) => Promise<Record<string, unknown>>
  const mainSessionHtml = [
    '<!doctype html>',
    '<html><head><title>Main Session Widget</title></head>',
    '<body><section><h1>Main Session Widget</h1><p>Rendered cleanly via external modal delegation.</p></section></body>',
    '</html>',
  ].join('\n')
  const threadSessionHtml = [
    '<!doctype html>',
    '<html><head><title>Thread Session Canvas</title></head>',
    '<body><section><h1>Thread Session Canvas</h1><p>Opened straight into Thread Split Modal.</p></section></body>',
    '</html>',
  ].join('\n')
  herdrBridge.getTranscript = async (addr: string) => {
    if (addr === 'main-vela-core') {
      return {
        terminal: addr,
        binding: {
          kind: 'file',
          engine: 'claude',
          sessionId: 'main-sess-1',
          source: 'label',
        },
        messages: [
          {
            id: 'ms-u1',
            sessionId: 'main-sess-1',
            role: 'user',
            text: 'Build the main session widget',
            createdAt: new Date(Date.now() - 20_000).toISOString(),
          },
          {
            id: 'ms-a1',
            sessionId: 'main-sess-1',
            role: 'assistant',
            text: `Here is the main widget:\n\n\`\`\`html\n${mainSessionHtml}\n\`\`\``,
            createdAt: new Date(Date.now() - 10_000).toISOString(),
          },
        ],
        totalLines: 2,
        hasEarlier: false,
        model: 'claude-sonnet-4-6',
      }
    }
    if (addr === 'proj-vela-core-th-1') {
      return {
        terminal: addr,
        binding: {
          kind: 'file',
          engine: 'codex',
          sessionId: 'th1-sess-1',
          source: 'label',
        },
        messages: [
          {
            id: 'ts-u1',
            sessionId: 'th1-sess-1',
            role: 'user',
            text: 'Inspect thread session artifacts and IUI',
            createdAt: new Date(Date.now() - 20_000).toISOString(),
          },
          {
            id: 'ts-a1',
            sessionId: 'th1-sess-1',
            role: 'assistant',
            text: `Interactive control and canvas:\n\n\`\`\`vela-ui\n<Card title="Thread Quick Action"><Button onClick={() => sendToAgent("Run live IUI steer check")}>Steer via IUI</Button></Card>\n\`\`\`\n\n\`\`\`html\n${threadSessionHtml}\n\`\`\``,
            createdAt: new Date(Date.now() - 10_000).toISOString(),
          },
        ],
        totalLines: 2,
        hasEarlier: false,
        model: 'gpt-5.4',
      }
    }
    return origGetTranscript(addr)
  }
}
