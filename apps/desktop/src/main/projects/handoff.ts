/**
 * Clean cross-engine `Handoff Main` service for Vela Projects v3.
 *
 * `handoffMain(slug, { engine?, model?, effort?, reason? })` spawns a clean fresh
 * Main Coordinator (supporting switching between any of the 5 engines), delivers
 * a concise handoff summary + MCP pointers (`memory_list`, `read_channel_messages`,
 * `list_threads`, `read_thread_messages`) so instructions & memory stay on disk
 * instead of bloating the initial chat turn, relabels the previous Main as
 * read-only `main_archive`, and records it in `project.json` (`previousMainSessions`).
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
  type ProjectThreadRef,
} from '../../shared/projects.ts'
import {
  deliverManagedTerminalText,
  isTerminalNotFoundError,
  type ManagedTerminalLifecycle,
} from '../herdr/terminal-lifecycle/index.ts'
import type {
  LaunchMainResult,
  ProjectHerdrClient,
  ProjectLauncher,
} from './launcher.ts'
import { mergeProjectEngineTarget } from './launcher-argv.ts'
import type { ProjectStore } from './store.ts'
import {
  detectProjectEngineFromTerminal,
  type ProjectSessionBindingLookup,
  type ProjectSessionIdentityResolver,
  resolveAndWriteThroughIdentity,
} from './thread-status.ts'

export type HandoffMainOptions = {
  engine?: ProjectEngineId
  model?: string
  effort?: string
  reason?: string
  title?: string
  bypassPermissions?: boolean
  injectHostContext?: boolean
  extraLabels?: Record<string, string>
  /**
   * How to deliver the concise handoff pointer message to the new Main:
   * - `'initial_prompt'` (default): passed as the initial user prompt argument.
   * - `'send'`: launched idle and delivered immediately via `ManagedTerminalLifecycle.deliverText`.
   */
  deliveryMode?: 'initial_prompt' | 'send'
}

export type HandoffMainResult = {
  project: ProjectRecord
  launched: LaunchMainResult
  previousMain: ProjectMainSessionRecord | null
  bootstrapMessage: string
}

export type ProjectHandoffServiceDeps = {
  store: ProjectStore
  launcher: ProjectLauncher
  herdrClient: ProjectHerdrClient
  terminalLifecycle?: ManagedTerminalLifecycle | null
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

/**
 * Builds the concise user-turn handoff summary + MCP pointers for a fresh Main
 * Coordinator during `Handoff Main`. Project instructions, memory, and channel
 * history stay on disk and are loaded on demand via MCP tools.
 */
function buildMainHandoffBootstrapMessage(input: {
  project: ProjectRecord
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

  const memoryScopeNote = input.project.useAccountMemory
    ? 'shared project (`/channel_private/`) and account (`/account/`) memory'
    : 'project memory (`/channel_private/`, account memory disabled)'
  sections.push(
    [
      '## Next Steps',
      '- Call `memory_list` with `path_prefix: "/channel_private/"` and `include_preview: true` to review project memory, and `read_channel_messages` / `list_threads` to restore active conversation context.',
      `- Use \`memory_read\` / \`memory_write\` / \`memory_str_replace\` for ${memoryScopeNote}, and \`post_message\` / \`no_reply_needed\` to conclude every wake turn explicitly.`,
    ].join('\n'),
  )

  const activeThreads = input.threads.filter((t) => t.status !== 'done')
  if (activeThreads.length > 0) {
    const summaryLines = activeThreads.map(
      (t) =>
        `- [[thread:${t.id}]] \`${t.status}\` · ${t.title} · engine=${t.engine} · terminal=\`${t.terminalAddress}\`${t.branch ? ` · branch=\`${t.branch}\`` : ''}`,
    )
    sections.push(
      `## Active Thread References\n\nUse \`read_thread_messages\` to inspect any thread on demand (references only; transcripts are not copied into Main).\n\n${summaryLines.join('\n')}`,
    )
  }

  return `${sections.join('\n\n')}\n`
}

/**
 * Manages clean cross-engine `Handoff Main` transitions.
 */
export class ProjectHandoffService {
  private readonly store: ProjectStore
  private readonly launcher: ProjectLauncher
  private readonly herdrClient: ProjectHerdrClient
  private readonly terminalLifecycle: ManagedTerminalLifecycle | null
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
    this.launcher = deps.launcher
    this.herdrClient = deps.herdrClient
    this.terminalLifecycle = deps.terminalLifecycle ?? null
    this.onMainRolledBack = deps.onMainRolledBack
    this.sendRetryDelaysMs = deps.sendRetryDelaysMs
    this.now = deps.now ?? Date.now
    this.idGenerator =
      deps.idGenerator ?? (() => randomUUID().replaceAll('-', '').slice(0, 12))
    this.persistedSessionLabels = deps.persistedSessionLabels
    this.resolveActiveBinding = deps.resolveActiveBinding ?? null
    this.resolveSessionIdentity = deps.resolveSessionIdentity ?? null
  }

  setSessionIdentityResolver(
    resolver: ProjectSessionIdentityResolver | null,
  ): void {
    this.resolveSessionIdentity = resolver
  }

  /**
   * Spawns a clean fresh Main Coordinator (optionally switching engine/model/effort
   * across any of the 5 engines), delivers a concise handoff pointer message
   * (`memory_list`, `read_channel_messages`, `list_threads`), marks the previous
   * Main read-only (`main_archive`), and records it in `project.json`
   * (`previousMainSessions`).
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

    const threads = await this.store.listThreads(project.slug)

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
        const deliveryInput = {
          client: this.herdrClient,
          address: launched.terminal.address,
          text: bootstrapMessage,
          retryDelaysMs: this.sendRetryDelaysMs,
          hardenedOptions: { terminal: launched.terminal },
        }
        const sent = this.terminalLifecycle
          ? await this.terminalLifecycle.deliverText(deliveryInput)
          : await deliverManagedTerminalText(deliveryInput)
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
