/**
 * Unified `Ask 409` optimistic lock manager for Vela Projects thread approvals.
 *
 * Verifies the live approval prompt's SHA-256 fingerprint and monotonic version
 * under a per-thread async mutex before dispatching ANY keystrokes via
 * `approval-service.ts`. Mismatches, expired prompts, or concurrent races throw
 * a typed `ProjectConflictError` (`status: 409`, `statusCode: 409`) so stale
 * responses can NEVER approve the next dangerous command by mistake.
 */

import { createHash } from 'node:crypto'
import type { Message } from '../../shared/bridge-messages.ts'
import type {
  HerdrApprovalAction,
  HerdrApprovalSnapshot,
  HerdrResolveApprovalInput,
  HerdrResolveApprovalResult,
  HerdrTranscriptState,
} from '../../shared/herdr.ts'
import { extractPendingToolCalls } from '../herdr/approval-prompt-align.ts'
import {
  getHerdrApproval,
  type HerdrApprovalClient,
  resolveHerdrApproval,
} from '../herdr/approval-service.ts'
import type { ProjectHerdrClient } from './launcher.ts'
import type { ProjectStore } from './store.ts'

const RESOLVING_APPROVAL_ACTIONS = new Set<HerdrApprovalAction['kind']>([
  'select',
  'text',
  'keys',
  'inline-text',
  'submit',
  'cancel',
])

export type ProjectConflictCode =
  | 'approval_conflict'
  | 'approval_expired'
  | 'proposal_conflict'

export type ProjectConflictErrorDetails = {
  code: ProjectConflictCode
  reason: string
  projectSlug: string
  threadId?: string
  expectedVersion?: number
  actualVersion?: number
  expectedFingerprint?: string
  actualFingerprint?: string
  message?: string
}

/**
 * Typed HTTP/RPC `409 Conflict` error thrown when an optimistic lock check fails.
 */
export class ProjectConflictError extends Error {
  readonly status = 409 as const
  readonly statusCode = 409 as const
  readonly code: ProjectConflictCode
  readonly reason: string
  readonly projectSlug: string
  readonly threadId?: string
  readonly expectedVersion?: number
  readonly actualVersion?: number
  readonly expectedFingerprint?: string
  readonly actualFingerprint?: string

  constructor(details: ProjectConflictErrorDetails) {
    super(
      details.message ??
        `Project conflict (409 ${details.code}: ${details.reason}) on project "${details.projectSlug}"${details.threadId ? ` thread "${details.threadId}"` : ''}.`,
    )
    this.name = 'ProjectConflictError'
    this.code = details.code
    this.reason = details.reason
    this.projectSlug = details.projectSlug
    this.threadId = details.threadId
    this.expectedVersion = details.expectedVersion
    this.actualVersion = details.actualVersion
    this.expectedFingerprint = details.expectedFingerprint
    this.actualFingerprint = details.actualFingerprint
  }
}

export type ProjectApprovalAdapter = {
  getApproval(
    address: string,
    options?: { probeUnreported?: boolean },
  ): Promise<HerdrApprovalSnapshot | null>
  resolveApproval(
    input: HerdrResolveApprovalInput,
  ): Promise<HerdrResolveApprovalResult>
}

export type ProjectThreadApproval = {
  projectSlug: string
  threadId: string
  terminalAddress: string
  version: number
  promptFingerprint: string
  snapshot: HerdrApprovalSnapshot
}

export type ResolveThreadApprovalInput = {
  expectedVersion?: number
  promptFingerprint?: string
  expectedForegroundPid?: number | null
  expectedTurn?: number
  expectedPromptKey?: string
  action: HerdrApprovalAction
  allowUnreported?: boolean
}

export type ResolveThreadApprovalResult = {
  ok: true
  via: 'automatic_input' | 'keys' | 'send'
  resolvedVersion: number
  promptFingerprint: string
}

type ApprovalLockEntry = {
  version: number
  fingerprint: string
  terminalAddress: string
  consumed: boolean
}

/**
 * Computes a deterministic SHA-256 fingerprint for a live approval prompt so any
 * shift in command, title, options, turn, PID, or `promptKey` triggers `409`.
 */
export function computeApprovalFingerprint(
  snapshot: HerdrApprovalSnapshot,
): string {
  const canonical = {
    address: snapshot.address,
    foregroundPid: snapshot.foregroundPid,
    turn: snapshot.turn,
    statusKind: snapshot.statusKind,
    promptKey: snapshot.promptKey ?? null,
    kind: snapshot.parsed.kind,
    mode: snapshot.parsed.mode,
    title: snapshot.parsed.title,
    header: snapshot.parsed.header ?? null,
    command: snapshot.parsed.context?.command ?? null,
    detail: snapshot.parsed.context?.detail ?? [],
    raw: snapshot.parsed.context?.raw ?? null,
    options: (snapshot.parsed.options ?? []).map((opt) => ({
      label: opt.label,
      number: opt.number ?? null,
      keys: opt.keys,
      checked: opt.checked ?? null,
      value: opt.value ?? null,
    })),
  }
  const digest = createHash('sha256')
    .update(JSON.stringify(canonical))
    .digest('hex')
  return `sha256:${digest}`
}

