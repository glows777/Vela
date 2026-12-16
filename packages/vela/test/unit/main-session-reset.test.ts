import { afterEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { connectRuntime } from '../../src/daemon/client.ts'
import { desktopMainSession } from '../../src/daemon/desktop-main-session.ts'
import { startDaemonServer } from '../../src/daemon/server.ts'
import { openDatabase } from '../../src/db/sqlite.ts'
import {
  createLarkChannelAdapter,
  type LarkCard,
  type LarkHistoryMessage,
  type LarkMessageEvent,
  type LarkTransport,
} from '../../src/lark/index.ts'
import { forwardToProjectSession } from '../../src/runtime/control-ops.ts'
import type { AgentDriver } from '../../src/runtime/driver.ts'
import { questionInput } from '../../src/runtime/external-question.ts'
import { appendExternalMessageInTx } from '../../src/runtime/external-transcript.ts'
import { enqueueInboxEvent } from '../../src/runtime/inbox.ts'
import { getMainResetClient } from '../../src/runtime/main-reset.ts'
import { mainResetTipsKey } from '../../src/runtime/main-reset-tips.ts'
import { VelaRuntimeEngine } from '../../src/runtime/runtime.ts'
import { createRuntime } from '../../src/runtime-sdk.ts'
import { silentLogger } from '../../src/shared/logger.ts'
import {
  createFauxModel,
  fauxError,
  fauxHang,
  fauxText,
  fauxToolCall,
} from '../../src/testing/core/index.ts'

const cleanups: Array<() => Promise<void> | void> = []

function makeTempDir(prefix = 'v906-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function waitFor(
  check: () => boolean | Promise<boolean>,
  label: string,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await check()) return
    await Bun.sleep(15)
  }
  throw new Error(`Timed out waiting for: ${label}`)
}

function createFakeLarkTransport() {
  let onMessage: ((event: LarkMessageEvent) => void) | undefined
  const sent: Array<{
    chatId?: string
    messageId?: string
    text: string
    replyInThread?: boolean
  }> = []
  const cards: Array<{ id: string; chatId: string; card: LarkCard }> = []
  const history: LarkHistoryMessage[] = []
  const transport: LarkTransport = {
    start: async (msgHandler) => {
      onMessage = msgHandler
    },
    stop: async () => {},
    startTopic: async (messageId, title) => ({
      messageId: `topic_${messageId}`,
      rootId: messageId,
      threadId: `thread_${title}`,
      createTime: String(Date.now()),
    }),
    forward: async (messageId) => ({
      messageId: `fwd_${messageId}`,
      createTime: String(Date.now()),
    }),
    send: async (chatId, text) => {
      sent.push({ chatId, text })
      return {
        messageId: `sent_${sent.length}`,
        createTime: String(Date.now()),
      }
    },
    reply: async (messageId, text, _uuid) => {
      sent.push({ messageId, text })
      return {
        messageId: `reply_${messageId}_${sent.length}`,
        createTime: String(Date.now()),
      }
    },
    sendCard: async (chatId, card) => {
      const id = `card_${cards.length + 1}`
      cards.push({ id, chatId, card })
      return id
    },
    patchCard: async () => {},
    addReaction: async () => 'rx_1',
    removeReaction: async () => {},
    getResource: async () => Readable.from([]),
    getBotId: async () => 'ou_bot',
    getSenderName: async (id) => (id === 'ou_alice' ? 'Alice' : 'Member'),
    listMessages: async () => [...history],
    listTopicMessages: async () => ({ items: [] }),
    searchMessages: async () => ({ items: [...history] }),
  }
  return {
    transport,
    sent,
    history,
    deliver: (event: LarkMessageEvent) => onMessage?.(event),
  }
}

function larkGroupMsg(
  overrides: Partial<LarkMessageEvent['message']> = {},
  senderId = 'ou_alice',
): LarkMessageEvent {
  return {
    sender: { sender_type: 'user', sender_id: { open_id: senderId } },
    message: {
      chat_id: 'oc_group',
      chat_type: 'group',
      message_id: crypto.randomUUID(),
      create_time: String(Date.now()),
      message_type: 'text',
      content: JSON.stringify({ text: '@_user_1 hello' }),
      mentions: [{ key: '@_user_1', id: { open_id: 'ou_bot' } }],
      ...overrides,
    },
  }
}

afterEach(async () => {
  while (cleanups.length > 0) {
    await Promise.resolve(cleanups.pop()!()).catch(() => {})
  }
})

