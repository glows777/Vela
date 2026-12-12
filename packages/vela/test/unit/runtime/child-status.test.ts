import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase } from '../../../src/db/index.ts'
import type { ChannelOutboundMessage } from '../../../src/runtime/channels.ts'
import { sendProjectSessionMessage } from '../../../src/runtime/control-ops.ts'
import type {
  DriverInboxItem,
  DriverTurnRequest,
  DriverTurnResult,
} from '../../../src/runtime/driver.ts'
import { enqueueInboxEvent } from '../../../src/runtime/inbox.ts'
import { VelaRuntimeEngine } from '../../../src/runtime/index.ts'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

function projectRuntime(
  runChild: (
    request: DriverTurnRequest,
    db: ReturnType<typeof openDatabase>,
  ) => DriverTurnResult,
) {
  const root = mkdtempSync(join(tmpdir(), 'vela-child-status-'))
  const db = openDatabase({ path: ':memory:' })
  const runtime = new VelaRuntimeEngine({ db, agentDir: root })
  cleanups.push(async () => {
    await runtime.dispose()
    db.close()
    rmSync(root, { recursive: true, force: true })
  })
  const project = runtime.projects.create({ name: 'Release', cwd: root })
  const hubId = project.hubSessionId!
  const hubInputs: DriverInboxItem[][] = []
  runtime.registerDriver({
    name: 'vela',
    capabilities: {
      recovery: 'turn',
      executionEnv: 'managed',
      steer: false,
      approval: false,
    },
    async runTurn(request) {
      if (request.sessionId !== hubId) return runChild(request, db)
      hubInputs.push(request.inputs)
      return { status: 'completed', replyText: 'Hub update' }
    },
  })
  return { db, runtime, project, hubId, hubInputs, root }
}

test.each(['completed', 'failed', 'rolled back'] as const)(
  'a child with a %s turn wakes its hub and routes the hub reply to the group',
  async (path) => {
    const longDetail = `${'x'.repeat(820)} discarded tail`
    const { db, runtime, project, hubId, hubInputs, root } = projectRuntime(
      (request, db) => {
        if (path === 'rolled back') {
          db.transaction(() => {
            request.onTerminalCommitInTx?.({
              status: 'completed',
              replyText: 'Discarded reply',
            })
            throw Error(longDetail)
          })
        }
        return path === 'failed'
          ? { status: 'failed', error: longDetail }
          : { status: 'completed', replyText: longDetail }
      },
    )
    const delivered: ChannelOutboundMessage[] = []
    await runtime.registerChannel({
      name: 'lark',
      async start() {},
      async stop() {},
      async deliver(message) {
        delivered.push(message)
        return { externalMessageId: `m-${delivered.length}` }
      },
    })
    for (const externalId of ['other-chat', 'release-chat']) {
      runtime.bindings.upsert({
        channel: 'lark',
        externalId,
        kind: 'group',
        projectId: project.id,
        sessionId: hubId,
      })
    }
    const now = new Date().toISOString()
    db.run(
      `INSERT INTO worktrees (id, project_id, repo_root, environment, path, branch, base_ref, status, created_at, updated_at)
       VALUES ('release-tree', ?, ?, 'local', ?, 'release-branch', 'main', 'active', ?, ?)`,
      project.id,
      root,
      join(root, 'release-tree'),
      now,
      now,
    )
    const child = runtime.sessions.create(
      {
        kind: 'topic',
        projectId: project.id,
        name: 'Release check',
      },
      'release-tree',
    )
    runtime.bindings.upsert({
      channel: 'lark',
      externalId: 'release-chat',
      threadId: 'release-topic',
      kind: 'group',
      projectId: project.id,
      sessionId: child.id,
    })

    runtime.submitPrompt({
      sessionId: child.id,
      source: 'session',
      text: 'Verify release',
    })
    await runtime.waitForIdle()

    const status = path === 'completed' ? 'completed' : 'failed'
    expect(hubInputs).toEqual([
      [
        expect.objectContaining({
          wake: true,
          payload: expect.objectContaining({
            childSessionId: child.id,
            status,
            handoffDepth: 1,
            text: `Message from Vela's child session "Release check" (${child.id}): ${status} on branch release-branch.\n${'x'.repeat(799)}…\nCall session_read with session_id "${child.id}" for details.`,
          }),
        }),
      ],
    ])
    const reply = delivered.find(({ text }) => text === 'Hub update')
    expect(reply).toMatchObject({
      externalChatId: 'release-chat',
      isHandoff: true,
    })
    expect(reply?.threadId).toBeUndefined()
    expect(reply?.replyToMessageId).toBeUndefined()
    const events = runtime.eventBus.list({ projectId: project.id })
    const childFinished = events.find(
      (event) => event.sessionId === child.id && event.type === 'run_finished',
    )
    const hubStarted = events.find(
      (event) => event.sessionId === hubId && event.type === 'run_started',
    )
    expect(childFinished).toMatchObject({ status })
    expect(hubStarted?.seq).toBeGreaterThan(childFinished!.seq)
  },
)

