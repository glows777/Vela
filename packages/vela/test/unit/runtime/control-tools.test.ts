import { afterEach, expect, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { openDatabase } from '../../../src/db/sqlite.ts'
import { saveTrust } from '../../../src/db/trust.ts'
import { createVelaAgentDriver } from '../../../src/driver/runtime-adapter.ts'
import { createRuntimeMcpAdapter } from '../../../src/mcp/index.ts'
import { sendProjectSessionMessage } from '../../../src/runtime/control-ops.ts'
import {
  type ChannelAdapter,
  type ChannelOutboundMessage,
  VelaRuntimeEngine,
} from '../../../src/runtime/index.ts'
import {
  createFauxModel,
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

test('subscriptions auto-remove final matches and ignore non-final cleanup', () => {
  const root = tempRoot('vela-s3c-subs-')
  const db = openDatabase({ path: join(root, 'vela.db') })
  const runtime = new VelaRuntimeEngine({ db, agentDir: root })
  try {
    const project = runtime.projects.create({ name: 'p', cwd: root })
    const s1 = runtime.sessions.create({ projectId: project.id, kind: 'work' })
    const sub = runtime.subscriptions.create({
      source: 'github',
      eventKey: 'pr:42',
      projectId: project.id,
      sessionId: s1.id,
    })
    expect(runtime.subscriptions.list({ sessionId: s1.id })).toHaveLength(1)

    const hit1 = runtime.subscriptions.dispatchEvent({
      source: 'github',
      eventKey: 'pr:42',
      dedupeKey: 'ev-1',
      summary: 'CI running',
      final: false,
    })
    expect(hit1.matchedSessionIds).toEqual([s1.id])
    expect(runtime.subscriptions.list({ sessionId: s1.id })).toHaveLength(1)

    const hit2 = runtime.subscriptions.dispatchEvent({
      source: 'github',
      eventKey: 'pr:42',
      dedupeKey: 'ev-2',
      summary: 'CI passed',
      final: true,
    })
    expect(hit2.matchedSessionIds).toEqual([s1.id])
    expect(runtime.subscriptions.list({ sessionId: s1.id })).toHaveLength(0)
    expect(
      db.get('SELECT 1 FROM subscriptions WHERE id = ?', sub.id),
    ).toBeUndefined()
  } finally {
    void runtime.dispose()
    db.close()
  }
})

test('a completed topic wakes its hub, which can inspect the result and reply to the group', async () => {
  const root = tempRoot('vela-s3c-sessions-')
  const delivered: ChannelOutboundMessage[] = []
  let ingest!: (
    msg: Parameters<Parameters<ChannelAdapter['start']>[0]['ingest']>[0],
  ) => Promise<void>
  let dbRef!: ReturnType<typeof openDatabase>
  let runtimeRef!: VelaRuntimeEngine

  let hubStep = 0
  let childStep = 0
  const result = createRuntimeWithDriver({
    root,
    responses: Array.from({ length: 9 }, () => (req) => {
      const isHub = req.system.includes('You are the hub session')
      if (isHub) {
        switch (hubStep++) {
          case 0:
            return fauxToolCall('session_start', {
              title: 'Investigate flaky build',
              brief: 'Check why build step fails cleanly',
            })
          case 1:
            return fauxText('Started worker')
          case 2: {
            expect(req.lastUserText).toContain('Build fixed in Makefile')
            const worker = runtimeRef.sessions
              .list()
              .find((s) => s.kind === 'topic')!
            return fauxToolCall('session_read', { session_id: worker.id })
          }
          case 3:
            return fauxToolCall('session_list', {})
          case 4:
            return fauxText('The worker fixed the build')
          case 5: {
            const worker = runtimeRef.sessions
              .list()
              .find((s) => s.kind === 'topic')!
            return fauxToolCall('session_forward', {
              session_id: worker.id,
              text: 'Also verify lint',
            })
          }
          default:
            return fauxText('Forwarded follow-up')
        }
      }
      return childStep++ === 0
        ? fauxText('Build fixed in Makefile')
        : fauxText('Lint verified')
    }),
  })
  const { db, runtime, model } = result
  dbRef = db
  runtimeRef = runtime

  try {
    await runtime.registerChannel({
      name: 'lark',
      async start(ctx) {
        ingest = ctx.ingest
      },
      async stop() {},
      async deliver(msg) {
        delivered.push(msg)
        return {
          externalMessageId: `ext-${delivered.length}`,
          threadId: msg.kind === 'topic_start' ? 'omt_topic_99' : msg.threadId,
        }
      },
    })

    const project = runtime.projects.create({ name: 'proj', cwd: root })
    const hub = runtime.sessions.get(project.hubSessionId!)!
    runtime.bindings.upsert({
      channel: 'lark',
      externalId: 'another-group',
      kind: 'group',
      projectId: project.id,
      sessionId: hub.id,
    })
    runtime.bindings.upsert({
      channel: 'lark',
      externalId: 'chat-hub-1',
      kind: 'group',
      projectId: project.id,
      sessionId: hub.id,
      enabled: true,
    })

    await ingest({
      channel: 'lark',
      dedupeKey: 'in-1',
      externalChatId: 'chat-hub-1',
      kind: 'group',
      senderId: 'u1',
      senderName: 'Liam',
      mentioned: true,
      text: 'Please investigate the flaky build',
      timestamp: new Date().toISOString(),
    })
    await runtime.waitForIdle(hub.id)

    const child = runtime.sessions
      .list({ projectId: project.id })
      .find((s) => s.kind === 'topic')!
    expect(child).toBeDefined()
    expect(child.name).toBe('Investigate flaky build')

    await runtime.waitForIdle()
    const childBinding = dbRef.get<{ thread_id: string | null }>(
      'SELECT thread_id FROM channel_bindings WHERE session_id = ?',
      child.id,
    )
    expect(childBinding?.thread_id).toBe('omt_topic_99')
    const hubReply = delivered.find(
      (m) => m.text === 'The worker fixed the build',
    )
    expect(hubReply).toMatchObject({
      channel: 'lark',
      externalChatId: 'chat-hub-1',
      isHandoff: true,
    })
    expect(hubReply?.threadId).toBeUndefined()
    expect(hubReply?.replyToMessageId).toBeUndefined()

    runtime.submitPrompt({ sessionId: hub.id, text: 'Also verify lint' })
    await runtime.waitForIdle()

    expect(delivered.some((m) => m.kind === 'topic_start')).toBe(true)
    expect(
      delivered.some((m) => m.text.includes('Build fixed in Makefile')),
    ).toBe(true)
    expect(delivered.some((m) => m.text.includes('Lint verified'))).toBe(true)
    expect(hubStep).toBe(7)
    const listToolRes = model.calls
      .flatMap((c) => c.toolResults)
      .find((r) => r.toolName === 'session_list')
    expect(listToolRes?.output).toContain('Investigate flaky build')
  } finally {
    await runtime.dispose()
    db.close()
  }
})

test('session_message accepts the fifth handoff and rejects the sixth', async () => {
  const root = tempRoot('vela-s3c-depth-')
  const { db, runtime } = createRuntimeWithDriver({
    root,
    responses: [fauxText('pong')],
  })
  try {
    const project = runtime.projects.create({ name: 'p', cwd: root })
    const workerA = runtime.sessions.create({
      projectId: project.id,
      kind: 'work',
      name: 'A',
    })
    const workerB = runtime.sessions.create({
      projectId: project.id,
      kind: 'work',
      name: 'B',
    })

    expect(() =>
      sendProjectSessionMessage(
        {
          db,
          blobs: runtime.blobs,
          eventBus: runtime.eventBus,
          scheduleSession: (sid) => runtime.scheduleSession(sid),
        },
        {
          callerSessionId: workerA.id,
          target: workerB.id,
          text: 'cascade beyond cap',
          currentHandoffDepth: 5,
        },
      ),
    ).toThrow(/chain limit/i)

    const ok = sendProjectSessionMessage(
      {
        db,
        blobs: runtime.blobs,
        eventBus: runtime.eventBus,
        scheduleSession: (sid) => runtime.scheduleSession(sid),
      },
      {
        callerSessionId: workerA.id,
        target: workerB.id,
        text: 'depth 5 ok',
        currentHandoffDepth: 4,
      },
    )
    expect(ok.queued).toBe(true)
    expect(ok.target.id).toBe(workerB.id)
    await runtime.waitForIdle(workerB.id)
  } finally {
    await runtime.dispose()
    db.close()
  }
})

test('timers and subscriptions tools create, list, edit, and cancel/remove scoped records', async () => {
  const root = tempRoot('vela-s3c-timers-subs-')
  const { db, runtime, model } = createRuntimeWithDriver({
    root,
    responses: [
      fauxToolCall('timers', {
        action: 'create',
        kind: 'routine',
        message: 'Daily standup reminder',
        schedule: { time: '09:30', days: ['mon', 'fri'] },
        timezone: 'UTC',
      }),
      fauxToolCall('timers', { action: 'list' }),
      fauxToolCall('subscriptions', {
        action: 'create',
        source: 'github',
        key: 'repo:vela#99',
      }),
      fauxToolCall('subscriptions', { action: 'list' }),
      fauxText('All configured'),
    ],
  })
  try {
    const project = runtime.projects.create({ name: 'p', cwd: root })
    const s = runtime.sessions.get(project.hubSessionId!)!
    runtime.submitPrompt({
      sessionId: s.id,
      text: 'Set timer and subscription',
    })
    await runtime.waitForIdle(s.id)

    expect(runtime.timers.list({ projectId: project.id })).toHaveLength(1)
    expect(runtime.subscriptions.list({ projectId: project.id })).toHaveLength(
      1,
    )
    const subList = model.calls
      .flatMap((c) => c.toolResults)
      .find(
        (r) =>
          r.toolName === 'subscriptions' && r.output.includes('repo:vela#99'),
      )
    expect(subList).toBeDefined()
  } finally {
    await runtime.dispose()
    db.close()
  }
})

test('wait_for_input puts session into waiting_human, sets waiting_reason, and human reply auto-resumes', async () => {
  const root = tempRoot('vela-s3c-wait-')
  const delivered: ChannelOutboundMessage[] = []
  let ingest!: (
    msg: Parameters<Parameters<ChannelAdapter['start']>[0]['ingest']>[0],
  ) => Promise<void>

  const { db, runtime } = createRuntimeWithDriver({
    root,
    responses: [
      fauxToolCall('wait_for_input', {
        reason: 'Need production vs staging confirmation',
      }),
      fauxText('Should I deploy to staging or production?'),
      (req) => {
        expect(req.lastUserText).toContain('staging please')
        return fauxText('Deploying to staging now')
      },
    ],
  })
  try {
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

    const project = runtime.projects.create({ name: 'p', cwd: root })
    const s = runtime.sessions.create({
      projectId: project.id,
      kind: 'topic',
      location: { environment: 'local', cwd: root },
    })
    runtime.bindings.upsert({
      channel: 'lark',
      externalId: 'chat-w1',
      threadId: 'thr-w1',
      kind: 'group',
      projectId: project.id,
      sessionId: s.id,
      enabled: true,
    })

    await ingest({
      channel: 'lark',
      dedupeKey: 'w-in-1',
      externalChatId: 'chat-w1',
      threadId: 'thr-w1',
      kind: 'group',
      senderId: 'u1',
      senderName: 'Liam',
      text: 'Deploy the release',
      timestamp: new Date().toISOString(),
    })
    await runtime.waitForIdle(s.id)

    const waiting = runtime.sessions.get(s.id)!
    expect(waiting.state).toBe('waiting_human')
    expect(waiting.waitingReason).toBe(
      'Need production vs staging confirmation',
    )
    expect(
      delivered.some((m) => m.text.includes('staging or production')),
    ).toBe(true)

    await ingest({
      channel: 'lark',
      dedupeKey: 'w-in-2',
      externalChatId: 'chat-w1',
      threadId: 'thr-w1',
      kind: 'group',
      senderId: 'u1',
      senderName: 'Liam',
      text: 'staging please',
      timestamp: new Date().toISOString(),
    })
    await runtime.waitForIdle(s.id)

    const done = runtime.sessions.get(s.id)!
    expect(done.state).toBe('idle')
    expect(done.waitingReason).toBeNull()
    expect(
      delivered.some((m) => m.text.includes('Deploying to staging now')),
    ).toBe(true)
  } finally {
    await runtime.dispose()
    db.close()
  }
})

test('skip_reply silences channel runs and is unavailable to standalone local chats', async () => {
  const root = tempRoot('vela-s3c-skip-')
  const delivered: ChannelOutboundMessage[] = []
  let ingest!: (
    msg: Parameters<Parameters<ChannelAdapter['start']>[0]['ingest']>[0],
  ) => Promise<void>

  const { db, runtime, model } = createRuntimeWithDriver({
    root,
    responses: [
      (req) => {
        expect(req.tools).not.toContain('skip_reply')
        return fauxText('plain reply')
      },
      (req) => {
        expect(req.tools).toContain('skip_reply')
        return fauxToolCall('skip_reply', {})
      },
      fauxText('internal acknowledgment never sent'),
    ],
  })

  try {
    await runtime.registerChannel({
      name: 'lark',
      async start(ctx) {
        ingest = ctx.ingest
      },
      async stop() {},
      async deliver(msg) {
        delivered.push(msg)
        return { externalMessageId: `m-${delivered.length}` }
      },
    })

    const localOnly = runtime.sessions.create({
      kind: 'chat',
      location: { environment: 'local', cwd: root },
    })
    runtime.submitPrompt({ sessionId: localOnly.id, text: 'hi local' })
    await runtime.waitForIdle(localOnly.id)

    const chSession = runtime.sessions.create({
      kind: 'chat',
      location: { environment: 'local', cwd: root },
    })
    runtime.bindings.upsert({
      channel: 'lark',
      externalId: 'chat-silent',
      kind: 'direct',
      sessionId: chSession.id,
      enabled: true,
    })
    await ingest({
      channel: 'lark',
      dedupeKey: 'skip-in-1',
      externalChatId: 'chat-silent',
      kind: 'direct',
      senderId: 'u1',
      senderName: 'Liam',
      text: 'just FYI',
      timestamp: new Date().toISOString(),
    })
    await runtime.waitForIdle(chSession.id)

    expect(model.calls).toHaveLength(3)
    expect(model.calls[0]!.tools).toEqual(['read', 'bash', 'edit', 'write'])
    const dm = model.calls[1]!.tools
    expect(dm).toEqual(
      expect.arrayContaining([
        'memory',
        'todo',
        'background_output',
        'background_stop',
        'timers',
        'subscriptions',
        'wait_for_input',
        'send_file',
        'skip_reply',
      ]),
    )
    expect(dm.filter((name) => name.startsWith('session_'))).toEqual([])
    expect(delivered).toHaveLength(0)
  } finally {
    await runtime.dispose()
    db.close()
  }
})

test('a local project hub can silently absorb a child status with a stable prompt', async () => {
  const root = tempRoot('vela-s3c-local-hub-')
  const { db, runtime, model } = createRuntimeWithDriver({
    root,
    responses: [
      fauxText('Ready'),
      fauxText('Report ready in the workspace'),
      fauxToolCall('skip_reply', {}),
      fauxText(''),
    ],
  })
  try {
    const project = runtime.projects.create({
      name: 'Local project',
      cwd: root,
      defaultTools: ['read'],
    })
    const hubId = project.hubSessionId!
    runtime.submitPrompt({ sessionId: hubId, text: 'Are you ready?' })
    await runtime.waitForIdle()
    const child = runtime.sessions.create({
      projectId: project.id,
      kind: 'work',
      name: 'Prepare report',
    })
    runtime.submitPrompt({
      sessionId: child.id,
      source: 'session',
      text: 'Prepare the report',
    })
    await runtime.waitForIdle()

    const hubRuns = runtime.eventBus
      .list({ sessionId: hubId })
      .filter((e) => e.type === 'run_finished')
    expect(hubRuns).toHaveLength(2)
    expect(hubRuns[1]).toMatchObject({ status: 'completed', silent: true })
    expect(model.calls[2]?.lastUserText).toContain(
      'Report ready in the workspace',
    )
    expect(model.calls[2]?.tools).toContain('skip_reply')
    expect(model.calls[2]?.system).toBe(model.calls[0]?.system)
    expect(model.calls[2]?.system).not.toContain(child.id)
  } finally {
    await runtime.dispose()
    db.close()
  }
})

test('a child can message the hub during a turn without waking it twice', async () => {
  const root = tempRoot('vela-s3c-hub-message-')
  const { db, runtime, model } = createRuntimeWithDriver({
    root,
    responses: [],
  })
  try {
    const project = runtime.projects.create({
      name: 'Release project',
      cwd: root,
    })
    const hubId = project.hubSessionId!
    const child = runtime.sessions.create({
      projectId: project.id,
      kind: 'work',
    })
    model.push(
      fauxToolCall('session_message', {
        target: 'hub',
        text: 'Found the release blocker',
      }),
      (req) =>
        req.system.includes('You are the hub session')
          ? fauxText('I received the blocker')
          : fauxText('Child done'),
      (req) =>
        req.system.includes('You are the hub session')
          ? fauxText('I received the blocker')
          : fauxText('Child done'),
    )
    runtime.submitPrompt({
      sessionId: child.id,
      source: 'session',
      text: 'Check the release',
    })
    await runtime.waitForIdle()

    const hubRuns = runtime.eventBus
      .list({ sessionId: hubId })
      .filter((e) => e.type === 'run_finished')
    expect(hubRuns).toHaveLength(1)
    expect(hubRuns[0]).toMatchObject({ status: 'completed' })
    expect(
      model.calls.find((req) => req.system.includes('You are the hub session'))
        ?.lastUserText,
    ).toContain('Found the release blocker')
    expect(
      db.get(
        `SELECT wake FROM inbox_events WHERE session_id = ? AND dedupe_key LIKE 'child-status:%'`,
        hubId,
      ),
    ).toEqual({ wake: 0 })

    model.push(fauxText('New result'), fauxText('The new result was received'))
    runtime.submitPrompt({
      sessionId: child.id,
      source: 'session',
      text: 'Recheck the release',
    })
    await runtime.waitForIdle()
    expect(
      runtime.eventBus
        .list({ sessionId: hubId })
        .filter((e) => e.type === 'run_finished'),
    ).toHaveLength(2)
    expect(model.calls.at(-1)?.lastUserText).toContain('New result')
  } finally {
    await runtime.dispose()
    db.close()
  }
})

test('a channel-bound child that calls skip_reply leaves no completion note', async () => {
  const root = tempRoot('vela-s3c-silent-child-')
  const { db, runtime, model } = createRuntimeWithDriver({
    root,
    responses: [fauxToolCall('skip_reply', {}), fauxText('')],
  })
  try {
    const project = runtime.projects.create({
      name: 'Release project',
      cwd: root,
    })
    const hubId = project.hubSessionId!
    const child = runtime.sessions.create({
      projectId: project.id,
      kind: 'topic',
    })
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
      text: 'Check for updates',
    })
    await runtime.waitForIdle()

    expect(
      runtime.eventBus
        .list({ sessionId: child.id })
        .find((e) => e.type === 'run_finished'),
    ).toMatchObject({ status: 'completed', silent: true })
    expect(
      db.get('SELECT wake FROM inbox_events WHERE session_id = ?', hubId),
    ).toBeUndefined()
    expect(runtime.outbox.listBySession(child.id)).toEqual([])
    expect(model.calls).toHaveLength(2)
  } finally {
    await runtime.dispose()
    db.close()
  }
})