test('idle recovery preserves local and Lark project state, isolates context, keeps skip_reply silent, and surfaces failed explicit replies', async () => {
  const dir = makeTempDir()
  const otherCwd = join(dir, 'other')
  const localCwd = join(dir, 'local-proj')
  mkdirSync(otherCwd, { recursive: true })
  mkdirSync(localCwd, { recursive: true })

  const fake = createFakeLarkTransport()
  fake.history.push({
    message_id: 'om_group_hist_1',
    msg_type: 'text',
    body: {
      content: JSON.stringify({ text: 'Group timeline entry stays visible' }),
    },
    sender: { id: 'ou_alice', sender_type: 'user' },
    create_time: String(Date.now() - 60_000),
  })

  const model = createFauxModel({
    responses: [
      // 1. Local project initial turn
      fauxText('Local reply before reset'),
      // 2. Lark project failed model turn (safety refusal)
      fauxError('400 Invalid safety_identifier'),
      // 3. Lark project next explicit mention after reset
      fauxText('Recovered on same model'),
      // 4. Lark project deliberate skip_reply turn
      fauxToolCall('skip_reply', {}),
      fauxText('Suppressed after skip_reply'),
      // 5. Lark project subsequent failed explicit mention
      fauxError('400 Provider failure after recovery'),
      // 6. Lark bound topic reply
      fauxText('Topic reply preserved'),
      // 7. Local project post-reset turn
      fauxText('Fresh local reply'),
    ],
  })

  const runtime = createRuntime({
    agentDir: dir,
    defaultModel: model,
    limits: { maxRetries: 1, retryBaseMs: 0 },
    logger: silentLogger,
  })
  cleanups.push(() => runtime.dispose())

  const localProject = await runtime.projects.create({
    name: 'Local Proj',
    cwd: localCwd,
  })
  const localHubId = localProject.hubSessionId!
  const otherProject = await runtime.projects.create({
    name: 'Untouched Proj',
    cwd: otherCwd,
  })
  const otherHubId = otherProject.hubSessionId!

  const larkProject = await runtime.projects.create({
    name: 'oc_group',
    cwd: dir,
    hubSessionId: true,
  })
  const larkHubId = larkProject.hubSessionId!
  await runtime.bindings.upsert({
    channel: 'lark',
    externalId: 'oc_group',
    threadId: null,
    kind: 'group',
    projectId: larkProject.id,
    enabled: true,
    config: { readUntagged: true },
  })
  const topicSession = await runtime.sessions.create({
    projectId: larkProject.id,
    kind: 'topic',
    name: 'Existing topic',
  })
  await runtime.bindings.upsert({
    channel: 'lark',
    externalId: 'oc_group',
    threadId: 'omt_existing',
    kind: 'group',
    projectId: larkProject.id,
    sessionId: topicSession.id,
    enabled: true,
    config: { rootId: 'om_topic_root' },
  })

  await runtime.memory.save(
    {
      name: 'project-note',
      description: 'Project context',
      type: 'project',
      content: 'Keep this project memory byte-for-byte.',
    },
    { projectId: larkProject.id },
  )
  await runtime.memory.save(
    {
      name: 'global-note',
      description: 'Global context',
      type: 'user',
      content: 'Keep this global memory.',
    },
    { projectId: null },
  )
  const routine = await runtime.timers.createRoutine({
    projectId: larkProject.id,
    sessionId: larkHubId,
    message: 'Daily check',
    schedule: { time: '09:00' },
  })
  const sub = await runtime.subscriptions.create({
    projectId: larkProject.id,
    sessionId: larkHubId,
    source: 'ci',
    eventKey: 'repo#main',
  })

  const db = openDatabase({ path: join(dir, 'vela.db'), mustExist: true })
  cleanups.push(() => db.close())
  const nowIso = new Date().toISOString()
  db.run(
    `INSERT INTO worktrees (id, project_id, environment, repo_root, path, branch, base_ref, status, created_at, updated_at)
     VALUES ('wt_keep', ?, 'local', ?, ?, 'feat/keep', 'main', 'active', ?, ?)`,
    larkProject.id,
    dir,
    join(dir, 'wt-keep'),
    nowIso,
    nowIso,
  )

  const adapter = createLarkChannelAdapter({
    appId: 'ou_bot',
    owners: ['ou_alice'],
    chats: [{ id: 'oc_group', readUntagged: true }],
    transport: fake.transport,
    logger: silentLogger,
  })
  await runtime.registerChannel(adapter)

  // Local turn before reset
  await runtime.prompt(localHubId, {
    text: 'OLD_LOCAL_SECRET_MARKER before reset',
  })
  await runtime.waitForIdle(localHubId)
  const preLocalCall = model.calls[0]!

  // Seed other project turn directly to ensure untouched
  db.run(
    `INSERT INTO vela_messages (session_id, id, parent_id, seq, kind, role, content_json, created_at)
     VALUES (?, 'other-1', NULL, 1, 'message', 'user', ?, ?)`,
    otherHubId,
    JSON.stringify({ role: 'user', content: [{ type: 'text', text: 'stay' }] }),
    nowIso,
  )
  db.run(
    'UPDATE sessions SET leaf_message_id = ? WHERE id = ?',
    'other-1',
    otherHubId,
  )

  // Lark failed model turn
  const finished: Array<{
    sessionId: string
    status: string
    silent?: boolean
  }> = []
  const resetEvents: Array<{ sessionId: string }> = []
  runtime.events.subscribe((ev) => {
    if (ev.type === 'run_finished') finished.push(ev)
    if (ev.type === 'session_reset') resetEvents.push(ev)
  })
  fake.deliver(
    larkGroupMsg({
      message_id: 'om_fail_1',
      content: JSON.stringify({ text: '@_user_1 OLD_LARK_MARKER hello' }),
    }),
  )
  await waitFor(
    () =>
      finished.some((f) => f.sessionId === larkHubId && f.status === 'failed'),
    'initial failed Lark turn',
  )
  await runtime.waitForIdle(larkHubId)
  const callsBeforeRestart = model.calls.length
  const sentBeforeRestart = fake.sent.length
  const memoryBefore = await runtime.memory.list(larkProject.id)
  const projectMemPath = memoryBefore[0]!.filePath
  const projectMemBytes = readFileSync(projectMemPath)

  const mainApi = desktopMainSession(runtime)
  const preflight = await mainApi.preflight(larkHubId)
  expect(preflight.channel).toBe('lark')
  expect(preflight.status.activeRunId).toBeNull()
  expect(preflight.queuedInputs).toBe(0)
  expect(preflight.status.pendingApprovals).toBe(0)
  expect(preflight.status.runningJobs).toBe(0)
  expect(preflight.pendingFollowups).toBe(0)
  expect(preflight.hasActiveWork).toBe(false)
  expect(preflight.isFresh).toBe(false)

  // Restart Lark Main — zero extra model calls
  const restarted = await mainApi.restart(larkHubId, preflight.fingerprint)
  expect(restarted.restarted).toBe(true)
  expect(restarted.session.id).toBe(larkHubId)
  expect(restarted.session.leafMessageId).toBeNull()
  expect(restarted.droppedInboxCount).toBe(0)
  expect(restarted.heldInboxCount).toBe(0)
  expect(model.calls.length).toBe(callsBeforeRestart)
  expect(resetEvents.filter((e) => e.sessionId === larkHubId)).toHaveLength(1)

  // Single hub row & all project state preserved
  const hubRows = db.all<{ id: string }>(
    `SELECT id FROM sessions WHERE project_id = ? AND kind = 'hub'`,
    larkProject.id,
  )
  expect(hubRows.map((r) => r.id)).toEqual([larkHubId])
  expect(
    await runtime.bindings.list({ projectId: larkProject.id }),
  ).toHaveLength(2)
  expect(await runtime.timers.list({ projectId: larkProject.id })).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: routine.id, enabled: true }),
    ]),
  )
  expect(
    await runtime.subscriptions.list({ projectId: larkProject.id }),
  ).toEqual(expect.arrayContaining([expect.objectContaining({ id: sub.id })]))
  expect(
    db.get<{ id: string }>('SELECT id FROM worktrees WHERE id = ?', 'wt_keep'),
  ).toBeTruthy()
  expect(readFileSync(projectMemPath)).toEqual(projectMemBytes)
  expect((await runtime.memory.list(null)).length).toBeGreaterThanOrEqual(1)
  expect((await runtime.sessions.get(otherHubId))?.leafMessageId).toBe(
    'other-1',
  )

  // Lark group timeline still comes from adapter, while readPrevious returns DB transcript
  const adapterHistory = await runtime.sessions.messages({
    sessionId: larkHubId,
  })
  expect(
    adapterHistory.messages.some((m) =>
      m.text.includes('Group timeline entry'),
    ),
  ).toBe(true)
  const eventCountBeforeRead = db.get<{ n: number }>(
    'SELECT count(*) AS n FROM events',
  )!.n
  const prevLark = await mainApi.listPrevious(larkHubId)
  expect(prevLark.isActiveEmpty).toBe(true)
  expect(prevLark.conversations).toHaveLength(1)
  const prevLarkPage = await mainApi.readPrevious({
    sessionId: larkHubId,
    rootId: prevLark.conversations[0]!.rootId,
  })
  expect(
    prevLarkPage.messages.some((m) => m.text.includes('OLD_LARK_MARKER')),
  ).toBe(true)
  expect((await runtime.sessions.get(larkHubId))?.leafMessageId).toBeNull()
  expect(model.calls.length).toBe(callsBeforeRestart)
  expect(db.get<{ n: number }>('SELECT count(*) AS n FROM events')!.n).toBe(
    eventCountBeforeRead,
  )

  // Next explicit mention completes once with no old marker
  fake.deliver(
    larkGroupMsg({
      message_id: 'om_recover_1',
      content: JSON.stringify({ text: '@_user_1 ping after reset' }),
    }),
  )
  await waitFor(
    () => fake.sent.length === sentBeforeRestart + 1,
    'recovered Lark reply',
  )
  await runtime.waitForIdle(larkHubId)
  expect(fake.sent.at(-1)).toMatchObject({
    messageId: 'om_recover_1',
    text: 'Recovered on same model',
  })
  expect(JSON.stringify(model.calls.at(-1)?.prompt)).not.toContain(
    'OLD_LARK_MARKER',
  )

  // Deliberate skip_reply stays silent
  const finishedBeforeSkip = finished.length
  fake.deliver(
    larkGroupMsg({
      message_id: 'om_passive_skip',
      mentions: [],
      content: JSON.stringify({ text: 'casual chatter' }),
    }),
  )
  await waitFor(() => finished.length > finishedBeforeSkip, 'skip_reply turn')
  await runtime.waitForIdle(larkHubId)
  expect(fake.sent.length).toBe(sentBeforeRestart + 1)

  // Failed explicit request still surfaces #905 feedback
  const finishedBeforeFail2 = finished.length
  fake.deliver(
    larkGroupMsg({
      message_id: 'om_fail_2',
      content: JSON.stringify({ text: '@_user_1 explicit fail check' }),
    }),
  )
  await waitFor(
    () => finished.length > finishedBeforeFail2,
    'second failed turn',
  )
  await waitFor(
    () => fake.sent.length === sentBeforeRestart + 2,
    'failure notice delivered',
  )
  await runtime.waitForIdle(larkHubId)
  expect(fake.sent.at(-1)?.messageId).toBe('om_fail_2')

  // Existing topic still routes to topic session
  const finishedBeforeTopic = finished.length
  fake.deliver(
    larkGroupMsg({
      message_id: 'om_topic_1',
      thread_id: 'omt_existing',
      root_id: 'om_topic_root',
      content: JSON.stringify({ text: 'follow up in topic' }),
    }),
  )
  await waitFor(
    () =>
      finished
        .slice(finishedBeforeTopic)
        .some((f) => f.sessionId === topicSession.id),
    'topic turn finished',
  )
  await runtime.waitForIdle(topicSession.id)

  // Local restart + context isolation (system prompt & tool defs byte-identical, no old marker)
  const localPre = await mainApi.preflight(localHubId)
  expect(localPre.channel).toBe('local')
  const localRestart = await mainApi.restart(localHubId, localPre.fingerprint)
  expect(localRestart.restarted).toBe(true)
  await runtime.prompt(localHubId, { text: 'Fresh local prompt' })
  await runtime.waitForIdle(localHubId)
  const postLocalCall = model.calls.at(-1)!
  expect(JSON.stringify(postLocalCall.prompt)).not.toContain(
    'OLD_LOCAL_SECRET_MARKER',
  )
  expect(postLocalCall.tools).toEqual(preLocalCall.tools)
  expect(postLocalCall.system).toBe(preLocalCall.system)
  // Active root excluded from previous list; old root still listed
  const prevLocal = await mainApi.listPrevious(localHubId)
  expect(prevLocal.isActiveEmpty).toBe(false)
  expect(prevLocal.conversations).toHaveLength(1)
  expect(prevLocal.conversations[0]!.preview).toContain(
    'OLD_LOCAL_SECRET_MARKER',
  )
}, 20_000)

