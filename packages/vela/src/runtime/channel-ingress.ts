import { randomUUID } from 'node:crypto'
import type { VelaDatabase } from '../db/index.ts'
import { resolveWaitForInputOnUserReplyInTx } from './approvals.ts'
import type { BlobStore } from './blobs.ts'
import type {
  ChannelAdapter,
  ChannelBinding,
  ChannelInboundMessage,
  ChannelIngestReceipt,
} from './channels.ts'
import type {
  ChannelBindingStore,
  CreateSessionInput,
  ProjectStore,
  SessionRecord,
  SessionStoreControl,
} from './domain.ts'
import type { RuntimeEventBus } from './event-bus.ts'
import { enqueueInboxEvent } from './inbox.ts'
import { type ControlShortcut, parseControlShortcut } from './shortcuts.ts'

const CHANNEL_ENABLED_PREFIX = 'channel_enabled:'
const HOST_POST_AUTHOR_PREFIX = 'host_post_author:'
const inboundSenderIsOwner = new WeakMap<ChannelInboundMessage, boolean>()

/** Internal tag for channel adapters to carry owner provenance without expanding public inbound types. */
export function setInboundSenderIsOwner(
  msg: ChannelInboundMessage,
  isOwner: boolean,
): void {
  inboundSenderIsOwner.set(msg, isOwner)
}

function getInboundSenderIsOwner(
  msg: ChannelInboundMessage,
): boolean | undefined {
  return inboundSenderIsOwner.get(msg)
}

