/**
 * Code-maintained `## Active work` compaction anchor & `Handoff Main` service
 * for Vela Projects v2.
 *
 * - `syncActiveWork(slug)` atomically regenerates `~/.vela/projects/<slug>/active-work.md`
 *   whenever threads spawn, transition state, open proposals, or resolve so Main
 *   stays immune to context compaction amnesia.
 * - `handoffMain(slug, { engine?, model?, effort?, reason? })` spawns a clean fresh
 *   Main Coordinator (supporting switching between any of the 5 engines), delivers
 *   `instructions.md` + `MEMORY.md` index + `active-work.md` + active thread summary
 *   in the initial bootstrap message (0 Prompt Cache system-prefix drift!), relabels
 *   the previous Main as read-only `main_archive`, and records it in
 *   `project.json` (`previousMainSessions`).
 */

import { randomUUID } from 'node:crypto'
import {
  PROJECT_ID_LABEL_KEY,
  PROJECT_LABEL_KEY,
  PROJECT_MAIN_ARCHIVE_ROLE,
  PROJECT_READONLY_LABEL_KEY,
  PROJECT_ROLE_LABEL_KEY,
  PROJECT_THREAD_LABEL_KEY,
  type ProjectEngineId,
  type ProjectEngineTarget,
  type ProjectMainSessionRecord,
  type ProjectRecord,
  type ProjectThreadProposal,
  type ProjectThreadRef,
} from '../../shared/projects.ts'
import {
  PRIVATE_FILE_MODE,
  readFileNoFollow,
  readJsonStrict,
  writeFileAtomic,
} from './atomic-fs.ts'
import type {
  LaunchMainResult,
  ProjectHerdrClient,
  ProjectLauncher,
  ProjectRemoteApiCredentials,
} from './launcher.ts'
import { mergeProjectEngineTarget } from './launcher-argv.ts'
import type { ProjectMemoryService } from './memory-service.ts'
import { isTerminalNotFoundError, sendWithSettlingRetry } from './send-retry.ts'
import type { ProjectStore } from './store.ts'
import { validateProposalsList } from './store-proposal-schemas.ts'
import { validateThreadsList } from './store-schemas.ts'
import {
  detectProjectEngineFromTerminal,
  type ProjectSessionBindingLookup,
  type ProjectSessionIdentityResolver,
  resolveAndWriteThroughIdentity,
} from './thread-status.ts'

const MAX_RECENT_DONE_IN_ACTIVE_WORK = 10
const DEFAULT_HANDOFF_MEMORY_INDEX_MAX_CHARS = 4_000
const ACTIVE_WORK_JSON_MAX_BYTES = 4 * 1024 * 1024
const ACTIVE_WORK_MD_MAX_BYTES = 2 * 1024 * 1024

export type HandoffMainOptions = {
  engine?: ProjectEngineId
  model?: string
  effort?: string
  reason?: string
  title?: string
  bypassPermissions?: boolean
  injectHostContext?: boolean
  extraLabels?: Record<string, string>
  remoteApi?: ProjectRemoteApiCredentials | null
  /**
   * How to deliver the bootstrap context message to the new Main:
   * - `'initial_prompt'` (default): passed as the initial user prompt argument
   *   (zero `--system-prompt` modification -> 0 Prompt Cache system-prefix drift).
   * - `'send'`: launched idle and delivered immediately via `herdrClient.send`.
   */
  deliveryMode?: 'initial_prompt' | 'send'
  memoryIndexMaxChars?: number
}

export type HandoffMainResult = {
  project: ProjectRecord
  launched: LaunchMainResult
  previousMain: ProjectMainSessionRecord | null
  bootstrapMessage: string
  activeWorkMarkdown: string
}

export type ProjectHandoffServiceDeps = {
  store: ProjectStore
  memoryService: ProjectMemoryService
  launcher: ProjectLauncher
  herdrClient: ProjectHerdrClient
  onMainRolledBack?: (context: {
    projectSlug: string
    threadId: string
  }) => void
  resolveActiveBinding?: ProjectSessionBindingLookup | null
  resolveSessionIdentity?: ProjectSessionIdentityResolver | null
  persistedSessionLabels?: Set<string>
  sendRetryDelaysMs?: readonly number[]
  idGenerator?: () => string
  now?: () => number
}