test('pending work preflight, fingerprint mismatch rejection, confirmed-set drop, and !restart semantics', async () => {
  const dir = makeTempDir()
  const model = createFauxModel({
    responses: [fauxHang(), fauxText('should not run')],
  })
  const runtime = createRuntime({
    agentDir: dir,
    defaultModel: model,
    logger: silentLogger,
  })
  cleanups.push(() => runtime.dispose())
  const project = await runtime.projects.create({ name: 'Busy', cwd: dir })
  const hubId = project.hubSessionId!
  const db = openDatabase({ path: join(dir, 'vela.db'), mustExist: true })
  cleanups.push(() => db.close())

  // Start an active hanging run + queue one pending user input
  await runtime.prompt(hubId, { text: 'Active hang prompt' })
  await waitFor(() => model.calls.length === 1, 'active run started')
  const queued = await runtime.prompt(hubId, { text: 'Queued before confirm' })
  const activeRun = db.get<{ id: string }>(
    `SELECT id FROM runs WHERE session_id = ? AND status = 'running' LIMIT 1`,
    hubId,
  )!
  const nowIso = new Date().toISOString()
  db.run(
    `INSERT INTO approvals (id, session_id, run_id, tool_name, summary, status, created_at)
     VALUES ('appr_1', ?, ?, 'bash', 'Run cmd', 'pending', ?)`,
    hubId,
    activeRun.id,
    nowIso,
  )
  db.run(
    `INSERT INTO background_jobs (id, session_id, command, command_head, status, started_at, updated_at)
     VALUES ('job_1', ?, 'sleep 60', 'sleep', 'running', ?, ?)`,
    hubId,
    nowIso,
    nowIso,
  )
  await runtime.timers.createFollowup({
    projectId: project.id,
    sessionId: hubId,
    fireAt: new Date(Date.now() + 60_000).toISOString(),
    message: 'Check later',
  })
  const routine = await runtime.timers.createRoutine({
    projectId: project.id,
    sessionId: hubId,
    message: 'Keep routine',
    schedule: { time: '10:00' },
  })
  db.run(
    'UPDATE sessions SET external_session_id = ? WHERE id = ?',
    'ext-sess-old',
    hubId,
  )
  db.run(
    `INSERT INTO kv_meta (key, value_json, updated_at) VALUES (?, '"n1"', ?), (?, '"plan"', ?)`,
    `native-session:${hubId}`,
    nowIso,
    `external-mode:${hubId}`,
    nowIso,
  )

  const mainApi = desktopMainSession(runtime)
  const stalePre = await mainApi.preflight(hubId)
  expect(stalePre.status.activeRunId).toBe(activeRun.id)
  expect(stalePre.queuedInputs).toBeGreaterThanOrEqual(2)
  expect(stalePre.status.pendingApprovals).toBe(1)
  expect(stalePre.status.runningJobs).toBe(1)
  expect(stalePre.pendingFollowups).toBe(1)
  expect(stalePre.hasActiveWork).toBe(true)

  // New input arrives between dialog open and confirm -> fingerprint mismatch rejects with no mutation
  const lateBeforeConfirm = await runtime.prompt(hubId, {
    text: 'Arrived while dialog open',
  })
  await expect(mainApi.restart(hubId, stalePre.fingerprint)).rejects.toThrow(
    'Main session changed. Review again.',
  )
  expect(
    db.get<{ status: string }>(
      'SELECT status FROM runs WHERE id = ?',
      activeRun.id,
    )?.status,
  ).toBe('running')
  expect(
    db.get<{ status: string }>(
      'SELECT status FROM inbox_events WHERE id = ?',
      lateBeforeConfirm.eventId,
    )?.status,
  ).toBe('pending')

  // Refresh preflight and confirm -> stops run, drops confirmed set, cancels approval/followup/job, keeps routine
  const freshPre = await mainApi.preflight(hubId)
  expect(freshPre.pendingInboxIds).toContain(queued.eventId)
  expect(freshPre.pendingInboxIds).toContain(lateBeforeConfirm.eventId)
  const res = await mainApi.restart(hubId, freshPre.fingerprint)
  expect(res.restarted).toBe(true)
  expect(res.droppedInboxIds).toContain(queued.eventId)
  expect(res.droppedInboxIds).toContain(lateBeforeConfirm.eventId)
  expect(res.droppedInboxCount).toBe(res.droppedInboxIds.length)
  expect(res.heldInboxCount).toBe(0)
  expect(
    db.get<{ status: string }>(
      'SELECT status FROM approvals WHERE id = ?',
      'appr_1',
    )?.status,
  ).toBe('cancelled')
  expect(
    db.get<{ status: string }>(
      'SELECT status FROM background_jobs WHERE id = ?',
      'job_1',
    )?.status,
  ).not.toBe('running')
  const timers = await runtime.timers.list({ projectId: project.id })
  expect(timers.filter((t) => t.kind === 'followup' && t.enabled)).toHaveLength(
    0,
  )
  expect(timers.find((t) => t.id === routine.id)?.enabled).toBe(true)
  expect(res.session.externalSessionId).toBeNull()
  expect(
    db.get('SELECT 1 FROM kv_meta WHERE key = ?', `native-session:${hubId}`),
  ).toBeUndefined()
  expect(
    db.get('SELECT 1 FROM kv_meta WHERE key = ?', `external-mode:${hubId}`),
  ).toBeUndefined()

  // !restart keeps its existing semantics (drops all pending/processing without Desktop gate) and records tip
  db.run(
    `INSERT INTO vela_messages (session_id, id, parent_id, seq, kind, role, content_json, created_at)
     VALUES (?, 'msg-bang', NULL, 99, 'message', 'user', ?, ?)`,
    hubId,
    JSON.stringify({
      role: 'user',
      content: [{ type: 'text', text: 'before bang' }],
    }),
    new Date().toISOString(),
  )
  db.run(
    'UPDATE sessions SET leaf_message_id = ? WHERE id = ?',
    'msg-bang',
    hubId,
  )
  const pendingForBang = enqueueInboxEvent(db, {
    sessionId: hubId,
    projectId: project.id,
    source: 'user',
    wake: false,
    payload: { type: 'user', text: 'dropped by !restart' },
  })
  await runtime.sessions.reset(hubId)
  expect(
    db.get<{ status: string }>(
      'SELECT status FROM inbox_events WHERE id = ?',
      pendingForBang.event.id,
    )?.status,
  ).toBe('dropped')
  const tipsRow = db.get<{ value_json: string }>(
    'SELECT value_json FROM kv_meta WHERE key = ?',
    mainResetTipsKey(hubId),
  )
  expect(JSON.parse(tipsRow!.value_json).at(-1)?.leafId).toBe('msg-bang')
}, 15_000)

