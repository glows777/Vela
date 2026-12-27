import type {
  ComposerAttachment,
  DesktopBridge,
  Message,
  SettingsState,
} from '../../src/shared/bridge.ts'
import type {
  HerdrSnapshot,
  HerdrTerminal,
  HerdrTranscriptState,
} from '../../src/shared/herdr.ts'
import type {
  HerdrWorktreeInspection,
  HerdrWorktreePrStatus,
} from '../../src/shared/herdr-worktree.ts'
import type {
  LibraryNode,
  P2PApprovalDecision,
  P2PApprovalRequest,
  P2PGrant,
  ProjectMemoryEntry,
  ProjectMemoryFileSummary,
  ProjectRecord,
  ProjectRoutine,
  ProjectThreadRef,
} from '../../src/shared/projects.ts'
import type {
  ProjectsBridge,
  ProjectsBridgeEvent,
} from '../../src/shared/projects-bridge.ts'

export type E3Harness = {
  emitProjectEvent: (ev: ProjectsBridgeEvent) => void
  getState: () => {
    instructions: string
    p2pEnabled: boolean
    grantCount: number
    repoCount: number
    autoSleep: boolean
    setupScript: string
    routineRuns: string[]
    p2pDecisions: Array<{ approvalId: string; decision: P2PApprovalDecision }>
    handoffCalls: string[]
    revealedPaths: string[]
    accountMemoryNames: string[]
    projectMemoryNames: string[]
  }
}

declare global {
  interface Window {
    __e3Harness?: E3Harness
  }
}

