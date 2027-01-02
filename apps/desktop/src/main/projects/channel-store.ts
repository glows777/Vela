/**
 * Electron-free, cross-process concurrent-safe Channel & Thread Message Log
 * (`channel/messages.jsonl` and `threads/<threadId>/messages.jsonl`) for Vela Projects v3.
 *
 * - Serializes appends and thread-log deletions via cross-process lockfile
 *   (`.channel-<slug>.lock`) + per-path queue + `O_NOFOLLOW` + `0600`/`0700` perms.
 * - Automatically resolves `quotedMessageId` across channel & thread logs inside
 *   the lock to snapshot `quotedMessage` verbatim (preventing intent loss).
 * - Computes presence metrics (`getPresenceMetrics`) directly from persisted logs
 *   with a stat-fingerprinted in-memory cache invalidated on append/delete.
 */

import { randomUUID } from 'node:crypto'
import { lstat, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import type {
  ProjectAttachedOutput,
  ProjectDecisionPrompt,
  ProjectDecisionSelection,
  ProjectMessage,
  ProjectMessageAuthor,
} from '../../shared/projects.ts'
import {
  PRIVATE_FILE_MODE,
  readJsonStrict,
  withFileLock,
  writeFileAtomic,
  writeJsonAtomic,
} from './atomic-fs.ts'
import {
  applyDecisionResolutionToChannelMessages,
  validateProjectDecisions,
} from './channel-decisions.ts'
import {
  appendJsonlLineLocked,
  readJsonlMessagesStream,
  readLastMessageTimestampTail,
} from './channel-store-io.ts'
import {
  assertSafeChannelId,
  SAFE_CHANNEL_ID_RE,
  validateAttachedOutputs,
  validateChannelClockState,
  validateChannelMessageAuthor,
  validateChannelMessageContent,
} from './channel-store-schemas.ts'
import {
  assertContainedPath,
  type ProjectLayout,
  type ProjectPathsOptions,
  resolveContainedPath,
  type VelaProjectsRootLayout,
} from './paths.ts'
import { ProjectStore } from './store.ts'

const CLOCK_STATE_MAX_BYTES = 4_096
const DEFAULT_READ_LIMIT = 50
const MAX_READ_LIMIT = 500
const DEFAULT_RECENT_WINDOW_MS = 15 * 60_000

export type ProjectChannelStoreOptions = ProjectPathsOptions & {
  store?: ProjectStore
  idGenerator?: () => string
  now?: () => number
}

export type AppendProjectMessageInput = {
  target: 'channel' | string
  author: ProjectMessageAuthor
  content: string
  quotedMessageId?: string
  attachedOutputs?: ProjectAttachedOutput[]
  notify?: boolean
  proposalId?: string
  decisions?: ProjectDecisionPrompt[]
}

export type ReadProjectMessagesOptions = {
  limit?: number
  beforeMessageId?: string
  aroundMessageId?: string
}

export type ReadProjectMessagesResult = {
  messages: ProjectMessage[]
  hasMore: boolean
}

export type ProjectPresenceMetrics = {
  lastHumanChannelMessageAt: number | null
  lastHumanChannelMessageId: string | null
  lastHumanAnyMessageAt: number | null
  lastHumanThreadId: string | null
  recentChannelCount: number
  recentThreadCounts: Record<string, number>
}

export type PresenceMetricsOptions = {
  /** Sliding window in ms for `recentChannelCount` / `recentThreadCounts` (default 15 minutes). */
  recentWindowMs?: number
  /** Reference timestamp in ms (defaults to store's `now()`). */
  now?: number
}

type CachedLogSummary = {
  fingerprint: string
  lastHumanMessageAt: number | null
  lastHumanMessageId: string | null
  timestamps: number[]
}

function summarizeMessages(
  fingerprint: string,
  messages: readonly ProjectMessage[],
): CachedLogSummary {
  let lastHumanMessageAt: number | null = null
  let lastHumanMessageId: string | null = null
  const timestamps: number[] = []
  for (const msg of messages) {
    timestamps.push(msg.timestamp)
    if (
      msg.author.kind === 'human' &&
      (lastHumanMessageAt === null || msg.timestamp >= lastHumanMessageAt)
    ) {
      lastHumanMessageAt = msg.timestamp
      lastHumanMessageId = msg.id
    }
  }
  return { fingerprint, lastHumanMessageAt, lastHumanMessageId, timestamps }
}

/** Atomic JSONL store for Project Channel & Thread message streams. */
export class ProjectChannelStore {
  readonly root: VelaProjectsRootLayout
  readonly store: ProjectStore
  private readonly idGenerator: () => string
  private readonly now: () => number
  private readonly lastTimestampBySlug = new Map<string, number>()
  private readonly logSummaryCache = new Map<string, CachedLogSummary>()
  private readonly cacheKeysBySlug = new Map<string, Set<string>>()

  constructor(options: ProjectChannelStoreOptions = {}) {
    this.store = options.store ?? new ProjectStore(options)
    this.root = this.store.root
    this.idGenerator =
      options.idGenerator ??
      (() => randomUUID().replaceAll('-', '').slice(0, 12))
    this.now = options.now ?? Date.now
  }

  private async requireProjectLayout(slug: string): Promise<ProjectLayout> {
    const project = await this.store.getProject(slug)
    if (!project) throw new Error(`Project "${slug}" does not exist.`)
    return this.store.layoutFor(project.slug)
  }

  private resolveTargetLogFile(
    layout: ProjectLayout,
    target: 'channel' | string,
  ): { target: 'channel' | string; filePath: string } {
    if (target === 'channel') {
      return { target: 'channel', filePath: layout.channelMessagesFile }
    }
    const safeThreadId = assertSafeChannelId(target, 'threadId')
    return {
      target: safeThreadId,
      filePath: resolveContainedPath(
        layout.threadsMessagesDir,
        safeThreadId,
        'messages.jsonl',
      ),
    }
  }

  private async readLogMessages(
    layout: ProjectLayout,
    filePath: string,
  ): Promise<ProjectMessage[]> {
    return await readJsonlMessagesStream(filePath, layout.projectDir)
  }

  private async resolveHighWaterTimestampLocked(
    layout: ProjectLayout,
    targetFilePath: string,
  ): Promise<{ clockFile: string; highWater: number }> {
    const clockFile = resolveContainedPath(layout.channelDir, '.clock.json')
    const persisted = await readJsonStrict(
      clockFile,
      validateChannelClockState,
      { rootBoundary: layout.projectDir, maxBytes: CLOCK_STATE_MAX_BYTES },
    )
    let highWater = this.lastTimestampBySlug.get(layout.slug) ?? 0
    if (persisted !== null) {
      highWater = Math.max(highWater, persisted.lastTimestamp)
      const tailTs = await readLastMessageTimestampTail(
        targetFilePath,
        layout.projectDir,
      )
      highWater = Math.max(highWater, tailTs)
      return { clockFile, highWater }
    }
    highWater = Math.max(
      highWater,
      await readLastMessageTimestampTail(
        layout.channelMessagesFile,
        layout.projectDir,
      ),
    )
    for (const threadId of await this.listThreadLogIds(layout)) {
      const threadFile = resolveContainedPath(
        layout.threadsMessagesDir,
        threadId,
        'messages.jsonl',
      )
      highWater = Math.max(
        highWater,
        await readLastMessageTimestampTail(threadFile, layout.projectDir),
      )
    }
    return { clockFile, highWater }
  }

  private async listThreadLogIds(layout: ProjectLayout): Promise<string[]> {
    const dirEntries = await readdir(layout.threadsMessagesDir, {
      withFileTypes: true,
    }).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null
      throw error
    })
    if (!dirEntries) return []
    const ids: string[] = []
    for (const entry of dirEntries) {
      if (entry.name.startsWith('.')) continue
      if (entry.isSymbolicLink()) {
        throw new Error(
          `Refusing symbolic link inside threads log directory: ${join(layout.threadsMessagesDir, entry.name)}`,
        )
      }
      if (!entry.isDirectory() || !SAFE_CHANNEL_ID_RE.test(entry.name)) continue
      ids.push(entry.name)
    }
    return ids.sort((a, b) => a.localeCompare(b))
  }

  private async findMessage(
    layout: ProjectLayout,
    messageId: string,
  ): Promise<ProjectMessage | null> {
    const channelMsgs = await this.readLogMessages(
      layout,
      layout.channelMessagesFile,
    )
    for (let i = channelMsgs.length - 1; i >= 0; i--) {
      if (channelMsgs[i]!.id === messageId) return channelMsgs[i]!
    }
    for (const threadId of await this.listThreadLogIds(layout)) {
      const filePath = resolveContainedPath(
        layout.threadsMessagesDir,
        threadId,
        'messages.jsonl',
      )
      const msgs = await this.readLogMessages(layout, filePath)
      for (let i = msgs.length - 1; i >= 0; i--) {
        if (msgs[i]!.id === messageId) return msgs[i]!
      }
    }
    return null
  }

  /** Returns all unresolved channel decision messages independent of pagination limits. */
  async listPendingDecisions(slug: string): Promise<ProjectMessage[]> {
    const layout = await this.requireProjectLayout(slug)
    const messages = await this.readLogMessages(
      layout,
      layout.channelMessagesFile,
    )
    return messages.filter(
      (m) => (m.decisions?.length ?? 0) > 0 && !m.decisionResolution,
    )
  }

  /** Clears cached presence summaries for a project slug. */
  invalidatePresenceCache(slug: string): void {
    const keys = this.cacheKeysBySlug.get(slug)
    if (!keys) return
    for (const key of keys) this.logSummaryCache.delete(key)
    this.cacheKeysBySlug.delete(slug)
  }

  private async readCachedLogSummary(
    layout: ProjectLayout,
    filePath: string,
  ): Promise<CachedLogSummary | null> {
    assertContainedPath(layout.projectDir, filePath)
    const info = await lstat(filePath).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null
      throw error
    })
    if (!info) {
      this.logSummaryCache.delete(filePath)
      return null
    }
    if (info.isSymbolicLink()) {
      throw new Error(`Refusing symbolic link at ${filePath}.`)
    }
    if (!info.isFile()) {
      throw new Error(`Expected regular file at ${filePath}.`)
    }
    const fingerprint = `${info.ino}:${info.size}:${info.mtimeMs}`
    const cached = this.logSummaryCache.get(filePath)
    if (cached && cached.fingerprint === fingerprint) return cached

    const msgs = await this.readLogMessages(layout, filePath)
    const summary = summarizeMessages(fingerprint, msgs)
    this.logSummaryCache.set(filePath, summary)
    let keys = this.cacheKeysBySlug.get(layout.slug)
    if (!keys) {
      keys = new Set()
      this.cacheKeysBySlug.set(layout.slug, keys)
    }
    keys.add(filePath)
    return summary
  }

  /**
   * Appends a validated message to `channel/messages.jsonl` or
   * `threads/<threadId>/messages.jsonl` under `.channel-<slug>.lock`,
   * snapshotting `quotedMessage` verbatim when `quotedMessageId` is supplied.
   */
  async appendMessage(
    slug: string,
    input: AppendProjectMessageInput,
  ): Promise<ProjectMessage> {
    const preLayout = await this.requireProjectLayout(slug)
    const resolvedTarget = this.resolveTargetLogFile(preLayout, input.target)
    const author = validateChannelMessageAuthor(input.author)
    const attachedOutputs = validateAttachedOutputs(input.attachedOutputs)
    const proposalId =
      input.proposalId === undefined
        ? undefined
        : assertSafeChannelId(input.proposalId, 'proposalId')
    const decisions = validateProjectDecisions(input.decisions)
    const content = validateChannelMessageContent(
      input.content,
      undefined,
      Boolean(
        (attachedOutputs && attachedOutputs.length > 0) ||
          proposalId !== undefined,
      ),
    )
    const quotedMessageId =
      input.quotedMessageId === undefined
        ? undefined
        : assertSafeChannelId(input.quotedMessageId, 'quotedMessageId')
    if (input.notify !== undefined && typeof input.notify !== 'boolean') {
      throw new Error('Invalid notify: expected a boolean.')
    }

    return await withFileLock(
      preLayout.channelLockFile,
      async () => {
        const layout = await this.requireProjectLayout(preLayout.slug)
        let quotedMessage: ProjectMessage['quotedMessage']
        if (quotedMessageId !== undefined) {
          const quoted = await this.findMessage(layout, quotedMessageId)
          if (!quoted) {
            throw new Error(
              `Quoted message "${quotedMessageId}" not found in project "${layout.slug}".`,
            )
          }
          const quotedContent =
            quoted.content ||
            quoted.attachedOutputs?.map((o) => o.label).join(', ') ||
            (quoted.proposalId ? 'Start new threads' : '')
          quotedMessage = {
            id: quoted.id,
            authorKind: quoted.author.kind,
            content: quotedContent,
            timestamp: quoted.timestamp,
          }
        }

        const { clockFile, highWater } =
          await this.resolveHighWaterTimestampLocked(
            layout,
            resolvedTarget.filePath,
          )
        const timestamp = Math.max(this.now(), highWater + 1)
        const id = assertSafeChannelId(
          `msg_${this.idGenerator()}`,
          'message id',
        )

        const message: ProjectMessage = {
          id,
          projectSlug: layout.slug,
          target: resolvedTarget.target,
          author,
          content,
          timestamp,
          ...(quotedMessageId !== undefined ? { quotedMessageId } : {}),
          ...(quotedMessage !== undefined ? { quotedMessage } : {}),
          ...(attachedOutputs !== undefined ? { attachedOutputs } : {}),
          ...(input.notify !== undefined ? { notify: input.notify } : {}),
          ...(proposalId !== undefined ? { proposalId } : {}),
          ...(decisions !== undefined ? { decisions } : {}),
        }

        await appendJsonlLineLocked(
          resolvedTarget.filePath,
          `${JSON.stringify(message)}\n`,
          layout.projectDir,
        )
        await writeJsonAtomic(
          clockFile,
          { lastTimestamp: timestamp },
          { rootBoundary: layout.projectDir, mode: PRIVATE_FILE_MODE },
        )
        this.lastTimestampBySlug.set(layout.slug, timestamp)
        this.invalidatePresenceCache(layout.slug)
        return message
      },
      { rootBoundary: this.root.projectsRoot },
    )
  }

  /**
   * Atomically persists `decisionResolution` on an unresolved channel decision
   * message and appends the corresponding human channel reply quoting `messageId`
   * under `.channel-<slug>.lock` so concurrent submissions never double-post.
   */
  async resolveMessageDecisions(
    slug: string,
    messageId: string,
    selections: readonly ProjectDecisionSelection[],
  ): Promise<{ message: ProjectMessage; replyMessage: ProjectMessage }> {
    const preLayout = await this.requireProjectLayout(slug)
    const safeMsgId = assertSafeChannelId(messageId, 'messageId')
    return await withFileLock(
      preLayout.channelLockFile,
      async () => {
        const layout = await this.requireProjectLayout(preLayout.slug)
        const msgs = await this.readLogMessages(
          layout,
          layout.channelMessagesFile,
        )
        const { clockFile, highWater } =
          await this.resolveHighWaterTimestampLocked(
            layout,
            layout.channelMessagesFile,
          )
        const timestamp = Math.max(this.now(), highWater + 1)
        const replyMessageId = assertSafeChannelId(
          `msg_${this.idGenerator()}`,
          'message id',
        )
        const { nextMessages, message, replyMessage } =
          applyDecisionResolutionToChannelMessages({
            slug: layout.slug,
            messages: msgs,
            messageId: safeMsgId,
            selections,
            replyMessageId,
            timestamp,
          })
        await writeFileAtomic(
          layout.channelMessagesFile,
          `${nextMessages.map((m) => JSON.stringify(m)).join('\n')}\n`,
          { rootBoundary: layout.projectDir, mode: PRIVATE_FILE_MODE },
        )
        await writeJsonAtomic(
          clockFile,
          { lastTimestamp: timestamp },
          { rootBoundary: layout.projectDir, mode: PRIVATE_FILE_MODE },
        )
        this.lastTimestampBySlug.set(layout.slug, timestamp)
        this.invalidatePresenceCache(layout.slug)
        return { message, replyMessage }
      },
      { rootBoundary: this.root.projectsRoot },
    )
  }

  /**
   * Replaces unresolved deferred attachment placeholders (`pathOrUrl === label`)
   * on a persisted message with their uploaded absolute file paths once a cold-start
   * or sleeping target terminal wakes and completes `herdr.client.put`.
   */
  async resolveMessageAttachmentPaths(
    slug: string,
    target: 'channel' | string,
    messageId: string,
    uploaded: readonly { label: string; path: string }[],
  ): Promise<ProjectMessage | null> {
    if (uploaded.length === 0) return null
    const preLayout = await this.requireProjectLayout(slug)
    const resolvedTarget = this.resolveTargetLogFile(preLayout, target)
    const safeMsgId = assertSafeChannelId(messageId, 'messageId')

    return await withFileLock(
      preLayout.channelLockFile,
      async () => {
        const layout = await this.requireProjectLayout(preLayout.slug)
        const msgs = await this.readLogMessages(layout, resolvedTarget.filePath)
        const idx = msgs.findIndex((m) => m.id === safeMsgId)
        if (idx === -1) return null
        const targetMsg = msgs[idx]!
        if (!targetMsg.attachedOutputs?.length) return null
        const remaining = [...uploaded]
        let changed = false
        const nextOutputs = targetMsg.attachedOutputs.map((out) => {
          if (out.kind !== 'file' || out.pathOrUrl !== out.label) return out
          const matchIdx = remaining.findIndex((u) => u.label === out.label)
          if (matchIdx === -1) return out
          const [matched] = remaining.splice(matchIdx, 1)
          changed = true
          return { ...out, pathOrUrl: matched!.path }
        })
        if (!changed) return null
        const updated: ProjectMessage = {
          ...targetMsg,
          attachedOutputs: validateAttachedOutputs(nextOutputs),
        }
        msgs[idx] = updated
        const serialized = `${msgs.map((m) => JSON.stringify(m)).join('\n')}\n`
        await writeFileAtomic(resolvedTarget.filePath, serialized, {
          rootBoundary: layout.projectDir,
          mode: PRIVATE_FILE_MODE,
        })
        this.invalidatePresenceCache(layout.slug)
        return updated
      },
      { rootBoundary: this.root.projectsRoot },
    )
  }

  /**
   * Reads messages for `'channel'` or a `threadId` in chronological order
   * (`oldest -> newest`), supporting `limit`, `beforeMessageId`, and `aroundMessageId`.
   */
  async readMessages(
    slug: string,
    target: 'channel' | string,
    opts: ReadProjectMessagesOptions = {},
  ): Promise<ReadProjectMessagesResult> {
    const layout = await this.requireProjectLayout(slug)
    const resolvedTarget = this.resolveTargetLogFile(layout, target)

    if (
      opts.beforeMessageId !== undefined &&
      opts.aroundMessageId !== undefined
    ) {
      throw new Error(
        'Cannot specify both beforeMessageId and aroundMessageId in readMessages.',
      )
    }
    const limit = opts.limit ?? DEFAULT_READ_LIMIT
    if (!Number.isInteger(limit) || limit <= 0 || limit > MAX_READ_LIMIT) {
      throw new Error(
        `Invalid readMessages limit "${String(limit)}": expected integer in 1..${MAX_READ_LIMIT}.`,
      )
    }
    const beforeId =
      opts.beforeMessageId === undefined
        ? undefined
        : assertSafeChannelId(opts.beforeMessageId, 'beforeMessageId')
    const aroundId =
      opts.aroundMessageId === undefined
        ? undefined
        : assertSafeChannelId(opts.aroundMessageId, 'aroundMessageId')

    const all = await this.readLogMessages(layout, resolvedTarget.filePath)

    if (beforeId !== undefined) {
      const idx = all.findIndex((msg) => msg.id === beforeId)
      if (idx === -1) {
        throw new Error(
          `Message "${beforeId}" not found in "${resolvedTarget.target}" log for project "${layout.slug}".`,
        )
      }
      const start = Math.max(0, idx - limit)
      return { messages: all.slice(start, idx), hasMore: start > 0 }
    }

    if (aroundId !== undefined) {
      const idx = all.findIndex((msg) => msg.id === aroundId)
      if (idx === -1) {
        throw new Error(
          `Message "${aroundId}" not found in "${resolvedTarget.target}" log for project "${layout.slug}".`,
        )
      }
      const beforeCount = Math.floor((limit - 1) / 2)
      const afterCount = limit - 1 - beforeCount
      let start = idx - beforeCount
      let end = idx + afterCount + 1
      if (start < 0) {
        end = Math.min(all.length, end - start)
        start = 0
      }
      if (end > all.length) {
        start = Math.max(0, start - (end - all.length))
        end = all.length
      }
      return {
        messages: all.slice(start, end),
        hasMore: start > 0 || end < all.length,
      }
    }

    const start = Math.max(0, all.length - limit)
    return { messages: all.slice(start), hasMore: start > 0 }
  }

  /** Searches channel and thread logs safely for a specific message ID. */
  async getMessageById(
    slug: string,
    messageId: string,
  ): Promise<ProjectMessage | null> {
    const safeId = assertSafeChannelId(messageId, 'messageId')
    const layout = await this.requireProjectLayout(slug)
    return await this.findMessage(layout, safeId)
  }

  /**
   * Atomically truncates `channel/messages.jsonl` or `threads/<threadId>/messages.jsonl`
   * strictly BEFORE `messageId` (removing `messageId` and all subsequent entries in that
   * target log while leaving sibling thread logs untouched and preserving monotonic clocks).
   */
  async truncateBeforeMessage(
    slug: string,
    target: 'channel' | string,
    messageId: string,
  ): Promise<{
    targetMessage: ProjectMessage
    removedCount: number
    remainingCount: number
    remainingMessages: ProjectMessage[]
  }> {
    const safeMsgId = assertSafeChannelId(messageId, 'messageId')
    const preLayout = await this.requireProjectLayout(slug)
    const resolvedTarget = this.resolveTargetLogFile(preLayout, target)

    return await withFileLock(
      preLayout.channelLockFile,
      async () => {
        const layout = await this.requireProjectLayout(preLayout.slug)
        const msgs = await this.readLogMessages(layout, resolvedTarget.filePath)
        const idx = msgs.findIndex((m) => m.id === safeMsgId)
        if (idx === -1) {
          throw new Error(
            `Message "${safeMsgId}" not found in "${resolvedTarget.target}" log for project "${layout.slug}".`,
          )
        }
        const targetMessage = msgs[idx]!
        const kept = msgs.slice(0, idx)
        const removedCount = msgs.length - kept.length
        const serialized =
          kept.length === 0
            ? ''
            : `${kept.map((m) => JSON.stringify(m)).join('\n')}\n`
        await writeFileAtomic(resolvedTarget.filePath, serialized, {
          rootBoundary: layout.projectDir,
          mode: PRIVATE_FILE_MODE,
        })
        this.invalidatePresenceCache(layout.slug)
        return {
          targetMessage,
          removedCount,
          remainingCount: kept.length,
          remainingMessages: kept,
        }
      },
      { rootBoundary: this.root.projectsRoot },
    )
  }

  /** Deletes a thread's message log directory atomically and invalidates presence cache. */
  async deleteThreadMessages(slug: string, threadId: string): Promise<boolean> {
    const safeThreadId = assertSafeChannelId(threadId, 'threadId')
    const preLayout = await this.requireProjectLayout(slug)
    return await withFileLock(
      preLayout.channelLockFile,
      async () => {
        const layout = await this.requireProjectLayout(preLayout.slug)
        const threadDir = resolveContainedPath(
          layout.threadsMessagesDir,
          safeThreadId,
        )
        const info = await lstat(threadDir).catch((error: unknown) => {
          if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null
          throw error
        })
        if (!info) return false
        if (info.isSymbolicLink() || !info.isDirectory()) {
          throw new Error(
            `Refusing to delete non-directory thread log path ${threadDir}.`,
          )
        }
        await rm(threadDir, { recursive: true, force: false })
        this.invalidatePresenceCache(layout.slug)
        return true
      },
      { rootBoundary: this.root.projectsRoot },
    )
  }

  /**
   * Computes exact user-presence timestamps and recent message counts directly from
   * persisted channel + thread JSONL logs using a stat-fingerprinted in-memory cache.
   */
  async getPresenceMetrics(
    slug: string,
    opts: PresenceMetricsOptions = {},
  ): Promise<ProjectPresenceMetrics> {
    const layout = await this.requireProjectLayout(slug)
    const refNow = opts.now ?? this.now()
    const recentWindowMs = opts.recentWindowMs ?? DEFAULT_RECENT_WINDOW_MS
    if (
      typeof recentWindowMs !== 'number' ||
      !Number.isFinite(recentWindowMs) ||
      recentWindowMs < 0
    ) {
      throw new Error(
        `Invalid recentWindowMs "${String(recentWindowMs)}": expected a finite non-negative number.`,
      )
    }
    const cutoff = refNow - recentWindowMs

    const channelSummary = await this.readCachedLogSummary(
      layout,
      layout.channelMessagesFile,
    )
    const lastHumanChannelMessageAt = channelSummary?.lastHumanMessageAt ?? null
    const lastHumanChannelMessageId = channelSummary?.lastHumanMessageId ?? null
    let lastHumanAnyMessageAt: number | null = lastHumanChannelMessageAt
    let lastHumanThreadId: string | null = null

    let recentChannelCount = 0
    if (channelSummary) {
      for (const ts of channelSummary.timestamps) {
        if (ts >= cutoff) recentChannelCount++
      }
    }

    const activeFiles = new Set<string>([layout.channelMessagesFile])
    const recentThreadCounts: Record<string, number> = {}
    for (const threadId of await this.listThreadLogIds(layout)) {
      const filePath = resolveContainedPath(
        layout.threadsMessagesDir,
        threadId,
        'messages.jsonl',
      )
      activeFiles.add(filePath)
      const summary = await this.readCachedLogSummary(layout, filePath)
      if (!summary) continue
      if (
        summary.lastHumanMessageAt !== null &&
        (lastHumanAnyMessageAt === null ||
          summary.lastHumanMessageAt > lastHumanAnyMessageAt)
      ) {
        lastHumanAnyMessageAt = summary.lastHumanMessageAt
        lastHumanThreadId = threadId
      }
      let recentCount = 0
      for (const ts of summary.timestamps) {
        if (ts >= cutoff) recentCount++
      }
      if (recentCount > 0) recentThreadCounts[threadId] = recentCount
    }

    const trackedKeys = this.cacheKeysBySlug.get(layout.slug)
    if (trackedKeys) {
      for (const key of [...trackedKeys]) {
        if (!activeFiles.has(key)) {
          this.logSummaryCache.delete(key)
          trackedKeys.delete(key)
        }
      }
      if (trackedKeys.size === 0) {
        this.cacheKeysBySlug.delete(layout.slug)
      }
    }

    return {
      lastHumanChannelMessageAt,
      lastHumanChannelMessageId,
      lastHumanAnyMessageAt,
      lastHumanThreadId,
      recentChannelCount,
      recentThreadCounts,
    }
  }
}