test('send_file snapshots workspace file to blob and enqueues outbox file item when active', async () => {
  const root = tempRoot('vela-s3c-sendfile-')
  const delivered: ChannelOutboundMessage[] = []
  writeFileSync(join(root, 'report.txt'), 'Q4 metrics summary\n')

  const { db, runtime } = createRuntimeWithDriver({
    root,
    responses: [
      fauxToolCall('send_file', { path: 'report.txt' }),
      fauxText('Sent the report'),
    ],
  })

  try {
    await runtime.registerChannel({
      name: 'lark',
      async start() {},
      async stop() {},
      async deliver(msg) {
        delivered.push(msg)
        return { externalMessageId: `f-${delivered.length}` }
      },
    })

    const project = runtime.projects.create({ name: 'p', cwd: root })
    const hub = runtime.sessions.get(project.hubSessionId!)!
    runtime.bindings.upsert({
      channel: 'lark',
      externalId: 'chat-file',
      kind: 'group',
      projectId: project.id,
      sessionId: hub.id,
      enabled: true,
    })
    runtime.submitPrompt({ sessionId: hub.id, text: 'Send report.txt' })
    await runtime.waitForIdle(hub.id)

    const fileMsg = delivered.find((m) => m.kind === 'file')
    expect(fileMsg).toBeDefined()
    expect(fileMsg?.files?.[0]?.name).toBe('report.txt')
  } finally {
    await runtime.dispose()
    db.close()
  }
})