test('paused driver close holds post-confirm Lark mention, skips old wait_for_input, drops only confirmed input, and clears gate before leaveStop resume', async () => {
  const dir = makeTempDir()
  const db = openDatabase({ path: join(dir, 'vela.db') })
  cleanups.push(() => db.close())

  const closeEntered = deferred<void>()
  const releaseClose = deferred<void>()
  let restartingStateAtWake: boolean | undefined
  const seenPrompts: Array<{
    text: string
    hadOldLeaf: boolean
    runId: string
  }> = []
  let replySeq = 0

  const fakeDriver: AgentDriver = {
    name: 'mock',
    capabilities: {
      steer: false,
      recovery: 'turn',
      executionEnv: 'self',
      approval: false,
    },
    async runTurn(req) {
      const text = req.inputs
        .map((i) => String(i.payload.text ?? ''))
        .join('\n')
      const row = db.get<{ leaf_message_id: string | null }>(
        'SELECT leaf_message_id FROM sessions WHERE id = ?',
        req.sessionId,
      )
      seenPrompts.push({
        text,
        hadOldLeaf: row?.leaf_message_id !== null,
        runId: req.runId,
      })
      replySeq += 1
      const userMsgId = `u-${replySeq}`
      const asstMsgId = `a-${replySeq}`
      db.transaction(() => {
        appendExternalMessageInTx(db, req, userMsgId, {
          role: 'user',
          content: [{ type: 'text', text }],
        })
        appendExternalMessageInTx(db, req, asstMsgId, {
          role: 'assistant',
          content: [{ type: 'text', text: `Reply #${replySeq}: ${text}` }],
        })
      })
      return {
        status: 'completed',
        replyText: `Reply #${replySeq}: ${text}`,
      }
    },
  }

  let captureWakeGate = false
  let engine!: VelaRuntimeEngine
  engine = new VelaRuntimeEngine({
    db,
    agentDir: dir,
    drivers: [fakeDriver],
    resolveDriver: () => 'mock',
    onRestartSession: async () => {
      closeEntered.resolve()
      await releaseClose.promise
    },
    logger: silentLogger,
  })
  cleanups.push(() => engine.dispose())

  const origSchedule = engine.scheduleSession.bind(engine)
  engine.scheduleSession = (sid: string) => {
    if (captureWakeGate && !engine.admission.isStopping(sid)) {
      restartingStateAtWake = engine.admission.isRestarting(sid)
    }
    return origSchedule(sid)
  }

  const fake = createFakeLarkTransport()
  let adapterCtx!: import('../../src/runtime/channels.ts').ChannelAdapterContext
  await engine.registerChannel({
    name: 'lark',
    start: async (ctx) => {
      adapterCtx = ctx
    },
    stop: async () => {},
    deliver: async (msg) => {
      fake.sent.push({
        chatId: msg.externalChatId,
        messageId: msg.replyToMessageId,
        text: msg.text,
      })
      return {
        delivered: true,
        externalMessageId: `out_${fake.sent.length}`,
      }
    },
  })

  const project = engine.projects.create({
    name: 'LarkGate',
    cwd: dir,
    defaultDriver: 'mock',
    hubSessionId: true,
  })
  const hubId = project.hubSessionId!
  engine.bindings.upsert({
    channel: 'lark',
    externalId: 'oc_group',
    threadId: null,
    kind: 'group',
    projectId: project.id,
    enabled: true,
  })

  // Mention 1 before confirm completes normally with 1 reply
  const r1 = await adapterCtx.ingestWithReceipt!({
    channel: 'lark',
    externalChatId: 'oc_group',
    kind: 'group',
    senderId: 'ou_alice',
    senderName: 'Alice',
    messageId: 'om_1',
    dedupeKey: 'om_1',
    text: 'mention-1-before',
    mentioned: true,
    timestamp: new Date().toISOString(),
  })
  expect(r1.admitted).toBe(true)
  await waitFor(() => fake.sent.length === 1, 'mention 1 reply')
  await engine.waitForIdle(hubId)

  // Seed one confirmed queued input (non-waking so it stays pending at preflight)
  const confirmedQueued = enqueueInboxEvent(db, {
    sessionId: hubId,
    projectId: project.id,
    source: 'channel',
    wake: false,
    payload: { type: 'channel', text: 'confirmed-queued-before-confirm' },
  })
  const mainApi = getMainResetClient(engine)!
  const pre = await mainApi.preflight(hubId)
  expect(pre.pendingInboxIds).toEqual([confirmedQueued.event.id])

  // Start restart; wait until driver close is paused
  const restartPromise = mainApi.restart(hubId, pre.fingerprint)
  await closeEntered.promise

  // Mention 2 arrives while driver close is paused
  const r2 = await adapterCtx.ingestWithReceipt!({
    channel: 'lark',
    externalChatId: 'oc_group',
    kind: 'group',
    senderId: 'ou_alice',
    senderName: 'Alice',
    messageId: 'om_2',
    dedupeKey: 'om_2',
    text: 'mention-2-during-close',
    mentioned: true,
    timestamp: new Date().toISOString(),
  })
  expect(r2.admitted).toBe(true)
  const m2Id = r2.inboxEventId!
  expect(
    db.get<{ status: string }>(
      'SELECT status FROM inbox_events WHERE id = ?',
      m2Id,
    )?.status,
  ).toBe('pending')
  // Old Main did not run mention 2
  expect(seenPrompts).toHaveLength(1)

  captureWakeGate = true
  releaseClose.resolve()

  const result = await restartPromise
  expect(result.restarted).toBe(true)
  expect(result.droppedInboxIds).toEqual([confirmedQueued.event.id])
  expect(result.droppedInboxCount).toBe(1)
  expect(result.heldInboxIds).toEqual([m2Id])
  expect(result.heldInboxCount).toBe(1)
  expect(restartingStateAtWake).toBe(false)

  await waitFor(() => fake.sent.length === 2, 'mention 2 reply on new Main')
  await engine.waitForIdle(hubId)
  expect(seenPrompts).toHaveLength(2)
  expect(seenPrompts[1]).toMatchObject({
    text: 'mention-2-during-close',
    hadOldLeaf: false,
  })
  expect(
    db.get<{ status: string }>(
      'SELECT status FROM inbox_events WHERE id = ?',
      m2Id,
    )?.status,
  ).toBe('done')
  expect(
    db
      .all<{ id: string }>(
        `SELECT id FROM inbox_events WHERE session_id = ? AND status = 'dropped'`,
        hubId,
      )
      .map((r) => r.id),
  ).toEqual([confirmedQueued.event.id])
  expect(
    fake.sent.filter((s) => s.text.includes('mention-1-before')),
  ).toHaveLength(1)
  expect(
    fake.sent.filter((s) => s.text.includes('mention-2-during-close')),
  ).toHaveLength(1)

  // Phase 2: while stopSession is still aborting a waiting_human run with a native
  // wait_for_input approval, a post-confirm mention must NOT resolve the old question
  // or be marked done; stopSession cancels the old approval and the new Main runs it once.
  const nowIso = new Date().toISOString()
  db.run(
    `INSERT INTO runs (id, session_id, project_id, driver, trigger, status, started_at, updated_at)
     VALUES ('run_old_wait', ?, ?, 'mock', 'channel', 'waiting_human', ?, ?)`,
    hubId,
    project.id,
    nowIso,
    nowIso,
  )
  db.run(
    `INSERT INTO approvals (id, session_id, run_id, tool_name, summary, input_json, status, created_at)
     VALUES ('appr_old_wait', ?, 'run_old_wait', 'wait_for_input', 'Old question?', ?, 'pending', ?)`,
    hubId,
    JSON.stringify(
      questionInput({
        kind: 'input',
        request: { id: 'q1' },
        fields: [
          {
            key: 'ans',
            question: 'Old question?',
            type: 'string',
            required: true,
          },
        ],
        index: 0,
        group: 'g1',
        answers: {},
      }),
    ),
    nowIso,
  )
  const stopEntered = deferred<void>()
  const releaseStop = deferred<void>()
  const origStop = engine.stopSession.bind(engine)
  engine.stopSession = async (...args) => {
    stopEntered.resolve()
    await releaseStop.promise
    return origStop(...args)
  }
  const pre2 = await mainApi.preflight(hubId)
  expect(pre2.status.pendingApprovals).toBe(1)
  const restart2Promise = mainApi.restart(hubId, pre2.fingerprint)
  await stopEntered.promise

  const r3 = await adapterCtx.ingestWithReceipt!({
    channel: 'lark',
    externalChatId: 'oc_group',
    kind: 'group',
    senderId: 'ou_alice',
    senderName: 'Alice',
    messageId: 'om_3',
    dedupeKey: 'om_3',
    text: 'mention-3-during-wait-stop',
    mentioned: true,
    timestamp: new Date().toISOString(),
  })
  expect(r3.admitted).toBe(true)
  expect(
    db.get<{ status: string }>(
      'SELECT status FROM inbox_events WHERE id = ?',
      r3.inboxEventId!,
    )?.status,
  ).toBe('pending')
  expect(
    db.get<{ status: string }>(
      'SELECT status FROM approvals WHERE id = ?',
      'appr_old_wait',
    )?.status,
  ).toBe('pending')

  releaseStop.resolve()
  const res2 = await restart2Promise
  expect(res2.restarted).toBe(true)
  expect(res2.heldInboxIds).toEqual([r3.inboxEventId!])
  expect(
    db.get<{ status: string }>(
      'SELECT status FROM approvals WHERE id = ?',
      'appr_old_wait',
    )?.status,
  ).toBe('cancelled')
  await waitFor(() => fake.sent.length === 3, 'mention 3 reply on new Main')
  await engine.waitForIdle(hubId)
  expect(seenPrompts[2]).toMatchObject({
    text: 'mention-3-during-wait-stop',
    hadOldLeaf: false,
  })
}, 15_000)