function formatThreadLine(thread: ProjectThreadRef): string {
  const details: string[] = [thread.engine]
  if (thread.branch) details.push(`branch \`${thread.branch}\``)
  if (thread.machine) details.push(`on \`${thread.machine}\``)
  if (thread.pinned) details.push('pinned')
  return `- [[thread:${thread.id}]] **${thread.title}** (${details.join(', ')})`
}

/**
 * Deterministically renders the code-maintained `## Active work` Markdown anchor
 * from current project state, threads, and pending proposals.
 */
export function renderActiveWorkMarkdown(input: {
  project: Pick<ProjectRecord, 'name' | 'slug' | 'goal'>
  threads: readonly ProjectThreadRef[]
  proposals: readonly ProjectThreadProposal[]
}): string {
  const waiting = input.threads
    .filter((t) => t.status === 'waiting_human')
    .sort((a, b) => b.updatedAt - a.updatedAt)
  const working = input.threads
    .filter((t) => t.status === 'working')
    .sort((a, b) => b.updatedAt - a.updatedAt)
  const ready = input.threads
    .filter((t) => t.status === 'ready_for_review')
    .sort((a, b) => b.updatedAt - a.updatedAt)
  const done = input.threads
    .filter((t) => t.status === 'done')
    .sort((a, b) => b.updatedAt - a.updatedAt)

  const pendingProposals = input.proposals
    .filter(
      (p) =>
        p.status === 'pending' &&
        p.items.some((item) => item.status === 'pending'),
    )
    .sort((a, b) => b.updatedAt - a.updatedAt)

  const lines: string[] = [
    '## Active work',
    '',
    `Project: **${input.project.name}** (\`${input.project.slug}\`)`,
    `Status counts: ${waiting.length} waiting on you · ${working.length} working · ${ready.length} ready for review · ${done.length} done · ${pendingProposals.length} pending proposal(s)`,
    '',
  ]

  lines.push('### Waiting on you')
  if (waiting.length === 0) {
    lines.push('_None._')
  } else {
    for (const thread of waiting) lines.push(formatThreadLine(thread))
  }
  lines.push('')

  lines.push('### Working')
  if (working.length === 0) {
    lines.push('_None._')
  } else {
    for (const thread of working) lines.push(formatThreadLine(thread))
  }
  lines.push('')

  lines.push('### Ready for review')
  if (ready.length === 0) {
    lines.push('_None._')
  } else {
    for (const thread of ready) lines.push(formatThreadLine(thread))
  }
  lines.push('')

  if (pendingProposals.length > 0) {
    lines.push('### Pending thread proposals')
    for (const proposal of pendingProposals) {
      const pendingItems = proposal.items.filter(
        (item) => item.status === 'pending',
      )
      const header = proposal.summary
        ? `- Proposal \`${proposal.id}\`: ${proposal.summary} (${pendingItems.length} pending)`
        : `- Proposal \`${proposal.id}\` (${pendingItems.length} pending)`
      lines.push(header)
      for (const item of pendingItems) {
        const meta: string[] = []
        if (item.engine) meta.push(item.engine.engine)
        if (item.repoId) meta.push(`repo:${item.repoId}`)
        lines.push(
          `  - \`${item.id}\` ${item.title}${meta.length > 0 ? ` (${meta.join(', ')})` : ''}`,
        )
      }
    }
    lines.push('')
  }

  if (done.length > 0) {
    lines.push('### Recently done')
    for (const thread of done.slice(0, MAX_RECENT_DONE_IN_ACTIVE_WORK)) {
      lines.push(formatThreadLine(thread))
    }
    if (done.length > MAX_RECENT_DONE_IN_ACTIVE_WORK) {
      lines.push(
        `- _(+${done.length - MAX_RECENT_DONE_IN_ACTIVE_WORK} older completed threads)_`,
      )
    }
    lines.push('')
  }

  return `${lines.join('\n').trimEnd()}\n`
}

/**
 * Builds the initial user-turn bootstrap message for a fresh Main Coordinator
 * during `Handoff Main`. Keeps system prompts & tool definitions 100% invariant
 * across turns for Prompt Cache stability.
 */