function canUseHerdrApprovalClient(
  client: ProjectHerdrClient,
): client is ProjectHerdrClient & HerdrApprovalClient {
  return (
    typeof client.readScreen === 'function' &&
    typeof client.send === 'function' &&
    typeof client.keys === 'function' &&
    typeof client.attach === 'function'
  )
}

function createDefaultApprovalAdapter(
  client: ProjectHerdrClient,
  transcriptService?: {
    getTranscript(
      address: string,
      watch?: boolean,
      fresh?: boolean,
    ): Promise<HerdrTranscriptState<Message>>
  },
): ProjectApprovalAdapter | null {
  if (!canUseHerdrApprovalClient(client)) return null
  const readPendingCalls = transcriptService
    ? async (address: string) => {
        const state = await transcriptService
          .getTranscript(address, false, false)
          .catch(() => null)
        return state ? extractPendingToolCalls(state.messages) : []
      }
    : undefined
  return {
    getApproval: (address, options) =>
      getHerdrApproval(client, address, {
        probeUnreported: options?.probeUnreported,
        readPendingCalls,
      }),
    resolveApproval: (input) =>
      resolveHerdrApproval(client, input, { readPendingCalls }),
  }
}

export class ProjectApprovalLockManager {
  private readonly store: ProjectStore
  private readonly adapter: ProjectApprovalAdapter | null
  private readonly onResolved?: (info: {
    projectSlug: string
    threadId: string
    resolvedVersion: number
    promptFingerprint: string
  }) => void

  private readonly locks = new Map<string, ApprovalLockEntry>()
  private readonly mutexes = new Map<string, Promise<unknown>>()

  constructor(deps: {
    store: ProjectStore
    herdrClient: ProjectHerdrClient
    transcriptService?: {
      getTranscript(
        address: string,
        watch?: boolean,
        fresh?: boolean,
      ): Promise<HerdrTranscriptState<Message>>
    }
    approval?: ProjectApprovalAdapter | null
    onResolved?: (info: {
      projectSlug: string
      threadId: string
      resolvedVersion: number
      promptFingerprint: string
    }) => void
  }) {
    this.store = deps.store
    this.adapter =
      deps.approval !== undefined
        ? deps.approval
        : createDefaultApprovalAdapter(deps.herdrClient, deps.transcriptService)
    this.onResolved = deps.onResolved
  }

  get hasAdapter(): boolean {
    return this.adapter !== null
  }

  clearThread(slug: string, threadId: string): void {
    this.locks.delete(`${slug}:${threadId}`)
  }

  clearProject(slug: string): void {
    const prefix = `${slug}:`
    for (const key of [...this.locks.keys()]) {
      if (key.startsWith(prefix)) this.locks.delete(key)
    }
  }

  /**
   * Clears the `consumed` guard for any lock whose terminal is no longer
   * actively `blocked` while keeping `version` monotonic, so an identical
   * follow-up prompt in the same turn is never deadlocked.
   */
  syncBlockedTerminals(liveBlockedAddresses: ReadonlySet<string>): void {
    for (const [key, entry] of this.locks) {
      if (entry.consumed && !liveBlockedAddresses.has(entry.terminalAddress)) {
        this.locks.set(key, {
          ...entry,
          fingerprint: '',
          consumed: false,
        })
      }
    }
  }

  clearAll(): void {
    this.locks.clear()
    this.mutexes.clear()
  }

  private async readLiveApproval(
    slug: string,
    threadId: string,
    options?: { probeUnreported?: boolean; hideConsumed?: boolean },
  ): Promise<{ approval: ProjectThreadApproval | null; consumed: boolean }> {
    const threads = await this.store.listThreads(slug)
    const thread = threads.find((t) => t.id === threadId)
    if (!thread) {
      throw new Error(
        `Thread "${threadId}" does not exist in project "${slug}".`,
      )
    }
    if (!this.adapter) {
      throw new Error(
        'Herdr approval adapter is unavailable on this ProjectRuntime host.',
      )
    }

    const lockKey = `${slug}:${threadId}`
    const snapshot = await this.adapter.getApproval(
      thread.terminalAddress,
      options,
    )
    if (!snapshot) {
      const prev = this.locks.get(lockKey)
      if (prev?.consumed) {
        this.locks.set(lockKey, {
          ...prev,
          fingerprint: '',
          consumed: false,
        })
      }
      return { approval: null, consumed: false }
    }

    const promptFingerprint = computeApprovalFingerprint(snapshot)
    const prev = this.locks.get(lockKey)
    let version: number
    let consumed = false
    if (!prev || prev.fingerprint !== promptFingerprint) {
      version = (prev?.version ?? 0) + 1
      this.locks.set(lockKey, {
        version,
        fingerprint: promptFingerprint,
        terminalAddress: thread.terminalAddress,
        consumed: false,
      })
    } else {
      version = prev.version
      consumed = prev.consumed
      if (consumed && options?.hideConsumed) {
        return { approval: null, consumed: true }
      }
    }

    return {
      approval: {
        projectSlug: slug,
        threadId,
        terminalAddress: thread.terminalAddress,
        version,
        promptFingerprint,
        snapshot,
      },
      consumed,
    }
  }

