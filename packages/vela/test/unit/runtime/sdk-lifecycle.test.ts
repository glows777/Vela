import { afterEach, expect, test } from 'bun:test'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { openDatabase } from '../../../src/db/sqlite.ts'
import { SessionStore } from '../../../src/driver/session/index.ts'
import {
  createRuntime,
  type RuntimeEvent,
  type StreamDeltaEvent,
} from '../../../src/index.ts'
import { openaiChatGPTLogin } from '../../../src/providers/auth/oauth/openai-chatgpt.ts'
import { memoryCredentialStore } from '../../../src/providers/auth/store.ts'
import {
  type ProviderDefinition,
  resolveModel,
} from '../../../src/providers/models/index.ts'
import type { ChannelAdapter } from '../../../src/runtime/index.ts'
import {
  createFauxModel,
  fauxHang,
  fauxText,
  fauxToolCall,
} from '../../../src/testing/core/index.ts'
import { createCleanupTracker } from '../../support/runtime-fixtures.ts'

const tracker = createCleanupTracker('vela-sdk-')

const tempRoot = (prefix: string) => tracker.tempDir(prefix)

afterEach(() => tracker.run())

test('createRuntime() ephemeral mode runs prompts, streams events/deltas, manages blobs and disposes idempotently', async () => {
  const runtime = createRuntime({
    ephemeral: true,
    mcp: false,
    defaultModel: createFauxModel({
      responses: [fauxText('Hello from isomorphic runtime!')],
    }),
  })

  const events: RuntimeEvent[] = []
  const deltas: StreamDeltaEvent[] = []
  const offEvents = runtime.events.subscribe((ev) => events.push(ev))
  const offDeltas = runtime.events.subscribeDeltas((d) => deltas.push(d))

  try {
    const chat = await runtime.sessions.create({
      id: 'chat-1',
      projectId: null,
      name: 'Direct Chat',
    })
    expect(chat.projectId).toBeNull()
    expect(chat.name).toBe('Direct Chat')

    const stored = await runtime.blobs.storeInbound({
      sessionId: chat.id,
      filename: 'note.txt',
      mimeType: 'text/plain',
      bytes: new TextEncoder().encode('hello blob'),
    })
    expect(await runtime.blobs.get(stored.id)).toMatchObject({
      id: stored.id,
      filename: 'note.txt',
    })
    expect(await runtime.blobs.list(chat.id)).toHaveLength(1)
    expect(new TextDecoder().decode(await runtime.blobs.read(stored.id))).toBe(
      'hello blob',
    )

    const { eventId, inserted } = await runtime.prompt(chat.id, {
      text: 'Say hi',
      dedupeKey: 'req-1',
    })
    expect(eventId).toBeTruthy()
    expect(inserted).toBe(true)

    await runtime.waitForIdle(chat.id)

    const page = await runtime.sessions.messages({ sessionId: chat.id })
    expect(page.messages.length).toBeGreaterThanOrEqual(2)
    expect(
      page.messages.some(
        (m) => m.role === 'assistant' && m.text.includes('isomorphic runtime'),
      ),
    ).toBe(true)

    expect(events.length).toBeGreaterThan(0)
    expect(deltas.length).toBeGreaterThan(0)
    const listed = await runtime.events.list({ sessionId: chat.id })
    expect(listed.length).toBeGreaterThan(0)
    expect((await runtime.sessions.getLiveState(chat.id)).liveTurn).toBeNull()
    expect(await runtime.recover()).toEqual({
      interruptedJobs: [],
      recoveredRuns: [],
      requeuedInboxRuns: [],
      wokenSessions: [],
    })
  } finally {
    offEvents()
    offDeltas()
    await runtime.dispose()
    await runtime.dispose()
  }
})

