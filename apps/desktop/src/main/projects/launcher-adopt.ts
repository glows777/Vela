/**
 * Standalone Herdr terminal adoption (`Move to Project…`) with H2 canonical
 * session-identity resolution and unconditional `vela.session` write-through.
 */

import {
  HERDR_TITLE_LABEL,
  type HerdrSnapshot,
  type HerdrTerminal,
} from '../../shared/herdr.ts'
import { displayTitleOf } from '../../shared/herdr-projectors/terminal-classify.ts'
import type { HerdrWorktreeInspection } from '../../shared/herdr-worktree.ts'
import {
  PROJECT_GIT_BRANCH_LABEL_KEY,
  PROJECT_ID_LABEL_KEY,
  PROJECT_LABEL_KEY,
  PROJECT_ROLE_LABEL_KEY,
  PROJECT_THREAD_LABEL_KEY,
  type ProjectEngineId,
  type ProjectRecord,
  type ProjectThreadRef,
} from '../../shared/projects.ts'
import { sanitizeHerdrTitle } from '../herdr/open-herdr.ts'
import type { GitWorktreeService } from '../herdr/worktree-service.ts'
import { matchProjectRepoId } from './launcher-argv.ts'
import type { ProjectStore } from './store.ts'
import { assertNonEmptyString } from './store-schemas.ts'
import {
  deriveProjectThreadStatus,
  detectProjectEngineFromTerminal,
  type ProjectSessionBindingLookup,
  type ProjectSessionIdentityResolver,
  type ProjectTerminalSessionIdentity,
  resolveProjectTerminalIdentity,
} from './thread-status.ts'

const VELA_SESSION_LABEL_KEY = 'vela.session'

export type AdoptTerminalOptions = {
  title?: string
  threadId?: string
  engine?: ProjectEngineId
  repoId?: string
  pinned?: boolean
}

export type AdoptTerminalResult = {
  project: ProjectRecord
  thread: ProjectThreadRef
  terminal: HerdrTerminal
  worktreeInspection: HerdrWorktreeInspection | null
  resolvedIdentity: ProjectTerminalSessionIdentity | null
}

