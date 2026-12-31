import { afterEach, expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase } from '../../../src/db/sqlite.ts'
import { projectDataDir } from '../../../src/driver/config/paths.ts'
import { createVelaAgentDriver } from '../../../src/driver/runtime-adapter.ts'
import { exportSavedSession } from '../../../src/driver/session/export.ts'
import {
  ProjectStore,
  SessionStoreControl,
} from '../../../src/runtime/domain.ts'
import {
  enqueueInboxEvent,
  listDeferredWakeSessionIds,
  listSessionsWithPendingWake,
} from '../../../src/runtime/inbox.ts'
import {
  type ChannelAdapter,
  type ChannelAdapterContext,
  type ChannelOutboundMessage,
  VelaRuntimeEngine,
} from '../../../src/runtime/index.ts'
import {
  canWakeSessionInDb,
  claimNextTurnInDb,
  recoverRuntimeState,
} from '../../../src/runtime/worker.ts'
import { createRuntime } from '../../../src/runtime-sdk.ts'
import {
  createFauxModel,
  fauxHang,
  fauxText,
} from '../../../src/testing/core/index.ts'

const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function tempRoot(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

test('single <agentDir>/vela.db isolates multi-project listSessions/searchSessions and supports --export', async () => {
  const root = tempRoot('vela-s3b-single-db-')
  const agentDir = join(root, 'agent')
  const projA = join(root, 'proj-a')
  const projB = join(root, 'proj-b')
  mkdirSync(agentDir, { recursive: true })
  mkdirSync(projA, { recursive: true })
  mkdirSync(projB, { recursive: true })

  const dataDirA = projectDataDir(agentDir, projA)
  const dataDirB = projectDataDir(agentDir, projB)

  const runtimeA = createRuntime({
    agentDir,
    defaultModel: createFauxModel({ responses: [fauxText('Alpha answer')] }),
    mcp: false,
    trustOverride: () => true,
  })
  const runtimeB = createRuntime({
    agentDir,
    defaultModel: createFauxModel({ responses: [fauxText('Beta answer')] }),
    mcp: false,
    trustOverride: () => true,
  })

  try {
    await runtimeA.ready()
    await runtimeB.ready()
    await runtimeA.sessions.create({
      id: 'sess-a',
      location: { environment: 'local', cwd: projA },
    })
    await runtimeB.sessions.create({
      id: 'sess-b',
      location: { environment: 'local', cwd: projB },
    })
    await runtimeA.prompt('sess-a', { text: 'alpha-unique-token' })
    await runtimeA.waitForIdle('sess-a')
    await runtimeB.prompt('sess-b', { text: 'beta-unique-token' })
    await runtimeB.waitForIdle('sess-b')

    expect(existsSync(join(agentDir, 'vela.db'))).toBe(true)
    expect(existsSync(join(dataDirA, 'vela.db'))).toBe(false)
    expect(existsSync(join(dataDirB, 'vela.db'))).toBe(false)

    expect(
      (await runtimeA.sessions.listSummaries({ cwd: projA })).map((s) => s.id),
    ).toEqual(['sess-a'])
    expect(
      (await runtimeB.sessions.listSummaries({ cwd: projB })).map((s) => s.id),
    ).toEqual(['sess-b'])

    expect(
      (await runtimeA.sessions.listSummaries({ cwd: projA })).map(
        (s) => s.firstMessage,
      ),
    ).toEqual(['alpha-unique-token'])
    expect(
      (await runtimeB.sessions.listSummaries({ cwd: projB })).map(
        (s) => s.firstMessage,
      ),
    ).toEqual(['beta-unique-token'])
  } finally {
    await runtimeA.dispose()
    await runtimeB.dispose()
  }

  const outHtml = join(root, 'exported.html')
  const written = await exportSavedSession({
    dataDir: dataDirA,
    agentDir,
    sessionId: 'sess-a',
    outputPath: outHtml,
    baseCwd: projA,
  })
  expect(written).toBe(outHtml)
  expect(existsSync(outHtml)).toBe(true)
})

test('Project/Session/ChannelBinding domain CRUD, multi-topic partial unique indexes, and projects.remove disk safety', async () => {
  const root = tempRoot('vela-s3b-domain-')
  const agentDir = join(root, 'agent')
  const diskProjDir = join(root, 'user-repo')
  mkdirSync(agentDir, { recursive: true })
  mkdirSync(diskProjDir, { recursive: true })
  writeFileSync(join(diskProjDir, 'README.md'), '# Keep me on disk\n')

  const db = openDatabase({ path: join(agentDir, 'vela.db') })
  const runtime = new VelaRuntimeEngine({ db, agentDir })

  try {
    // Local project without hub triage session
    const localProj = runtime.projects.create({
      name: 'Local Repo',
      cwd: diskProjDir,
      hubSessionId: null,
    })
    expect(localProj.hubSessionId).toBeNull()

    // Quick Chat (projectId = null)
    const quickChat = runtime.sessions.create({
      id: 'quick-1',
      projectId: null,
      kind: 'chat',
      name: 'Quick Chat',
    })
    expect(quickChat.projectId).toBeNull()
    expect(quickChat.kind).toBe('chat')

    // Rename, status, delete
    const renamed = runtime.sessions.rename('quick-1', 'Renamed Chat')
    expect(renamed.name).toBe('Renamed Chat')
    expect(runtime.sessions.status('quick-1').session.name).toBe('Renamed Chat')
    expect(runtime.sessions.delete('quick-1')).toBe(true)
    expect(runtime.sessions.get('quick-1')).toBeUndefined()

    // Lark project with auto hub session & multiple topic bindings
    const larkProj = runtime.projects.create({
      name: 'Lark Group',
      cwd: diskProjDir,
      hubSessionId: true,
    })
    expect(larkProj.hubSessionId).toBeTruthy()
    expect(runtime.sessions.get(larkProj.hubSessionId!)?.kind).toBe('hub')

    const rootBinding = runtime.bindings.upsert({
      channel: 'lark',
      externalId: 'oc_group_1',
      kind: 'group',
      projectId: larkProj.id,
      sessionId: larkProj.hubSessionId,
    })
    expect(rootBinding.threadId).toBeNull()

    const topic1 = runtime.sessions.create({
      projectId: larkProj.id,
      kind: 'topic',
      name: 'Topic 1',
    })
    const topic2 = runtime.sessions.create({
      projectId: larkProj.id,
      kind: 'topic',
      name: 'Topic 2',
    })
    const bTopic1 = runtime.bindings.upsert({
      channel: 'lark',
      externalId: 'oc_group_1',
      threadId: 'thread_1',
      kind: 'group',
      projectId: larkProj.id,
      sessionId: topic1.id,
    })
    const bTopic2 = runtime.bindings.upsert({
      channel: 'lark',
      externalId: 'oc_group_1',
      threadId: 'thread_2',
      kind: 'group',
      projectId: larkProj.id,
      sessionId: topic2.id,
    })
    expect(bTopic1.id).not.toBe(bTopic2.id)
    expect(runtime.bindings.list({ channel: 'lark' })).toHaveLength(3)

    // Hot disable/enable binding
    expect(runtime.bindings.setEnabled(bTopic1.id, false)?.enabled).toBe(false)
    expect(
      runtime.bindings.list({ channel: 'lark', enabledOnly: true }),
    ).toHaveLength(2)

    // Removing project unlinks DB rows but preserves user folder on disk
    expect(runtime.projects.remove(localProj.id)).toBe(true)
    expect(runtime.projects.get(localProj.id)).toBeUndefined()
    expect(existsSync(join(diskProjDir, 'README.md'))).toBe(true)
  } finally {
    await runtime.dispose()
    db.close()
  }
})

test('!stop / !restart / !status / !timers shortcuts bypass inbox_events while !routines is not treated as a shortcut', async () => {
  const root = tempRoot('vela-s3b-shortcuts-')
  const agentDir = join(root, 'agent')
  mkdirSync(agentDir, { recursive: true })
  const db = openDatabase({ path: join(agentDir, 'vela.db') })

  let hangStarted!: () => void
  const hangReady = new Promise<void>((r) => {
    hangStarted = r
  })
  const delivered: ChannelOutboundMessage[] = []
  let adapterCtx!: ChannelAdapterContext

  const adapter: ChannelAdapter = {
    name: 'mockchan',
    async start(ctx) {
      adapterCtx = ctx
    },
    async stop() {},
    async deliver(message) {
      delivered.push(message)
      return { externalMessageId: `ext-${delivered.length}` }
    },
  }

  const runtime = new VelaRuntimeEngine({ db, agentDir })
  const driver = createVelaAgentDriver({
    db,
    agentDir,
    blobs: runtime.blobs,
    environments: runtime.environments,
    defaultModel: createFauxModel({
      responses: [
        () => {
          hangStarted()
          return fauxHang()
        },
        fauxText('After restart reply'),
      ],
    }),
  })
  runtime.registerDriver(driver)

  try {
    await runtime.registerChannel(adapter)
    const project = runtime.projects.create({
      name: 'Chat Project',
      cwd: root,
      hubSessionId: true,
    })
    const sessionId = project.hubSessionId!
    runtime.bindings.upsert({
      channel: 'mockchan',
      externalId: 'chat_1',
      kind: 'group',
      projectId: project.id,
      sessionId,
    })
    runtime.timers.createRoutine({
      projectId: project.id,
      sessionId,
      message: 'Check CI',
      schedule: { time: '09:00' },
      timezone: 'UTC',
    })

    // Start a hanging run so !stop can abort it immediately bypassing inbox_events
    await adapterCtx.ingest({
      channel: 'mockchan',
      dedupeKey: 'm-1',
      externalChatId: 'chat_1',
      kind: 'group',
      senderId: 'u1',
      senderName: 'Liam',
      text: 'Start working',
      timestamp: new Date().toISOString(),
    })
    await hangReady

    // !timers & !status bypass inbox_events even while run is active
    await adapterCtx.ingest({
      channel: 'mockchan',
      dedupeKey: 'm-timers',
      externalChatId: 'chat_1',
      kind: 'group',
      senderId: 'u1',
      senderName: 'Liam',
      text: '!timers',
      timestamp: new Date().toISOString(),
    })
    await adapterCtx.ingest({
      channel: 'mockchan',
      dedupeKey: 'm-status',
      externalChatId: 'chat_1',
      kind: 'group',
      senderId: 'u1',
      senderName: 'Liam',
      text: '!status',
      timestamp: new Date().toISOString(),
    })

    expect(delivered.some((d) => d.text.includes('Check CI'))).toBe(true)
    expect(
      delivered.some((d) => d.text.includes(`Session: ${sessionId}`)),
    ).toBe(true)

    // !stop aborts active run directly
    await adapterCtx.ingest({
      channel: 'mockchan',
      dedupeKey: 'm-stop',
      externalChatId: 'chat_1',
      kind: 'group',
      senderId: 'u1',
      senderName: 'Liam',
      text: '!stop',
      timestamp: new Date().toISOString(),
    })
    await runtime.waitForIdle(sessionId)
    expect(delivered.some((d) => d.text.includes('Stopped active run.'))).toBe(
      true,
    )

    // !routines has no legacy alias: it goes to inbox_events instead of shortcut handler
    const beforeCount = db.get<{ n: number }>(
      'SELECT count(*) AS n FROM inbox_events',
    )!.n
    await adapterCtx.ingest({
      channel: 'mockchan',
      dedupeKey: 'm-routines',
      externalChatId: 'chat_1',
      kind: 'group',
      senderId: 'u1',
      senderName: 'Liam',
      text: '!routines',
      timestamp: new Date().toISOString(),
    })
    await runtime.waitForIdle(sessionId)
    const afterCount = db.get<{ n: number }>(
      'SELECT count(*) AS n FROM inbox_events',
    )!.n
    expect(afterCount).toBe(beforeCount + 1)
    expect(delivered.some((d) => d.text === 'After restart reply')).toBe(true)

    // !restart resets session state
    await adapterCtx.ingest({
      channel: 'mockchan',
      dedupeKey: 'm-restart',
      externalChatId: 'chat_1',
      kind: 'group',
      senderId: 'u1',
      senderName: 'Liam',
      text: '!restart',
      timestamp: new Date().toISOString(),
    })
    expect(
      delivered.some((d) => d.text.includes('Restarted with a fresh session.')),
    ).toBe(true)
    expect(runtime.sessions.get(sessionId)?.leafMessageId).toBeNull()
  } finally {
    await runtime.dispose()
    db.close()
  }
})

test('inbox acceptance, archive transition and hub notification commit together for every wake source', async () => {
  const agentDir = tempRoot('vela-thread-wake-')
  const db = openDatabase({ path: ':memory:' })
  const runtime = new VelaRuntimeEngine({ db, agentDir })
  try {
    const project = runtime.projects.create({ name: 'Local' })
    const { id: sessionId } = runtime.sessions.create({
      projectId: project.id,
      kind: 'work',
    })
    const events = () =>
      runtime.eventBus.list({ sessionId: project.hubSessionId! })
    for (const source of [
      'user',
      'channel',
      'timer',
      'webhook',
      'job',
      'approval',
      'session',
      'handoff',
    ]) {
      runtime.sessions.setArchived(sessionId, true)
      const input = { sessionId, source, id: source, payload: {} }
      expect(enqueueInboxEvent(db, input).inserted).toBe(true)
      expect(runtime.sessions.get(sessionId)?.archived).toBe(false)
      expect(events().at(-1)).toMatchObject({
        type: 'thread_updated',
        reason: 'reopened',
      })
      runtime.sessions.setArchived(sessionId, true)
      expect(enqueueInboxEvent(db, input).inserted).toBe(false)
      expect(runtime.sessions.get(sessionId)?.archived).toBe(true)
    }
    enqueueInboxEvent(db, {
      sessionId,
      source: 'channel',
      passive: true,
      wake: true,
      payload: {},
    })
    expect(runtime.sessions.get(sessionId)?.archived).toBe(true)
    const before = events()
    const live: unknown[] = []
    runtime.eventBus.subscribeEvents((e) => live.push(e))
    expect(() =>
      db.transaction(() => {
        enqueueInboxEvent(db, {
          id: 'rollback',
          sessionId,
          source: 'timer',
          payload: {},
        })
        throw new Error('rollback')
      }),
    ).toThrow('rollback')
    expect(
      db.get("SELECT id FROM inbox_events WHERE id = 'rollback'"),
    ).toBeUndefined()
    expect(runtime.sessions.get(sessionId)?.archived).toBe(true)
    expect(events()).toEqual(before)
    expect(live).toEqual([])
  } finally {
    await runtime.dispose()
    db.close()
  }
})

test('a durable listener registered during dispatch starts with the next event', async () => {
  const db = openDatabase({ path: ':memory:' })
  const runtime = new VelaRuntimeEngine({
    db,
    agentDir: tempRoot('vela-events-'),
  })
  try {
    const project = runtime.projects.create({ name: 'Local' })
    const received: string[] = []
    runtime.subscribeEvents((event) => {
      if (event.type === 'thread_updated' && event.reason === 'created') {
        runtime.subscribeEvents((next) => {
          if (next.type === 'thread_updated') received.push(next.reason)
        })
      }
    })
    db.transaction(() => {
      const child = runtime.sessions.create({
        projectId: project.id,
        kind: 'work',
      })
      runtime.sessions.rename(child.id, 'Renamed')
    })
    expect(received).toEqual(['renamed'])
  } finally {
    await runtime.dispose()
    db.close()
  }
})

test('failed hub creation rolls back promotion, and an archived legacy hub retains its row', () => {
  const db = openDatabase({ path: ':memory:' })
  const projects = new ProjectStore(db)
  const sessions = new SessionStoreControl(db)
  try {
    const input = {
      name: 'CLI',
      cwd: '/fixture',
      config: { cliImplicit: true },
    }
    const cli = projects.create(input)
    const child = sessions.create({ projectId: cli.id, kind: 'work' })
    db.exec(
      "CREATE TEMP TRIGGER reject_hub BEFORE INSERT ON sessions WHEN NEW.kind = 'hub' BEGIN SELECT RAISE(ABORT, 'hub unavailable'); END",
    )
    expect(() => projects.create({ name: 'Promoted', cwd: input.cwd })).toThrow(
      'hub unavailable',
    )
    expect(projects.list()).toEqual([cli])
    expect(sessions.list({ projectId: cli.id })).toEqual([child])
    db.exec('DROP TRIGGER reject_hub')
    const promoted = projects.create({ name: 'Promoted', cwd: input.cwd })
    expect(promoted.id).toBe(cli.id)
    const oldHub = promoted.hubSessionId!
    db.run('UPDATE sessions SET archived = 1 WHERE id = ?', oldHub)
    const replacement = projects.ensureHub(cli.id)!.hubSessionId!
    expect(replacement).not.toBe(oldHub)
    expect(sessions.get(oldHub)?.archived).toBe(true)
    expect(sessions.get(replacement)).toMatchObject({
      projectId: cli.id,
      kind: 'hub',
      archived: false,
    })
    expect(projects.ensureHub(cli.id)?.hubSessionId).toBe(replacement)
  } finally {
    db.close()
  }
})

test('archived standalone sessions stay asleep on leftover pending wakes, drop pending rows on archive, and still reopen on fresh input', async () => {
  const db = openDatabase({ path: ':memory:' })
  const runtime = new VelaRuntimeEngine({
    db,
    agentDir: tempRoot('vela-archive-wake-'),
  })
  const now = new Date().toISOString()
  const seedWaitingHuman = (sessionId: string, runId: string) => {
    db.run(
      `INSERT INTO runs (id, session_id, driver, trigger, status, started_at, updated_at)
       VALUES (?, ?, 'vela', 'user', 'waiting_human', ?, ?)`,
      runId,
      sessionId,
      now,
      now,
    )
    db.run(
      `UPDATE sessions SET state = 'waiting_human', waiting_reason = 'approval' WHERE id = ?`,
      sessionId,
    )
    return runtime.requestApproval({
      sessionId,
      runId,
      toolName: 'wait_for_input',
      summary: 'Proceed?',
      input: { question: 'Proceed?' },
    })
  }
  const runRecovery = () =>
    recoverRuntimeState({
      db,
      backgroundJobs: runtime.backgroundJobs,
      outbox: runtime.outbox,
      timers: runtime.timers,
      activeOwners: new Set(),
      nowMs: Date.now(),
    })
  const claim = (sessionId: string) =>
    claimNextTurnInDb({
      db,
      sessions: runtime.sessions,
      eventBus: runtime.eventBus,
      activeOwners: new Set(),
      sessionId,
    })
  try {
    // 1. Archive boundary: setArchived(id, true) drops pre-existing pending rows for standalone sessions
    // while keeping dedupe records, so cancelling wait_for_input or later unarchiving never replays them.
    const archivedViaApi = runtime.sessions.create({ kind: 'chat' })
    const apiApproval = seedWaitingHuman(archivedViaApi.id, 'run-wait-api')
    const { event: preArchive } = enqueueInboxEvent(db, {
      sessionId: archivedViaApi.id,
      source: 'webhook',
      dedupeKey: 'wh-pre-archive',
      wake: true,
      passive: false,
      payload: { type: 'webhook', summary: 'stale' },
    })
    runtime.sessions.setArchived(archivedViaApi.id, true)
    const droppedRow = db.get<{ status: string; processed_at: string | null }>(
      'SELECT status, processed_at FROM inbox_events WHERE id = ?',
      preArchive.id,
    )
    expect(droppedRow?.status).toBe('dropped')
    expect(droppedRow?.processed_at).not.toBeNull()
    expect(
      enqueueInboxEvent(db, {
        sessionId: archivedViaApi.id,
        source: 'webhook',
        dedupeKey: 'wh-pre-archive',
        wake: true,
        passive: false,
        payload: { type: 'webhook', summary: 'stale duplicate' },
      }).inserted,
    ).toBe(false)
    expect(runtime.sessions.get(archivedViaApi.id)?.archived).toBe(true)

    const apiCancel = runtime.resolveApproval({
      approvalId: apiApproval.id,
      decision: 'cancelled',
    })
    expect(apiCancel.shouldWake).toBe(false)
    expect(runtime.sessions.get(archivedViaApi.id)).toMatchObject({
      archived: true,
      state: 'idle',
    })
    expect(runRecovery().sessionsToWake.has(archivedViaApi.id)).toBe(false)
    expect(listSessionsWithPendingWake(db)).not.toContain(archivedViaApi.id)
    expect(listDeferredWakeSessionIds(db)).not.toContain(archivedViaApi.id)
    expect(canWakeSessionInDb(db, runtime.sessions, archivedViaApi.id)).toBe(
      false,
    )
    expect(claim(archivedViaApi.id)).toBeUndefined()

    // Manual unarchive must not replay the dropped pre-archive webhook.
    runtime.sessions.setArchived(archivedViaApi.id, false)
    expect(listSessionsWithPendingWake(db)).not.toContain(archivedViaApi.id)
    expect(canWakeSessionInDb(db, runtime.sessions, archivedViaApi.id)).toBe(
      false,
    )
    expect(claim(archivedViaApi.id)).toBeUndefined()

    // Fresh non-passive wake on an archived standalone non-hub session still reopens and claims only the new event.
    runtime.sessions.setArchived(archivedViaApi.id, true)
    const { event: fresh } = enqueueInboxEvent(db, {
      sessionId: archivedViaApi.id,
      source: 'user',
      dedupeKey: 'fresh-after-archive',
      wake: true,
      passive: false,
      payload: { type: 'user', text: 'hello again' },
    })
    expect(runtime.sessions.get(archivedViaApi.id)?.archived).toBe(false)
    expect(listSessionsWithPendingWake(db)).toContain(archivedViaApi.id)
    expect(listDeferredWakeSessionIds(db)).toContain(archivedViaApi.id)
    expect(canWakeSessionInDb(db, runtime.sessions, archivedViaApi.id)).toBe(
      true,
    )
    const claimed = claim(archivedViaApi.id)
    expect(claimed?.inputs.map((item) => item.id)).toEqual([fresh.id])

    // 2. Worktree-backed archived sessions retain pending rows across setArchived(true) and stay wake-eligible
    // (but unclaimed until restored) so ensureWorktreeWake can restore them before claiming.
    const wtSession = runtime.sessions.create({ kind: 'work' })
    db.run(
      `INSERT INTO worktrees (id, repo_root, environment, path, branch, base_ref, status, created_at, updated_at)
       VALUES ('wt-1', '/repo', 'local', '/repo-wt', 'vela/wt-1', 'main', 'active', ?, ?)`,
      now,
      now,
    )
    db.run(
      `UPDATE sessions SET worktree_id = 'wt-1' WHERE id = ?`,
      wtSession.id,
    )
    const { event: wtEvent } = enqueueInboxEvent(db, {
      sessionId: wtSession.id,
      source: 'user',
      dedupeKey: 'wt-pending',
      wake: true,
      passive: false,
      payload: { type: 'user', text: 'restore me' },
    })
    runtime.sessions.setArchived(wtSession.id, true)
    db.run(`UPDATE worktrees SET status = 'archived' WHERE id = 'wt-1'`)
    expect(
      db.get<{ status: string }>(
        'SELECT status FROM inbox_events WHERE id = ?',
        wtEvent.id,
      )?.status,
    ).toBe('pending')
    expect(listSessionsWithPendingWake(db)).toContain(wtSession.id)
    expect(listDeferredWakeSessionIds(db)).toContain(wtSession.id)
    expect(canWakeSessionInDb(db, runtime.sessions, wtSession.id)).toBe(true)
    expect(claim(wtSession.id)).toBeUndefined()
  } finally {
    await runtime.dispose()
    db.close()
  }
})

test('wake discovery, eligibility, recovery, and claiming block archived standalone sessions with leftover pending wakes', async () => {
  const db = openDatabase({ path: ':memory:' })
  const runtime = new VelaRuntimeEngine({
    db,
    agentDir: tempRoot('vela-archive-leftover-'),
  })
  const now = new Date().toISOString()
  try {
    const leftoverSession = runtime.sessions.create({ kind: 'chat' })
    db.run(
      `INSERT INTO runs (id, session_id, driver, trigger, status, started_at, updated_at)
       VALUES ('run-wait-leftover', ?, 'vela', 'user', 'waiting_human', ?, ?)`,
      leftoverSession.id,
      now,
      now,
    )
    db.run(
      `UPDATE sessions SET state = 'waiting_human', waiting_reason = 'approval' WHERE id = ?`,
      leftoverSession.id,
    )
    const approval = runtime.requestApproval({
      sessionId: leftoverSession.id,
      runId: 'run-wait-leftover',
      toolName: 'wait_for_input',
      summary: 'Proceed?',
      input: { question: 'Proceed?' },
    })
    enqueueInboxEvent(db, {
      sessionId: leftoverSession.id,
      source: 'handoff',
      dedupeKey: 'handoff-leftover',
      wake: true,
      passive: false,
      payload: { type: 'handoff', text: 'leftover' },
    })
    // Simulate a pre-fix DB, updateArchivedInDb, or detached worktree leaving archived=1 with pending inbox rows.
    db.run(
      'UPDATE sessions SET archived = 1, updated_at = ? WHERE id = ?',
      now,
      leftoverSession.id,
    )
    expect(
      runtime.resolveApproval({
        approvalId: approval.id,
        decision: 'cancelled',
      }).shouldWake,
    ).toBe(false)
    expect(runtime.sessions.get(leftoverSession.id)).toMatchObject({
      archived: true,
      worktreeId: null,
      state: 'idle',
    })
    expect({
      pendingWake: listSessionsWithPendingWake(db).includes(leftoverSession.id),
      deferredWake: listDeferredWakeSessionIds(db).includes(leftoverSession.id),
      canWake: canWakeSessionInDb(db, runtime.sessions, leftoverSession.id),
      recoveryWake: recoverRuntimeState({
        db,
        backgroundJobs: runtime.backgroundJobs,
        outbox: runtime.outbox,
        timers: runtime.timers,
        activeOwners: new Set(),
        nowMs: Date.now(),
      }).sessionsToWake.has(leftoverSession.id),
      claimed:
        claimNextTurnInDb({
          db,
          sessions: runtime.sessions,
          eventBus: runtime.eventBus,
          activeOwners: new Set(),
          sessionId: leftoverSession.id,
        }) !== undefined,
    }).toEqual({
      pendingWake: false,
      deferredWake: false,
      canWake: false,
      recoveryWake: false,
      claimed: false,
    })
    expect(runtime.sessions.get(leftoverSession.id)?.state).toBe('idle')
  } finally {
    await runtime.dispose()
    db.close()
  }
})