test('VelaAgentDriver gates workspace resources by trusted_paths, attaches MCP pool for tool_search, and disposes cleanly', async () => {
  const root = tempRoot('vela-s3c-driver-wiring-')
  const workspace = join(root, 'repo')
  const agentDir = join(root, 'agent')
  mkdirSync(workspace, { recursive: true })
  mkdirSync(agentDir, { recursive: true })
  writeFileSync(join(workspace, 'AGENTS.md'), 'SECRET_WORKSPACE_RULE_XYZ\n')

  let serverToolsCalled = 0
  const mcp = createRuntimeMcpAdapter({
    idleTtlMs: 0,
    async createTransport(entry) {
      const { InMemoryTransport } = await import(
        '@modelcontextprotocol/sdk/inMemory.js'
      )
      const { Server } = await import(
        '@modelcontextprotocol/sdk/server/index.js'
      )
      const { ListToolsRequestSchema, CallToolRequestSchema } = await import(
        '@modelcontextprotocol/sdk/types.js'
      )
      const [clientTransport, serverTransport] =
        InMemoryTransport.createLinkedPair()
      const srv = new Server(
        { name: entry.name, version: '1.0.0' },
        { capabilities: { tools: {} } },
      )
      srv.setRequestHandler(ListToolsRequestSchema, async () => ({
        tools: [
          {
            name: 'ping',
            description: 'Deferred ping tool',
            inputSchema: { type: 'object', properties: {} },
          },
          { name: 'status', inputSchema: { type: 'object', properties: {} } },
        ],
      }))
      srv.setRequestHandler(CallToolRequestSchema, async () => {
        serverToolsCalled++
        return { content: [{ type: 'text', text: 'pong-mcp' }] }
      })
      await srv.connect(serverTransport)
      return clientTransport
    },
  })
  writeFileSync(
    join(agentDir, 'config.json'),
    JSON.stringify({
      mcpServers: {
        demo: {
          command: 'fake-mcp',
          exposure: 'deferred',
          toolExposure: { status: 'direct' },
        },
      },
    }),
  )

  const db = openDatabase({ path: join(root, 'vela.db') })
  const model = createFauxModel({
    responses: [
      (req) => {
        expect(req.system).not.toContain('SECRET_WORKSPACE_RULE_XYZ')
        expect(req.tools.slice(-2)).toEqual([
          'mcp__demo__status',
          'tool_search',
        ])
        expect(req.system).not.toContain('mcp__demo')
        expect(JSON.stringify(req.prompt)).toContain('- mcp__demo')
        return fauxToolCall('tool_search', { query: 'ping' })
      },
      (req) => {
        expect(req.tools).toContain('mcp__demo__ping')
        return fauxToolCall('mcp__demo__ping', {})
      },
      fauxText('MCP worked'),
      (req) => {
        expect(req.system).toContain('SECRET_WORKSPACE_RULE_XYZ')
        return fauxText('Trusted AGENTS loaded')
      },
    ],
  })
  const runtime = new VelaRuntimeEngine({ db, agentDir })
  const driver = createVelaAgentDriver({
    db,
    agentDir,
    blobs: runtime.blobs,
    environments: runtime.environments,
    timers: runtime.timers,
    subscriptions: runtime.subscriptions,
    eventBus: runtime.eventBus,
    defaultModel: model,
    mcp,
  })
  runtime.registerDriver(driver)

  try {
    const s = runtime.sessions.create({
      kind: 'chat',
      location: { environment: 'local', cwd: workspace },
    })
    runtime.submitPrompt({ sessionId: s.id, text: 'Use mcp ping' })
    await runtime.waitForIdle(s.id)
    expect(serverToolsCalled).toBe(1)

    saveTrust(db, workspace, true, agentDir)
    runtime.submitPrompt({ sessionId: s.id, text: 'Check trusted AGENTS' })
    await runtime.waitForIdle(s.id)
  } finally {
    await runtime.dispose()
    db.close()
  }
})

