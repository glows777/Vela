import type {
  ContextMenuItem,
  DesktopBridge,
  Message,
  SettingsState,
} from '../../src/shared/bridge.ts'
import type {
  HerdrApprovalAction,
  HerdrApprovalSnapshot,
  HerdrInteractionState,
  HerdrSnapshot,
  HerdrTerminal,
  HerdrTranscriptState,
} from '../../src/shared/herdr.ts'
import type {
  HerdrWorktreeInspection,
  HerdrWorktreePrStatus,
} from '../../src/shared/herdr-worktree.ts'
import type {
  P2PApprovalDecision,
  P2PApprovalRequest,
  ProjectAttachedOutput,
  ProjectMessage,
  ProjectPresenceView,
  ProjectRecord,
  ProjectSubscriptionSummary,
  ProjectThreadProposal,
  ProjectThreadRef,
  ProjectThreadTodoSummary,
} from '../../src/shared/projects.ts'
import type {
  ProjectsBridge,
  ProjectsBridgeEvent,
} from '../../src/shared/projects-bridge.ts'
import type { WorkspaceGitStatus } from '../../src/shared/workspace-inspector.ts'

export type ProjectsE2EHarness = {
  emitProjectEvent: (event: ProjectsBridgeEvent) => void
  setLocale: (locale: 'en' | 'zh-Hans') => void
  pushProposal: (
    slug: string,
    proposal: ProjectThreadProposal,
    opts?: { unanchored?: boolean },
  ) => void
  pushP2PApproval: (slug: string, req: P2PApprovalRequest) => void
  pushThread: (
    slug: string,
    thread: ProjectThreadRef,
    offlineMessages?: Message[],
  ) => void
  pushMessage: (slug: string, target: string, message: ProjectMessage) => void
  pushSubscriptions: (
    slug: string,
    subscriptions: ProjectSubscriptionSummary[],
  ) => void
  seedLibraryFile: (path: string, content: string, mimeType?: string) => void
  setTerminalApproval: (
    address: string,
    snapshot: HerdrApprovalSnapshot | null,
  ) => void
  setNextContextMenuAction: (action: string | null) => void
  steered: Array<{ projectSlug: string; threadId: string; text: string }>
  sentMessages: Array<{
    projectSlug: string
    target: string
    content: string
  }>
  presenceViews: Array<{
    projectSlug: string
    view: ProjectPresenceView
    threadId?: string | null
    hasMainDraft?: boolean
  }>
  draftTerminals: string[][]
  herdrApprovalResolves: Array<{
    terminal: string
    action: HerdrApprovalAction
  }>
  interruptedAddresses: string[]
  openedLinks: string[]
  revealedPaths: string[]
  adopted: Array<{ projectSlug: string; terminalAddress: string }>
  p2pDecisions: Array<{ approvalId: string; decision: P2PApprovalDecision }>
  approvalResolves: Array<{ version: number; actionKind: string }>
  wakeCalls: string[]
  deletedSlugs: string[]
  lastContextMenuItems: ContextMenuItem[]
}

declare global {
  interface Window {
    __projectsE2E?: ProjectsE2EHarness
  }
}

/**
 * Self-contained Playwright init script installing typed `window.vela`,
 * `window.vela.herdr`, `window.vela.workspaceInspector`, and `window.vela.projects`
 * stubs matching `HerdrBridge`, `ProjectsBridge`, and `CanonicalTurn` 1:1.
 */