test('failure before reset keeps old hub usable and releases held input to it', async () => {
  const dir = makeTempDir()
  const db = openDatabase({ path: join(dir, 'vela.db') })
  cleanups.push(() => db.close())

  const closeEntered = deferred<void>()
  const releaseClose = deferred<void>()
  let restartingAtWake: boolean | undefined
  const seen: Array<{ text: string; leafBefore: string | null }> = []

  const fakeDriver: AgentDriver = {
    name: 'mock',
    capabilities: {
      steer: false,
      recovery: 'turn',
      executionEnv: 'self',
      approval: false,
    },
    async runTurn(req) {
      const leafBefore =
        db.get<{ leaf_message_id: string | null }>(
          'SELECT leaf_message_id FROM sessions WHERE id = ?',
          req.sessionId,
        )?.leaf_message_id ?? null
      const text = req.inputs
        .map((i) => String(i.payload.text ?? ''))
        .join('\n')
      seen.push({ text, leafBefore })
      db.transaction(() => {
        appendExternalMessageInTx(db, req, `u-${seen.length}`, {
          role: 'user',
          content: [{ type: 'text', text }],
        })
      })
      return { status: 'completed', replyText: `ok:${text}` }
    },
  }

  let captureWake = false
  const engine = new VelaRuntimeEngine({
    db,
    agentDir: dir,
    drivers: [fakeDriver],
    resolveDriver: () => 'mock',
    onRestartSession: async () => {
      closeEntered.resolve()
      await releaseClose.promise
      throw new Error('Driver close failed')
    },
    logger: silentLogger,
  })
  cleanups.push(() => engine.dispose())
  const origSchedule = engine.scheduleSession.bind(engine)
  engine.scheduleSession = (sid: string) => {
    if (captureWake && !engine.admission.isStopping(sid)) {
      restartingAtWake = engine.admission.isRestarting(sid)
    }
    return origSchedule(sid)
  }

  const project = engine.projects.create({
    name: 'FailReset',
    cwd: dir,
    defaultDriver: 'mock',
  })
  const hubId = project.hubSessionId!
  engine.submitPrompt({ sessionId: hubId, text: 'initial-turn' })
  await engine.waitForIdle(hubId)
  const leafBefore = engine.sessions.get(hubId)!.leafMessageId!
  expect(leafBefore).toBe('u-1')

  const mainApi = getMainResetClient(engine)!
  const pre = await mainApi.preflight(hubId)
  const restartPromise = mainApi.restart(hubId, pre.fingerprint)
  await closeEntered.promise

  // Submit held input while paused
  engine.submitPrompt({ sessionId: hubId, text: 'held-during-failed-restart' })
  expect(seen).toHaveLength(1)

  captureWake = true
  releaseClose.resolve()
  await expect(restartPromise).rejects.toThrow('Driver close failed')
  expect(restartingAtWake).toBe(false)
  expect(engine.admission.isRestarting(hubId)).toBe(false)

  await engine.waitForIdle(hubId)
  expect(seen).toEqual([
    { text: 'initial-turn', leafBefore: null },
    { text: 'held-during-failed-restart', leafBefore: 'u-1' },
  ])
  expect(
    db.all(
      `SELECT 1 FROM events WHERE session_id = ? AND type = 'session_reset'`,
      hubId,
    ),
  ).toHaveLength(0)
  expect(
    db.get('SELECT 1 FROM kv_meta WHERE key = ?', mainResetTipsKey(hubId)),
  ).toBeUndefined()

  // Live external owner also refuses restart without mutating leaf or dropping input
  const nowIso = new Date().toISOString()
  db.run(
    `INSERT INTO runs (id, session_id, project_id, driver, trigger, status, owner_token, started_at, updated_at)
     VALUES ('ext-run', ?, ?, 'mock', 'user', 'running', ?, ?, ?)`,
    hubId,
    project.id,
    `11111111-1111-1111-1111-111111111111:${process.ppid}:ext-live`,
    nowIso,
    nowIso,
  )
  const preExt = await mainApi.preflight(hubId)
  await expect(mainApi.restart(hubId, preExt.fingerprint)).rejects.toThrow(
    /live worker/i,
  )
  expect(engine.sessions.get(hubId)?.leafMessageId).toBe('u-2')
  expect(engine.admission.isRestarting(hubId)).toBe(false)
}, 15_000)