export function installProjectsV2E3Bridge({
  settingsArg,
  nowMs,
  projLabelKey,
  baseTerminal,
  dirtyInspection,
  prStatus,
}: {
  settingsArg: SettingsState
  nowMs: number
  projLabelKey: string
  baseTerminal: HerdrTerminal
  dirtyInspection: HerdrWorktreeInspection
  prStatus: HerdrWorktreePrStatus
}): void {
  const noopUnsub = () => () => {}
  const noopAsync = async () => {}

  let project: ProjectRecord = {
    schemaVersion: 1,
    id: 'proj-vela-core',
    slug: 'vela-core',
    name: 'Vela Core',
    goal: 'Ship Projects v2 end to end',
    repos: [
      {
        id: 'repo-1',
        path: '/fixture/vela',
        machine: null,
        defaultBranch: 'main',
      },
    ],
    engineDefaults: {
      coordinator: { engine: 'claude', model: 'sonnet-4' },
      defaultThread: { engine: 'codex', model: 'gpt-5.4' },
    },
    p2pEnabled: true,
    useAccountMemory: true,
    autoSleepIdleThreads: true,
    worktreeSetupScript: '.vela/worktree-setup.sh',
    pinned: false,
    archived: false,
    mainTerminalAddress: 'local/proj-vela-core-main',
    createdAt: nowMs - 120_000,
    updatedAt: nowMs - 60_000,
  }

  const peerProject: ProjectRecord = {
    ...structuredClone(project),
    id: 'proj-vela-website',
    slug: 'vela-website',
    name: 'Vela Website',
    goal: 'Keep docs synced',
    repos: [
      {
        id: 'repo-web',
        path: '/fixture/vela-website',
        machine: null,
        defaultBranch: 'main',
      },
    ],
    mainTerminalAddress: null,
  }

  const projects: ProjectRecord[] = [project, peerProject]

  const threads: ProjectThreadRef[] = [
    {
      id: 'th-1',
      projectSlug: 'vela-core',
      title: 'Auth Refactor',
      terminalAddress: 'local/proj-vela-core-th-1',
      machine: null,
      engine: 'codex',
      status: 'waiting_human',
      pinned: false,
      branch: 'feat/auth-refactor',
      worktreePath: '/fixture/wt/vela-core/th-1',
      createdAt: nowMs - 30_000,
      updatedAt: nowMs - 10_000,
    },
    {
      id: 'th-2',
      projectSlug: 'vela-core',
      title: 'Build Library UI',
      terminalAddress: 'local/proj-vela-core-th-2',
      machine: null,
      engine: 'claude',
      status: 'working',
      pinned: false,
      branch: 'feat/library-ui',
      worktreePath: '/fixture/wt/vela-core/th-2',
      createdAt: nowMs - 25_000,
      updatedAt: nowMs - 5_000,
    },
  ]

  let instructions = '# Project rules\nKeep diffs crisp.'
  let p2pGrants: P2PGrant[] = [
    {
      key: 'vela-core:vela-website',
      projects: ['vela-core', 'vela-website'],
      grantedAt: nowMs - 50_000,
      grantedBy: 'user',
    },
  ]
  const pendingP2P: P2PApprovalRequest[] = [
    {
      id: 'p2p-home-1',
      fromProjectSlug: 'vela-core',
      toProjectSlug: 'vela-website',
      mode: 'ask',
      body: 'Publish Projects v2 changelog?',
      status: 'pending',
      createdAt: nowMs - 15_000,
    },
  ]

  let libraryNodes: LibraryNode[] = [
    {
      path: 'Artifacts',
      name: 'Artifacts',
      kind: 'directory',
      sizeBytes: 0,
      updatedAt: nowMs - 20_000,
      readOnly: false,
      children: [
        {
          path: 'Artifacts/auth-review.md',
          name: 'auth-review.md',
          kind: 'file',
          fileCategory: 'markdown',
          sizeBytes: 1536,
          updatedAt: nowMs - 12_000,
          readOnly: false,
          sourceThreadId: 'th-1',
        },
      ],
    },
    {
      path: '@linked/design-kit',
      name: 'design-kit',
      kind: 'linked_folder',
      sizeBytes: 0,
      updatedAt: nowMs - 40_000,
      readOnly: true,
      linkedFolderId: 'design-kit',
      linkedHostPath: '/fixture/design-kit',
      children: [
        {
          path: '@linked/design-kit/tokens.json',
          name: 'tokens.json',
          kind: 'file',
          fileCategory: 'json',
          sizeBytes: 420,
          updatedAt: nowMs - 40_000,
          readOnly: true,
          linkedFolderId: 'design-kit',
        },
      ],
    },
    {
      path: 'projects-v2.md',
      name: 'projects-v2.md',
      kind: 'file',
      fileCategory: 'markdown',
      sizeBytes: 2400,
      updatedAt: nowMs - 18_000,
      readOnly: false,
    },
  ]

  const fileContents = new Map<string, string>([
    [
      'Artifacts/auth-review.md',
      '# Auth Review\n\nAll token rotation invariants verified cleanly.\n',
    ],
    ['@linked/design-kit/tokens.json', '{"paper": "#fcfbfa"}\n'],
    ['projects-v2.md', '# Projects v2 Spec\n\nSingle-core architecture.\n'],
  ])

  let routines: ProjectRoutine[] = [
    {
      id: 'rt-cron-1',
      name: 'Nightly audit',
      prompt: 'Check CI status and summarize regressions.',
      enabled: true,
      trigger: { kind: 'cron', expression: '0 9 * * 1-5' },
      lastRunAt: nowMs - 3_600_000,
      lastRunStatus: 'no_output',
      lastRunSummary: '(no output)',
      createdAt: nowMs - 86_400_000,
      updatedAt: nowMs - 3_600_000,
    },
  ]

  let accountMemory: ProjectMemoryEntry[] = [
    {
      layer: 'account',
      filename: 'style.md',
      name: 'Code style',
      description: 'Keep modules small',
      type: 'feedback',
      content: 'Prefer <= 800 lines per file.',
      filePath: '/fixture/home/.vela/memory/style.md',
      lastWriteAt: nowMs - 45_000,
    },
  ]

  let projectMemory: ProjectMemoryEntry[] = [
    {
      layer: 'project',
      projectSlug: 'vela-core',
      filename: 'architecture.md',
      name: 'Architecture notes',
      description: 'Single-core runtime',
      type: 'project',
      content: 'Use ProjectRuntime + HerdrRuntime.',
      filePath: '/fixture/home/.vela/projects/vela-core/memory/architecture.md',
      lastWriteAt: nowMs - 25_000,
    },
  ]

  const routineRuns: string[] = []
  const p2pDecisions: Array<{
    approvalId: string
    decision: P2PApprovalDecision
  }> = []
  const handoffCalls: string[] = []
  const revealedPaths: string[] = []

  const projectListeners = new Set<(ev: ProjectsBridgeEvent) => void>()
  const emitProjectEvent = (ev: ProjectsBridgeEvent) => {
    for (const cb of projectListeners) cb(ev)
  }

  const makeTerm = (
    address: string,
    overrides: Partial<HerdrTerminal> = {},
  ): HerdrTerminal => ({
    ...structuredClone(baseTerminal),
    address,
    name: address,
    title: address,
    identity: `id-${address}`,
    ...overrides,
  })

  const herdrSnap: HerdrSnapshot = {
    connection: 'connected',
    socketPath: '/tmp/herdr-e3.sock',
    version: '0.1.24',
    coreName: 'local',
    features: ['automatic_input'],
    terminals: [
      makeTerm('local/proj-vela-core-main', {
        engine: 'claude',
        title: 'Vela Core Main',
        labels: { 'herdr.space': 'sp-1', [projLabelKey]: 'vela-core' },
        status: { state: 'idle', app: 'claude' },
      }),
      makeTerm('local/proj-vela-core-th-1', {
        engine: 'codex',
        title: 'Auth Refactor',
        labels: { 'herdr.space': 'sp-1', [projLabelKey]: 'vela-core' },
        status: { state: 'blocked', app: 'codex', msg: 'Approve schema diff' },
      }),
      makeTerm('local/proj-vela-core-th-2', {
        engine: 'claude',
        title: 'Build Library UI',
        labels: { 'herdr.space': 'sp-1', [projLabelKey]: 'vela-core' },
        status: { state: 'working', app: 'claude', msg: 'Editing tree rows' },
      }),
      makeTerm('standalone-blocked', {
        engine: 'codex',
        title: 'Standalone Codex',
        labels: { 'herdr.space': 'sp-1', 'vela.gui': '1' },
        status: {
          state: 'blocked',
          app: 'codex',
          msg: 'Confirm standalone run',
        },
      }),
    ],
    machines: [
      {
        name: 'buildbox',
        host: 'buildbox.internal',
        state: 'connected',
        version: '0.1.24',
      } as HerdrSnapshot['machines'][number],
    ],
    docs: {},
    templates: [],
    herdrAppAvailable: false,
    sessionTitles: {},
  }

  const transcripts = new Map<string, HerdrTranscriptState<Message>>([
    [
      'local/proj-vela-core-th-1',
      {
        terminal: 'local/proj-vela-core-th-1',
        binding: {
          kind: 'file',
          engine: 'codex',
          sessionId: 'sess-th-1',
          source: 'label',
        },
        messages: [
          {
            id: 'th-1-a1',
            sessionId: 'local/proj-vela-core-th-1',
            role: 'assistant',
            text: 'Wrote Artifacts/auth-review.md for your review.',
            createdAt: new Date(nowMs - 10_000).toISOString(),
          },
        ],
        totalLines: 1,
        hasEarlier: false,
      },
    ],
  ])

  const countFiles = (nodes: readonly LibraryNode[]): number =>
    nodes.reduce(
      (sum, n) =>
        sum + (n.kind === 'file' ? 1 : n.children ? countFiles(n.children) : 0),
      0,
    )

  const filterNodes = (
    nodes: readonly LibraryNode[],
    type?: string,
  ): LibraryNode[] => {
    if (!type || type === 'all') return structuredClone([...nodes])
    if (type === 'folders') {
      return structuredClone(
        nodes.filter(
          (n) => n.kind === 'directory' || n.kind === 'linked_folder',
        ),
      )
    }
    const walk = (list: readonly LibraryNode[]): LibraryNode[] => {
      const out: LibraryNode[] = []
      for (const n of list) {
        if (n.kind === 'file') {
          if (n.fileCategory === type) out.push(structuredClone(n))
        } else {
          const kids = n.children ? walk(n.children) : []
          if (kids.length > 0)
            out.push({ ...structuredClone(n), children: kids })
        }
      }
      return out
    }
    return walk(nodes)
  }

  const projectsBridge = {
    listProjects: async () => structuredClone(projects),
    info: async ({ projectSlug }: { projectSlug: string }) => {
      const target = projects.find((p) => p.slug === projectSlug) ?? project
      return {
        project: structuredClone(target),
        instructions: projectSlug === 'vela-core' ? instructions : '',
        activeWork: '',
        threads: projectSlug === 'vela-core' ? structuredClone(threads) : [],
        pendingProposals: [],
        pendingP2PApprovals:
          projectSlug === 'vela-core' ? structuredClone(pendingP2P) : [],
        p2pGrants:
          projectSlug === 'vela-core' ? structuredClone(p2pGrants) : [],
      }
    },
    updateProject: async ({
      projectSlug,
      patch,
    }: {
      projectSlug: string
      patch: Partial<ProjectRecord>
    }) => {
      if (projectSlug === 'vela-core') {
        project = { ...project, ...patch, updatedAt: Date.now() }
        if (patch.p2pEnabled === false) p2pGrants = []
        projects[0] = project
        emitProjectEvent({
          type: 'project_updated',
          project: structuredClone(project),
        })
      }
      return structuredClone(project)
    },
    handoff: async ({ projectSlug }: { projectSlug: string }) => {
      handoffCalls.push(projectSlug)
      return {
        project: structuredClone(project),
        terminal: structuredClone(herdrSnap.terminals[0]),
      }
    },
    read: async ({ threadId }: { projectSlug: string; threadId?: string }) => {
      const addr =
        threads.find((t) => t.id === threadId)?.terminalAddress ??
        'local/proj-vela-core-th-1'
      const tr = transcripts.get(addr)
      return {
        thread: threads.find((t) => t.id === threadId) ?? null,
        messages: tr ? structuredClone(tr.messages) : [],
        todo: null,
      }
    },
    getApproval: async () => null,
    archiveProject: async () => ({
      ...structuredClone(project),
      archived: true,
    }),
    deleteProject: async () => ({ deleted: true }),
    instructions: async (input: {
      action: 'read' | 'write'
      content?: string
    }) => {
      if (input.action === 'write') {
        instructions = input.content ?? ''
        return { content: instructions, bytes: instructions.length }
      }
      return { content: instructions, bytes: instructions.length }
    },
    library: async (input: Record<string, unknown>) => {
      if (input.action === 'listTree') {
        const filtered = filterNodes(
          libraryNodes,
          input.type as string | undefined,
        )
        return {
          projectSlug: input.projectSlug,
          rootPath: '/fixture/home/.vela/projects/vela-core/library',
          nodes: filtered,
          totalFiles: countFiles(filtered),
          totalFolders: filtered.filter((n) => n.kind !== 'file').length,
        }
      }
      if (input.action === 'createFolder') {
        const name = String(input.relativePath)
        const folder: LibraryNode = {
          path: name,
          name,
          kind: 'directory',
          sizeBytes: 0,
          updatedAt: Date.now(),
          readOnly: false,
          children: [],
        }
        libraryNodes = [libraryNodes[0]!, folder, ...libraryNodes.slice(1)]
        return { node: folder }
      }
      if (input.action === 'upload') {
        const rawPath = String(
          input.relativePath ?? input.sourcePath ?? 'uploaded.md',
        )
        const name = rawPath.split('/').pop() || 'uploaded.md'
        const fileNode: LibraryNode = {
          path: name,
          name,
          kind: 'file',
          fileCategory: name.endsWith('.md') ? 'markdown' : 'other',
          sizeBytes: 128,
          updatedAt: Date.now(),
          readOnly: false,
        }
        libraryNodes = [...libraryNodes, fileNode]
        fileContents.set(name, '# Uploaded File\n\nUploaded cleanly.\n')
        return { node: fileNode }
      }
      if (input.action === 'linkFolder') {
        const hostPath = String(input.hostPath)
        const name = hostPath.split('/').pop() || 'linked-local'
        const id = `lnk-${Date.now()}`
        const linkedNode: LibraryNode = {
          path: `@linked/${id}`,
          name,
          kind: 'linked_folder',
          sizeBytes: 0,
          updatedAt: Date.now(),
          readOnly: true,
          linkedFolderId: id,
          linkedHostPath: hostPath,
          children: [],
        }
        libraryNodes = [libraryNodes[0]!, linkedNode, ...libraryNodes.slice(1)]
        return { id, name, hostPath, addedAt: Date.now() }
      }
      if (input.action === 'removeEntry') {
        const target = String(input.targetPath)
        libraryNodes = libraryNodes.filter((n) => n.path !== target)
        return { removed: true }
      }
      if (input.action === 'readFile') {
        const target = String(input.targetPath)
        const content = fileContents.get(target) ?? '# File\n'
        return {
          path: target,
          kind: 'text',
          mimeType: target.endsWith('.md')
            ? 'text/markdown'
            : target.endsWith('.json')
              ? 'application/json'
              : 'text/plain',
          content,
          sizeBytes: content.length,
          offset: 0,
          bytesRead: content.length,
          hasMore: false,
        }
      }
      return {}
    },
    routines: async (input: Record<string, unknown>) => {
      if (input.action === 'list') {
        return {
          routines:
            input.projectSlug === 'vela-core' ? structuredClone(routines) : [],
          recentRuns: [],
        }
      }
      if (input.action === 'upsert') {
        const r = input.routine as Partial<ProjectRoutine> & {
          name: string
          prompt: string
          enabled: boolean
          trigger: ProjectRoutine['trigger']
        }
        if (r.id) {
          routines = routines.map((item) =>
            item.id === r.id ? { ...item, ...r, updatedAt: Date.now() } : item,
          )
          return structuredClone(routines.find((i) => i.id === r.id))
        }
        const created: ProjectRoutine = {
          id: `rt-${routines.length + 1}`,
          name: r.name,
          prompt: r.prompt,
          enabled: r.enabled,
          trigger: r.trigger,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        }
        routines = [...routines, created]
        return structuredClone(created)
      }
      if (input.action === 'runNow') {
        const id = String(input.routineId)
        routineRuns.push(id)
        routines = routines.map((r) =>
          r.id === id
            ? {
                ...r,
                lastRunAt: Date.now(),
                lastRunStatus: 'ok',
                lastRunSummary: 'Ran check cleanly',
              }
            : r,
        )
        return { id: 'run-1', status: 'ok', summary: 'Ran check cleanly' }
      }
      if (input.action === 'delete') {
        const id = String(input.routineId)
        routines = routines.filter((r) => r.id !== id)
        return { deleted: true }
      }
      return {}
    },
    memory: async (input: Record<string, unknown>) => {
      const layer = input.layer === 'account' ? 'account' : 'project'
      const list = layer === 'account' ? accountMemory : projectMemory
      if (input.action === 'list') {
        const files: ProjectMemoryFileSummary[] = [
          {
            layer,
            ...(layer === 'project' ? { projectSlug: 'vela-core' } : {}),
            filename: 'MEMORY.md',
            kind: 'index',
            entryCount: list.length,
            updatedAt: nowMs - 20_000,
          },
          ...list.map(
            (e): ProjectMemoryFileSummary => ({
              layer,
              ...(layer === 'project' ? { projectSlug: 'vela-core' } : {}),
              filename: e.filename,
              kind: 'topic',
              name: e.name,
              description: e.description,
              type: e.type,
              updatedAt: e.lastWriteAt ?? nowMs,
            }),
          ),
        ]
        return files
      }
      if (input.action === 'read') {
        const filename = String(input.filename)
        if (filename === 'MEMORY.md') {
          const rawContent = list
            .map((e) => `- [${e.name}](${e.filename})`)
            .join('\n')
          return {
            layer,
            filename: 'MEMORY.md',
            kind: 'index',
            filePath: `/fixture/memory/MEMORY.md`,
            rawContent,
            entry: null,
            sizeBytes: rawContent.length,
            updatedAt: nowMs,
          }
        }
        const entry = list.find((e) => e.filename === filename)
        const rawContent = entry?.content ?? ''
        return {
          layer,
          filename,
          kind: 'topic',
          filePath: entry?.filePath ?? `/fixture/memory/${filename}`,
          rawContent,
          entry: entry ? structuredClone(entry) : null,
          sizeBytes: rawContent.length,
          updatedAt: entry?.lastWriteAt ?? nowMs,
        }
      }
      if (input.action === 'save' || input.action === 'quickAdd') {
        const text = String(input.text ?? input.content ?? '')
        const name = String(input.name ?? text.slice(0, 40) ?? 'Note')
        const filename =
          (input.filename as string | undefined) ||
          `${name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}.md`
        const next: ProjectMemoryEntry = {
          layer,
          ...(layer === 'project' ? { projectSlug: 'vela-core' } : {}),
          filename,
          name,
          description: String(input.description ?? ''),
          type: (input.type as ProjectMemoryEntry['type']) ?? 'project',
          content: text,
          filePath: `/fixture/memory/${filename}`,
          lastWriteAt: Date.now(),
        }
        const updated = [...list.filter((e) => e.filename !== filename), next]
        if (layer === 'account') accountMemory = updated
        else projectMemory = updated
        return structuredClone(next)
      }
      if (input.action === 'delete') {
        const filename = String(input.filename)
        if (layer === 'account') {
          accountMemory = accountMemory.filter((e) => e.filename !== filename)
        } else {
          projectMemory = projectMemory.filter((e) => e.filename !== filename)
        }
        return { deleted: true }
      }
      if (input.action === 'lint') return []
      return {}
    },
    message: async (input: Record<string, unknown>) => {
      if (input.action === 'revokeGrant') {
        const a = String(input.projectSlugA ?? '')
        const b = String(input.projectSlugB ?? '')
        const pairKey = a < b ? `${a}:${b}` : `${b}:${a}`
        p2pGrants = p2pGrants.filter((g) => g.key !== pairKey)
        return { revoked: true }
      }
      if (input.action === 'resolveApproval') {
        const approvalId = String(input.approvalId)
        const decision = input.decision as P2PApprovalDecision
        p2pDecisions.push({ approvalId, decision })
        const req = pendingP2P.find((r) => r.id === approvalId)
        if (req) {
          req.status =
            decision === 'always_allow'
              ? 'always_allowed'
              : decision === 'allow_once'
                ? 'allowed_once'
                : 'denied'
          emitProjectEvent({
            type: 'p2p_approval_resolved',
            request: structuredClone(req),
          })
          return { request: structuredClone(req) }
        }
      }
      return {}
    },
    onEvent: (cb: (ev: ProjectsBridgeEvent) => void) => {
      projectListeners.add(cb)
      return () => projectListeners.delete(cb)
    },
  } as unknown as ProjectsBridge

  const herdrBridge = {
    getSnapshot: async () => structuredClone(herdrSnap),
    onSnapshot: noopUnsub,
    onNavigateTerminal: noopUnsub,
    getTranscript: async (addr: string) =>
      structuredClone(
        transcripts.get(addr) ?? {
          terminal: addr,
          binding: { kind: 'unbound', reason: 'not_found' },
          messages: [],
          totalLines: 0,
          hasEarlier: false,
        },
      ),
    unwatchTranscript: noopAsync,
    onTranscriptUpdate: noopUnsub,
    onLivePreview: noopUnsub,
    getApproval: async () => null,
    setActiveTerminal: noopAsync,
    markSeen: noopAsync,
    setLabel: noopAsync,
    getModelControl: async () => null,
    listCommands: async () => [],
    setPinned: async () => ({ pinned: true }),
    inspectWorktree: async () => structuredClone(dirtyInspection),
    getWorktreePrStatus: async () => structuredClone(prStatus),
    getSettings: async () => ({
      enabled: true,
      socketPath: '',
      defaultEngine: 'claude',
    }),
    listGitBranches: async () => ({
      isGitRepo: true,
      currentBranch: 'main',
      branches: ['main', 'feat/e3'],
    }),
    attach: async () => ({
      id: 'att-1',
      terminal: structuredClone(baseTerminal),
      onEvent: noopUnsub,
      write: noopAsync,
      resize: noopAsync,
      close: noopAsync,
    }),
    send: async () => ({ ok: true }),
    readScreen: async () => ({ text: '$ ready\n', lines: ['$ ready'] }),
    openInHerdr: noopAsync,
  }

  const emptyList = async () => []
  const bridge: Partial<DesktopBridge> = {
    channels: async () => [{ name: 'local', description: 'Local' }],
    connection: async () => ({ connected: false }),
    legacyProjects: emptyList,
    sessions: emptyList,
    messages: async () => ({ messages: [] }),
    listApprovals: emptyList,
    settings: async () => ({ ...settingsArg, homeDir: '/fixture/home' }),
    savePreferences: async (patch) => ({ ...settingsArg, ...patch }),
    listRoutines: async () => ({ timezone: 'UTC', routines: [] }),
    listMemory: emptyList,
    listDrivers: async () => [{ id: 'vela', label: 'Vela', available: true }],
    driverModels: async () => ({
      driver: 'vela',
      models: [{ id: 'test-provider/original', name: 'Original' }],
      thinkingLevels: ['off', 'medium', 'high'],
    }),
    listEnvironments: emptyList,
    searchMessages: emptyList,
    chooseFolder: async () => '/fixture/linked-docs',
    chooseFiles: async (): Promise<ComposerAttachment[]> => [
      {
        id: 'att-1',
        name: 'roadmap.md',
        size: 128,
        isImage: false,
        path: '/fixture/roadmap.md',
      },
    ],
    revealPath: async (p: string) => {
      revealedPaths.push(p)
    },
    onEvent: noopUnsub,
    herdr: herdrBridge as unknown as DesktopBridge['herdr'],
    projects: projectsBridge,
  }

  ;(window as unknown as { vela: DesktopBridge }).vela = {
    ...(window as unknown as { vela?: DesktopBridge }).vela,
    ...bridge,
  } as DesktopBridge

  window.__e3Harness = {
    emitProjectEvent,
    getState: () => ({
      instructions,
      p2pEnabled: project.p2pEnabled,
      grantCount: p2pGrants.length,
      repoCount: project.repos.length,
      autoSleep: project.autoSleepIdleThreads,
      setupScript: project.worktreeSetupScript,
      routineRuns: [...routineRuns],
      p2pDecisions: [...p2pDecisions],
      handoffCalls: [...handoffCalls],
      revealedPaths: [...revealedPaths],
      accountMemoryNames: accountMemory.map((m) => m.name),
      projectMemoryNames: projectMemory.map((m) => m.name),
    }),
  }
}