function buildMainHandoffBootstrapMessage(input: {
  project: ProjectRecord
  instructions: string
  projectMemoryIndex: string
  accountMemoryIndex?: string | null
  activeWorkMarkdown: string
  threads: readonly ProjectThreadRef[]
  previousMain?: ProjectMainSessionRecord | null
  reason?: string
}): string {
  const sections: string[] = [
    `# Project Main Coordinator Handoff — ${input.project.name} (\`${input.project.slug}\`)`,
  ]

  if (input.previousMain) {
    sections.push(
      `Previous Main session \`${input.previousMain.id}\` (${input.previousMain.engine}, terminal \`${input.previousMain.terminalAddress}\`) has been archived as read-only.${input.reason ? ` Handoff reason: ${input.reason}` : ''}`,
    )
  } else if (input.reason) {
    sections.push(`Handoff reason: ${input.reason}`)
  }

  if (input.project.goal.trim()) {
    sections.push(`## Project Goal\n\n${input.project.goal.trim()}`)
  }

  if (input.project.repos.length > 0) {
    const repoLines = input.project.repos.map((repo) => {
      const loc = repo.machine ? `${repo.machine}:${repo.path}` : repo.path
      const label = repo.label ? ` (${repo.label})` : ''
      return `- \`${repo.id}\`: \`${loc}\` (default branch \`${repo.defaultBranch}\`)${label}`
    })
    sections.push(`## Connected Repositories\n\n${repoLines.join('\n')}`)
  }

  if (input.instructions.trim()) {
    sections.push(`## Project Instructions\n\n${input.instructions.trim()}`)
  }

  if (input.projectMemoryIndex.trim()) {
    sections.push(
      `## Project Memory Index (MEMORY.md)\n\n${input.projectMemoryIndex.trim()}`,
    )
  }

  if (input.accountMemoryIndex?.trim()) {
    sections.push(
      `## Account Memory Index\n\n${input.accountMemoryIndex.trim()}`,
    )
  }

  sections.push(input.activeWorkMarkdown.trim())

  const activeThreads = input.threads.filter((t) => t.status !== 'done')
  if (activeThreads.length > 0) {
    const summaryLines = activeThreads.map(
      (t) =>
        `- [[thread:${t.id}]] \`${t.status}\` · ${t.title} · engine=${t.engine} · terminal=\`${t.terminalAddress}\`${t.branch ? ` · branch=\`${t.branch}\`` : ''}`,
    )
    sections.push(
      `## Active Thread Summary\n\nUse \`vela project read <threadId>\` to inspect a thread on demand (references only; transcripts are not copied into Main).\n\n${summaryLines.join('\n')}`,
    )
  }

  return `${sections.join('\n\n')}\n`
}

/**
 * Manages the code-maintained `active-work.md` anchor and clean cross-engine
 * `Handoff Main` transitions.
 */
export class ProjectHandoffService {
  private readonly store: ProjectStore
  private readonly memoryService: ProjectMemoryService
  private readonly launcher: ProjectLauncher
  private readonly herdrClient: ProjectHerdrClient
  private readonly onMainRolledBack?: (context: {
    projectSlug: string
    threadId: string
  }) => void
  private readonly resolveActiveBinding: ProjectSessionBindingLookup | null
  private resolveSessionIdentity: ProjectSessionIdentityResolver | null
  private readonly persistedSessionLabels?: Set<string>
  private readonly sendRetryDelaysMs?: readonly number[]
  private readonly idGenerator: () => string
  private readonly now: () => number

  constructor(deps: ProjectHandoffServiceDeps) {
    this.store = deps.store
    this.memoryService = deps.memoryService
    this.launcher = deps.launcher
    this.herdrClient = deps.herdrClient
    this.onMainRolledBack = deps.onMainRolledBack
    this.resolveActiveBinding = deps.resolveActiveBinding ?? null
    this.resolveSessionIdentity = deps.resolveSessionIdentity ?? null
    this.persistedSessionLabels = deps.persistedSessionLabels
    this.sendRetryDelaysMs = deps.sendRetryDelaysMs
    this.idGenerator =
      deps.idGenerator ?? (() => randomUUID().replaceAll('-', '').slice(0, 12))
    this.now = deps.now ?? Date.now
  }

  setSessionIdentityResolver(
    resolver: ProjectSessionIdentityResolver | null,
  ): void {
    this.resolveSessionIdentity = resolver
  }