test('a hub keeps a human reply anchor when a child status joins the turn', async () => {
  const { db, runtime, project, hubId, hubInputs } = projectRuntime(() => ({
    status: 'completed',
    replyText: 'Child result',
  }))
  const child = runtime.sessions.create({
    kind: 'topic',
    projectId: project.id,
  })
  runtime.bindings.upsert({
    channel: 'lark',
    externalId: 'release-chat',
    threadId: 'release-topic',
    kind: 'group',
    projectId: project.id,
    sessionId: child.id,
  })
  enqueueInboxEvent(db, {
    sessionId: hubId,
    projectId: project.id,
    source: 'channel',
    payload: {
      channel: 'lark',
      externalChatId: 'release-chat',
      messageId: 'human-question',
      text: 'Is the result ready?',
    },
  })
  runtime.submitPrompt({
    sessionId: child.id,
    source: 'session',
    text: 'Check the release',
  })
  await runtime.waitForIdle()

  expect(hubInputs.map((batch) => batch.map((input) => input.source))).toEqual([
    ['channel', 'handoff'],
  ])
  expect(runtime.outbox.listBySession(hubId)).toEqual([
    expect.objectContaining({
      externalChatId: 'release-chat',
      replyToMessageId: 'human-question',
      threadId: null,
    }),
  ])
})

test('a hub uses its active binding when a child group binding is disabled', async () => {
  const { runtime, project, hubId } = projectRuntime(() => ({
    status: 'completed',
    replyText: 'Child result',
  }))
  const child = runtime.sessions.create({
    kind: 'topic',
    projectId: project.id,
  })
  runtime.bindings.upsert({
    channel: 'lark',
    externalId: 'old-chat',
    threadId: 'old-topic',
    kind: 'group',
    projectId: project.id,
    sessionId: child.id,
    enabled: false,
  })
  runtime.bindings.upsert({
    channel: 'lark',
    externalId: 'active-chat',
    kind: 'group',
    projectId: project.id,
    sessionId: hubId,
  })
  runtime.submitPrompt({
    sessionId: child.id,
    source: 'session',
    text: 'Check the release',
  })
  await runtime.waitForIdle()

  expect(runtime.outbox.listBySession(hubId)).toEqual([
    expect.objectContaining({ externalChatId: 'active-chat', threadId: null }),
  ])
})

const wakeCases = [
  {
    name: 'an interactive user input',
    status: 'completed',
    source: 'user',
    wake: 0,
  },
  {
    name: 'an interactive channel input',
    status: 'failed',
    source: 'channel',
    wake: 0,
  },
  {
    name: 'a completion with only passive input',
    status: 'completed',
    source: 'channel',
    passive: true,
    wake: null,
  },
  {
    name: 'a failure with only passive input',
    status: 'failed',
    source: 'channel',
    passive: true,
    wake: null,
  },
  { name: 'waiting for a human', status: 'waiting_human', wake: 0 },
  { name: 'a stop', status: 'stopped', wake: 0 },
  {
    name: 'a silent completion',
    status: 'completed',
    silent: true,
    wake: null,
  },
  {
    name: 'a failure with a silent disposition',
    status: 'failed',
    silent: true,
    wake: 1,
  },
  { name: 'an interrupted run', status: 'interrupted', wake: null },
  {
    name: 'a handoff below the depth limit',
    status: 'completed',
    depth: 4,
    wake: 1,
  },
  {
    name: 'a handoff at the depth limit',
    status: 'completed',
    depth: 5,
    wake: 0,
  },
] satisfies Array<{
  name: string
  status: DriverTurnResult['status']
  source?: string
  passive?: boolean
  silent?: boolean
  depth?: number
  wake: number | null
}>