test('daemon IPC serializes concurrent restarts, stays idempotent when fresh, and rejects non-Main or disagreeing targets', async () => {
  const dir = makeTempDir('vd906-')
  const server = await startDaemonServer({
    agentDir: dir,
    registerSignalHandlers: false,
    enableWebhooks: false,
    enableLark: false,
    defaultModel: createFauxModel({ responses: [fauxText('hi')] }),
    logger: silentLogger,
  })
  cleanups.push(() => server.close('test'))

  const client1 = await connectRuntime({
    agentDir: dir,
    socketPath: server.socketPath,
    autoStart: false,
  })
  cleanups.push(() => client1.dispose())
  const client2 = await connectRuntime({
    agentDir: dir,
    socketPath: server.socketPath,
    autoStart: false,
  })
  cleanups.push(() => client2.dispose())

  const project = await client1.projects.create({
    name: 'DaemonProj',
    cwd: dir,
  })
  const hubId = project.hubSessionId!
  await client1.prompt(hubId, { text: 'seed daemon turn' })
  await client1.waitForIdle(hubId)

  const api1 = desktopMainSession(client1)
  const api2 = desktopMainSession(client2)
  const pre = await api1.preflight(hubId)
  const [res1, res2] = await Promise.all([
    api1.restart(hubId, pre.fingerprint),
    api2.restart(hubId, pre.fingerprint),
  ])
  expect([res1.restarted, res2.restarted].sort()).toEqual([false, true])

  const events = await client1.events.list({
    sessionId: hubId,
    types: ['session_reset'],
  })
  expect(events).toHaveLength(1)

  // Already fresh returns restarted: false without a second session_reset
  const freshPre = await api1.preflight(hubId)
  expect(freshPre.isFresh).toBe(true)
  const res3 = await api1.restart(hubId, freshPre.fingerprint)
  expect(res3.restarted).toBe(false)
  expect(
    await client1.events.list({ sessionId: hubId, types: ['session_reset'] }),
  ).toHaveLength(1)

  // Non-Main targets rejected across all 4 RPCs
  const thread = await client1.sessions.create({
    projectId: project.id,
    kind: 'work',
  })
  const quick = await client1.sessions.create({ projectId: null, kind: 'chat' })
  const topic = await client1.sessions.create({
    projectId: project.id,
    kind: 'topic',
  })
  for (const badId of ['does-not-exist', thread.id, quick.id, topic.id]) {
    await expect(api1.preflight(badId)).rejects.toThrow()
    await expect(api1.restart(badId, 'any')).rejects.toThrow()
    await expect(api1.listPrevious(badId)).rejects.toThrow()
    await expect(
      api1.readPrevious({ sessionId: badId, rootId: 'r' }),
    ).rejects.toThrow()
  }

  // Disagreement between Lark root.sessionId and project.hubSessionId rejected
  const larkProj = await client1.projects.create({
    name: 'oc_disagree',
    cwd: dir,
    hubSessionId: true,
  })
  const altHub = await client1.sessions.create({
    projectId: larkProj.id,
    kind: 'hub',
  })
  await client1.bindings.upsert({
    channel: 'lark',
    externalId: 'oc_disagree',
    threadId: null,
    kind: 'group',
    projectId: larkProj.id,
    sessionId: altHub.id,
    enabled: true,
  })
  await expect(api1.preflight(larkProj.hubSessionId!)).rejects.toThrow(
    /disagree/i,
  )
  await expect(api1.preflight(altHub.id)).rejects.toThrow(/disagree/i)

  // Disconnecting one client leaves old hub usable and retryable
  await client2.dispose()
  expect((await client1.sessions.get(hubId))?.id).toBe(hubId)
}, 15_000)

test('B -> A branch navigation records exact tip, legacy root lists all branches equally, external mirror works, and delete cleans kv_meta', async () => {
  const dir = makeTempDir()
  const model = createFauxModel({
    responses: [
      fauxText('Answer A'),
      fauxText('Answer B'),
      fauxText('Answer on new Main'),
    ],
  })
  const runtime = createRuntime({
    agentDir: dir,
    defaultModel: model,
    logger: silentLogger,
  })
  cleanups.push(() => runtime.dispose())
  const project = await runtime.projects.create({ name: 'Branches', cwd: dir })
  const hubId = project.hubSessionId!
  const db = openDatabase({ path: join(dir, 'vela.db'), mustExist: true })
  cleanups.push(() => db.close())

  // Write root + branch A
  await runtime.prompt(hubId, { text: 'Question branch A' })
  await runtime.waitForIdle(hubId)
  const msgsA = (await runtime.sessions.messages({ sessionId: hubId })).messages
  const rootUser = msgsA[0]!
  const tipA = msgsA.at(-1)!
  expect(tipA.text).toContain('Answer A')

  // Navigate to rootUser and create branch B
  await runtime.sessions.navigateTree(hubId, rootUser.id, { exact: true })
  await runtime.prompt(hubId, { text: 'Follow-up branch B' })
  await runtime.waitForIdle(hubId)
  const tipB = (await runtime.sessions.get(hubId))!.leafMessageId!
  expect(tipB).not.toBe(tipA.id)

  // Switch back B -> A with exact: true; verify DB leaf is A, not B
  await runtime.sessions.navigateTree(hubId, tipA.id, { exact: true })
  expect((await runtime.sessions.get(hubId))!.leafMessageId).toBe(tipA.id)

  const mainApi = desktopMainSession(runtime)
  const pre = await mainApi.preflight(hubId)
  await mainApi.restart(hubId, pre.fingerprint)
  expect((await runtime.sessions.get(hubId))!.leafMessageId).toBeNull()

  const listed = await mainApi.listPrevious(hubId)
  expect(listed.conversations).toHaveLength(1)
  const conv = listed.conversations[0]!
  expect(conv.rootId).toBe(rootUser.id)
  expect(conv.hasRecordedTip).toBe(true)
  expect(conv.recordedTipId).toBe(tipA.id)
  expect(conv.branches.map((b) => [b.tipId, b.isRecordedTip])).toEqual([
    [tipA.id, true],
    [tipB, false],
  ])

  // Default read opens branch A; explicit tipId opens branch B; leaf stays NULL
  const defaultPage = await mainApi.readPrevious({
    sessionId: hubId,
    rootId: rootUser.id,
  })
  expect(defaultPage.tipId).toBe(tipA.id)
  expect(defaultPage.messages.map((m) => m.text).join('\n')).toContain(
    'Answer A',
  )
  expect(defaultPage.messages.map((m) => m.text).join('\n')).not.toContain(
    'Answer B',
  )
  const branchBPage = await mainApi.readPrevious({
    sessionId: hubId,
    rootId: rootUser.id,
    tipId: tipB,
  })
  expect(branchBPage.messages.map((m) => m.text).join('\n')).toContain(
    'Answer B',
  )
  expect((await runtime.sessions.get(hubId))!.leafMessageId).toBeNull()

  // New Main model request contains zero old root text
  await runtime.prompt(hubId, { text: 'Brand new root question' })
  await runtime.waitForIdle(hubId)
  const newPromptJson = JSON.stringify(model.calls.at(-1)?.prompt)
  expect(newPromptJson).not.toContain('Question branch A')
  expect(newPromptJson).not.toContain('Follow-up branch B')
  expect(newPromptJson).not.toContain('Answer A')
  expect(newPromptJson).not.toContain('Answer B')

  // Legacy root with no recorded tip
  const legacyTime = new Date(Date.now() - 10_000).toISOString()
  db.run(
    `INSERT INTO vela_messages (session_id, id, parent_id, seq, kind, role, content_json, created_at)
     VALUES (?, 'leg-r', NULL, 200, 'message', 'user', ?, ?),
            (?, 'leg-a', 'leg-r', 201, 'message', 'assistant', ?, ?),
            (?, 'leg-b', 'leg-r', 202, 'message', 'assistant', ?, ?)`,
    hubId,
    JSON.stringify({
      role: 'user',
      content: [{ type: 'text', text: 'Legacy root' }],
    }),
    legacyTime,
    hubId,
    JSON.stringify({
      role: 'assistant',
      content: [{ type: 'text', text: 'Legacy branch A' }],
    }),
    legacyTime,
    hubId,
    JSON.stringify({
      role: 'assistant',
      content: [{ type: 'text', text: 'Legacy branch B' }],
    }),
    legacyTime,
  )
  const afterLegacy = await mainApi.listPrevious(hubId)
  const legacy = afterLegacy.conversations.find((c) => c.rootId === 'leg-r')!
  expect(legacy.hasRecordedTip).toBe(false)
  expect(legacy.recordedTipId).toBeNull()
  expect(legacy.branches.map((b) => [b.tipId, b.isRecordedTip])).toEqual([
    ['leg-a', false],
    ['leg-b', false],
  ])
  const legacyDefault = await mainApi.readPrevious({
    sessionId: hubId,
    rootId: 'leg-r',
  })
  expect(legacyDefault.tipId).toBeNull()
  expect(legacyDefault.messages).toEqual([])
  expect(
    (
      await mainApi.readPrevious({
        sessionId: hubId,
        rootId: 'leg-r',
        tipId: 'leg-b',
      })
    ).messages.map((m) => m.text),
  ).toEqual(['Legacy root', 'Legacy branch B'])

  // Active root refused in readPrevious
  const activeLeaf = (await runtime.sessions.get(hubId))!.leafMessageId!
  const activeMsgs = (await runtime.sessions.messages({ sessionId: hubId }))
    .messages
  expect(activeLeaf).toBeTruthy()
  await expect(
    mainApi.readPrevious({ sessionId: hubId, rootId: activeMsgs[0]!.id }),
  ).rejects.toThrow(/active Main conversation/i)

  // External-driver mirror rows read cleanly with zero native driver startup
  const extProj = await runtime.projects.create({ name: 'ExtProj', cwd: dir })
  const extHub = extProj.hubSessionId!
  db.run(
    `UPDATE sessions SET driver = 'codex', external_session_id = 'codex-1' WHERE id = ?`,
    extHub,
  )
  db.run(
    `INSERT INTO runs (id, session_id, project_id, driver, trigger, status, started_at, updated_at)
     VALUES ('run-ext', ?, ?, 'codex', 'user', 'completed', ?, ?)`,
    extHub,
    extProj.id,
    legacyTime,
    legacyTime,
  )
  db.transaction(() => {
    appendExternalMessageInTx(
      db,
      { sessionId: extHub, runId: 'run-ext', onEvent: () => {} },
      'ext-u1',
      { role: 'user', content: [{ type: 'text', text: 'Run codex check' }] },
    )
    appendExternalMessageInTx(
      db,
      { sessionId: extHub, runId: 'run-ext', onEvent: () => {} },
      'ext-a1',
      { role: 'assistant', content: [{ type: 'text', text: 'Codex done' }] },
      {
        nativePart: { final: true },
        durationMs: 420,
        tools: [{ id: 'tc-1', name: 'shell', status: 'done' }],
      },
    )
  })
  const extPre = await mainApi.preflight(extHub)
  await mainApi.restart(extHub, extPre.fingerprint)
  expect((await runtime.sessions.get(extHub))?.externalSessionId).toBeNull()
  const extList = await mainApi.listPrevious(extHub)
  expect(extList.conversations).toHaveLength(1)
  const extPage = await mainApi.readPrevious({
    sessionId: extHub,
    rootId: 'ext-u1',
  })
  expect(extPage.messages[1]?.details).toMatchObject({
    nativePart: { final: true },
    durationMs: 420,
  })

  // kv_meta cleanup on session delete
  expect(
    db.get('SELECT 1 FROM kv_meta WHERE key = ?', mainResetTipsKey(hubId)),
  ).toBeTruthy()
  await runtime.sessions.delete(hubId)
  expect(
    db.get('SELECT 1 FROM kv_meta WHERE key = ?', mainResetTipsKey(hubId)),
  ).toBeUndefined()
}, 20_000)