export async function adoptProjectTerminal(ctx: {
  project: ProjectRecord
  address: string
  options: AdoptTerminalOptions
  store: ProjectStore
  worktreeService: Pick<GitWorktreeService, 'inspectWorktree'>
  herdrClient: {
    get(terminal: string): Promise<HerdrTerminal>
    label(
      terminal: string,
      labels: Record<string, string>,
    ): Promise<HerdrTerminal>
    getSnapshot(): HerdrSnapshot
  }
  resolveActiveBinding?: ProjectSessionBindingLookup | null
  resolveSessionIdentity?: ProjectSessionIdentityResolver | null
  persistedSessionLabels?: Set<string>
  insertUniqueThread: (slug: string, thread: ProjectThreadRef) => Promise<void>
  idGenerator: () => string
  now: () => number
}): Promise<AdoptTerminalResult> {
  const {
    project,
    address,
    options,
    store,
    worktreeService,
    herdrClient,
    resolveActiveBinding,
    resolveSessionIdentity,
    persistedSessionLabels,
    insertUniqueThread,
    idGenerator,
    now,
  } = ctx

  const terminal = await herdrClient.get(address)

  const existingProjectLabel = terminal.labels[PROJECT_LABEL_KEY]?.trim()
  if (existingProjectLabel && existingProjectLabel !== project.slug) {
    throw new Error(
      `Terminal "${terminal.address}" already belongs to project "${existingProjectLabel}".`,
    )
  }
  if (
    existingProjectLabel === project.slug &&
    terminal.labels[PROJECT_ROLE_LABEL_KEY]?.trim() === 'main'
  ) {
    throw new Error(
      `Terminal "${terminal.address}" is already the Main Coordinator for project "${project.slug}".`,
    )
  }

  const allProjects = await store.listProjects({ includeArchived: true })
  for (const candidate of allProjects) {
    if (candidate.mainTerminalAddress === terminal.address) {
      throw new Error(
        `Terminal "${terminal.address}" is already the Main Coordinator for project "${candidate.slug}".`,
      )
    }
    const threads = await store.listThreads(candidate.slug)
    const duplicate = threads.find(
      (t) => t.terminalAddress === terminal.address,
    )
    if (duplicate) {
      throw new Error(
        candidate.slug === project.slug
          ? `Terminal "${terminal.address}" is already adopted as thread "${duplicate.id}" in project "${project.slug}".`
          : `Terminal "${terminal.address}" already belongs to project "${candidate.slug}" (thread "${duplicate.id}").`,
      )
    }
  }

  const { resolved: h2Resolved, identity: resolvedIdentity } =
    await resolveProjectTerminalIdentity(terminal, {
      resolveActiveBinding: resolveActiveBinding ?? undefined,
      resolveSessionIdentity: resolveSessionIdentity ?? undefined,
    })

  const detectedEngine =
    options.engine ??
    resolvedIdentity?.engine ??
    detectProjectEngineFromTerminal(terminal)
  if (!detectedEngine) {
    throw new Error(
      `Cannot adopt terminal "${terminal.address}": unable to detect a supported agent engine (claude, codex, agy, pi, vela). Pass options.engine explicitly if adopting a custom wrapper.`,
    )
  }

  const effectiveCwd = (terminal.foreground?.cwd || terminal.cwd).trim()
  const worktreeInspection = effectiveCwd
    ? await worktreeService
        .inspectWorktree({
          machine: terminal.machine,
          worktreePath: effectiveCwd,
        })
        .catch(() => null)
    : null

  const threadId = options.threadId
    ? assertNonEmptyString(options.threadId, 'threadId')
    : terminal.labels[PROJECT_THREAD_LABEL_KEY]?.trim() ||
      `thr_${idGenerator()}`
  const projectThreads = await store.listThreads(project.slug)
  if (projectThreads.some((item) => item.id === threadId)) {
    throw new Error(
      `Thread "${threadId}" already exists in project "${project.slug}".`,
    )
  }
  const snapshot = herdrClient.getSnapshot()
  const rawTitle =
    options.title?.trim() ||
    displayTitleOf(terminal, snapshot) ||
    terminal.address
  const title = sanitizeHerdrTitle(rawTitle) || terminal.address
  const branch =
    worktreeInspection?.branchName?.trim() ||
    terminal.labels[PROJECT_GIT_BRANCH_LABEL_KEY]?.trim() ||
    undefined
  const worktreePath =
    worktreeInspection?.isWorktree && worktreeInspection.worktreePath
      ? worktreeInspection.worktreePath
      : undefined
  const baseRef = worktreeInspection?.defaultBranch?.trim() || undefined
  if (
    options.repoId !== undefined &&
    !project.repos.some((r) => r.id === options.repoId)
  ) {
    throw new Error(
      `Repository "${options.repoId}" is not configured in project "${project.slug}".`,
    )
  }
  const repoId =
    options.repoId ??
    matchProjectRepoId(
      project,
      worktreeInspection?.repoRoot ?? null,
      terminal.machine,
    )

  const shouldWriteSessionLabel =
    Boolean(h2Resolved && resolvedIdentity?.sessionLabel) &&
    h2Resolved!.tier !== 'P0' &&
    !h2Resolved!.pending &&
    (h2Resolved!.shouldPersistLabel ||
      (h2Resolved!.tier === 'P3' &&
        !terminal.labels[VELA_SESSION_LABEL_KEY]?.trim()))
  const sessionLabel = resolvedIdentity?.sessionLabel
  const nextLabels: Record<string, string> = {
    [PROJECT_LABEL_KEY]: project.slug,
    [PROJECT_ROLE_LABEL_KEY]: 'thread',
    [PROJECT_THREAD_LABEL_KEY]: threadId,
    [PROJECT_ID_LABEL_KEY]: project.id,
    ...(branch ? { [PROJECT_GIT_BRANCH_LABEL_KEY]: branch } : {}),
    ...(options.title?.trim() ? { [HERDR_TITLE_LABEL]: title } : {}),
    ...(shouldWriteSessionLabel &&
    sessionLabel &&
    terminal.labels[VELA_SESSION_LABEL_KEY]?.trim() !== sessionLabel
      ? { [VELA_SESSION_LABEL_KEY]: sessionLabel }
      : {}),
  }

  const rollbackLabels: Record<string, string> = {}
  for (const key of Object.keys(nextLabels)) {
    rollbackLabels[key] = terminal.labels[key] ?? ''
  }

  const labeledTerminal = await herdrClient.label(terminal.address, nextLabels)
  if (shouldWriteSessionLabel && resolvedIdentity && persistedSessionLabels) {
    persistedSessionLabels.add(
      `${labeledTerminal.address}:${resolvedIdentity.engine}:${resolvedIdentity.sessionId}`,
    )
  }

  const timestamp = now()
  const derived = deriveProjectThreadStatus(labeledTerminal)
  const thread: ProjectThreadRef = {
    id: threadId,
    title,
    terminalAddress: labeledTerminal.address,
    machine: labeledTerminal.machine,
    engine: detectedEngine,
    ...(sessionLabel ? { sessionLabel } : {}),
    ...(repoId ? { repoId } : {}),
    ...(worktreePath ? { worktreePath } : {}),
    ...(!worktreePath && effectiveCwd ? { cwd: effectiveCwd } : {}),
    ...(branch ? { branch } : {}),
    ...(baseRef ? { baseRef } : {}),
    origin: 'adopted',
    notifyMainOnComplete: false,
    status: derived.status,
    pinned: options.pinned ?? false,
    createdAt:
      labeledTerminal.created_ms > 0
        ? Math.trunc(labeledTerminal.created_ms)
        : timestamp,
    updatedAt: timestamp,
  }

  try {
    await insertUniqueThread(project.slug, thread)
  } catch (error) {
    await herdrClient.label(terminal.address, rollbackLabels).catch(() => {})
    throw error
  }

  return {
    project,
    thread,
    terminal: labeledTerminal,
    worktreeInspection,
    resolvedIdentity,
  }
}