test('createRuntime() persistent <agentDir>/vela.db covers projects, sessions, pagination, approvals, steer/stop, timers, subscriptions, bindings, channels', async () => {
  const root = tempRoot('vela-s3c2-runtime-')
  const agentDir = join(root, 'agent')
  const projectDir = join(root, 'workspace')
  mkdirSync(agentDir, { recursive: true })
  mkdirSync(projectDir, { recursive: true })
  writeFileSync(join(projectDir, 'keep.txt'), 'keep me')

  let hangStarted!: () => void
  const hangReady = new Promise<void>((resolve) => {
    hangStarted = resolve
  })
  const runtime = createRuntime({
    agentDir,
    mcp: false,
    trustOverride: () => true,
    tools: [
      {
        name: 'custom_echo',
        description: 'Echoes text after approval',
        inputSchema: z.object({ text: z.string() }),
        execute: async ({ text }) => `echo:${text}`,
      },
    ],
    toolApprovalCheck: (toolName) =>
      toolName === 'custom_echo'
        ? { requireApproval: true, summary: 'Approve custom_echo?' }
        : undefined,
    defaultModel: createFauxModel({
      responses: [
        fauxToolCall('custom_echo', { text: 'approved-payload' }),
        fauxText('After approval done'),
        fauxText('Second turn'),
        fauxText('Steer turn'),
        () => {
          hangStarted()
          return fauxHang()
        },
      ],
    }),
  })

  let unregisterDone = false
  const channel: ChannelAdapter = {
    name: 'mockchan',
    async start() {},
    async stop() {
      unregisterDone = true
    },
    async deliver() {
      return { externalMessageId: 'ext-1' }
    },
  }

  try {
    expect(runtime.agentDir).toBe(agentDir)
    expect(existsSync(join(agentDir, 'vela.db'))).toBe(true)

    await runtime.registerChannel(channel)
    await runtime.unregisterChannel('mockchan')
    expect(unregisterDone).toBe(true)

    const proj = await runtime.projects.create({
      name: 'Proj A',
      cwd: projectDir,
    })
    expect((await runtime.projects.get(proj.id))?.name).toBe('Proj A')
    expect((await runtime.projects.getByCwd(projectDir))?.id).toBe(proj.id)
    expect(await runtime.projects.list()).toHaveLength(1)
    expect(
      (await runtime.projects.update(proj.id, { name: 'Proj Alpha' })).name,
    ).toBe('Proj Alpha')

    const sess = await runtime.sessions.create({
      id: 'sess-main',
      projectId: proj.id,
    })
    const renamed = await runtime.sessions.rename(sess.id, 'Main Work')
    expect(renamed.name).toBe('Main Work')

    // Approval suspension & resolution
    await runtime.prompt(sess.id, { text: 'Run custom_echo please' })
    await runtime.waitForIdle(sess.id)
    const pending = await runtime.approvals.list(sess.id)
    expect(pending).toHaveLength(1)
    expect(pending[0]?.summary).toBe('Approve custom_echo?')

    const resolution = await runtime.approvals.resolve({
      approvalId: pending[0]!.id,
      decision: 'approved',
      decidedBy: 'liam',
    })
    expect(resolution.shouldWake).toBe(true)
    await runtime.waitForIdle(sess.id)
    expect(await runtime.approvals.list(sess.id)).toHaveLength(0)

    const afterApprovalMsgs = await runtime.sessions.messages({
      sessionId: sess.id,
    })
    expect(
      afterApprovalMsgs.messages.some(
        (m) => m.role === 'assistant' && m.text.includes('After approval done'),
      ),
    ).toBe(true)

    // Message cursor pagination
    await runtime.prompt(sess.id, { text: 'Another turn' })
    await runtime.waitForIdle(sess.id)
    const page1 = await runtime.sessions.messages({
      sessionId: sess.id,
      limit: 2,
    })
    expect(page1.messages).toHaveLength(2)
    expect(page1.nextCursor).toBeDefined()
    const page2 = await runtime.sessions.messages({
      sessionId: sess.id,
      cursor: page1.nextCursor,
      limit: 2,
    })
    expect(page2.messages.length).toBeGreaterThan(0)
    expect(page2.messages[0]!.seq).toBeGreaterThan(page1.messages.at(-1)!.seq)

    // Steer while idle queues steer & status reflects session
    await runtime.steer(sess.id, 'Steer note')
    await runtime.waitForIdle(sess.id)
    expect((await runtime.sessions.status(sess.id)).session.id).toBe(sess.id)

    // Stop an active hanging run
    await runtime.prompt(sess.id, { text: 'Hang now' })
    await hangReady
    expect(await runtime.stop(sess.id, 'cancel hang')).toBe(true)
    await runtime.waitForIdle(sess.id)

    // Timers, subscriptions, bindings CRUD
    const routine = await runtime.timers.createRoutine({
      projectId: proj.id,
      sessionId: sess.id,
      message: 'Daily ping',
      schedule: { time: '09:00' },
      timezone: 'UTC',
    })
    const followup = await runtime.timers.createFollowup({
      projectId: proj.id,
      sessionId: sess.id,
      message: 'Follow up',
      fireAt: new Date(Date.now() + 60_000).toISOString(),
    })
    expect(await runtime.timers.list({ sessionId: sess.id })).toHaveLength(2)
    expect(
      (await runtime.timers.update(routine.id, { enabled: false }))?.enabled,
    ).toBe(false)
    expect(await runtime.timers.delete(followup.id)).toBe(true)

    const sub = await runtime.subscriptions.create({
      source: 'github',
      eventKey: 'pr:opened',
      projectId: proj.id,
      sessionId: sess.id,
    })
    expect(
      await runtime.subscriptions.list({ sessionId: sess.id }),
    ).toHaveLength(1)
    expect(await runtime.subscriptions.remove(sub.id)).toBe(true)

    const binding = await runtime.bindings.upsert({
      channel: 'mockchan',
      externalId: 'chat_1',
      kind: 'group',
      projectId: proj.id,
      sessionId: sess.id,
    })
    expect((await runtime.bindings.get(binding.id))?.externalId).toBe('chat_1')
    expect(
      (await runtime.bindings.setEnabled(binding.id, false))?.enabled,
    ).toBe(false)
    expect(await runtime.bindings.list({ channel: 'mockchan' })).toHaveLength(1)
    expect(await runtime.bindings.remove(binding.id)).toBe(true)

    // Reset & delete session + remove project without deleting workspace on disk
    expect(sess.id).toBeTruthy()
    expect((await runtime.sessions.get(sess.id))?.leafMessageId).not.toBeNull()
    const resetSess = await runtime.sessions.reset(sess.id)
    expect(resetSess.id).toBe(sess.id)
    expect(resetSess.leafMessageId).toBeNull()
    expect(resetSess.state).toBe('idle')
    expect(await runtime.sessions.delete(resetSess.id)).toBe(true)
    expect(await runtime.projects.remove(proj.id)).toBe(true)
    expect(existsSync(join(projectDir, 'keep.txt'))).toBe(true)
  } finally {
    await runtime.dispose()
  }
})

