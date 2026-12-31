/**
 * Clean cross-engine `Handoff Main` service for Vela Projects v3: spawns a fresh
 * Main Coordinator, delivers concise MCP pointers, relabels the previous Main as
 * read-only `main_archive`, and records it in `project.json`.
 */

import { randomUUID } from 'node:crypto'
import {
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
  cleanupRolledBackProjectTerminal,
  detectProjectEngineFromTerminal,
  type ProjectSessionBindingLookup,
  type ProjectSessionIdentityResolver,
  requireProject,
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
  onMainRolledBack?: (ctx: { projectSlug: string; threadId: string }) => void
  resolveActiveBinding?: ProjectSessionBindingLookup | null
  resolveSessionIdentity?: ProjectSessionIdentityResolver | null
  persistedSessionLabels?: Set<string>
  sendRetryDelaysMs?: readonly number[]
  idGenerator?: () => string
  now?: () => number
}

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
  const memoryScope = input.project.useAccountMemory
    ? 'shared project (`/channel_private/`) and account (`/account/`) memory'
    : 'project memory (`/channel_private/`, account memory disabled)'
  sections.push(
    [
      '## Next Steps',
      '- Call `memory_list` with `path_prefix: "/channel_private/"` and `include_preview: true` to review project memory, and `read_channel_messages` / `list_threads` to restore active conversation context.',
      `- Use \`memory_read\` / \`memory_write\` / \`memory_str_replace\` for ${memoryScope}, and \`post_message\` / \`no_reply_needed\` to conclude every wake turn explicitly.`,
    ].join('\n'),
  )
  const active = input.threads.filter((t) => t.status !== 'done')
  if (active.length > 0) {
    const lines = active.map(
      (t) =>
        `- [[thread:${t.id}]] \`${t.status}\` · ${t.title} · engine=${t.engine} · terminal=\`${t.terminalAddress}\`${t.branch ? ` · branch=\`${t.branch}\`` : ''}`,
    )
    sections.push(
      `## Active Thread References\n\nUse \`read_thread_messages\` to inspect any thread on demand (references only; transcripts are not copied into Main).\n\n${lines.join('\n')}`,
    )
  }
  return `${sections.join('\n\n')}\n`
}

export class ProjectHandoffService {
  private resolveSessionIdentity: ProjectSessionIdentityResolver | null
  private readonly idGenerator: () => string
  private readonly now: () => number

  constructor(private readonly deps: ProjectHandoffServiceDeps) {
    this.resolveSessionIdentity = deps.resolveSessionIdentity ?? null
    this.idGenerator =
      deps.idGenerator ?? (() => randomUUID().replaceAll('-', '').slice(0, 12))
    this.now = deps.now ?? Date.now
  }

  setSessionIdentityResolver(resolver: ProjectSessionIdentityResolver | null) {
    this.resolveSessionIdentity = resolver
  }

  async handoffMain(
    slug: string,
    options: HandoffMainOptions = {},
  ): Promise<HandoffMainResult> {
    const project = await requireProject(this.deps.store, slug, {
      action: 'handing off Main',
    })
    const threads = await this.deps.store.listThreads(project.slug)
    const timestamp = this.now()
    let previousMain: ProjectMainSessionRecord | null = null
    const prevAddr = project.mainTerminalAddress
    if (prevAddr) {
      const prevTerm =
        this.deps.herdrClient
          .getSnapshot()
          .terminals.find((t) => t.address === prevAddr) ??
        (await this.deps.herdrClient.get(prevAddr).catch(() => null))
      if (prevTerm) {
        await resolveAndWriteThroughIdentity(prevTerm, {
          resolveActiveBinding: this.deps.resolveActiveBinding ?? undefined,
          resolveSessionIdentity: this.resolveSessionIdentity ?? undefined,
          labelTerminal: (addr, labels) =>
            this.deps.herdrClient.label(addr, labels),
          persistedSessionLabels: this.deps.persistedSessionLabels,
        })
      }
      const prevEngine =
        (prevTerm ? detectProjectEngineFromTerminal(prevTerm) : null) ??
        project.engineDefaults.coordinator.engine
      const sameDefault =
        prevEngine === project.engineDefaults.coordinator.engine
      previousMain = {
        id:
          prevTerm?.labels[PROJECT_THREAD_LABEL_KEY]?.trim() ||
          `main_prev_${this.idGenerator()}`,
        terminalAddress: prevAddr,
        engine: prevEngine,
        ...(sameDefault && project.engineDefaults.coordinator.model
          ? { model: project.engineDefaults.coordinator.model }
          : {}),
        ...(sameDefault && project.engineDefaults.coordinator.effort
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
    if (deliveryMode === 'send' && !this.deps.herdrClient.send) {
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
    const launched = await this.deps.launcher.launchMain(project.slug, {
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
            (i) => i.terminalAddress !== previousMain.terminalAddress,
          ),
          previousMain,
        ]
      : existingHistory

    let updatedProject: ProjectRecord
    let prevMainArchived = false
    try {
      if (deliveryMode === 'send') {
        const deliveryInput = {
          client: this.deps.herdrClient,
          address: launched.terminal.address,
          text: bootstrapMessage,
          retryDelaysMs: this.deps.sendRetryDelaysMs,
          hardenedOptions: { terminal: launched.terminal },
        }
        const sent = this.deps.terminalLifecycle
          ? await this.deps.terminalLifecycle.deliverText(deliveryInput)
          : await deliverManagedTerminalText(deliveryInput)
        if (!sent.ok) throw sent.error
      }
      if (prevAddr && prevAddr !== launched.terminal.address) {
        try {
          await this.deps.herdrClient.label(prevAddr, {
            [PROJECT_ROLE_LABEL_KEY]: PROJECT_MAIN_ARCHIVE_ROLE,
            [PROJECT_READONLY_LABEL_KEY]: '1',
          })
          prevMainArchived = true
        } catch (err) {
          if (!isTerminalNotFoundError(err)) throw err
        }
      }
      updatedProject = await this.deps.store.updateProject(project.slug, {
        mainTerminalAddress: launched.terminal.address,
        engineDefaults: { ...project.engineDefaults, coordinator: nextTarget },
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
        await this.deps.herdrClient
          .label(prevAddr, {
            [PROJECT_ROLE_LABEL_KEY]: 'main',
            [PROJECT_READONLY_LABEL_KEY]: '',
          })
          .catch(() => {})
      }
      this.deps.onMainRolledBack?.({
        projectSlug: project.slug,
        threadId: launched.threadId,
      })
      await cleanupRolledBackProjectTerminal(
        this.deps.herdrClient,
        launched.terminal.address,
      )
      await this.deps.store
        .updateProject(project.slug, { mainTerminalAddress: prevAddr })
        .catch(() => {})
      throw error
    }

    return {
      project: updatedProject,
      launched: { ...launched, project: updatedProject },
      previousMain,
      bootstrapMessage,
    }
  }
}