test.each(wakeCases)('handles child status after $name', async (scenario) => {
  const { db, runtime, project, hubId, hubInputs } = projectRuntime(() => ({
    status: scenario.status,
    silent: scenario.silent,
    replyText: 'Child result',
  }))
  const child = runtime.sessions.create({
    kind: 'work',
    projectId: project.id,
  })
  enqueueInboxEvent(db, {
    sessionId: child.id,
    projectId: project.id,
    source: scenario.source ?? 'session',
    passive: scenario.passive,
    wake: true,
    payload: { handoffDepth: scenario.depth, text: 'Check the release' },
  })
  runtime.scheduleSession(child.id)
  await runtime.waitForIdle()

  const note = db.get<{ wake: number }>(
    "SELECT wake FROM inbox_events WHERE session_id = ? AND source = 'handoff'",
    hubId,
  )
  expect(note?.wake ?? null).toBe(scenario.wake)
  expect(hubInputs).toHaveLength(scenario.wake === 1 ? 1 : 0)
  if (scenario.depth === 4) {
    expect(hubInputs[0]?.[0]?.payload.handoffDepth).toBe(5)
  }
})

test('a driver that messages the hub and then fails does not wake the hub a second time', async () => {
  const { db, runtime, project, hubId, hubInputs } = projectRuntime(
    (request) => {
      sendProjectSessionMessage(
        {
          db,
          blobs: runtime.blobs,
          eventBus: runtime.eventBus,
          scheduleSession: request.wakeSession!,
        },
        {
          callerSessionId: request.sessionId,
          callerRunId: request.runId,
          target: hubId,
          text: 'A mid-run escalation',
        },
      )
      throw Error('The child failed after escalating')
    },
  )
  const child = runtime.sessions.create({ kind: 'work', projectId: project.id })
  runtime.submitPrompt({
    sessionId: child.id,
    source: 'session',
    text: 'Start in background',
  })
  await runtime.waitForIdle()

  expect(hubInputs).toHaveLength(1)
  expect(hubInputs[0]?.[0]?.payload.text).toContain('A mid-run escalation')
  expect(
    db.get(
      `SELECT wake, json_extract(payload_json, '$.status') AS status FROM inbox_events WHERE session_id = ? AND dedupe_key LIKE 'child-status:%'`,
      hubId,
    ),
  ).toEqual({ wake: 0, status: 'failed' })
})

test('a sibling handoff wakes the recipient and leaves a non-waking hub copy', async () => {
  const { db, runtime, project, hubId, hubInputs } = projectRuntime(() => ({
    status: 'completed',
    silent: true,
  }))
  const caller = runtime.sessions.create({
    kind: 'work',
    projectId: project.id,
    name: 'Gather facts',
  })
  const target = runtime.sessions.create({
    kind: 'work',
    projectId: project.id,
    name: 'Check facts',
  })
  sendProjectSessionMessage(
    {
      db,
      blobs: runtime.blobs,
      eventBus: runtime.eventBus,
      scheduleSession: (sessionId) => runtime.scheduleSession(sessionId),
    },
    {
      callerSessionId: caller.id,
      target: target.id,
      text: 'The release code is ready',
    },
  )
  await runtime.waitForIdle()

  expect(
    runtime.eventBus
      .list({ sessionId: target.id })
      .find((e) => e.type === 'run_finished'),
  ).toMatchObject({ status: 'completed' })
  expect(hubInputs).toHaveLength(0)
  expect(
    db.get(
      `SELECT wake, json_extract(payload_json, '$.text') AS text FROM inbox_events WHERE session_id = ?`,
      hubId,
    ),
  ).toEqual({
    wake: 0,
    text: expect.stringContaining('The release code is ready'),
  })
})

test('a queued interactive input keeps a mixed background turn from waking the hub', async () => {
  const { db, runtime, project, hubId, hubInputs } = projectRuntime(
    (request) => {
      return { status: request.inputs.length === 2 ? 'completed' : 'failed' }
    },
  )
  const child = runtime.sessions.create({ kind: 'work', projectId: project.id })
  runtime.submitPrompt({
    sessionId: child.id,
    source: 'user',
    wake: false,
    text: 'A human follow-up',
  })
  runtime.submitPrompt({
    sessionId: child.id,
    source: 'session',
    text: 'Continue work',
  })
  await runtime.waitForIdle()

  expect(hubInputs).toHaveLength(0)
  expect(
    db.get(
      `SELECT wake, json_extract(payload_json, '$.status') AS status FROM inbox_events WHERE session_id = ? AND source = 'handoff'`,
      hubId,
    ),
  ).toEqual({ wake: 0, status: 'completed' })
})