test('Round 1 regressions: prompt routing, run_finished steer fallback, and active-branch message queries', async () => {
  const root = tempRoot('vela-s3c2-reg1-')
  const agentDir = join(root, 'agent')
  mkdirSync(agentDir, { recursive: true })
  const db = openDatabase({ path: join(agentDir, 'vela.db') })

  let steerableTurnReady!: () => void
  const canSteer = new Promise<void>((r) => {
    steerableTurnReady = r
  })
  let releaseTool!: () => void
  const toolDone = new Promise<void>((r) => {
    releaseTool = r
  })

  const runtime = createRuntime({
    db,
    agentDir,
    mcp: false,
    tools: [
      {
        name: 'slow_probe',
        description: 'Waits for release',
        inputSchema: z.object({}),
        execute: async () => {
          steerableTurnReady()
          await toolDone
          return 'probe-ok'
        },
      },
    ],
    defaultModel: createFauxModel({
      responses: [
        fauxToolCall('slow_probe', {}),
        fauxText('turn1-after-steer'),
        fauxText('run-finished-followup'),
      ],
    }),
  })

  let followupDone!: () => void
  const followupPromise = new Promise<void>((r) => {
    followupDone = r
  })
  let finishedCount = 0
  let sentOnFinished = false
  const off = runtime.events.subscribe((ev) => {
    if (ev.type === 'run_finished' && ev.sessionId === 'sess-a') {
      finishedCount += 1
      if (!sentOnFinished) {
        sentOnFinished = true
        void runtime.steer('sess-a', 'late-steer-becomes-prompt')
      } else if (finishedCount >= 2) {
        followupDone()
      }
    }
  })

  try {
    await runtime.sessions.create({ id: 'sess-a', projectId: null })
    await runtime.sessions.create({ id: 'sess-b', projectId: null })

    // P1-1: extra sessionId inside input must not reroute prompt('sess-a', ...) to 'sess-b'
    const bogusPayload = {
      text: 'Trigger slow tool',
      sessionId: 'sess-b',
    } as unknown as Parameters<typeof runtime.prompt>[1]
    await runtime.prompt('sess-a', bogusPayload)
    expect(
      (await runtime.sessions.messages({ sessionId: 'sess-b' })).messages,
    ).toEqual([])

    // P1-2: in-turn steer AND run_finished listener steer fallback both deliver cleanly
    await canSteer
    await runtime.steer('sess-a', 'mid-turn-steer')
    releaseTool()
    await followupPromise
    await runtime.waitForIdle('sess-a')

    const msgs = (await runtime.sessions.messages({ sessionId: 'sess-a' }))
      .messages
    expect(msgs.some((m) => m.text.includes('turn1-after-steer'))).toBe(true)
    expect(msgs.some((m) => m.text.includes('run-finished-followup'))).toBe(
      true,
    )

    // P1-7: custom_message preserves customType/display, abandoned branches are ignored, reset clears messages()
    const parentId = msgs[0]!.id
    db.run(
      `INSERT INTO vela_messages (session_id, id, parent_id, seq, kind, role, content_json, created_at)
       VALUES (?, ?, ?, ?, 'custom_message', 'user', ?, ?)`,
      'sess-a',
      'abandoned-branch-leaf',
      parentId,
      999,
      JSON.stringify({
        customType: 'memory',
        display: false,
        content: 'hidden-secret',
      }),
      new Date().toISOString(),
    )
    const afterBranch = (
      await runtime.sessions.messages({ sessionId: 'sess-a' })
    ).messages
    expect(afterBranch.some((m) => m.id === 'abandoned-branch-leaf')).toBe(
      false,
    )

    // Point leaf_message_id at custom_message to verify customType/display metadata preservation
    db.run(
      'UPDATE sessions SET leaf_message_id = ? WHERE id = ?',
      'abandoned-branch-leaf',
      'sess-a',
    )
    const onCustomBranch = (
      await runtime.sessions.messages({ sessionId: 'sess-a' })
    ).messages
    const customMsg = onCustomBranch.find(
      (m) => m.id === 'abandoned-branch-leaf',
    )
    expect(customMsg).toMatchObject({
      kind: 'custom_message',
      customType: 'memory',
      display: false,
      text: 'hidden-secret',
    })

    await runtime.sessions.reset('sess-a')
    expect(
      (await runtime.sessions.messages({ sessionId: 'sess-a' })).messages,
    ).toEqual([])
  } finally {
    off()
    await runtime.dispose()
    db.close()
  }
})