  /** Regenerates and atomically writes `active-work.md` serialized under the project lock. */
  async syncActiveWork(slug: string): Promise<string> {
    return await this.store.withProjectLock(slug, async (layout, project) => {
      const jsonOpts = {
        rootBoundary: layout.projectDir,
        maxBytes: ACTIVE_WORK_JSON_MAX_BYTES,
      }
      const [threads, proposals, existing] = await Promise.all([
        readJsonStrict(layout.threadsFile, validateThreadsList, jsonOpts),
        readJsonStrict(layout.proposalsFile, validateProposalsList, jsonOpts),
        readFileNoFollow(layout.activeWorkFile, {
          rootBoundary: layout.projectDir,
          maxBytes: ACTIVE_WORK_MD_MAX_BYTES,
        }),
      ])
      const markdown = renderActiveWorkMarkdown({
        project,
        threads: threads ?? [],
        proposals: proposals ?? [],
      })
      if ((existing ?? '') !== markdown) {
        await writeFileAtomic(layout.activeWorkFile, markdown, {
          rootBoundary: layout.projectDir,
          mode: PRIVATE_FILE_MODE,
        })
      }
      return markdown
    })
  }

  /**
   * Spawns a clean fresh Main Coordinator (optionally switching engine/model/effort
   * across any of the 5 engines), delivers `instructions.md` + `MEMORY.md` index +
   * `active-work.md` + active thread summary via the initial bootstrap message,
   * marks the previous Main read-only (`main_archive`), and records it in
   * `project.json` (`previousMainSessions`).
   */
  async handoffMain(
    slug: string,
    options: HandoffMainOptions = {},
  ): Promise<HandoffMainResult> {
    const project = await this.store.getProject(slug)
    if (!project) {
      throw new Error(`Project "${slug}" does not exist.`)
    }
    if (project.archived) {
      throw new Error(
        `Project "${project.slug}" is archived. Unarchive it before handing off Main.`,
      )
    }

    const activeWorkMarkdown = await this.syncActiveWork(project.slug)
    const [instructions, threads, projectMemoryIndex, accountMemoryIndex] =
      await Promise.all([
        this.store.readInstructions(project.slug),
        this.store.listThreads(project.slug),
        this.memoryService.loadIndex(
          { layer: 'project', slug: project.slug },
          options.memoryIndexMaxChars ?? DEFAULT_HANDOFF_MEMORY_INDEX_MAX_CHARS,
        ),
        project.useAccountMemory
          ? this.memoryService.loadIndex(
              { layer: 'account' },
              options.memoryIndexMaxChars ??
                DEFAULT_HANDOFF_MEMORY_INDEX_MAX_CHARS,
            )
          : Promise.resolve(null),
      ])

    const timestamp = this.now()
    let previousMain: ProjectMainSessionRecord | null = null
    const prevAddr = project.mainTerminalAddress
    if (prevAddr) {
      const snap = this.herdrClient.getSnapshot()
      const prevTerm =
        snap.terminals.find((t) => t.address === prevAddr) ??
        (await this.herdrClient.get(prevAddr).catch(() => null))
      if (prevTerm) {
        await resolveAndWriteThroughIdentity(prevTerm, {
          resolveActiveBinding: this.resolveActiveBinding ?? undefined,
          resolveSessionIdentity: this.resolveSessionIdentity ?? undefined,
          labelTerminal: (addr, labels) => this.herdrClient.label(addr, labels),
          persistedSessionLabels: this.persistedSessionLabels,
        })
      }
      const prevEngine =
        (prevTerm ? detectProjectEngineFromTerminal(prevTerm) : null) ??
        project.engineDefaults.coordinator.engine
      const sameAsDefault =
        prevEngine === project.engineDefaults.coordinator.engine
      previousMain = {
        id:
          prevTerm?.labels[PROJECT_THREAD_LABEL_KEY]?.trim() ||
          `main_prev_${this.idGenerator()}`,
        terminalAddress: prevAddr,
        engine: prevEngine,
        ...(sameAsDefault && project.engineDefaults.coordinator.model
          ? { model: project.engineDefaults.coordinator.model }
          : {}),
        ...(sameAsDefault && project.engineDefaults.coordinator.effort
          ? { effort: project.engineDefaults.coordinator.effort }
          : {}),
        startedAt:
          prevTerm && prevTerm.created_ms > 0
            ? Math.trunc(prevTerm.created_ms)
            : project.createdAt,
        handedOffAt: timestamp,
        ...(options.reason?.trim() ? { reason: options.reason.trim() } : {}),
        readOnly: true,
      }
    }

    const nextTarget: ProjectEngineTarget = mergeProjectEngineTarget(
      project.engineDefaults.coordinator,
      options.engine !== undefined ||
        options.model !== undefined ||
        options.effort !== undefined
        ? {
            ...(options.engine !== undefined ? { engine: options.engine } : {}),
            ...(options.model !== undefined ? { model: options.model } : {}),
            ...(options.effort !== undefined ? { effort: options.effort } : {}),
          }
        : undefined,
    )

    const deliveryMode = options.deliveryMode ?? 'initial_prompt'
    if (deliveryMode === 'send' && !this.herdrClient.send) {
      throw new Error(
        'Handoff deliveryMode "send" requires herdrClient.send to be available.',
      )
    }

    const bootstrapMessage = buildMainHandoffBootstrapMessage({
      project,
      instructions,
      projectMemoryIndex,
      accountMemoryIndex,
      activeWorkMarkdown,
      threads,
      previousMain,
      reason: options.reason?.trim(),
    })

    const launched = await this.launcher.launchMain(project.slug, {
      engineOverride: nextTarget,
      title: options.title,
      ...(deliveryMode === 'initial_prompt'
        ? { initialPrompt: bootstrapMessage }
        : {}),
      bypassPermissions: options.bypassPermissions,
      injectHostContext: options.injectHostContext,
      extraLabels: options.extraLabels,
      remoteApi: options.remoteApi,
    })

    const existingHistory = project.previousMainSessions ?? []
    const nextHistory = previousMain
      ? [
          ...existingHistory.filter(
            (item) => item.terminalAddress !== previousMain.terminalAddress,
          ),
          previousMain,
        ]
      : existingHistory

    let updatedProject: ProjectRecord
    let prevMainArchived = false
    try {
      if (deliveryMode === 'send') {
        const sent = await sendWithSettlingRetry({
          send: (addr, text, opts) => this.herdrClient.send!(addr, text, opts),
          address: launched.terminal.address,
          text: bootstrapMessage,
          retryDelaysMs: this.sendRetryDelaysMs,
        })
        if (!sent.ok) {
          throw sent.error
        }
      }

      if (prevAddr && prevAddr !== launched.terminal.address) {
        try {
          await this.herdrClient.label(prevAddr, {
            [PROJECT_ROLE_LABEL_KEY]: PROJECT_MAIN_ARCHIVE_ROLE,
            [PROJECT_READONLY_LABEL_KEY]: '1',
          })
          prevMainArchived = true
        } catch (archiveErr) {
          if (!isTerminalNotFoundError(archiveErr)) {
            throw archiveErr
          }
        }
      }

      updatedProject = await this.store.updateProject(project.slug, {
        mainTerminalAddress: launched.terminal.address,
        engineDefaults: {
          ...project.engineDefaults,
          coordinator: nextTarget,
        },
        ...(nextHistory.length > 0
          ? { previousMainSessions: nextHistory }
          : {}),
      })
    } catch (error) {
      if (
        prevMainArchived &&
        prevAddr &&
        prevAddr !== launched.terminal.address
      ) {
        await this.herdrClient
          .label(prevAddr, {
            [PROJECT_ROLE_LABEL_KEY]: 'main',
            [PROJECT_READONLY_LABEL_KEY]: '',
          })
          .catch(() => {})
      }
      this.onMainRolledBack?.({
        projectSlug: project.slug,
        threadId: launched.threadId,
      })
      await this.rollbackLaunchedMain(
        project.slug,
        launched.terminal.address,
        prevAddr,
      )
      throw error
    }

    return {
      project: updatedProject,
      launched: { ...launched, project: updatedProject },
      previousMain,
      bootstrapMessage,
      activeWorkMarkdown,
    }
  }

  private async rollbackLaunchedMain(
    slug: string,
    newMainAddress: string,
    previousMainAddress: string | null,
  ): Promise<void> {
    await this.herdrClient
      .label(newMainAddress, {
        [PROJECT_LABEL_KEY]: '',
        [PROJECT_ROLE_LABEL_KEY]: '',
        [PROJECT_THREAD_LABEL_KEY]: '',
        [PROJECT_ID_LABEL_KEY]: '',
      })
      .catch(() => {})
    await this.herdrClient.kill?.(newMainAddress).catch(() => {})
    await this.herdrClient.rm?.(newMainAddress).catch(() => {})
    await this.store
      .updateProject(slug, { mainTerminalAddress: previousMainAddress })
      .catch(() => {})
  }
}