export function installProjectsE2EBridge({
  settingsArg,
  nowMs,
  projLabelKey,
  baseProject,
  baseTerminal,
  dirtyInspection,
  prStatus,
  gitStatus,
}: {
  settingsArg: SettingsState
  nowMs: number
  projLabelKey: string
  baseProject: ProjectRecord
  baseTerminal: HerdrTerminal
  dirtyInspection: HerdrWorktreeInspection
  prStatus: HerdrWorktreePrStatus
  gitStatus: WorkspaceGitStatus
}): void {
  const noopUnsub = () => () => {}
  const noopAsync = async () => {}
  const appEventListeners = new Set<(event: unknown) => void>()

  const projects: ProjectRecord[] = [structuredClone(baseProject)]
  const slugMap = <T>() => new Map<string, T[]>([[baseProject.slug, []]])
  const threadsBySlug = slugMap<ProjectThreadRef>()
  const proposalsBySlug = slugMap<ProjectThreadProposal>()
  const p2pBySlug = slugMap<P2PApprovalRequest>()
  const messagesByKey = new Map<string, ProjectMessage[]>()
  const subscriptionsBySlug = slugMap<ProjectSubscriptionSummary>()
  const libraryFiles = new Map<string, { content: string; mimeType: string }>()
  const todosByThread = new Map<string, ProjectThreadTodoSummary | null>()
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

  let herdrSnap: HerdrSnapshot = {
    connection: 'connected',
    socketPath: '/tmp/herdr-e2e.sock',
    version: '0.1.24',
    coreName: 'default',
    features: ['automatic_input'],
    terminals: [
      makeTerm('standalone-agent', {
        title: 'Standalone Helper',
        engine: 'codex',
        argv: ['codex'],
        status: { state: 'idle', app: 'codex' },
      }),
    ],
    machines: [],
    docs: {},
    templates: [],
    herdrAppAvailable: false,
    sessionTitles: {},
  }
  const herdrListeners = new Set<(s: HerdrSnapshot) => void>()
  const emitHerdr = () => {
    const cloned = structuredClone(herdrSnap)
    for (const cb of herdrListeners) cb(cloned)
  }

  const transcripts = new Map<string, HerdrTranscriptState<Message>>()
  const offlineMessagesByAddr = new Map<string, Message[]>()
  const herdrApprovals = new Map<string, HerdrApprovalSnapshot>()
  const steered: ProjectsE2EHarness['steered'] = []
  const sentMessages: ProjectsE2EHarness['sentMessages'] = []
  const presenceViews: ProjectsE2EHarness['presenceViews'] = []
  const draftTerminals: string[][] = []
  const herdrApprovalResolves: ProjectsE2EHarness['herdrApprovalResolves'] = []
  const interruptedAddresses: string[] = []
  const openedLinks: string[] = []
  const revealedPaths: string[] = []
  const adopted: ProjectsE2EHarness['adopted'] = []
  const p2pDecisions: ProjectsE2EHarness['p2pDecisions'] = []
  const approvalResolves: ProjectsE2EHarness['approvalResolves'] = []
  const wakeCalls: string[] = []
  const deletedSlugs: string[] = []
  let nextContextMenuAction: string | null = null
  let lastContextMenuItems: ContextMenuItem[] = []
  let askVersion = 1
  let msgSeq = 0

  const pushTo = <T>(map: Map<string, T[]>, slug: string, item: T) => {
    const list = map.get(slug) ?? []
    list.push(item)
    map.set(slug, list)
  }
  const iso = (offsetMs = 0) => new Date(nowMs + offsetMs).toISOString()

  const spawnThreadInternal = (
    slug: string,
    title: string,
    engine: 'claude' | 'codex' | 'pi',
    status: ProjectThreadRef['status'],
  ): ProjectThreadRef => {
    const list = threadsBySlug.get(slug) ?? []
    const id = `th-${list.length + 1}`
    const addr = `local/proj-${slug}-${id}`
    const ref: ProjectThreadRef = {
      id,
      title,
      terminalAddress: addr,
      machine: null,
      engine,
      status,
      pinned: false,
      branch: `feat/${id}`,
      worktreePath: `/fixture/wt/${slug}/${id}`,
      createdAt: nowMs,
      updatedAt: nowMs,
    }
    list.push(ref)
    threadsBySlug.set(slug, list)
    const todo: ProjectThreadTodoSummary | null =
      id === 'th-1'
        ? {
            completed: 1,
            total: 2,
            items: [
              {
                id: 'td-1',
                text: 'Inspect worktree state',
                status: 'completed',
              },
              {
                id: 'td-2',
                text: 'Verify patch cleanly',
                status: 'in_progress',
              },
            ],
          }
        : null
    todosByThread.set(id, todo)
    herdrSnap = {
      ...herdrSnap,
      terminals: [
        ...herdrSnap.terminals,
        makeTerm(addr, {
          engine,
          argv: [engine],
          title,
          cwd: ref.worktreePath!,
          labels: {
            'herdr.space': 'sp-1',
            'vela.gui': '1',
            [projLabelKey]: slug,
          },
          status: {
            state: status === 'waiting_human' ? 'blocked' : 'working',
            app: engine,
            msg: status === 'waiting_human' ? 'Needs approval' : 'Running',
          },
        }),
      ],
    }
    transcripts.set(addr, {
      terminal: addr,
      binding: {
        kind: 'file',
        engine,
        sessionId: `sess-${id}`,
        source: 'label',
      },
      messages: [
        {
          id: `${id}-u1`,
          sessionId: addr,
          role: 'user',
          text: `Forwarded task for ${title}`,
          createdAt: iso(),
        },
        {
          id: `${id}-a1`,
          sessionId: addr,
          role: 'assistant',
          text: '',
          thinking: `Inspecting ${title}`,
          tools: [{ id: `${id}-t1`, name: 'read', status: 'done' }],
          createdAt: iso(1000),
        },
        {
          id: `${id}-a2`,
          sessionId: addr,
          role: 'assistant',
          text: `Executing ${title} inside isolated worktree.`,
          createdAt: iso(3000),
        },
      ],
      totalLines: 3,
      hasEarlier: false,
    })
    emitHerdr()
    emitProjectEvent({
      type: 'thread_launched',
      projectSlug: slug,
      thread: structuredClone(ref),
    })
    emitProjectEvent({
      type: 'thread_todo_updated',
      projectSlug: slug,
      threadId: id,
      terminalAddress: addr,
      todo,
    })
    return ref
  }

  const startProposalItems = (slug: string, pid: string, itemId?: string) => {
    const prop = (proposalsBySlug.get(slug) ?? []).find((p) => p.id === pid)!
    const launched: ProjectThreadRef[] = []
    for (const item of prop.items) {
      if (item.status !== 'pending' || (itemId && item.id !== itemId)) continue
      const rawEngine =
        typeof item.engine === 'string' ? item.engine : item.engine?.engine
      const th = spawnThreadInternal(
        slug,
        item.title,
        (rawEngine as 'claude' | 'codex' | 'pi') ?? 'codex',
        item.id === 'pi-1' ? 'waiting_human' : 'working',
      )
      item.status = 'started'
      item.threadId = th.id
      launched.push(th)
    }
    if (prop.items.every((i) => i.status !== 'pending'))
      prop.status = 'resolved'
    emitProjectEvent({
      type: 'proposal_updated',
      proposal: structuredClone(prop),
    })
    return { proposal: structuredClone(prop), threads: launched }
  }

  type SlugArg = { projectSlug: string }
  type ThreadArg = { projectSlug: string; threadId: string }
  type ProposalItemArg = {
    projectSlug: string
    proposalId: string
    itemId: string
  }

  const findThread = (slug: string, id?: string) =>
    (threadsBySlug.get(slug) ?? []).find((t) => t.id === id)
  const projectsBridge = {
    listProjects: async () => structuredClone(projects),
    createProject: async (input: {
      name: string
      repos?: ProjectRecord['repos']
    }) => {
      const slug = input.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')
      const created: ProjectRecord = {
        ...structuredClone(baseProject),
        id: `proj-${slug}`,
        slug,
        name: input.name,
        goal: '',
        repos: input.repos ?? [],
        mainTerminalAddress: null,
        createdAt: nowMs,
        updatedAt: nowMs,
      }
      projects.push(created)
      threadsBySlug.set(slug, [])
      proposalsBySlug.set(slug, [])
      p2pBySlug.set(slug, [])
      emitProjectEvent({
        type: 'project_created',
        project: structuredClone(created),
      })
      return structuredClone(created)
    },
    info: async ({ projectSlug }: SlugArg) => {
      const project = projects.find((p) => p.slug === projectSlug)
      if (!project) throw new Error(`Unknown project ${projectSlug}`)
      return structuredClone({
        project,
        instructions: '',
        threads: threadsBySlug.get(projectSlug) ?? [],
        pendingProposals: proposalsBySlug.get(projectSlug) ?? [],
        pendingP2PApprovals: p2pBySlug.get(projectSlug) ?? [],
        p2pGrants: [],
      })
    },
    updateProject: async ({
      projectSlug,
      patch,
    }: SlugArg & { patch: Partial<ProjectRecord> }) => {
      const idx = projects.findIndex((p) => p.slug === projectSlug)
      projects[idx] = { ...projects[idx]!, ...patch }
      emitProjectEvent({
        type: 'project_updated',
        project: structuredClone(projects[idx]!),
      })
      return structuredClone(projects[idx]!)
    },
    archiveProject: async ({ projectSlug }: SlugArg) =>
      projectsBridge.updateProject({ projectSlug, patch: { archived: true } }),
    unarchiveProject: async ({ projectSlug }: SlugArg) =>
      projectsBridge.updateProject({ projectSlug, patch: { archived: false } }),
    deleteProject: async ({ projectSlug }: SlugArg) => {
      deletedSlugs.push(projectSlug)
      const idx = projects.findIndex((p) => p.slug === projectSlug)
      if (idx >= 0) projects.splice(idx, 1)
      emitProjectEvent({ type: 'project_deleted', slug: projectSlug })
      return { deleted: true }
    },
    launchMain: async ({
      projectSlug,
      initialPrompt,
    }: SlugArg & { initialPrompt?: string }) => {
      const proj = projects.find((p) => p.slug === projectSlug)!
      const mainAddr = `local/main-${projectSlug}`
      proj.mainTerminalAddress = mainAddr
      herdrSnap = {
        ...herdrSnap,
        terminals: [
          ...herdrSnap.terminals,
          makeTerm(mainAddr, {
            engine: 'claude',
            title: `${proj.name} Main`,
            labels: {
              'herdr.space': 'sp-1',
              'vela.gui': '1',
              [projLabelKey]: projectSlug,
            },
          }),
        ],
      }
      const userMsg: Message = {
        id: 'main-u1',
        sessionId: mainAddr,
        role: 'user',
        text: initialPrompt || 'Kick off parallel work',
        createdAt: new Date(nowMs).toISOString(),
      }
      const assistantMsg: Message = {
        id: 'main-a1',
        sessionId: mainAddr,
        role: 'assistant',
        text: 'Tracking [[thread:th-1|Auth Policy]] cleanly.',
        createdAt: new Date(nowMs + 500).toISOString(),
      }
      transcripts.set(mainAddr, {
        terminal: mainAddr,
        binding: {
          kind: 'file',
          engine: 'claude',
          sessionId: `main-sess-${projectSlug}`,
          source: 'label',
        },
        messages: [userMsg, assistantMsg],
        canonicalTurns: [
          {
            id: 'main-u1',
            role: 'user',
            message: userMsg,
            mergedMessageIds: ['main-u1'],
            segments: [],
            plainPreview: userMsg.text,
          },
          {
            id: 'main-a1',
            role: 'assistant',
            message: assistantMsg,
            mergedMessageIds: ['main-a1'],
            segments: [],
            displaySegments: [
              { kind: 'prose', id: 'seg-1', markdown: 'Tracking ' },
              {
                kind: 'project_inline',
                id: 'seg-2',
                inline: {
                  kind: 'thread_pill',
                  threadId: 'th-1',
                  label: 'Auth Policy',
                  status: 'waiting_human',
                  raw: '[[thread:th-1|Auth Policy]]',
                },
              },
              { kind: 'prose', id: 'seg-3', markdown: ' cleanly.' },
            ],
            plainPreview: assistantMsg.text,
          },
        ],
        totalLines: 2,
        hasEarlier: false,
      })
      emitHerdr()
      emitProjectEvent({
        type: 'project_updated',
        project: structuredClone(proj),
      })
      emitProjectEvent({
        type: 'main_launched',
        projectSlug,
        threadId: 'main',
        terminalAddress: mainAddr,
      })
      return { terminal: { address: mainAddr }, threadId: 'main' }
    },
    handoff: async ({ projectSlug }: SlugArg) => ({
      terminalAddress: `local/main-${projectSlug}-2`,
    }),
    threads: async ({ projectSlug }: SlugArg) =>
      structuredClone(threadsBySlug.get(projectSlug) ?? []),
    spawn: async ({
      projectSlug,
      title,
      engineOverride,
    }: SlugArg & {
      title: string
      engineOverride?: { engine: 'claude' | 'codex' | 'pi' }
    }) => ({
      thread: spawnThreadInternal(
        projectSlug,
        title,
        engineOverride?.engine ?? 'codex',
        'working',
      ),
    }),
    startProposedThread: async (p: ProposalItemArg) => {
      const res = startProposalItems(p.projectSlug, p.proposalId, p.itemId)
      return { proposal: res.proposal, launched: { thread: res.threads[0]! } }
    },
    dismissProposedThread: async (p: ProposalItemArg) => {
      const prop = (proposalsBySlug.get(p.projectSlug) ?? []).find(
        (x) => x.id === p.proposalId,
      )!
      prop.items.find((i) => i.id === p.itemId)!.status = 'dismissed'
      emitProjectEvent({
        type: 'proposal_updated',
        proposal: structuredClone(prop),
      })
      return { proposal: structuredClone(prop) }
    },
    startAllProposedThreads: async (p: SlugArg & { proposalId: string }) => {
      const res = startProposalItems(p.projectSlug, p.proposalId)
      return {
        proposal: res.proposal,
        started: res.threads.map((thread) => ({ thread })),
        failed: [],
      }
    },
    adoptTerminal: async (p: SlugArg & { terminalAddress: string }) => {
      adopted.push(p)
      const th = spawnThreadInternal(
        p.projectSlug,
        'Adopted Helper',
        'codex',
        'working',
      )
      herdrSnap = {
        ...herdrSnap,
        terminals: herdrSnap.terminals.map((t) =>
          t.address === p.terminalAddress
            ? { ...t, labels: { ...t.labels, [projLabelKey]: p.projectSlug } }
            : t,
        ),
      }
      emitHerdr()
      return { thread: th }
    },
    steer: async (p: ThreadArg & { text: string }) => {
      steered.push(p)
      return {
        projectSlug: p.projectSlug,
        threadId: p.threadId,
        terminalAddress: `local/proj-${p.projectSlug}-${p.threadId}`,
        sent: true as const,
        wokeThread: false,
      }
    },
    resolve: async (p: ThreadArg) => {
      const th = findThread(p.projectSlug, p.threadId)!
      th.status = 'done'
      emitProjectEvent({
        type: 'thread_resolved',
        projectSlug: p.projectSlug,
        thread: structuredClone(th),
      })
      return { thread: structuredClone(th) }
    },
    wakeThread: async (p: ThreadArg) => {
      wakeCalls.push(p.threadId)
      return { woken: false, reason: 'no_session' }
    },
    read: async (p: SlugArg & { threadId?: string }) => {
      const th = findThread(p.projectSlug, p.threadId)
      const tr = th ? transcripts.get(th.terminalAddress) : undefined
      const offline = th
        ? offlineMessagesByAddr.get(th.terminalAddress)
        : undefined
      return {
        projectSlug: p.projectSlug,
        thread: th!,
        terminal: null,
        messages: structuredClone(tr?.messages ?? offline ?? []),
        todo: p.threadId ? (todosByThread.get(p.threadId) ?? null) : null,
      }
    },
    getApproval: async (p: ThreadArg) => {
      if (p.threadId !== 'th-1') return null
      const addr =
        findThread(p.projectSlug, p.threadId)?.terminalAddress ?? 'local/t-1'
      return {
        projectSlug: p.projectSlug,
        threadId: p.threadId,
        terminalAddress: addr,
        version: askVersion,
        promptFingerprint: `fp-${askVersion}`,
        snapshot: {
          terminal: addr,
          hash: `h-${askVersion}`,
          parsed: {
            kind: 'permission',
            mode: 'numbered',
            title:
              askVersion === 1
                ? 'Approve initial migration command'
                : 'Approve refreshed migration command (v2)',
            screen: 'bun test apps/desktop/test/projects/',
            options: [
              { number: '1', label: 'Approve & Continue', selected: true },
              { number: '2', label: 'Deny', selected: false },
            ],
          },
        },
      }
    },
    resolveApproval: async (input: {
      expectedVersion: number
      action: { kind: string }
    }) => {
      approvalResolves.push({
        version: input.expectedVersion,
        actionKind: input.action.kind,
      })
      if (input.expectedVersion === 1) {
        askVersion = 2
        throw new Error('409 approval lock conflict')
      }
      return { resolved: true }
    },
    message: async (input: {
      action: string
      approvalId?: string
      decision?: P2PApprovalDecision
    }) => {
      if (
        input.action === 'resolveApproval' &&
        input.approvalId &&
        input.decision
      ) {
        p2pDecisions.push({
          approvalId: input.approvalId,
          decision: input.decision,
        })
        for (const list of p2pBySlug.values()) {
          const req = list.find((r) => r.id === input.approvalId)
          if (!req) continue
          req.status =
            input.decision === 'always_allow'
              ? 'always_allowed'
              : input.decision === 'allow_once'
                ? 'allowed_once'
                : 'denied'
          emitProjectEvent({
            type: 'p2p_approval_resolved',
            request: structuredClone(req),
          })
          return { request: structuredClone(req) }
        }
      }
      return { status: 'pending_approval' }
    },
    listMessages: async (input: { projectSlug: string; target?: string }) => {
      const target = input.target ?? 'channel'
      const list = messagesByKey.get(`${input.projectSlug}:${target}`) ?? []
      return {
        projectSlug: input.projectSlug,
        target,
        messages: structuredClone(list),
        hasMore: false,
      }
    },
    sendMessage: async (input: {
      projectSlug: string
      target?: string
      content: string
      quoteMessageId?: string
      attachedOutputs?: ProjectAttachedOutput[]
    }) => {
      const target = input.target ?? 'channel'
      sentMessages.push({
        projectSlug: input.projectSlug,
        target,
        content: input.content,
      })
      const key = `${input.projectSlug}:${target}`
      const list = messagesByKey.get(key) ?? []
      const msg: ProjectMessage = {
        id: `msg_e2e_${++msgSeq}`,
        projectSlug: input.projectSlug,
        target,
        author: { kind: 'human' },
        content: input.content,
        timestamp: nowMs + msgSeq * 1_000,
        ...(input.quoteMessageId
          ? { quotedMessageId: input.quoteMessageId }
          : {}),
        ...(input.attachedOutputs
          ? { attachedOutputs: structuredClone(input.attachedOutputs) }
          : {}),
      }
      list.push(msg)
      messagesByKey.set(key, list)
      emitProjectEvent({
        type: 'project_message_appended',
        projectSlug: input.projectSlug,
        target,
        message: structuredClone(msg),
      })
      if (target === 'channel') {
        const proj = projects.find((p) => p.slug === input.projectSlug)
        if (proj && !proj.mainTerminalAddress) {
          await projectsBridge.launchMain({
            projectSlug: input.projectSlug,
            initialPrompt: input.content,
          })
        }
      }
      return {
        projectSlug: input.projectSlug,
        target,
        message: structuredClone(msg),
      }
    },
    listSubscriptions: async (input: {
      projectSlug: string
      threadId?: string
    }) => {
      const all = subscriptionsBySlug.get(input.projectSlug) ?? []
      const filtered = input.threadId
        ? all.filter((s) => s.threadId === input.threadId)
        : all
      return {
        projectSlug: input.projectSlug,
        subscriptions: structuredClone(filtered),
      }
    },
    setPresenceView: async (input: {
      projectSlug: string
      view: ProjectPresenceView
      threadId?: string | null
      hasMainDraft?: boolean
    }) => {
      presenceViews.push(structuredClone(input))
      return { projectSlug: input.projectSlug, ok: true }
    },
    library: async (input: {
      action: string
      path?: string
      targetPath?: string
    }) => {
      const targetPath = input.targetPath ?? input.path
      if (input.action === 'readFile' && targetPath) {
        const file = libraryFiles.get(targetPath)
        const content = file?.content ?? `# ${targetPath}`
        return {
          path: targetPath,
          name: targetPath.split('/').pop() ?? targetPath,
          source: 'managed',
          mimeType: file?.mimeType ?? 'text/markdown',
          isBinary: false,
          encoding: 'utf8',
          content,
          offset: 0,
          bytesRead: content.length,
          totalBytes: content.length,
          nextOffset: content.length,
          hasMore: false,
          truncated: false,
          updatedAt: nowMs,
        }
      }
      return {
        rootPath: '/fixture/library',
        totalFiles: libraryFiles.size,
        totalFolders: 0,
        linkedFolderCount: 0,
        brokenLinkedFolders: 0,
        nodes: [],
      }
    },
    onEvent: (cb: (ev: ProjectsBridgeEvent) => void) => {
      projectListeners.add(cb)
      return () => projectListeners.delete(cb)
    },
  } as unknown as ProjectsBridge

  const interactionListeners = new Set<
    (s: HerdrInteractionState<Message>) => void
  >()
  let interactionSeq = 1
  const buildInteraction = (addr: string): HerdrInteractionState<Message> => {
    const term = herdrSnap.terminals.find((t) => t.address === addr)
    const rawBlocked =
      term?.state === 'live' && term.status?.state === 'blocked'
    const snap = herdrApprovals.get(addr) ?? null
    return {
      terminal: addr,
      arbitratedState: rawBlocked ? (snap ? 'blocked' : 'done') : null,
      approvalChecked: rawBlocked,
      approvalSnapshot: rawBlocked && snap ? structuredClone(snap) : null,
      approvalLoading: false,
      approvalError: null,
      unreportedSnapshot: null,
      updatedAtMs: Date.now() + interactionSeq++,
    }
  }
  const emitInteraction = (addr: string) => {
    const state = buildInteraction(addr)
    for (const cb of interactionListeners) cb(structuredClone(state))
  }

  const herdrBridge = {
    getSnapshot: async () => structuredClone(herdrSnap),
    onSnapshot: (cb: (s: HerdrSnapshot) => void) => {
      herdrListeners.add(cb)
      return () => herdrListeners.delete(cb)
    },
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
    onInteractionState: (cb: (s: HerdrInteractionState<Message>) => void) => {
      interactionListeners.add(cb)
      return () => interactionListeners.delete(cb)
    },
    watchInteraction: async (addr: string) => buildInteraction(addr),
    unwatchInteraction: noopAsync,
    refreshInteraction: async (addr: string) => {
      const state = buildInteraction(addr)
      for (const cb of interactionListeners) cb(structuredClone(state))
      return state
    },
    watchSubagent: async (input: { terminal: string; subagentId: string }) => ({
      terminal: input.terminal,
      subagentId: input.subagentId,
      loading: false,
      updatedAtMs: Date.now(),
    }),
    unwatchSubagent: noopAsync,
    getApproval: async (addr: string) =>
      structuredClone(herdrApprovals.get(addr) ?? null),
    resolveApproval: async (input: {
      terminal: string
      action: HerdrApprovalAction
    }) => {
      herdrApprovalResolves.push({
        terminal: input.terminal,
        action: structuredClone(input.action),
      })
      herdrApprovals.delete(input.terminal)
      const term = herdrSnap.terminals.find((t) => t.address === input.terminal)
      if (term) {
        term.status = { state: 'working', app: term.engine ?? 'claude' }
        term.status_ms = Date.now()
        emitHerdr()
      }
      emitInteraction(input.terminal)
      return { ok: true }
    },
    setActiveTerminal: noopAsync,
    setDraftTerminals: async (terminals: string[]) => {
      draftTerminals.push([...terminals])
    },
    markSeen: noopAsync,
    setLabel: noopAsync,
    getModelControl: async () => null,
    listCommands: async () => [],
    setPinned: async () => ({ pinned: true }),
    inspectWorktree: async (): Promise<HerdrWorktreeInspection> =>
      structuredClone(dirtyInspection),
    getWorktreePrStatus: async (): Promise<HerdrWorktreePrStatus> =>
      structuredClone(prStatus),
    getSettings: async () => ({
      enabled: true,
      socketPath: '',
      defaultEngine: 'claude',
    }),
    attach: async () => ({
      id: 'att-1',
      write: noopAsync,
      resize: noopAsync,
      close: noopAsync,
    }),
    send: async () => ({ ok: true }),
    interrupt: async (address: string) => {
      interruptedAddresses.push(address)
      return { ok: true }
    },
    readScreen: async () => ({ text: '$ ready\n', lines: ['$ ready'] }),
    openInHerdr: noopAsync,
  }

  const emptyList = async () => []
  const workspaceInspector = {
    gitStatus: async () => structuredClone(gitStatus),
    gitDiff: async (_t: unknown, opts: { path: string }) => ({
      path: opts.path,
      text: '@@ -1,2 +1,4 @@\n+export const ok = true\n',
      binary: false,
      truncated: false,
    }),
    gitLog: async () => ({ ...gitStatus, files: undefined, commits: [] }),
    listDir: async () => ({
      rootName: 'vela-core',
      dir: '',
      entries: [],
      truncated: false,
    }),
    searchFiles: async () => ({
      rootName: 'vela-core',
      entries: [],
      truncated: false,
    }),
    readFile: async () => ({
      path: 'README.md',
      content: '# Vela',
      size: 6,
      binary: false,
      truncated: false,
      lineCount: 1,
    }),
  }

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
    chooseFolder: async () => '/fixture/vela-core',
    openMessageLink: async (url: string) => {
      openedLinks.push(url)
    },
    revealPath: async (p: string) => {
      revealedPaths.push(p)
    },
    showContextMenu: async (items: ContextMenuItem[]) => {
      lastContextMenuItems = structuredClone(items)
      const next = nextContextMenuAction
      nextContextMenuAction = null
      return next
    },
    onEvent: (listener) => {
      appEventListeners.add(listener as (event: unknown) => void)
      return () =>
        appEventListeners.delete(listener as (event: unknown) => void)
    },
    herdr: herdrBridge as unknown as DesktopBridge['herdr'],
    workspaceInspector:
      workspaceInspector as unknown as DesktopBridge['workspaceInspector'],
    projects: projectsBridge,
  }

  ;(window as unknown as { vela: DesktopBridge }).vela = {
    ...(window as unknown as { vela?: DesktopBridge }).vela,
    ...bridge,
  } as DesktopBridge
  window.__projectsE2E = {
    emitProjectEvent,
    setLocale: (locale) => {
      for (const fn of appEventListeners) {
        fn({ type: 'locale_changed', locale, resolvedLocale: locale })
      }
    },
    pushProposal: (slug, proposal, opts) => {
      pushTo(proposalsBySlug, slug, proposal)
      if (!opts?.unanchored) {
        const key = `${slug}:channel`
        const list = messagesByKey.get(key) ?? []
        const msgId = `msg-prop-${++msgSeq}`
        const anchorMsg: ProjectMessage = {
          id: msgId,
          projectSlug: slug,
          target: 'channel',
          author: { kind: 'coordinator' },
          content: '',
          proposalId: proposal.id,
          timestamp: proposal.createdAt || nowMs + msgSeq,
          displaySegments: [
            {
              kind: 'project_inline',
              id: `proj-msg:${msgId}:proj:0`,
              inline: {
                kind: 'propose_threads_card',
                proposalId: proposal.id,
                projectSlug: proposal.projectSlug,
                ...(proposal.summary ? { title: proposal.summary } : {}),
                status:
                  proposal.status === 'dismissed'
                    ? 'dismissed'
                    : proposal.status === 'resolved'
                      ? 'started'
                      : 'pending',
                items: proposal.items.map((item) => ({
                  itemId: item.id,
                  title: item.title,
                  ...(item.description
                    ? { description: item.description }
                    : {}),
                  prompt: item.prompt ?? '',
                  ...(typeof item.engine === 'string'
                    ? { engine: item.engine }
                    : item.engine?.engine
                      ? { engine: item.engine.engine }
                      : {}),
                  ...(item.branchName ? { branch: item.branchName } : {}),
                  status:
                    item.status === 'started'
                      ? 'started'
                      : item.status === 'pending'
                        ? 'pending'
                        : 'dismissed',
                  ...(item.threadId ? { threadId: item.threadId } : {}),
                })),
              },
            },
          ],
        }
        list.push(anchorMsg)
        messagesByKey.set(key, list)
        emitProjectEvent({
          type: 'project_message_appended',
          projectSlug: slug,
          target: 'channel',
          message: structuredClone(anchorMsg),
        })
      }
      emitProjectEvent({
        type: 'proposal_created',
        proposal: structuredClone(proposal),
      })
    },
    pushP2PApproval: (slug, req) => {
      pushTo(p2pBySlug, slug, req)
      emitProjectEvent({
        type: 'p2p_approval_requested',
        request: structuredClone(req),
      })
    },
    pushThread: (slug, thread, offlineMessages) => {
      pushTo(threadsBySlug, slug, thread)
      if (offlineMessages) {
        offlineMessagesByAddr.set(thread.terminalAddress, offlineMessages)
      }
      emitProjectEvent({
        type: 'thread_launched',
        projectSlug: slug,
        thread: structuredClone(thread),
      })
    },
    pushMessage: (slug, target, message) => {
      const key = `${slug}:${target}`
      const list = messagesByKey.get(key) ?? []
      list.push(structuredClone(message))
      messagesByKey.set(key, list)
      emitProjectEvent({
        type: 'project_message_appended',
        projectSlug: slug,
        target,
        message: structuredClone(message),
      })
    },
    pushSubscriptions: (slug, subscriptions) => {
      subscriptionsBySlug.set(slug, structuredClone(subscriptions))
      emitProjectEvent({
        type: 'project_subscriptions_changed',
        projectSlug: slug,
        subscriptions: structuredClone(subscriptions),
      })
    },
    seedLibraryFile: (path, content, mimeType = 'text/markdown') => {
      libraryFiles.set(path, { content, mimeType })
    },
    setTerminalApproval: (address, snapshot) => {
      if (snapshot) herdrApprovals.set(address, structuredClone(snapshot))
      else herdrApprovals.delete(address)
      const term = herdrSnap.terminals.find((t) => t.address === address)
      if (term) {
        term.status = snapshot
          ? {
              state: 'blocked',
              kind: snapshot.statusKind ?? 'permission',
              app: term.engine ?? 'claude',
            }
          : { state: 'idle', app: term.engine ?? 'claude' }
        term.status_ms = Date.now()
        emitHerdr()
      }
      emitInteraction(address)
    },
    setNextContextMenuAction: (action) => {
      nextContextMenuAction = action
    },
    steered,
    sentMessages,
    presenceViews,
    draftTerminals,
    herdrApprovalResolves,
    interruptedAddresses,
    openedLinks,
    revealedPaths,
    adopted,
    p2pDecisions,
    approvalResolves,
    wakeCalls,
    deletedSlugs,
    get lastContextMenuItems() {
      return lastContextMenuItems
    },
  }
}