test('Round 1 regressions: resume restores saved location on failure, offline export/tree works, async rejections, and channel/handle enforcement', async () => {
  const root = tempRoot('vela-s3c2-reg2-')
  const agentDir = join(root, 'agent')
  const projectDir = join(root, 'proj')
  mkdirSync(agentDir, { recursive: true })
  mkdirSync(projectDir, { recursive: true })

  // P2-1 & P2-2: offline navigateTree / export without model; async rejections for clone on empty session
  const offlineDb = openDatabase({ path: join(agentDir, 'vela.db') })
  const vOffline = createRuntime({
    agentDir,
    db: offlineDb,
    providers: {},
    mcp: false,
  })
  try {
    await vOffline.ready()
    await vOffline.sessions.create({
      id: 'offline',
      location: { environment: 'local', cwd: projectDir },
    })
    await expect(vOffline.sessions.clone('offline')).rejects.toThrow(
      /Nothing to clone yet/,
    )
    const offStore = new SessionStore('offline', offlineDb)
    await offStore.loadSaved()
    const e1 = offStore.appendMessage({ role: 'user', content: 'first' })
    offStore.appendMessage({ role: 'user', content: 'second' })
    const nav = await vOffline.sessions.navigateTree('offline', e1.id, {
      summarize: false,
    })
    expect(nav.cancelled).toBe(false)
    const htmlPath = join(root, 'out.html')
    await vOffline.sessions.export('offline', 'html', htmlPath)
    expect(existsSync(htmlPath)).toBe(true)
  } finally {
    await vOffline.dispose()
    offlineDb.close()
  }

  // P1-3: saved location remains authoritative even when remote environment fails to prepare
  const sharedDb = openDatabase({ path: ':memory:' })
  const storeWrite = new SessionStore('relocate-fail', sharedDb)
  storeWrite.appendMessage({ role: 'user', content: 'hi' })
  storeWrite.persistLocation({
    environment: 'container-a',
    cwd: '/workspace',
  })

  const vFail = createRuntime({
    db: sharedDb,
    ephemeral: true,
    defaultModel: createFauxModel(),
    mcp: false,
  })
  try {
    await vFail.ready()
    await expect(vFail.sessions.inspect('relocate-fail')).rejects.toThrow(
      /unavailable/,
    )
    expect((await vFail.sessions.get('relocate-fail'))?.location).toEqual({
      environment: 'container-a',
      cwd: '/workspace',
    })
  } finally {
    await vFail.dispose()
    sharedDb.close()
  }

  // P1-4 & P2-8 & P2-6: channel available()/defaultRef() filter localOnly OAuth, pre-resolved handle cannot bypass on channel, environments load cleanly
  const creds = memoryCredentialStore()
  await creds.modify('openai', async () => ({
    type: 'oauth',
    access: 'at',
    refresh: 'rt',
    expires: Date.now() + 3_600_000,
    clientId: 'oaiapp_1',
    subject: 'user-1',
  }))
  const providers: Record<string, ProviderDefinition> = {
    openai: {
      oauth: openaiChatGPTLogin,
      authSource: (c) =>
        c?.type === 'oauth' ? 'OAuth (auth.json)' : undefined,
      models: [{ id: 'gpt-5.2', name: 'GPT-5.2' }],
      createModel: (_id, ctx) => {
        const base = createFauxModel({ responses: [fauxText('ok')] })
        return {
          ...base,
          doStream: async (params: Parameters<typeof base.doStream>[0]) => {
            if (!(await ctx.credential())) {
              throw new Error('Credential withheld on channel')
            }
            return base.doStream(params)
          },
        }
      },
    },
  }
  const localVela = createRuntime({
    ephemeral: true,
    mcp: false,
    providers,
    credentials: creds,
    defaultModel: 'openai/gpt-5.2',
  })
  try {
    await localVela.ready()
    expect(await localVela.models({ channel: 'lark' })).toEqual([])
    const preResolvedHandle = resolveModel('openai/gpt-5.2', {
      providers,
      credentials: creds,
    })

    // P2-6: createRuntime accepts declarative environments map cleanly without EnvironmentRegistry import
    const runtime = createRuntime({
      ephemeral: true,
      mcp: false,
      providers,
      credentials: creds,
      defaultModel: preResolvedHandle,
      environments: {
        sandbox: { image: 'alpine:3.20', network: 'off' },
      },
    })
    try {
      await runtime.ready()
      const chat = await runtime.sessions.create({
        id: 'chan-rt',
        projectId: null,
      })
      await runtime.bindings.upsert({
        channel: 'lark',
        externalId: 'c1',
        kind: 'group',
        sessionId: chat.id,
      })
      const runErrors: string[] = []
      runtime.events.subscribe((ev) => {
        if (ev.type === 'run_finished' && ev.sessionId === chat.id && ev.error)
          runErrors.push(ev.error)
      })
      await runtime.prompt(chat.id, { text: 'test channel block' })
      await runtime.waitForIdle(chat.id)
      // Re-resolved channel session blocks localOnly OAuth instead of reusing local handle's credential context
      expect(runErrors.join(' ')).toMatch(/Credential withheld on channel/)
      expect((await runtime.sessions.status(chat.id)).session.state).not.toBe(
        'running',
      )
    } finally {
      await runtime.dispose()
    }
  } finally {
    await localVela.dispose()
  }
})

