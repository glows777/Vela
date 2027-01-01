import type {
  ComposerAttachment,
  DesktopBridge,
  Message,
} from '../../src/shared/bridge.ts'
import type { HerdrTranscriptState } from '../../src/shared/herdr.ts'
import type {
  LibraryNode,
  P2PApprovalDecision,
  ProjectMemoryEntry,
  ProjectMemoryFileSummary,
  ProjectRecord,
  ProjectRoutine,
} from '../../src/shared/projects.ts'
import type {
  ProjectsBridge,
  ProjectsBridgeEvent,
} from '../../src/shared/projects-bridge.ts'
import type { E3FixtureSeed } from './projects-e3-e2e-seed.ts'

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

export function installProjectsE3Bridge(seed: E3FixtureSeed): void {
  const noopUnsub = () => () => {}
  const noopAsync = async () => {}
  const { settingsArg, nowMs, baseTerminal, dirtyInspection, prStatus } = seed
  const projects = structuredClone(seed.projects)
  let project = projects[0]!
  const threads = structuredClone(seed.threads)
  let instructions = '# Project rules\nKeep diffs crisp.'
  let p2pGrants = structuredClone(seed.p2pGrants)
  const pendingP2P = structuredClone(seed.pendingP2P)
  let libraryNodes = structuredClone(seed.libraryNodes)
  const fileContents = new Map<string, string>(seed.fileContents)
  let routines = structuredClone(seed.routines)
  let accountMemory = structuredClone(seed.accountMemory)
  let projectMemory = structuredClone(seed.projectMemory)
  const herdrSnap = structuredClone(seed.herdrSnap)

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

  const transcripts = new Map<string, HerdrTranscriptState<Message>>(
    seed.transcripts.map(([addr, messages]) => [
      addr,
      {
        terminal: addr,
        binding: {
          kind: 'file',
          engine: 'codex',
          sessionId: 'sess-th-1',
          source: 'label',
        },
        messages: structuredClone(messages),
        totalLines: messages.length,
        hasEarlier: false,
      },
    ]),
  )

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
      if (input.action === 'write') instructions = input.content ?? ''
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
        return folder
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
        return fileNode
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
        if (
          target.startsWith('@linked/') &&
          input.linkedFolderId !== undefined
        ) {
          throw new Error(
            `Pass either linkedFolderId or a "@linked/<id>/..." path, not both ("${target}").`,
          )
        }
        const content = fileContents.get(target) ?? '# File\n'
        return {
          path: target,
          name: target.split('/').pop() ?? target,
          mimeType: target.endsWith('.md')
            ? 'text/markdown'
            : target.endsWith('.json')
              ? 'application/json'
              : 'text/plain',
          encoding: 'utf8',
          isBinary: false,
          content,
          totalBytes: content.length,
          offset: 0,
          bytesRead: content.length,
          nextOffset: content.length,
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
            filePath: '/fixture/memory/MEMORY.md',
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
    unwatchTranscript: noopAsync,
    onTranscriptUpdate: noopUnsub,
    onLivePreview: noopUnsub,
    onInteractionState: noopUnsub,
    watchInteraction: async (terminal: string) => ({
      terminal,
      arbitratedState: null,
      approvalChecked: false,
      approvalSnapshot: null,
      approvalLoading: false,
      approvalError: null,
      unreportedSnapshot: null,
      updatedAtMs: 0,
    }),
    unwatchInteraction: noopAsync,
    refreshInteraction: async (terminal: string) =>
      herdrBridge.watchInteraction(terminal),
    watchSubagent: async (input: { terminal: string; subagentId: string }) => ({
      ...input,
      loading: false,
      updatedAtMs: 0,
    }),
    unwatchSubagent: noopAsync,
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
    getApproval: async () => null,
    setActiveTerminal: noopAsync,
    markSeen: noopAsync,
    setLabel: noopAsync,
    getModelControl: async () => ({
      terminal: 'local/proj-vela-core-th-1',
      via: 'codex',
      supported: true,
      capabilities: {
        model: 'live',
        effort: 'live',
        mode: 'unsupported',
      },
      current: { model: 'gpt-5.4', effort: 'high' },
      models: [
        {
          id: 'gpt-5.4',
          label: 'GPT-5.4',
          efforts: ['low', 'medium', 'high', 'max'],
        },
        {
          id: 'gpt-5.4-mini',
          label: 'GPT-5.4 Mini',
          efforts: ['low', 'medium', 'high'],
        },
        {
          id: 'o4-mini',
          label: 'o4-mini',
          efforts: ['low', 'medium', 'high'],
        },
      ],
      modes: [],
    }),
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
  const defaultBridgeMeta = {
    channels: async () => [{ name: 'local', description: 'Local' }],
    connection: async () => ({ connected: false }),
    legacyProjects: emptyList,
    sessions: emptyList,
    messages: async () => ({ messages: [] }),
    listApprovals: emptyList,
    settings: async () => ({ ...settingsArg, homeDir: '/fixture/home' }),
    savePreferences: async (patch: Partial<SettingsState>) => ({
      ...settingsArg,
      ...patch,
    }),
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
  }
  const bridge: Partial<DesktopBridge> = {
    ...defaultBridgeMeta,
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