  async getThreadApproval(
    slug: string,
    threadId: string,
    options?: { probeUnreported?: boolean },
  ): Promise<ProjectThreadApproval | null> {
    const { approval } = await this.readLiveApproval(slug, threadId, {
      ...options,
      hideConsumed: true,
    })
    return approval
  }

  async resolveThreadApproval(
    slug: string,
    threadId: string,
    input: ResolveThreadApprovalInput,
  ): Promise<ResolveThreadApprovalResult> {
    if (
      input.expectedVersion === undefined &&
      input.promptFingerprint === undefined
    ) {
      throw new Error(
        'Optimistic lock required: pass expectedVersion and/or promptFingerprint when resolving a thread approval.',
      )
    }
    if (!this.adapter) {
      throw new Error(
        'Herdr approval adapter is unavailable on this ProjectRuntime host.',
      )
    }

    const lockKey = `${slug}:${threadId}`
    return await this.withMutex(lockKey, async () => {
      const { approval: live, consumed } = await this.readLiveApproval(
        slug,
        threadId,
        { probeUnreported: input.allowUnreported, hideConsumed: false },
      )
      if (!live) {
        throw new ProjectConflictError({
          code: 'approval_expired',
          reason: 'approval_not_found',
          projectSlug: slug,
          threadId,
          expectedVersion: input.expectedVersion,
          expectedFingerprint: input.promptFingerprint,
        })
      }

      const conflictOf = (reason: string, actualVersion = live.version) =>
        new ProjectConflictError({
          code: 'approval_conflict',
          reason,
          projectSlug: slug,
          threadId,
          expectedVersion: input.expectedVersion,
          actualVersion,
          expectedFingerprint: input.promptFingerprint,
          actualFingerprint: live.promptFingerprint,
        })

      if (consumed) throw conflictOf('already_resolved', live.version)
      if (
        input.promptFingerprint !== undefined &&
        input.promptFingerprint !== live.promptFingerprint
      ) {
        throw conflictOf('prompt_fingerprint_mismatch')
      }
      if (
        input.expectedVersion !== undefined &&
        input.expectedVersion !== live.version
      ) {
        throw conflictOf('version_mismatch')
      }
      if (
        input.expectedPromptKey !== undefined &&
        input.expectedPromptKey !== live.snapshot.promptKey
      ) {
        throw conflictOf('prompt_key_mismatch')
      }
      if (
        input.expectedTurn !== undefined &&
        input.expectedTurn !== live.snapshot.turn
      ) {
        throw conflictOf('turn_changed')
      }
      if (
        input.expectedForegroundPid !== undefined &&
        input.expectedForegroundPid !== live.snapshot.foregroundPid
      ) {
        throw conflictOf('foreground_changed')
      }

      const outcome = await this.adapter!.resolveApproval({
        terminal: live.terminalAddress,
        expectedForegroundPid:
          input.expectedForegroundPid ?? live.snapshot.foregroundPid,
        expectedTurn: input.expectedTurn ?? live.snapshot.turn,
        expectedPromptKey: input.expectedPromptKey ?? live.snapshot.promptKey,
        action: input.action,
        allowUnreported: input.allowUnreported,
      })

      if (!outcome.ok) {
        if (outcome.stale) throw conflictOf(outcome.reason)
        throw new Error(
          `Failed to resolve approval for thread "${threadId}" in project "${slug}": ${outcome.reason}`,
        )
      }

      if (RESOLVING_APPROVAL_ACTIONS.has(input.action.kind)) {
        this.locks.set(lockKey, {
          version: live.version + 1,
          fingerprint: live.promptFingerprint,
          terminalAddress: live.terminalAddress,
          consumed: true,
        })
      }

      this.onResolved?.({
        projectSlug: slug,
        threadId,
        resolvedVersion: live.version,
        promptFingerprint: live.promptFingerprint,
      })

      return {
        ok: true,
        via: outcome.via,
        resolvedVersion: live.version,
        promptFingerprint: live.promptFingerprint,
      }
    })
  }

  private async withMutex<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.mutexes.get(key) ?? Promise.resolve()
    const run = prev.then(fn, fn)
    const settled = run.then(
      () => undefined,
      () => undefined,
    )
    this.mutexes.set(key, settled)
    try {
      return await run
    } finally {
      if (this.mutexes.get(key) === settled) this.mutexes.delete(key)
    }
  }
}