test('Round 2 regressions: createRuntime honors saved channel from SessionStore on resume', async () => {
  const dir = tempRoot('vela-r2-saved-channel-')
  let seenCredentialType: string | undefined
  const providers: Record<string, ProviderDefinition> = {
    openai: {
      oauth: openaiChatGPTLogin,
      authSource: (c) => c?.type,
      models: [{ id: 'gpt-5.2' }],
      createModel: (_id, ctx) => {
        const inner = createFauxModel({
          responses: [fauxText('first'), fauxText('second')],
        })
        return {
          ...inner,
          async doStream(options: Parameters<typeof inner.doStream>[0]) {
            const cred = await ctx.credential()
            seenCredentialType = cred?.type
            return inner.doStream(options)
          },
        }
      },
    },
  }
  const credentials = memoryCredentialStore({
    openai: {
      type: 'oauth',
      access: 'oauth-tok',
      refresh: 'ref-tok',
      expires: Date.now() + 600_000,
    },
  })

  const seedDb = openDatabase({ path: join(dir, 'vela.db') })
  try {
    const store = new SessionStore('persisted-ch', seedDb)
    store.setChannel('lark')
    store.appendMessage({ role: 'user', content: 'step 1' })
    store.appendMessage({ role: 'assistant', content: 'first' })
  } finally {
    seedDb.close()
  }

  seenCredentialType = 'should-stay-undefined'
  const runtime = createRuntime({
    agentDir: dir,
    mcp: false,
    credentials,
    providers,
    defaultModel: 'openai/gpt-5.2',
  })
  try {
    await runtime.ready()
    await runtime.prompt('persisted-ch', { text: 'step 2' })
    await runtime.waitForIdle('persisted-ch')
    expect((await runtime.sessions.get('persisted-ch'))?.state).toBe('idle')
    expect(seenCredentialType).toBeUndefined()
  } finally {
    await runtime.dispose()
  }
})