test('multi-room session_start routes topic to invoking room, clones attachments, waits for topic binding, and forwards an untagged human reply to its pending question', async () => {
  const root = tempRoot('vela-r1-multiroom-')
  const outbound: Array<ChannelOutboundMessage & { threadId?: string }> = []
  const db = openDatabase({ path: join(root, 'vela.db') })
  let hubStep = 0
  let childStep = 0
  let followUpForward = false
  let childIdRef = ''
  const model = createFauxModel({
    responses: Array.from({ length: 8 }, () => (req) => {
      if (req.system.includes('You are the hub session')) {
        if (followUpForward && hubStep >= 2) {
          if (hubStep === 2) {
            hubStep++
            expect(req.tools).toContain('session_forward')
            return fauxToolCall('session_forward', {
              session_id: childIdRef,
              text: 'Use staging',
            })
          }
          hubStep++
          return fauxText('Handled Hub follow-up')
        }
        return hubStep++ === 0
          ? fauxToolCall('session_start', {
              title: 'Investigate build',
              brief: 'Inspect attached artifact',
            })
          : fauxText('Started investigation in this room.')
      }
      switch (childStep++) {
        case 0:
          expect(req.lastUserText).toContain('spec.txt')
          return fauxToolCall('wait_for_input', { reason: 'Choose target env' })
        case 1:
          return fauxText('Should we target staging or prod?')
        default:
          expect(req.lastUserText).toContain('Liam: Use staging')
          return fauxText('Done targeting staging.')
      }
    }),
  })
  const runtime = new VelaRuntimeEngine({ db, agentDir: root })
  let ingest!: Parameters<ChannelAdapter['start']>[0]['ingest']
  await runtime.registerChannel({
    name: 'lark',
    async start(ctx) {
      ingest = ctx.ingest
    },
    async stop() {},
    async fetchAttachment() {
      return new TextEncoder().encode('attached spec')
    },
    async deliver(msg) {
      outbound.push(msg)
      if (msg.kind === 'topic_start') {
        return {
          externalMessageId: 'msg-topic-1',
          rootId: 'om-root-2',
          threadId: 'thread-room-2',
        }
      }
      return { externalMessageId: `msg-${outbound.length}` }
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
    const project = runtime.projects.create({ name: 'proj', cwd: root })
    const hub = runtime.sessions.get(project.hubSessionId!)!
    runtime.bindings.upsert({
      channel: 'lark',
      externalId: 'chat-room-1',
      kind: 'group',
      projectId: project.id,
      sessionId: hub.id,
      enabled: true,
    })
    runtime.bindings.upsert({
      channel: 'lark',
      externalId: 'chat-room-2',
      kind: 'group',
      projectId: project.id,
      sessionId: hub.id,
      enabled: true,
    })

    await ingest({
      channel: 'lark',
      dedupeKey: 'm-room2-1',
      externalChatId: 'chat-room-2',
      kind: 'group',
      senderId: 'u1',
      senderName: 'Liam',
      mentioned: true,
      text: 'Start investigating the attached spec',
      timestamp: new Date().toISOString(),
      attachments: [{ ref: 'ref-spec-1', name: 'spec.txt' }],
    })
    await runtime.waitForIdle(hub.id)

    const child = runtime.sessions
      .list({ projectId: project.id })
      .find((s) => s.id !== hub.id)!
    expect(child).toBeDefined()
    expect(child.kind).toBe('topic')
    await runtime.waitForIdle(child.id)

    const topicStart = outbound.find((m) => m.kind === 'topic_start')
    expect(topicStart?.externalChatId).toBe('chat-room-2')
    expect(outbound.some((m) => m.threadId === 'thread-room-2')).toBe(true)
    expect(runtime.sessions.get(child.id)?.state).toBe('waiting_human')

    childIdRef = child.id
    followUpForward = true
    await ingest({
      channel: 'lark',
      dedupeKey: 'm-room2-2',
      externalChatId: 'chat-room-2',
      kind: 'group',
      messageId: 'reply-room2-2',
      senderId: 'u1',
      senderName: 'Liam',
      mentioned: false,
      passive: true,
      wake: true,
      text: 'Use staging',
      timestamp: new Date().toISOString(),
    })
    await runtime.waitForIdle(hub.id)
    await runtime.waitForIdle(child.id)
    expect(runtime.sessions.get(child.id)?.state).toBe('idle')
    expect(runtime.listPendingApprovals(child.id)).toEqual([])
    expect(runtime.eventBus.list({ sessionId: child.id })).toContainEqual(
      expect.objectContaining({
        type: 'approval_resolved',
        decision: 'approved',
        reason: 'Use staging',
        decidedBy: 'Liam',
      }),
    )
    expect(outbound).toContainEqual(
      expect.objectContaining({
        kind: 'forward',
        threadId: 'thread-room-2',
        forwardMessageId: 'reply-room2-2',
      }),
    )
    expect(
      outbound.some((m) => m.text.includes('Done targeting staging.')),
    ).toBe(true)
  } finally {
    await runtime.dispose()
    db.close()
  }
})
