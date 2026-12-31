import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase } from '../../src/db/index.ts'
import type { ChannelAdapter, LarkTransport } from '../../src/index.ts'
import { ingestChannelMessageInRuntime } from '../../src/runtime/channel-ingress.ts'
import { VelaRuntimeEngine } from '../../src/runtime/index.ts'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    await Promise.resolve(cleanups.pop()!()).catch(() => {})
  }
})

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

async function _waitFor(
  check: () => boolean | Promise<boolean>,
  label: string,
  timeoutMs = 5000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await check()) return
    await Bun.sleep(20)
  }
  throw new Error(`Timed out waiting for: ${label}`)
}

function _makeLarkTransport(
  sentFiles: Array<{ name: string; replyToId?: string }>,
): {
  transport: LarkTransport
  topicItems: Array<{
    message_id: string
    create_time: string
    msg_type: string
    body: { content: string }
    sender: { id: string; sender_type: string }
  }>
  searchResults: Array<{
    message_id: string
    create_time: string
    msg_type: string
    body: { content: string }
    sender: { id: string; sender_type: string }
  }>
} {
  const topicItems: Array<{
    message_id: string
    create_time: string
    msg_type: string
    body: { content: string }
    sender: { id: string; sender_type: string }
  }> = []
  const searchResults: Array<{
    message_id: string
    create_time: string
    msg_type: string
    body: { content: string }
    sender: { id: string; sender_type: string }
  }> = []
  let seq = 0
  return {
    topicItems,
    searchResults,
    transport: {
      async start() {},
      async getBotId() {
        return 'ou_bot'
      },
      stop() {},
      async startTopic(messageId) {
        return {
          messageId: `topic_${++seq}_${messageId}`,
          createTime: '1',
          rootId: messageId,
          threadId: `thread_${messageId}`,
        }
      },
      async forward() {
        return { messageId: `om_fwd_${++seq}`, createTime: '1' }
      },
      async send() {
        return { messageId: `om_send_${++seq}`, createTime: '1' }
      },
      async reply() {
        return { messageId: `om_reply_${++seq}`, createTime: '1' }
      },
      async sendFile(_chatId, file, options) {
        sentFiles.push({ name: file.name, replyToId: options?.replyToId })
        return { messageId: `om_file_${++seq}`, createTime: '1' }
      },
      async sendCard() {
        return `om_card_${++seq}`
      },
      async patchCard() {},
      async addReaction() {
        return 'rx_1'
      },
      async removeReaction() {},
      async getResource() {
        throw new Error('unused')
      },
      async getSenderName() {
        return undefined
      },
      async listTopicMessages() {
        return { items: [...topicItems] }
      },
      async searchMessages() {
        return { items: searchResults }
      },
      async listMessages() {
        return []
      },
    },
  }
}

test('ingestChannelMessageInRuntime preserves caller-owned blobs on validation error and duplicate dedupeKey', async () => {
  const dir = tempDir('vela-v010-blob-preserve-')
  const db = openDatabase({ path: join(dir, 'vela.db') })
  cleanups.push(() => db.close())
  const engine = new VelaRuntimeEngine({ db, agentDir: dir })
  cleanups.push(() => engine.dispose())

  const project = engine.projects.create({
    id: 'proj-blob',
    name: 'Proj Blob',
    cwd: dir,
  })
  const session = engine.sessions.create({
    id: 'sess-blob',
    projectId: project.id,
    kind: 'hub',
    location: { environment: 'local', cwd: dir },
  })
  engine.bindings.upsert({
    channel: 'lark',
    externalId: 'oc_blob',
    kind: 'group',
    projectId: project.id,
    sessionId: session.id,
    enabled: true,
  })

  const ownedBlob = await engine.blobs.storeInbound({
    sessionId: session.id,
    projectId: project.id,
    filename: 'owned.txt',
    mimeType: 'text/plain',
    bytes: Buffer.from('keep me\n'),
  })
  const unboundBlob = await engine.blobs.storeInbound({
    filename: 'unbound.txt',
    mimeType: 'text/plain',
    bytes: Buffer.from('keep unbound\n'),
  })

  const adapter: ChannelAdapter = {
    name: 'lark',
    start: async () => {},
    stop: async () => {},
    deliver: async () => ({}),
  }

  // Validation error on second attachment must not delete the first caller-owned blob.
  await expect(
    ingestChannelMessageInRuntime({
      db,
      blobs: engine.blobs,
      projects: engine.projects,
      sessions: engine.sessions,
      bindings: engine.bindings,
      adapter,
      msg: {
        channel: 'lark',
        dedupeKey: 'err-att-1',
        externalChatId: 'oc_blob',
        kind: 'group',
        senderId: 'u1',
        senderName: 'Alice',
        text: 'fail mid-loop',
        timestamp: new Date().toISOString(),
        attachments: [
          {
            ref: ownedBlob.id,
            blobId: ownedBlob.id,
            name: 'owned.txt',
            mimeType: 'text/plain',
          },
          {
            ref: 'missing-blob-id',
            blobId: 'missing-blob-id',
            name: 'missing.txt',
          },
        ],
      },
      executeShortcut: async () => ({ text: '' }),
      scheduleSession: () => {},
    }),
  ).rejects.toThrow('missing-blob-id not found')
  expect(engine.blobs.get(ownedBlob.id)).toBeDefined()

  const first = await ingestChannelMessageInRuntime({
    db,
    blobs: engine.blobs,
    projects: engine.projects,
    sessions: engine.sessions,
    bindings: engine.bindings,
    adapter,
    msg: {
      channel: 'lark',
      dedupeKey: 'dup-blob-key',
      externalChatId: 'oc_blob',
      kind: 'group',
      senderId: 'u1',
      senderName: 'Alice',
      text: 'first admit',
      timestamp: new Date().toISOString(),
      attachments: [
        {
          ref: ownedBlob.id,
          blobId: ownedBlob.id,
          name: 'owned.txt',
          mimeType: 'text/plain',
        },
      ],
    },
    executeShortcut: async () => ({ text: '' }),
    scheduleSession: () => {},
  })
  expect(first.admitted).toBe(true)

  // Duplicate dedupeKey must not delete owned or unbound caller-supplied blobs.
  const duplicate = await ingestChannelMessageInRuntime({
    db,
    blobs: engine.blobs,
    projects: engine.projects,
    sessions: engine.sessions,
    bindings: engine.bindings,
    adapter,
    msg: {
      channel: 'lark',
      dedupeKey: 'dup-blob-key',
      externalChatId: 'oc_blob',
      kind: 'group',
      senderId: 'u1',
      senderName: 'Alice',
      text: 'duplicate admit',
      timestamp: new Date().toISOString(),
      attachments: [
        {
          ref: ownedBlob.id,
          blobId: ownedBlob.id,
          name: 'owned.txt',
          mimeType: 'text/plain',
        },
        {
          ref: unboundBlob.id,
          blobId: unboundBlob.id,
          name: 'unbound.txt',
          mimeType: 'text/plain',
        },
      ],
    },
    executeShortcut: async () => ({ text: '' }),
    scheduleSession: () => {},
  })
  expect(duplicate.admitted).toBe(false)
  expect(engine.blobs.get(ownedBlob.id)).toBeDefined()
  expect(engine.blobs.get(unboundBlob.id)).toBeDefined()
  expect(engine.blobs.get(unboundBlob.id)?.sessionId).toBeNull()
})