test('Round 2 regressions: unconsumed steer() persists into inbox_events across waiting_human and failure', async () => {
  const dir = tempRoot('vela-r2-steer-durable-')
  let steeredOnWait: Promise<void> | undefined
  const dbPath = join(dir, 'vela.db')
  const runtime = createRuntime({
    agentDir: dir,
    mcp: false,
    trustOverride: () => true,
    defaultModel: createFauxModel({
      responses: [
        fauxToolCall('dangerous_action', {}),
        fauxText('after approval'),
        fauxText('from preserved steer'),
      ],
    }),
    tools: [
      {
        name: 'dangerous_action',
        description: 'Needs approval',
        inputSchema: z.object({}),
        execute: async () => 'ran-tool',
      },
    ],
    toolApprovalCheck: (toolName) =>
      toolName === 'dangerous_action'
        ? { requireApproval: true, summary: 'Approve dangerous_action' }
        : undefined,
  })
  const unsub = runtime.events.subscribe((evt) => {
    if (
      evt.sessionId === 'steer-wait' &&
      evt.type === 'approval_requested' &&
      !steeredOnWait
    ) {
      steeredOnWait = runtime.steer(
        'steer-wait',
        'follow up while waiting approval',
      )
    }
  })
  try {
    const created = await runtime.sessions.create({ id: 'steer-wait' })
    await runtime.prompt(created.id, { text: 'run tool' })
    await runtime.waitForIdle(created.id)
    await steeredOnWait
    expect(steeredOnWait).toBeDefined()
    expect((await runtime.sessions.get(created.id))?.state).toBe(
      'waiting_human',
    )

    const pendingInbox = openDatabase({ path: dbPath, readonly: true })
    try {
      const pendingRows = pendingInbox.all<{ payload_json: string }>(
        "SELECT payload_json FROM inbox_events WHERE session_id = ? AND status = 'pending'",
        created.id,
      )
      expect(
        pendingRows.some((r) =>
          r.payload_json.includes('follow up while waiting approval'),
        ),
      ).toBe(true)
    } finally {
      pendingInbox.close()
    }

    const approvals = await runtime.approvals.list(created.id)
    expect(approvals).toHaveLength(1)
    await runtime.approvals.resolve({
      approvalId: approvals[0]!.id,
      decision: 'approved',
    })
    await runtime.waitForIdle(created.id)

    const page = await runtime.sessions.messages({ sessionId: created.id })
    expect(
      page.messages.some((m) =>
        m.text.includes('follow up while waiting approval'),
      ),
    ).toBe(true)
    expect(
      page.messages.some((m) => m.text.includes('from preserved steer')),
    ).toBe(true)
  } finally {
    unsub()
    await runtime.dispose()
  }
})