test('malformed main_reset_tips kv_meta degrades to unrecorded tip without wedging reset or reads', async () => {
  const dir = makeTempDir()
  const model = createFauxModel({
    responses: [fauxText('First reply'), fauxText('Second reply')],
  })
  const runtime = createRuntime({
    agentDir: dir,
    defaultModel: model,
    logger: silentLogger,
  })
  cleanups.push(() => runtime.dispose())
  const project = await runtime.projects.create({
    name: 'CorruptMeta',
    cwd: dir,
  })
  const hubId = project.hubSessionId!
  const db = openDatabase({ path: join(dir, 'vela.db'), mustExist: true })
  cleanups.push(() => db.close())
  const mainApi = desktopMainSession(runtime)

  await runtime.prompt(hubId, { text: 'Root 1 prompt' })
  await runtime.waitForIdle(hubId)
  const root1Msgs = (await runtime.sessions.messages({ sessionId: hubId }))
    .messages
  const pre1 = await mainApi.preflight(hubId)
  await mainApi.restart(hubId, pre1.fingerprint)

  for (const badValue of ['{not-valid-json', '{"not":"an-array"}', '42']) {
    db.run(
      'UPDATE kv_meta SET value_json = ? WHERE key = ?',
      badValue,
      mainResetTipsKey(hubId),
    )
    const listed = await mainApi.listPrevious(hubId)
    expect(listed.conversations).toHaveLength(1)
    expect(listed.conversations[0]?.hasRecordedTip).toBe(false)
    expect(listed.conversations[0]?.recordedTipId).toBeNull()
    const page = await mainApi.readPrevious({
      sessionId: hubId,
      rootId: root1Msgs[0]!.id,
    })
    expect(page.tipId).toBeNull()
    expect(page.hasRecordedTip).toBe(false)
  }

  // Starting a new root and resetting recovers by replacing corrupt metadata with the new tip
  await runtime.prompt(hubId, { text: 'Root 2 prompt' })
  await runtime.waitForIdle(hubId)
  const leaf2 = (await runtime.sessions.get(hubId))!.leafMessageId!
  const pre2 = await mainApi.preflight(hubId)
  const res2 = await mainApi.restart(hubId, pre2.fingerprint)
  expect(res2.restarted).toBe(true)
  const stored = db.get<{ value_json: string }>(
    'SELECT value_json FROM kv_meta WHERE key = ?',
    mainResetTipsKey(hubId),
  )
  const parsed = JSON.parse(stored!.value_json) as Array<{ leafId: string }>
  expect(parsed.map((t) => t.leafId)).toEqual([leaf2])
}, 15_000)