test('ingestChannelMessageInRuntime uses rawText for wait_for_input decision_reason', async () => {
  const dir = tempDir('vela-v010-rawtext-approval-')
  const db = openDatabase({ path: join(dir, 'vela.db') })
  cleanups.push(() => db.close())
  const engine = new VelaRuntimeEngine({ db, agentDir: dir })
  cleanups.push(() => engine.dispose())

  const project = engine.projects.create({
    id: 'proj-raw',
    name: 'Proj Raw',
    cwd: dir,
  })
  const session = engine.sessions.create({
    id: 'sess-raw',
    projectId: project.id,
    kind: 'hub',
    location: { environment: 'local', cwd: dir },
  })
  engine.bindings.upsert({
    channel: 'lark',
    externalId: 'oc_raw',
    kind: 'group',
    projectId: project.id,
    sessionId: session.id,
    enabled: true,
  })
  const runId = 'run-raw-1'
  const now = new Date().toISOString()
  db.run(
    `INSERT INTO runs (id, session_id, project_id, trigger, status, started_at, updated_at)
     VALUES (?, ?, ?, 'channel', 'waiting_human', ?, ?)`,
    runId,
    session.id,
    project.id,
    now,
    now,
  )
  db.run(
    `INSERT INTO approvals (id, session_id, run_id, tool_name, summary, input_json, status, created_at)
     VALUES (?, ?, ?, 'wait_for_input', ?, ?, 'pending', ?)`,
    'appr-raw-1',
    session.id,
    runId,
    'Proceed?',
    JSON.stringify({ question: 'Proceed?' }),
    now,
  )
  db.run(`UPDATE sessions SET state = 'waiting_human' WHERE id = ?`, session.id)

  const adapter: ChannelAdapter = {
    name: 'lark',
    start: async () => {},
    stop: async () => {},
    deliver: async () => ({}),
  }

  await ingestChannelMessageInRuntime({
    db,
    blobs: engine.blobs,
    projects: engine.projects,
    sessions: engine.sessions,
    bindings: engine.bindings,
    adapter,
    eventBus: engine.eventBus,
    msg: {
      channel: 'lark',
      dedupeKey: 'raw-reply-1',
      externalChatId: 'oc_raw',
      kind: 'group',
      senderId: 'ou_alice',
      senderName: 'Alice',
      text: 'Recent chat:\n[10:00] Bob: noise\n\nAlice: Yes, ship it',
      rawText: 'Yes, ship it',
      timestamp: new Date().toISOString(),
    },
    executeShortcut: async () => ({ text: '' }),
    scheduleSession: () => {},
  })

  const row = db.get<{ status: string; decision_reason: string | null }>(
    'SELECT status, decision_reason FROM approvals WHERE id = ?',
    'appr-raw-1',
  )
  expect(row?.status).toBe('approved')
  expect(row?.decision_reason).toBe('Yes, ship it')
})
