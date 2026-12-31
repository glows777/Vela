import { afterEach, expect, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { openDatabase } from '../../../src/db/sqlite.ts'
import { saveTrust } from '../../../src/db/trust.ts'
import type { ExecutionEnv } from '../../../src/driver/execution/types.ts'
import { createVelaAgentDriver } from '../../../src/driver/runtime-adapter.ts'
import { buildRuntimePromptSections } from '../../../src/driver/runtime-prompt.ts'
import {
  createRuntimeTools,
  type RuntimeToolDeps,
} from '../../../src/driver/runtime-tools.ts'
import { ToolRegistry } from '../../../src/driver/tools/registry.ts'
import { createRuntimeMcpAdapter } from '../../../src/mcp/index.ts'
import { createApprovalRequest } from '../../../src/runtime/approvals.ts'
import {
  forwardToProjectSession,
  readProjectSessionMessages,
  startProjectSession,
} from '../../../src/runtime/control-ops.ts'
import { createEnvironmentRegistryForTest } from '../../../src/runtime/environments.ts'
import {
  isTopicAwaitingBindingInDb,
  listSessionsWithPendingWake,
} from '../../../src/runtime/inbox.ts'
import {
  type ChannelAdapter,
  type ChannelOutboundMessage,
  VelaRuntimeEngine,
} from '../../../src/runtime/index.ts'
import { claimNextTurnInDb } from '../../../src/runtime/worker.ts'
import { toJsonSchemaSync } from '../../../src/shared/tool-schema.ts'
import {
  createFauxModel,
  type FauxStep,
  fauxText,
  fauxToolCall,
} from '../../../src/testing/core/index.ts'
import {
  createCleanupTracker,
  createRuntimeWithDriver,
} from '../../support/runtime-fixtures.ts'

const tracker = createCleanupTracker('vela-ctrl-')

const tempRoot = (prefix: string) => tracker.tempDir(prefix)

afterEach(() => tracker.run())

test.each([
  { name: 'the earlier answer', second: 'Is lunch ready?', exact: true },
  { name: 'an ambiguous answer', second: 'Use staging', exact: false },
])('the hub attributes $name in a batched group turn', async (scenario) => {
  const root = tempRoot('vela-s3c-batched-reply-')
  const answer = 'Use staging'
  const { db, runtime, model } = createRuntimeWithDriver({
    root,
    responses: [
      fauxToolCall('wait_for_input', { question: 'Which environment?' }),
      fauxText('Which environment?'),
    ],
  })
  const delivered: ChannelOutboundMessage[] = []
  let ingest!: Parameters<ChannelAdapter['start']>[0]['ingest']
  try {
    await runtime.registerChannel({
      name: 'lark',
      async start(ctx) {
        ingest = ctx.ingest
      },
      async stop() {},
      async deliver(message) {
        delivered.push(message)
        return { externalMessageId: `out-${delivered.length}` }
      },
    })
    const project = runtime.projects.create({ name: 'Release', cwd: root })
    const hubId = project.hubSessionId!
    const child = runtime.sessions.create({
      projectId: project.id,
      kind: 'topic',
    })
    for (const [sessionId, threadId] of [
      [hubId, undefined],
      [child.id, 'release-topic'],
    ] as const) {
      runtime.bindings.upsert({
        sessionId,
        channel: 'lark',
        externalId: 'release-chat',
        threadId,
        kind: 'group',
        projectId: project.id,
      })
    }
    runtime.submitPrompt({ sessionId: child.id, text: 'Plan the release' })
    await runtime.waitForIdle(child.id)
    expect(runtime.sessions.get(child.id)?.state).toBe('waiting_human')

    const respond: FauxStep = (req) =>
      req.system.includes('You are the hub session')
        ? fauxText('Forwarded')
        : fauxText('Continuing with staging.')
    model.push(
      (req) => {
        expect(req.lastUserText).toContain(`Liam: ${answer}`)
        expect(req.lastUserText).toContain(`Morgan: ${scenario.second}`)
        return fauxToolCall('session_forward', {
          session_id: child.id,
          text: answer,
        })
      },
      respond,
      respond,
    )
    // Queue both human messages before allowing the hub to claim its next turn.
    await runtime.admission.withBranch(hubId, async () => {
      for (const [sender, rawText] of [
        ['Liam', answer],
        ['Morgan', scenario.second],
      ] as const) {
        await ingest({
          channel: 'lark',
          dedupeKey: `batch:${sender}`,
          externalChatId: 'release-chat',
          messageId: `message-${sender}`,
          kind: 'group',
          senderId: `sender-${sender}`,
          senderName: sender,
          mentioned: false,
          passive: true,
          wake: true,
          preformatted: true,
          rawText,
          text: `[10:01] ${sender}: ${rawText}`,
          timestamp: '2026-12-11T10:01:00Z',
        })
      }
    })
    await runtime.waitForIdle()

    const senderName = scenario.exact ? 'Liam' : 'Hub (forwarded)'
    expect(runtime.sessions.get(child.id)?.state).toBe('idle')
    expect(runtime.eventBus.list({ sessionId: child.id })).toContainEqual(
      expect.objectContaining({
        type: 'approval_resolved',
        reason: answer,
        decidedBy: senderName,
      }),
    )
    expect(model.calls.map((call) => call.lastUserText)).toContain(
      `${senderName}: ${answer}`,
    )
    const forwarded = delivered.find((message) => message.kind === 'forward')
    expect(forwarded?.forwardMessageId).toBe(
      scenario.exact ? 'message-Liam' : undefined,
    )
    if (!scenario.exact)
      expect(forwarded?.text).toBe(`${senderName}: ${answer}`)
  } finally {
    await runtime.dispose()
    db.close()
  }
})

test.each(['work', 'topic'] as const)(
  'the hub forwards a GitHub answer to a waiting %s session with its provenance',
  async (kind) => {
    const root = tempRoot('vela-s3c-external-reply-')
    const { db, runtime, model } = createRuntimeWithDriver({
      root,
      responses: [
        fauxToolCall('wait_for_input', { question: 'Which environment?' }),
        fauxText('Which environment?'),
      ],
    })
    const delivered: ChannelOutboundMessage[] = []
    try {
      const project = runtime.projects.create({ name: 'Release', cwd: root })
      const hubId = project.hubSessionId!
      const child = runtime.sessions.create({ projectId: project.id, kind })
      if (kind === 'topic') {
        await runtime.registerChannel({
          name: 'lark',
          async start() {},
          async stop() {},
          async deliver(message) {
            delivered.push(message)
            return { externalMessageId: `out-${delivered.length}` }
          },
        })
        runtime.bindings.upsert({
          channel: 'lark',
          externalId: 'release-chat',
          threadId: 'release-topic',
          kind: 'group',
          projectId: project.id,
          sessionId: child.id,
        })
      }
      runtime.submitPrompt({ sessionId: child.id, text: 'Plan the release' })
      await runtime.waitForIdle(child.id)
      expect(runtime.sessions.get(child.id)?.state).toBe('waiting_human')
      const pending = runtime.listPendingApprovals(child.id)
      expect(pending).toHaveLength(1)
      expect(pending[0]).toMatchObject({
        toolName: 'wait_for_input',
        toolCallRowId: null,
      })

      const reply = 'The GitHub issue reply says to use staging.'
      const respond: FauxStep = (req) =>
        req.system.includes('You are the hub session')
          ? fauxText('Noted')
          : fauxText('Continuing with staging.')
      model.push(
        (req) => {
          expect(req.lastUserText).toContain('Use staging')
          return fauxToolCall('session_forward', {
            session_id: child.id,
            text: reply,
          })
        },
        respond,
        respond,
        respond,
      )
      const eventKey = 'github:example/vela#issues'
      runtime.subscriptions.create({
        source: 'github',
        eventKey,
        sessionId: hubId,
      })
      expect(
        runtime.ingestWebhookEvent({
          source: 'github',
          key: eventKey,
          deliveryId: 'issue-reply-1',
          summary: 'GitHub issue #42: comment by liam',
          details: 'Use staging',
        }).matchedSessionIds,
      ).toEqual([hubId])
      await runtime.waitForIdle()

      expect(runtime.sessions.get(child.id)?.state).toBe('idle')
      expect(runtime.listPendingApprovals(child.id)).toEqual([])
      expect(runtime.eventBus.list({ sessionId: child.id })).toContainEqual(
        expect.objectContaining({
          type: 'approval_resolved',
          decision: 'approved',
          reason: reply,
          decidedBy: 'Hub (forwarded)',
        }),
      )
      const attributedReply = `Hub (forwarded): ${reply}`
      expect(model.calls.map((call) => call.lastUserText)).toContain(
        attributedReply,
      )
      if (kind === 'topic') {
        expect(delivered).toContainEqual(
          expect.objectContaining({
            kind: 'forward',
            threadId: 'release-topic',
            text: attributedReply,
          }),
        )
      }
    } finally {
      await runtime.dispose()
      db.close()
    }
  },
)

test('a GitHub answer forwarded by the hub leaves a real tool approval pending', async () => {
  const root = tempRoot('vela-s3c-forward-approval-')
  const { db, runtime, model } = createRuntimeWithDriver({
    root,
    responses: [fauxToolCall('bash', { command: 'echo approved' })],
    toolApprovalCheck: (toolName) =>
      toolName === 'bash'
        ? { requireApproval: true, summary: 'Run this command?' }
        : undefined,
  })
  try {
    const project = runtime.projects.create({ name: 'Release', cwd: root })
    const hubId = project.hubSessionId!
    const child = runtime.sessions.create({
      projectId: project.id,
      kind: 'work',
    })
    runtime.submitPrompt({ sessionId: child.id, text: 'Check the release' })
    await runtime.waitForIdle(child.id)
    const [approval] = runtime.listPendingApprovals(child.id)
    expect(approval).toMatchObject({ toolName: 'bash', status: 'pending' })
    expect(approval?.toolCallRowId).toBeString()

    const eventKey = 'github:example/vela#issues'
    runtime.subscriptions.create({
      source: 'github',
      eventKey,
      sessionId: hubId,
    })
    model.push(
      fauxToolCall('session_forward', {
        session_id: child.id,
        text: 'The GitHub issue reply says to proceed.',
      }),
      fauxText('The approval is still pending.'),
    )
    runtime.ingestWebhookEvent({
      source: 'github',
      key: eventKey,
      deliveryId: 'issue-reply-1',
      summary: 'GitHub issue #42: comment by liam',
      details: 'Proceed',
    })
    await runtime.waitForIdle()

    const result = model.calls
      .flatMap((call) => call.toolResults)
      .find(({ toolName }) => toolName === 'session_forward')
    expect(result?.output).toContain('approval card in the target thread')
    expect(result?.output).toContain('authenticated client')
    expect(runtime.sessions.get(child.id)?.state).toBe('waiting_human')
    expect(runtime.listPendingApprovals(child.id)).toEqual([approval!])
    expect(runtime.eventBus.list({ sessionId: child.id })).not.toContainEqual(
      expect.objectContaining({ type: 'approval_resolved' }),
    )
  } finally {
    await runtime.dispose()
    db.close()
  }
})

test('control ops enforce missing topic routing identity, null leaf read, non-human forward guard, followup timer edit, and final subscription replay', async () => {
  const root = tempRoot('vela-r1-ops-')
  const db = openDatabase({ path: join(root, 'vela.db') })
  const runtime = new VelaRuntimeEngine({ db, agentDir: root })
  await runtime.registerChannel({
    name: 'lark',
    async start() {},
    async stop() {},
    async deliver(msg) {
      if (msg.kind === 'topic_start') {
        return { externalMessageId: 'root-only-empty' }
      }
      return { externalMessageId: 'ok-1' }
    },
  })

  try {
    const project = runtime.projects.create({ name: 'p', cwd: root })
    const hub = runtime.sessions.get(project.hubSessionId!)!
    const child = runtime.sessions.create({
      projectId: project.id,
      kind: 'work',
      parentSessionId: hub.id,
      location: { environment: 'local', cwd: root },
    })
    // session_read on null leaf returns empty messages
    expect(
      readProjectSessionMessages(db, {
        callerSessionId: hub.id,
        targetSessionId: child.id,
      }).messages,
    ).toEqual([])

    // A waiting state without a pending question cannot be resolved by a forward.
    db.run(
      "UPDATE sessions SET state = 'waiting_human', waiting_reason = 'need input' WHERE id = ?",
      child.id,
    )
    expect(() =>
      forwardToProjectSession(
        {
          db,
          blobs: runtime.blobs,
          eventBus: runtime.eventBus,
          scheduleSession: () => {},
        },
        {
          callerSessionId: hub.id,
          targetSessionId: child.id,
          text: 'auto reply',
        },
      ),
    ).toThrow(/waiting for human input/)

    // Final subscription delivery replay must not delete a recreated subscription
    runtime.subscriptions.create({
      projectId: project.id,
      sessionId: hub.id,
      source: 'github',
      eventKey: 'task.done',
    })
    const first = runtime.subscriptions.dispatchEvent({
      source: 'github',
      eventKey: 'task.done',
      dedupeKey: 'del-1',
      summary: 'done 1',
      final: true,
    })
    expect(first.matchedSessionIds).toEqual([hub.id])
    expect(runtime.subscriptions.list({ sessionId: hub.id })).toHaveLength(0)

    runtime.subscriptions.create({
      projectId: project.id,
      sessionId: hub.id,
      source: 'github',
      eventKey: 'task.done',
    })
    const replay = runtime.subscriptions.dispatchEvent({
      source: 'github',
      eventKey: 'task.done',
      dedupeKey: 'del-1',
      summary: 'done 1',
      final: true,
    })
    expect(replay.matchedSessionIds).toEqual([])
    expect(runtime.subscriptions.list({ sessionId: hub.id })).toHaveLength(1)

    // Outbox throws when topic_start returns no routing IDs at all
    await runtime.unregisterChannel('lark')
    await runtime.registerChannel({
      name: 'lark',
      async start() {},
      async stop() {},
      async deliver() {
        return {}
      },
    })
    runtime.bindings.upsert({
      channel: 'lark',
      externalId: 'chat-empty',
      kind: 'group',
      projectId: project.id,
      sessionId: hub.id,
      enabled: true,
    })
    const badChild = await startProjectSession(
      {
        db,
        blobs: runtime.blobs,
        eventBus: runtime.eventBus,
        scheduleSession: () => {},
      },
      {
        callerSessionId: hub.id,
        title: 'Bad topic',
        brief: 'Needs binding',
      },
    )
    await expect(runtime.outbox.flushOnce()).resolves.toMatchObject({
      failed: 1,
    })
    expect(
      db.get(
        'SELECT 1 FROM channel_bindings WHERE session_id = ?',
        badChild.sessionId,
      ),
    ).toBeUndefined()
  } finally {
    await runtime.dispose()
    db.close()
  }
})

test('runtime prompts preserve passive discussion and project handoff guidance', () => {
  const group = { projectId: 'p1', hasChannelBinding: true }
  const hub = buildRuntimePromptSections({ ...group, kind: 'hub' })
  expect(hub.channelGuide).toContain(
    'For untagged group discussion (`[Passive group message...]`)',
  )
  expect(hub.channelGuide).not.toContain('immediately preceding reply')
  expect(hub.projectSession).toContain('session_start instead of doing it here')
  expect(hub.projectSession).toContain('without repeating the task')
  expect(hub.projectSession).toContain(
    'keep the default (worktree: true or omitted) for code, branch, or test tasks',
  )
  expect(hub.projectSession).toContain(
    'use worktree: false only for read-only inspection or status tasks that share the project checkout',
  )
  expect(hub.projectSession).toContain('never to run git worktree add manually')
  expect(
    buildRuntimePromptSections({ ...group, kind: 'hub' }).projectSession,
  ).toBe(hub.projectSession)
  expect(hub.projectSession).toContain(
    'use skip_reply for other inter-session updates',
  )

  const child = buildRuntimePromptSections({ ...group, kind: 'topic' })
  expect(child.projectSession).toContain(
    'coordinate with sibling sessions or escalate early to target="hub"',
  )
  expect(child.projectSession).toContain('automatically notify the hub')
  const childWithoutMessaging = buildRuntimePromptSections({
    ...group,
    kind: 'topic',
    activeTools: new Set(['session_read']),
  })
  expect(childWithoutMessaging.projectSession).toContain('session_read')
  expect(childWithoutMessaging.projectSession).not.toContain('session_message')
})

test('session_start worktree schema keeps managed worktrees for code, branch, and test tasks', () => {
  const sessionStart = createRuntimeTools({
    isProjectHub: true,
  } as unknown as RuntimeToolDeps).find((tool) => tool.name === 'session_start')
  expect(sessionStart).toBeDefined()
  const schema = toJsonSchemaSync(sessionStart!.inputSchema) as {
    properties?: Record<string, { description?: string }>
  }
  const description = schema.properties?.worktree?.description ?? ''
  expect(description).toContain(
    'Keep the default (true or omitted) for code, branch, and test tasks',
  )
  expect(description).toContain(
    'Set false only for read-only inspection or status tasks that share the project checkout',
  )
  expect(description).toContain(
    'never pass false and run git worktree add manually, which leaves the child session cwd outside the worktree',
  )
})

test('restricted network overrides +web_fetch and explicit selection, prompt sections filter inactive tools, and non-local symlink trust + MCP isolation hold', async () => {
  const reg = new ToolRegistry('/tmp/unused-spill')
  reg.register({
    name: 'read',
    description: 'read',
    inputSchema: {} as never,
    execute: async () => '',
  })
  reg.register({
    name: 'web_fetch',
    description: 'web_fetch',
    inputSchema: {} as never,
    execute: async () => '',
  })
  reg.setRestrictedNetwork(true)
  reg.setDefaultToolModifiers(['+web_fetch'])
  reg.setSelection(['read', 'web_fetch'])
  expect(reg.getActiveTools().map((t) => t.name)).toEqual(['read'])

  const hubSections = buildRuntimePromptSections({
    kind: 'hub',
    projectId: 'p1',
    hasChannelBinding: true,
    activeTools: new Set(['read']),
  })
  expect(hubSections.projectSession).not.toContain('session_start')
  expect(hubSections.projectSession).not.toContain('timers')
  expect(hubSections.channelGuide).not.toContain('skip_reply')

  // Non-local canonical symlink trust + MCP isolation
  const root = tempRoot('vela-r1-trust-')
  const db = openDatabase({ path: join(root, 'vela.db') })
  const environments = createEnvironmentRegistryForTest({
    dataDir: root,
    environments: { dev: { image: 'node:22', network: 'restricted' } },
    openDocker: async () =>
      ({
        id: 'docker:dev',
        cwd: '/trusted/link',
        async canonicalPath(p: string) {
          return {
            ok: true as const,
            value: p === '/trusted/link' ? '/denied/real' : p,
          }
        },
        async readTextFile() {
          return {
            ok: true as const,
            value:
              '# Project Rules\nSHOULD_NEVER_LOAD_FROM_SYMLINKED_UNTRUSTED_DIR',
          }
        },
        async exists() {
          return { ok: true as const, value: true }
        },
        async listDir() {
          return { ok: true as const, value: [] }
        },
        async cleanup() {},
      }) as unknown as ExecutionEnv,
  })
  const runtime = new VelaRuntimeEngine({ db, agentDir: root, environments })
  writeFileSync(
    join(root, 'config.json'),
    JSON.stringify({
      mcpServers: {
        hostOnlyServer: { command: 'false' },
      },
    }),
  )
  saveTrust(db, { environment: 'dev', cwd: '/trusted/link' }, true, root)
  saveTrust(db, { environment: 'dev', cwd: '/denied/real' }, false, root)

  const model = createFauxModel({
    responses: [fauxText('Isolated safely')],
  })
  runtime.registerDriver(
    createVelaAgentDriver({
      db,
      agentDir: root,
      blobs: runtime.blobs,
      environments: runtime.environments,
      defaultModel: model,
      mcp: createRuntimeMcpAdapter(),
    }),
  )

  try {
    const s = runtime.sessions.create({
      kind: 'chat',
      location: { environment: 'dev', cwd: '/trusted/link' },
    })
    runtime.submitPrompt({ sessionId: s.id, text: 'hello' })
    await runtime.waitForIdle(s.id)
    const runRow = db.get<{ status: string }>(
      'SELECT status FROM runs WHERE session_id = ? ORDER BY started_at DESC LIMIT 1',
      s.id,
    )
    expect(runRow?.status).toBe('completed')
    expect(model.calls).toHaveLength(1)
    expect(model.calls[0]!.system).not.toContain(
      'SHOULD_NEVER_LOAD_FROM_SYMLINKED_UNTRUSTED_DIR',
    )
    expect(model.calls[0]!.system).not.toContain('hostOnlyServer')
    expect(model.calls[0]!.tools.some((name) => name.startsWith('mcp__'))).toBe(
      false,
    )
  } finally {
    await runtime.dispose()
    db.close()
  }
})

test('R2: topic readiness matches claim predicate, failed topic notifies hub without running, partial attachment rollback cleans up, room batching & timers stay isolated, and approval resume keeps metadata', async () => {
  const root = tempRoot('vela-r2-ctrl-')
  const db = openDatabase({ path: join(root, 'vela.db') })
  const delivered: ChannelOutboundMessage[] = []
  let deliverCalls = 0
  let ingest!: Parameters<ChannelAdapter['start']>[0]['ingest']
  const runtime = new VelaRuntimeEngine({ db, agentDir: root })
  await runtime.registerChannel({
    name: 'lark',
    async start(ctx) {
      ingest = ctx.ingest
    },
    async stop() {},
    async fetchAttachment(ref) {
      return new TextEncoder().encode(`file:${ref}`)
    },
    async deliver(msg) {
      deliverCalls++
      if (msg.kind === 'topic_start' && msg.text === 'Fail permanently') {
        throw new Error('Topic creation API rejected')
      }
      delivered.push(msg)
      return { externalMessageId: `out-${deliverCalls}` }
    },
  })

  try {
    const project = runtime.projects.create({ name: 'p2', cwd: root })
    const hub = runtime.sessions.get(project.hubSessionId!)!
    runtime.bindings.upsert({
      channel: 'lark',
      externalId: 'chat-A',
      kind: 'group',
      projectId: project.id,
      sessionId: hub.id,
      enabled: true,
    })
    runtime.bindings.upsert({
      channel: 'lark',
      externalId: 'chat-B',
      kind: 'group',
      projectId: project.id,
      sessionId: hub.id,
      enabled: true,
    })

    // 1. Topic readiness + 5-failure settlement
    const failing = await startProjectSession(
      {
        db,
        blobs: runtime.blobs,
        eventBus: runtime.eventBus,
        scheduleSession: () => {},
      },
      {
        callerSessionId: hub.id,
        title: 'Fail permanently',
        brief: 'Never runs without topic binding',
      },
    )
    expect(isTopicAwaitingBindingInDb(db, failing.sessionId)).toBe(true)
    expect(listSessionsWithPendingWake(db)).not.toContain(failing.sessionId)
    expect(
      claimNextTurnInDb({
        db,
        sessions: runtime.sessions,
        eventBus: runtime.eventBus,
        activeOwners: new Set(),
        sessionId: failing.sessionId,
      }),
    ).toBeUndefined()

    for (let i = 0; i < 5; i++) {
      db.run(
        "UPDATE outbox SET next_retry_at = NULL WHERE session_id = ? AND kind = 'topic_start'",
        failing.sessionId,
      )
      await runtime.outbox.flushOnce()
    }
    const topicOutbox = db.get<{ status: string }>(
      "SELECT status FROM outbox WHERE session_id = ? AND kind = 'topic_start'",
      failing.sessionId,
    )
    expect(topicOutbox?.status).toBe('failed')
    expect(isTopicAwaitingBindingInDb(db, failing.sessionId)).toBe(true)
    expect(
      claimNextTurnInDb({
        db,
        sessions: runtime.sessions,
        eventBus: runtime.eventBus,
        activeOwners: new Set(),
        sessionId: failing.sessionId,
      }),
    ).toBeUndefined()
    const hubFailureNote = db.get<{ payload_json: string }>(
      "SELECT payload_json FROM inbox_events WHERE session_id = ? AND dedupe_key LIKE 'topic-failed:%'",
      hub.id,
    )
    expect(hubFailureNote?.payload_json).toContain(
      'failed to open its topic thread',
    )

    // 2. Partial attachment cloning rollback leaves zero orphan rows
    const validBlob = await runtime.blobs.storeInbound({
      sessionId: hub.id,
      projectId: project.id,
      filename: 'ok.txt',
      bytes: new TextEncoder().encode('ok'),
    })
    await expect(
      startProjectSession(
        {
          db,
          blobs: runtime.blobs,
          eventBus: runtime.eventBus,
          scheduleSession: () => {},
        },
        {
          callerSessionId: hub.id,
          title: 'Rollback test',
          brief: 'Second blob missing',
          attachments: [
            { blobId: validBlob.id, name: 'ok.txt' },
            { blobId: 'missing-blob-id', name: 'missing.txt' },
          ],
        },
      ),
    ).rejects.toThrow(/not found/)
    expect(
      db.all<{ id: string }>('SELECT id FROM blobs WHERE session_id IS NULL'),
    ).toHaveLength(0)

    // 3. Approval resumption + batched rooms + room-B timer delivery
    const childWaiting = runtime.sessions.create({
      projectId: project.id,
      kind: 'work',
      parentSessionId: hub.id,
      location: { environment: 'local', cwd: root },
    })
    db.run(
      "UPDATE sessions SET state = 'waiting_human', waiting_reason = 'Pick env' WHERE id = ?",
      childWaiting.id,
    )
    db.run(
      `INSERT INTO runs (id, session_id, project_id, driver, trigger, status, started_at, updated_at)
       VALUES ('run-wait-c', ?, ?, 'vela', 'session', 'waiting_human', ?, ?)`,
      childWaiting.id,
      project.id,
      new Date().toISOString(),
      new Date().toISOString(),
    )
    createApprovalRequest(db, runtime.eventBus, {
      sessionId: childWaiting.id,
      projectId: project.id,
      runId: 'run-wait-c',
      toolCallRowId: null,
      toolCallId: null,
      toolName: 'wait_for_input',
      summary: 'Pick env',
      input: { reason: 'Pick env' },
    })

    let hubCall = 0
    const gatedModel = createFauxModel({
      responses: Array.from({ length: 6 }, () => (req) => {
        if (req.system.includes('You are the hub session')) {
          hubCall++
          if (hubCall === 1) {
            return fauxToolCall('bash', { command: 'echo approve-me' })
          }
          if (hubCall === 2) {
            return [
              fauxToolCall('session_forward', {
                session_id: childWaiting.id,
                text: 'Proceed in chat B',
              }),
              fauxToolCall('timers', {
                action: 'create',
                kind: 'followup',
                delay_seconds: 60,
                message: 'Room B reminder',
              }),
            ]
          }
          if (req.lastUserText.includes('Room B reminder')) {
            return fauxText('Reminder delivered to room B')
          }
          return fauxText('Forwarded after approval')
        }
        return fauxText('Child received forwarded approval')
      }),
    })
    runtime.registerDriver(
      createVelaAgentDriver({
        db,
        agentDir: root,
        blobs: runtime.blobs,
        environments: runtime.environments,
        timers: runtime.timers,
        subscriptions: runtime.subscriptions,
        eventBus: runtime.eventBus,
        defaultModel: gatedModel,
        offline: true,
        toolApprovalCheck: async (toolName) =>
          toolName === 'bash'
            ? { requireApproval: true, summary: 'Run bash?' }
            : undefined,
      }),
    )

    await ingest({
      channel: 'lark',
      dedupeKey: 'b-active-1',
      externalChatId: 'chat-B',
      kind: 'group',
      messageId: 'msg-b-1',
      senderId: 'u1',
      senderName: 'Liam',
      mentioned: true,
      text: 'Forward this to child and set reminder',
      timestamp: new Date().toISOString(),
    })
    await ingest({
      channel: 'lark',
      dedupeKey: 'a-passive-1',
      externalChatId: 'chat-A',
      kind: 'group',
      messageId: 'msg-a-passive',
      senderId: 'u2',
      senderName: 'Other',
      passive: true,
      text: 'Passive noise in room A',
      timestamp: new Date().toISOString(),
      attachments: [{ ref: 'room-a-att', name: 'room-a.txt' }],
    })
    await runtime.waitForIdle(hub.id)
    expect(runtime.sessions.get(hub.id)?.state).toBe('waiting_human')

    const pendingApproval = runtime.listPendingApprovals(hub.id)[0]!
    runtime.resolveApproval({
      approvalId: pendingApproval.id,
      decision: 'approved',
    })
    await runtime.waitForIdle(hub.id)
    await runtime.waitForIdle(childWaiting.id)
    expect(runtime.sessions.get(childWaiting.id)?.state).toBe('idle')
    expect(
      delivered.some(
        (m) =>
          m.externalChatId === 'chat-B' &&
          m.text.includes('Forwarded after approval'),
      ),
    ).toBe(true)

    const timerRow = runtime.timers.list({ sessionId: hub.id })[0]!
    db.run(
      'UPDATE timers SET next_fire_at = ? WHERE id = ?',
      new Date(Date.now() - 1000).toISOString(),
      timerRow.id,
    )
    runtime.timers.tick()
    await runtime.waitForIdle(hub.id)
    expect(
      delivered.some(
        (m) =>
          m.externalChatId === 'chat-B' &&
          m.text.includes('Reminder delivered to room B'),
      ),
    ).toBe(true)
  } finally {
    await runtime.dispose()
    db.close()
  }
})

test('R3 Codex P1: wait_for_input resolved via resolveApproval preserves originating Room B route and replyToMessageId on fresh run', async () => {
  const root = tempRoot('vela-r3-wait-route-')
  const db = openDatabase({ path: join(root, 'vela.db') })
  const delivered: ChannelOutboundMessage[] = []
  let ingest!: Parameters<ChannelAdapter['start']>[0]['ingest']
  const model = createFauxModel({
    responses: [
      fauxToolCall('wait_for_input', { reason: 'Confirm deployment target' }),
      fauxText('Deploy to staging or prod?'),
      (req) => {
        expect(req.lastUserText).toContain('staging')
        return fauxText('Proceeding with staging deploy')
      },
    ],
  })
  const runtime = new VelaRuntimeEngine({ db, agentDir: root })
  await runtime.registerChannel({
    name: 'lark',
    async start(ctx) {
      ingest = ctx.ingest
    },
    async stop() {},
    async deliver(msg) {
      delivered.push(msg)
      return { externalMessageId: `out-${delivered.length}` }
    },
  })
  runtime.registerDriver(
    createVelaAgentDriver({
      db,
      agentDir: root,
      blobs: runtime.blobs,
      environments: runtime.environments,
      timers: runtime.timers,
      subscriptions: runtime.subscriptions,
      eventBus: runtime.eventBus,
      defaultModel: model,
      offline: true,
    }),
  )

  try {
    const project = runtime.projects.create({ name: 'multi-wait', cwd: root })
    const hub = runtime.sessions.create({
      projectId: project.id,
      kind: 'topic',
      location: { environment: 'local', cwd: root },
    })
    runtime.bindings.upsert({
      channel: 'lark',
      externalId: 'chat-room-A',
      kind: 'group',
      projectId: project.id,
      sessionId: hub.id,
      enabled: true,
    })
    runtime.bindings.upsert({
      channel: 'lark',
      externalId: 'chat-room-B',
      kind: 'group',
      projectId: project.id,
      sessionId: hub.id,
      enabled: true,
    })

    await ingest({
      channel: 'lark',
      dedupeKey: 'room-b-wait-1',
      externalChatId: 'chat-room-B',
      kind: 'group',
      messageId: 'msg-room-B-99',
      senderId: 'u1',
      senderName: 'Liam',
      mentioned: true,
      text: 'Deploy the release',
      timestamp: new Date().toISOString(),
    })
    await runtime.waitForIdle(hub.id)
    expect(runtime.sessions.get(hub.id)?.state).toBe('waiting_human')

    const approval = runtime.listPendingApprovals(hub.id)[0]!
    runtime.resolveApproval({
      approvalId: approval.id,
      decision: 'approved',
      reason: 'staging',
      decidedBy: 'Liam',
    })
    await runtime.waitForIdle(hub.id)

    const finalOutbox = delivered.find((m) =>
      m.text.includes('Proceeding with staging deploy'),
    )
    expect(finalOutbox).toBeDefined()
    expect(finalOutbox?.externalChatId).toBe('chat-room-B')
    expect(finalOutbox?.replyToMessageId).toBe('msg-room-B-99')
  } finally {
    await runtime.dispose()
    db.close()
  }
})