test('concurrent !restart / sessions.reset is rejected during restart without dropping held inputs, and session_forward skips wait_for_input', async () => {
  const dir = makeTempDir()
  const db = openDatabase({ path: join(dir, 'vela.db') })
  cleanups.push(() => db.close())

  const closeEntered = deferred<void>()
  const releaseClose = deferred<void>()
  const seen: string[] = []
  const fakeDriver: AgentDriver = {
    name: 'mock',
    capabilities: {
      steer: false,
      recovery: 'turn',
      executionEnv: 'self',
      approval: false,
    },
    async runTurn(req) {
      const text = req.inputs
        .map((i) => String(i.payload.text ?? ''))
        .join('\n')
      seen.push(text)
      db.transaction(() => {
        appendExternalMessageInTx(db, req, `m-${seen.length}`, {
          role: 'user',
          content: [{ type: 'text', text }],
        })
      })
      return { status: 'completed', replyText: `ok:${text}` }
    },
  }
  const engine = new VelaRuntimeEngine({
    db,
    agentDir: dir,
    drivers: [fakeDriver],
    resolveDriver: () => 'mock',
    onRestartSession: async () => {
      closeEntered.resolve()
      await releaseClose.promise
    },
    logger: silentLogger,
  })
  cleanups.push(() => engine.dispose())

  let adapterCtx!: import('../../src/runtime/channels.ts').ChannelAdapterContext
  await engine.registerChannel({
    name: 'lark',
    start: async (ctx) => {
      adapterCtx = ctx
    },
    stop: async () => {},
    deliver: async () => ({ delivered: true, externalMessageId: 'out' }),
  })
  const project = engine.projects.create({
    name: 'ConcurrentReset',
    cwd: dir,
    defaultDriver: 'mock',
    hubSessionId: true,
  })
  const hubId = project.hubSessionId!
  const topic = engine.sessions.create({ projectId: project.id, kind: 'topic' })
  engine.bindings.upsert({
    channel: 'lark',
    externalId: 'oc_race',
    threadId: null,
    kind: 'group',
    projectId: project.id,
    sessionId: hubId,
    enabled: true,
  })

  engine.submitPrompt({ sessionId: hubId, text: 'before-restart' })
  await engine.waitForIdle(hubId)

  const mainApi = getMainResetClient(engine)!
  const pre = await mainApi.preflight(hubId)
  const restartPromise = mainApi.restart(hubId, pre.fingerprint)
  await closeEntered.promise

  // Post-confirm held message
  const held = await adapterCtx.ingestWithReceipt!({
    channel: 'lark',
    externalChatId: 'oc_race',
    kind: 'group',
    senderId: 'ou_alice',
    senderName: 'Alice',
    messageId: 'om_held_race',
    dedupeKey: 'om_held_race',
    text: 'held-after-confirm',
    mentioned: true,
    timestamp: new Date().toISOString(),
  })
  expect(held.admitted).toBe(true)

  // Concurrent !restart and raw restartSession must reject without dropping held input or emitting a duplicate reset
  await expect(engine.restartSession(hubId)).rejects.toThrow(
    'Main session is already restarting.',
  )
  await expect(
    engine.executeShortcut({
      command: 'restart',
      sessionId: hubId,
      projectId: project.id,
      channel: 'lark',
    }),
  ).rejects.toThrow('Main session is already restarting.')
  expect(
    db.get<{ status: string }>(
      'SELECT status FROM inbox_events WHERE id = ?',
      held.inboxEventId!,
    )?.status,
  ).toBe('pending')

  // session_forward while hub is restarting must NOT resolve a pending wait_for_input
  const nowIso = new Date().toISOString()
  db.run('UPDATE projects SET hub_session_id = NULL WHERE id = ?', project.id)
  db.run(`UPDATE sessions SET state = 'waiting_human' WHERE id = ?`, hubId)
  db.run(
    `INSERT INTO runs (id, session_id, project_id, driver, trigger, status, started_at, updated_at)
     VALUES ('run_fwd_wait', ?, ?, 'mock', 'channel', 'waiting_human', ?, ?)`,
    hubId,
    project.id,
    nowIso,
    nowIso,
  )
  db.run(
    `INSERT INTO approvals (id, session_id, run_id, tool_name, summary, input_json, status, created_at)
     VALUES ('appr_fwd_wait', ?, 'run_fwd_wait', 'wait_for_input', 'Wait?', ?, 'pending', ?)`,
    hubId,
    JSON.stringify({ question: 'Wait?' }),
    nowIso,
  )
  forwardToProjectSession(
    {
      db,
      blobs: engine.blobs,
      eventBus: engine.eventBus,
      scheduleSession: (sid) => engine.scheduleSession(sid),
    },
    {
      callerSessionId: topic.id,
      targetSessionId: hubId,
      text: 'forwarded-during-restart',
    },
  )
  expect(
    db.get<{ status: string }>(
      'SELECT status FROM approvals WHERE id = ?',
      'appr_fwd_wait',
    )?.status,
  ).toBe('pending')
  db.run(`UPDATE runs SET status = 'stopped' WHERE id = 'run_fwd_wait'`)
  db.run(`UPDATE approvals SET status = 'cancelled' WHERE id = 'appr_fwd_wait'`)
  db.run(
    'UPDATE projects SET hub_session_id = ? WHERE id = ?',
    hubId,
    project.id,
  )

  releaseClose.resolve()
  const result = await restartPromise
  expect(result.restarted).toBe(true)
  expect(result.heldInboxIds).toContain(held.inboxEventId!)
  expect(
    db.all(
      `SELECT 1 FROM events WHERE session_id = ? AND type = 'session_reset'`,
      hubId,
    ),
  ).toHaveLength(1)
  await waitFor(
    () => seen.some((t) => t.includes('held-after-confirm')),
    'held dispatched',
  )
  await engine.waitForIdle(hubId)
  expect(seen.some((t) => t.includes('forwarded-during-restart'))).toBe(true)
}, 15_000)

test('direct steerSession during restart skips driver.steer and queues with wake = 1 for the new Main', async () => {
  const dir = makeTempDir()
  const db = openDatabase({ path: join(dir, 'vela.db') })
  cleanups.push(() => db.close())

  const turnStarted = deferred<void>()
  const abortEntered = deferred<void>()
  const releaseAbort = deferred<void>()
  let steerCalls = 0
  const seen: Array<{ text: string; hadOldLeaf: boolean }> = []
  let runs = 0

  const fakeDriver: AgentDriver = {
    name: 'mock',
    capabilities: {
      steer: true,
      recovery: 'turn',
      executionEnv: 'self',
      approval: false,
    },
    async steer() {
      steerCalls += 1
      return true
    },
    async abort() {
      abortEntered.resolve()
      await releaseAbort.promise
    },
    async runTurn(req) {
      runs += 1
      const text = req.inputs
        .map((i) => String(i.payload.text ?? ''))
        .join('\n')
      const hadOldLeaf =
        db.get<{ leaf_message_id: string | null }>(
          'SELECT leaf_message_id FROM sessions WHERE id = ?',
          req.sessionId,
        )?.leaf_message_id !== null
      seen.push({ text, hadOldLeaf })
      db.transaction(() => {
        appendExternalMessageInTx(db, req, `s-${runs}`, {
          role: 'user',
          content: [{ type: 'text', text }],
        })
      })
      if (runs === 1) {
        turnStarted.resolve()
        await new Promise<void>((resolve) => {
          req.abortSignal.addEventListener('abort', () => resolve(), {
            once: true,
          })
        })
        await releaseAbort.promise
        return { status: 'stopped' }
      }
      return { status: 'completed', replyText: `done:${text}` }
    },
  }

  const engine = new VelaRuntimeEngine({
    db,
    agentDir: dir,
    drivers: [fakeDriver],
    resolveDriver: () => 'mock',
    logger: silentLogger,
  })
  cleanups.push(() => engine.dispose())
  const project = engine.projects.create({
    name: 'SteerRace',
    cwd: dir,
    defaultDriver: 'mock',
  })
  const hubId = project.hubSessionId!

  engine.submitPrompt({ sessionId: hubId, text: 'initial-running-turn' })
  await turnStarted.promise

  const mainApi = getMainResetClient(engine)!
  const pre = await mainApi.preflight(hubId)
  const restartPromise = mainApi.restart(hubId, pre.fingerprint)
  await abortEntered.promise

  // With noQueueFallback = true, steerSession returns false without invoking driver.steer
  expect(
    await engine.steerSession(hubId, 'no-fallback-steer', undefined, true),
  ).toBe(false)
  // With queue fallback, steerSession skips driver.steer and queues with wake = 1
  expect(await engine.steerSession(hubId, 'queued-steer-during-restart')).toBe(
    true,
  )
  expect(steerCalls).toBe(0)
  const row = db.get<{ status: string; wake: number; payload_json: string }>(
    `SELECT status, wake, payload_json FROM inbox_events
     WHERE session_id = ? AND payload_json LIKE '%queued-steer-during-restart%'`,
    hubId,
  )
  expect(row?.status).toBe('pending')
  expect(row?.wake).toBe(1)

  releaseAbort.resolve()
  const res = await restartPromise
  expect(res.restarted).toBe(true)
  await waitFor(
    () => seen.some((s) => s.text.includes('queued-steer-during-restart')),
    'queued steer woke on new Main',
  )
  await engine.waitForIdle(hubId)
  expect(seen.at(-1)).toEqual({
    text: 'queued-steer-during-restart',
    hadOldLeaf: false,
  })
}, 15_000)