export function persistHostPostAuthorInTx(
  db: VelaDatabase,
  channel: string,
  externalMessageId: string,
  authorName: string,
): void {
  if (!channel || !externalMessageId || !authorName) return
  db.run(
    `INSERT INTO kv_meta (key, value_json, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
    `${HOST_POST_AUTHOR_PREFIX}${channel}:${externalMessageId}`,
    JSON.stringify(authorName),
    new Date().toISOString(),
  )
}

export function getHostPostAuthorInDb(
  db: VelaDatabase,
  channel: string,
  externalMessageId: string,
): string | undefined {
  if (!channel || !externalMessageId) return undefined
  const row = db.get<{ value_json: string }>(
    'SELECT value_json FROM kv_meta WHERE key = ?',
    `${HOST_POST_AUTHOR_PREFIX}${channel}:${externalMessageId}`,
  )
  if (!row) return undefined
  try {
    const parsed = JSON.parse(row.value_json) as unknown
    return typeof parsed === 'string' && parsed ? parsed : undefined
  } catch {
    return undefined
  }
}

export function hasChannelEnabledInDb(db: VelaDatabase, name: string): boolean {
  const row = db.get<{ value_json: string }>(
    'SELECT value_json FROM kv_meta WHERE key = ?',
    `${CHANNEL_ENABLED_PREFIX}${name}`,
  )
  return row !== undefined
}

export function isChannelEnabledInDb(db: VelaDatabase, name: string): boolean {
  const row = db.get<{ value_json: string }>(
    'SELECT value_json FROM kv_meta WHERE key = ?',
    `${CHANNEL_ENABLED_PREFIX}${name}`,
  )
  if (!row) return true
  try {
    return JSON.parse(row.value_json) !== false
  } catch {
    return true
  }
}

export function setChannelEnabledInDb(
  db: VelaDatabase,
  name: string,
  enabled: boolean,
): void {
  db.run(
    `INSERT INTO kv_meta (key, value_json, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
    `${CHANNEL_ENABLED_PREFIX}${name}`,
    JSON.stringify(enabled),
    new Date().toISOString(),
  )
}

export function isChannelBindingActive(
  db: VelaDatabase,
  bindings: ChannelBindingStore,
  binding: ChannelBinding,
): boolean {
  if (!binding.enabled || !isChannelEnabledInDb(db, binding.channel)) {
    return false
  }
  if (!binding.threadId) return true
  const root = bindings.findByExternal(binding.channel, binding.externalId)
  return !(root && !root.enabled)
}

export function getActiveHubSession(
  db: VelaDatabase,
  projects: ProjectStore,
  sessions: SessionStoreControl,
  projectId: string,
): SessionRecord | undefined {
  const project = projects.get(projectId)
  if (!project) return undefined
  if (project.hubSessionId) {
    const linked = sessions.get(project.hubSessionId)
    if (linked && !linked.archived) return linked
  }
  const existingHub = db.get<{ id: string }>(
    `SELECT id FROM sessions
     WHERE project_id = ? AND kind = 'hub' AND archived = 0
     ORDER BY created_at ASC, rowid ASC LIMIT 1`,
    projectId,
  )
  return existingHub ? sessions.get(existingHub.id) : undefined
}

type ChannelTarget = { binding: ChannelBinding; session: SessionRecord }
const pendingTopics = new WeakMap<
  VelaDatabase,
  Map<string, Promise<ChannelTarget | undefined>>
>()

async function resolveChannelTargetInDb(params: {
  db: VelaDatabase
  projects: ProjectStore
  sessions: SessionStoreControl
  bindings: ChannelBindingStore
  msg: ChannelInboundMessage
  allowCreateTopic?: boolean
  createChild?: import('./worktrees/sessions.ts').CreateChildSession
}): Promise<ChannelTarget | undefined> {
  const {
    db,
    projects,
    sessions,
    bindings,
    msg,
    allowCreateTopic = true,
  } = params
  const exact = bindings.findByExternal(
    msg.channel,
    msg.externalChatId,
    msg.threadId,
  )
  if (exact) {
    if (!exact.enabled) return undefined
    if (msg.threadId) {
      const root = bindings.findByExternal(msg.channel, msg.externalChatId)
      if (root && !root.enabled) return undefined
    }
    const effectiveBinding =
      msg.threadId &&
      msg.threadRootId &&
      exact.config?.rootId !== msg.threadRootId
        ? bindings.upsert({
            id: exact.id,
            channel: exact.channel,
            externalId: exact.externalId,
            threadId: exact.threadId,
            kind: exact.kind,
            projectId: exact.projectId,
            sessionId: exact.sessionId,
            enabled: exact.enabled,
            config: { ...(exact.config ?? {}), rootId: msg.threadRootId },
          })
        : exact
    const session = effectiveBinding.sessionId
      ? sessions.get(effectiveBinding.sessionId)
      : effectiveBinding.projectId
        ? allowCreateTopic
          ? getOrCreateHubSession(
              db,
              projects,
              sessions,
              effectiveBinding.projectId,
            )
          : getActiveHubSession(
              db,
              projects,
              sessions,
              effectiveBinding.projectId,
            )
        : undefined
    return session ? { binding: effectiveBinding, session } : undefined
  }
  if (msg.kind === 'direct' && !msg.threadId) {
    if (!allowCreateTopic) return undefined
    const dmSession = sessions.create({
      kind: 'chat',
      name: msg.senderName.trim() || msg.externalChatId,
    })
    const dmBinding = bindings.upsert({
      channel: msg.channel,
      externalId: msg.externalChatId,
      threadId: null,
      kind: 'direct',
      projectId: null,
      sessionId: dmSession.id,
      enabled: true,
    })
    return { binding: dmBinding, session: dmSession }
  }
  if (!msg.threadId || !allowCreateTopic) return undefined
  const root = bindings.findByExternal(msg.channel, msg.externalChatId)
  if (!root?.enabled || !root.projectId) return undefined
  const key = JSON.stringify([msg.channel, msg.externalChatId, msg.threadId])
  let pending = pendingTopics.get(db)
  if (!pending) {
    pending = new Map()
    pendingTopics.set(db, pending)
  }
  const other = pending.get(key)
  if (other) return other
  const input: CreateSessionInput = {
    projectId: root.projectId,
    kind: 'topic',
    driver: msg.topicEngine?.driver,
    model: msg.topicEngine?.model,
    thinkingLevel: msg.topicEngine?.thinkingLevel,
    name: (msg.rawText ?? msg.text).trim().slice(0, 60) || 'Topic',
  }
  const publish = (child: CreateSessionInput, worktreeId?: string) =>
    db.transaction(() => {
      if (
        bindings.findByExternal(msg.channel, msg.externalChatId, msg.threadId)
      )
        throw Error(
          'Topic binding was created concurrently; retry this delivery',
        )
      const topicSession = sessions.create(child, worktreeId)
      const topicBinding = bindings.upsert({
        channel: msg.channel,
        externalId: msg.externalChatId,
        threadId: msg.threadId,
        kind: 'group',
        projectId: root.projectId,
        sessionId: topicSession.id,
        enabled: true,
        ...(msg.threadRootId ? { config: { rootId: msg.threadRootId } } : {}),
      })
      return { binding: topicBinding, session: topicSession }
    })
  const task = params.createChild
    ? params.createChild(input, publish)
    : Promise.resolve(publish(input))
  pending.set(key, task)
  try {
    return await task
  } finally {
    pending.delete(key)
  }
}

function getOrCreateHubSession(
  db: VelaDatabase,
  projects: ProjectStore,
  sessions: SessionStoreControl,
  projectId: string,
): SessionRecord | undefined {
  return db.transaction(() => {
    const project = projects.get(projectId)
    if (!project) return undefined
    if (project.hubSessionId) {
      const linked = sessions.get(project.hubSessionId)
      if (linked && !linked.archived) return linked
    }
    const existingHub = db.get<{ id: string }>(
      `SELECT id FROM sessions
       WHERE project_id = ? AND kind = 'hub' AND archived = 0
       ORDER BY created_at ASC, rowid ASC LIMIT 1`,
      projectId,
    )
    const hub = existingHub
      ? sessions.get(existingHub.id)!
      : sessions.create({ projectId, kind: 'hub' })
    db.run(
      `UPDATE projects SET hub_session_id = ?, updated_at = ? WHERE id = ?`,
      hub.id,
      new Date().toISOString(),
      projectId,
    )
    return hub
  })
}

function findExistingChannelInboxId(
  db: VelaDatabase,
  channel: string,
  channelDedupeKey: string,
  rawDedupeKey: string | undefined,
): string | undefined {
  const prefixed = db.get<{ id: string }>(
    `SELECT id FROM inbox_events WHERE source = 'channel' AND dedupe_key = ? LIMIT 1`,
    channelDedupeKey,
  )
  if (prefixed) return prefixed.id
  if (!rawDedupeKey || rawDedupeKey === channelDedupeKey) return undefined
  return db.get<{ id: string }>(
    `SELECT id FROM inbox_events
     WHERE source = 'channel'
       AND dedupe_key = ?
       AND json_valid(payload_json)
       AND json_extract(payload_json, '$.channel') = ?
     LIMIT 1`,
    rawDedupeKey,
    channel,
  )?.id
}

export async function ingestChannelMessageInRuntime(params: {
  db: VelaDatabase
  blobs: BlobStore
  projects: ProjectStore
  sessions: SessionStoreControl
  bindings: ChannelBindingStore
  eventBus?: RuntimeEventBus
  inFlightDeliveries?: Set<string>
  createChild?: import('./worktrees/sessions.ts').CreateChildSession
  adapter: ChannelAdapter
  msg: ChannelInboundMessage
  executeShortcut: (input: {
    command: ControlShortcut
    sessionId: string
    projectId?: string | null
    channel?: string
  }) => Promise<{ text: string; stopped?: boolean }>
  scheduleSession: (sessionId: string) => void
  isRestartingSession?: (sessionId: string) => boolean
}): Promise<ChannelIngestReceipt> {
  const {
    db,
    blobs,
    projects,
    sessions,
    bindings,
    eventBus,
    adapter,
    msg,
    executeShortcut,
    scheduleSession,
    isRestartingSession,
  } = params

  if (!isChannelEnabledInDb(db, msg.channel)) {
    return { admitted: false, reason: 'channel-disabled' }
  }

  const inFlight = params.inFlightDeliveries
  const channelDedupeKey = msg.dedupeKey
    ? `${msg.channel}:${msg.dedupeKey}`
    : undefined
  if (channelDedupeKey && inFlight) {
    if (inFlight.has(channelDedupeKey)) {
      return { admitted: false, reason: 'duplicate' }
    }
    inFlight.add(channelDedupeKey)
  }

  try {
    const shortcutSource =
      msg.preformatted === true && typeof msg.rawText === 'string'
        ? msg.rawText
        : msg.text
    const shortcut =
      msg.passive === true ? undefined : parseControlShortcut(shortcutSource)
    if (shortcut) {
      const resolved = await resolveChannelTargetInDb({
        db,
        projects,
        sessions,
        bindings,
        msg,
        allowCreateTopic: false,
      })
      if (!resolved) return { admitted: false, reason: 'no-target' }
      const { binding, session } = resolved
      const shortcutKey = channelDedupeKey
        ? `channel_shortcut:${channelDedupeKey}`
        : undefined
      if (shortcutKey) {
        const claimed = db.run(
          `INSERT OR IGNORE INTO kv_meta (key, value_json, updated_at) VALUES (?, ?, ?)`,
          shortcutKey,
          JSON.stringify({ sessionId: session.id }),
          new Date().toISOString(),
        )
        if (claimed.changes === 0) {
          return { admitted: false, reason: 'duplicate' }
        }
      }
      const outcome = await executeShortcut({
        command: shortcut,
        sessionId: session.id,
        projectId: binding.projectId,
        channel: msg.channel,
      })
      if (outcome.text) {
        try {
          await adapter.deliver({
            outboxId: `shortcut-${randomUUID()}`,
            kind: 'reply',
            channel: msg.channel,
            externalChatId: msg.externalChatId,
            ...(msg.threadId ? { threadId: msg.threadId } : {}),
            ...(msg.messageId ? { replyToMessageId: msg.messageId } : {}),
            text: outcome.text,
          })
        } catch (error) {
          if (shortcutKey && (shortcut === 'status' || shortcut === 'timers')) {
            db.run('DELETE FROM kv_meta WHERE key = ?', shortcutKey)
          }
          throw error
        }
      }
      return { admitted: true, sessionId: session.id, shortcut: true }
    }

    if (channelDedupeKey) {
      const existingId = findExistingChannelInboxId(
        db,
        msg.channel,
        channelDedupeKey,
        msg.dedupeKey,
      )
      if (existingId) {
        return {
          admitted: false,
          reason: 'duplicate',
          inboxEventId: existingId,
        }
      }
    }

    const resolved = await resolveChannelTargetInDb({
      createChild: params.createChild,
      db,
      projects,
      sessions,
      bindings,
      msg,
      allowCreateTopic: msg.requireExistingSession !== true,
    })
    if (!resolved) return { admitted: false, reason: 'no-target' }
    const { binding, session } = resolved

    const attachments: Array<{
      blobId: string
      name: string
      mimeType?: string
      inlineOnly?: boolean
    }> = []
    const pendingBlobClaims: string[] = []
    const createdBlobIds: string[] = []
    let inserted = false
    try {
      for (const att of msg.attachments ?? []) {
        if (att.blobId) {
          const blob = blobs.get(att.blobId)
          if (!blob) {
            throw new Error(`Channel attachment blob ${att.blobId} not found`)
          }
          if (blob.sessionId !== null && blob.sessionId !== session.id) {
            throw new Error(
              `Channel attachment blob ${att.blobId} belongs to session ${blob.sessionId}, not ${session.id}`,
            )
          }
          if (blob.sessionId === null) pendingBlobClaims.push(blob.id)
          const mimeType = att.mimeType ?? blob.mimeType
          attachments.push({
            blobId: blob.id,
            name: att.name || blob.filename,
            ...(mimeType ? { mimeType } : {}),
            ...(att.inlineOnly || mimeType?.startsWith('image/')
              ? { inlineOnly: true }
              : {}),
          })
          continue
        }
        if (!adapter.fetchAttachment) continue
        const bytes = await adapter.fetchAttachment(att.ref)
        const blob = await blobs.storeInbound({
          sessionId: session.id,
          projectId: binding.projectId,
          filename: att.name,
          mimeType: att.mimeType,
          bytes,
        })
        createdBlobIds.push(blob.id)
        attachments.push({
          blobId: blob.id,
          name: att.name,
          ...(att.mimeType ? { mimeType: att.mimeType } : {}),
          ...(att.inlineOnly ? { inlineOnly: true } : {}),
        })
      }

      const passive = msg.passive === true
      const wake = msg.wake ?? !passive
      const senderIsOwner =
        getInboundSenderIsOwner(msg) ??
        (msg.senderId.startsWith('sdk:') ? true : undefined)
      const result = db.transaction(() => {
        if (channelDedupeKey) {
          const existingId = findExistingChannelInboxId(
            db,
            msg.channel,
            channelDedupeKey,
            msg.dedupeKey,
          )
          if (existingId) return { existingId }
        }
        const enqueued = enqueueInboxEvent(db, {
          sessionId: session.id,
          projectId: binding.projectId,
          source: 'channel',
          dedupeKey: channelDedupeKey,
          wake,
          passive,
          payload: {
            type: 'channel',
            channel: msg.channel,
            externalChatId: msg.externalChatId,
            kind: msg.kind,
            ...(msg.threadId ? { threadId: msg.threadId } : {}),
            ...(msg.messageId ? { messageId: msg.messageId } : {}),
            senderId: msg.senderId,
            senderName: msg.senderName,
            ...(senderIsOwner !== undefined ? { senderIsOwner } : {}),
            text: msg.text,
            ...(msg.preformatted ? { preformatted: true } : {}),
            ...(msg.rawText !== undefined ? { rawText: msg.rawText } : {}),
            ...(msg.mentioned !== undefined
              ? { mentioned: msg.mentioned }
              : {}),
            ...(msg.mentionRecipient !== undefined
              ? { mentionRecipient: msg.mentionRecipient }
              : {}),
            timestamp: msg.timestamp,
            ...(msg.clientMessageId
              ? { clientMessageId: msg.clientMessageId }
              : {}),
            ...(msg.externalMessageId
              ? { externalMessageId: msg.externalMessageId }
              : {}),
            ...(attachments.length ? { attachments } : {}),
          },
        })
        if (enqueued.inserted) {
          for (const blobId of pendingBlobClaims) {
            const claimed = db.run(
              'UPDATE blobs SET session_id = ? WHERE id = ? AND session_id IS NULL',
              session.id,
              blobId,
            )
            if (claimed.changes !== 0) continue
            const owner = db.get<{ session_id: string | null }>(
              'SELECT session_id FROM blobs WHERE id = ?',
              blobId,
            )
            if (owner?.session_id !== session.id) {
              throw new Error(
                `Channel attachment blob ${blobId} was claimed by another session during admission`,
              )
            }
          }
        }
        const hostMessageId =
          (msg.raw as { message?: { message_id?: string } } | undefined)
            ?.message?.message_id ?? msg.messageId
        if (
          enqueued.inserted &&
          msg.senderId.startsWith('sdk:') &&
          hostMessageId &&
          msg.senderName
        ) {
          persistHostPostAuthorInTx(
            db,
            msg.channel,
            hostMessageId,
            msg.senderName,
          )
        }
        if (
          enqueued.inserted &&
          wake &&
          !passive &&
          eventBus &&
          !(isRestartingSession?.(session.id) ?? false)
        ) {
          resolveWaitForInputOnUserReplyInTx(db, eventBus, {
            sessionId: session.id,
            replyText: msg.rawText ?? msg.text,
            inboxEventId: enqueued.event.id,
            decidedBy: msg.senderName,
          })
        }
        return { enqueued }
      })
      if ('existingId' in result && result.existingId) {
        return {
          admitted: false,
          reason: 'duplicate',
          inboxEventId: result.existingId,
        }
      }
      const enqueued = result.enqueued
      inserted = Boolean(enqueued?.inserted)
      if (enqueued?.inserted && enqueued.event.wake) {
        scheduleSession(session.id)
      }
      return inserted
        ? {
            admitted: true,
            sessionId: session.id,
            inboxEventId: enqueued!.event.id,
          }
        : {
            admitted: false,
            sessionId: session.id,
            inboxEventId: enqueued?.event.id,
            reason: 'duplicate',
          }
    } finally {
      if (!inserted && createdBlobIds.length > 0) {
        for (const blobId of createdBlobIds) {
          await blobs.deleteBlob(blobId).catch(() => {})
        }
      }
    }
  } finally {
    if (channelDedupeKey && inFlight) inFlight.delete(channelDedupeKey)
  }
}
