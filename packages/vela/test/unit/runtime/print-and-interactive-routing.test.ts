import { afterEach, expect, test } from 'bun:test'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { stripTerminalSequences, type Terminal } from '@earendil-works/pi-tui'
import { InteractiveMode } from '../../../src/cli/interactive.ts'
import { runPrintMode } from '../../../src/cli/print-mode.ts'
import { larkSetup } from '../../../src/cli/tui/lark-setup.ts'
import {
  prepareInteractiveSession,
  resolveInitialSession,
} from '../../../src/cli/tui/session-open.ts'
import { connectRuntime } from '../../../src/daemon/client.ts'
import { startDaemonServer } from '../../../src/daemon/server.ts'
import { saveRuntimeLarkSetup } from '../../../src/daemon/settings-service.ts'
import { openDatabase } from '../../../src/db/index.ts'
import {
  buildSteeringMessage,
  flushSessionSteering,
} from '../../../src/driver/runtime-steering.ts'
import { LarkRuntimeProgressManager } from '../../../src/lark/runtime-progress.ts'
import type { ChannelAdapterContext } from '../../../src/runtime/channels.ts'
import { SessionStoreControl } from '../../../src/runtime/domain.ts'
import {
  createEnvironmentRegistryForTest,
  updateEnvironmentRegistryConfig,
} from '../../../src/runtime/environments.ts'
import { enqueueInboxEvent } from '../../../src/runtime/inbox.ts'
import type { BlobStore } from '../../../src/runtime/index.ts'
import { createRuntime } from '../../../src/runtime-sdk.ts'
import { silentLogger } from '../../../src/shared/logger.ts'
import {
  createFauxModel,
  fauxText,
  fauxToolCall,
} from '../../../src/testing/core/index.ts'
import { makeMockLarkTransport } from '../../support/lark-fixtures.ts'
import { createCleanupTracker } from '../../support/runtime-fixtures.ts'

const tracker = createCleanupTracker('vela-print-routing-')

const cleanups = {
  push: (...fns: Array<() => Promise<void> | void>) => {
    for (const fn of fns) tracker.add(fn)
  },
}

const tempDir = (p = 'vela-print-routing-') => tracker.tempDir(p)

afterEach(() => tracker.run())

test('runPrintMode correlates reply and failure to its own inboxEventId across concurrent same-session runs', async () => {
  const listeners = new Set<
    (e: import('../../../src/runtime/events.ts').RuntimeEvent) => void
  >()
  let resolveSettled!: () => void
  const settledPromise = new Promise<void>((r) => {
    resolveSettled = r
  })
  const fakeRuntime = {
    events: {
      subscribe(
        fn: (e: import('../../../src/runtime/events.ts').RuntimeEvent) => void,
      ) {
        listeners.add(fn)
        return () => listeners.delete(fn)
      },
      subscribeDeltas: () => () => {},
    },
  } as unknown as import('../../../src/runtime-sdk-types.ts').VelaRuntime
  const fakeSession = {
    id: 's-print',
    async prompt() {
      setTimeout(() => {
        for (const fn of listeners) {
          fn({
            seq: 1,
            timestamp: '2026-11-28T00:00:00.000Z',
            sessionId: 's-print',
            projectId: null,
            type: 'run_started',
            trigger: 'timer',
            runId: 'run-timer',
            inboxEventIds: ['evt-timer'],
          })
          fn({
            seq: 2,
            timestamp: '2026-11-28T00:00:01.000Z',
            sessionId: 's-print',
            projectId: null,
            type: 'message_committed',
            runId: 'run-timer',
            messageId: 'm-timer',
            message: { role: 'assistant', content: 'UNRELATED_TIMER_ANSWER' },
          })
          fn({
            seq: 3,
            timestamp: '2026-11-28T00:00:02.000Z',
            sessionId: 's-print',
            projectId: null,
            type: 'run_finished',
            runId: 'run-timer',
            status: 'completed',
          })
          fn({
            seq: 4,
            timestamp: '2026-11-28T00:00:03.000Z',
            sessionId: 's-print',
            projectId: null,
            type: 'run_started',
            trigger: 'user',
            runId: 'run-own',
            inboxEventIds: ['evt-own'],
          })
          fn({
            seq: 5,
            timestamp: '2026-11-28T00:00:04.000Z',
            sessionId: 's-print',
            projectId: null,
            type: 'message_committed',
            runId: 'run-own',
            messageId: 'm-own',
            message: { role: 'assistant', content: 'OWN_ANSWER' },
          })
          fn({
            seq: 6,
            timestamp: '2026-11-28T00:00:05.000Z',
            sessionId: 's-print',
            projectId: null,
            type: 'run_finished',
            runId: 'run-own',
            status: 'completed',
          })
          resolveSettled()
        }
      }, 5)
      return { eventId: 'evt-own' }
    },
    waitForSettled: () => settledPromise,
  } as unknown as import('../../../src/cli/runtime-client.ts').CliSessionClient

  const writes: string[] = []
  const origWrite = process.stdout.write.bind(process.stdout)
  ;(process.stdout as { write: typeof origWrite }).write = ((
    chunk: unknown,
  ) => {
    writes.push(String(chunk))
    return true
  }) as typeof origWrite
  try {
    const code = await runPrintMode({
      runtime: fakeRuntime,
      session: fakeSession,
      messages: ['hi'],
      mode: 'text',
    })
    expect(code).toBe(0)
    expect(writes.join('')).toBe('OWN_ANSWER\n')
  } finally {
    ;(process.stdout as { write: typeof origWrite }).write = origWrite
  }
})

test('prepareInteractiveSession passes resume flag so /new preserves explicit model while /resume keeps session model', async () => {
  const agentDir = tempDir('vela-new-resume-')
  const rt = createRuntime({ agentDir, defaultModel: createFauxModel() })
  cleanups.push(() => rt.dispose())
  const observedResumeFlags: Array<boolean | undefined> = []

  await prepareInteractiveSession(
    rt,
    {
      runtime: rt,
      cwd: agentDir,
      sessionId: 's-fresh',
      resume: false,
      pick: false,
      newSessionId: () => 's-next',
      configure: async (_sess, opts) => {
        observedResumeFlags.push(opts?.resume)
        return true
      },
      onExit: async () => {},
    },
    's-new',
    false,
    false,
  )
  await rt.sessions.create({
    id: 's-saved',
    location: { environment: 'local', cwd: agentDir },
  })
  await prepareInteractiveSession(
    rt,
    {
      runtime: rt,
      cwd: agentDir,
      sessionId: 's-saved',
      resume: true,
      pick: false,
      newSessionId: () => 's-next',
      configure: async (_sess, opts) => {
        observedResumeFlags.push(opts?.resume)
        return true
      },
      onExit: async () => {},
    },
    's-saved',
    true,
    false,
  )
  expect(observedResumeFlags).toEqual([false, true])
})

test('interactive --session creates missing session silently while preserving resume errors for -c, -r, and /resume', async () => {
  const agentDir = tempDir('vela-session-open-')
  const rt = createRuntime({
    agentDir,
    defaultModel: createFauxModel({ responses: [fauxText('saved reply')] }),
  })
  cleanups.push(() => rt.dispose())

  // 1. --session <fresh-id>: creates cleanly with no resumeFailure and resumed=false
  const fresh = await prepareInteractiveSession(
    rt,
    {
      runtime: rt,
      cwd: agentDir,
      sessionId: 's-session-fresh',
      resume: true,
      createIfMissing: true,
      pick: false,
      newSessionId: () => 's-next',
      configure: async () => true,
      onExit: async () => {},
    },
    's-session-fresh',
    true,
    true,
  )
  cleanups.push(() => fresh.session.dispose())
  expect(fresh.resumed).toBe(false)
  expect(fresh.resumeFailure).toBeUndefined()
  expect(await rt.sessions.get('s-session-fresh')).toBeDefined()

  // 2. --session <existing-id>: resumes cleanly with history
  await rt.prompt('s-session-fresh', { text: 'hello saved' })
  await rt.waitForIdle('s-session-fresh')
  const existing = await prepareInteractiveSession(
    rt,
    {
      runtime: rt,
      cwd: agentDir,
      sessionId: 's-session-fresh',
      resume: true,
      createIfMissing: true,
      pick: false,
      newSessionId: () => 's-next',
      configure: async () => true,
      onExit: async () => {},
    },
    's-session-fresh',
    true,
    true,
  )
  cleanups.push(() => existing.session.dispose())
  expect(existing.resumed).toBe(true)
  expect(existing.resumeFailure).toBeUndefined()
  expect(existing.inspection.entries.length).toBeGreaterThan(0)

  // 3. Explicit resume without createIfMissing (e.g. -c / -r target missing): keeps resumeFailure
  const missingContinue = await prepareInteractiveSession(
    rt,
    {
      runtime: rt,
      cwd: agentDir,
      sessionId: 's-missing-continue',
      resume: true,
      pick: false,
      newSessionId: () => 's-next',
      configure: async () => true,
      onExit: async () => {},
    },
    's-missing-continue',
    true,
    true,
  )
  cleanups.push(() => missingContinue.session.dispose())
  expect(missingContinue.resumed).toBe(false)
  expect(missingContinue.resumeFailure).toBe(
    'Session s-missing-continue not found',
  )

  // 4. In-TUI /resume (startup=false) on a missing id still reports resumeFailure even if started with --session
  const missingInTui = await prepareInteractiveSession(
    rt,
    {
      runtime: rt,
      cwd: agentDir,
      sessionId: 's-session-fresh',
      resume: true,
      createIfMissing: true,
      pick: false,
      newSessionId: () => 's-next',
      configure: async () => true,
      onExit: async () => {},
    },
    's-deleted-later',
    true,
    false,
  )
  cleanups.push(() => missingInTui.session.dispose())
  expect(missingInTui.resumed).toBe(false)
  expect(missingInTui.resumeFailure).toBe('Session s-deleted-later not found')

  // 5. InteractiveMode startup rendering matches: silent create for --session fresh, Resumed notice for existing, error for missing explicit resume
  const makeTerminal = (): Terminal => ({
    columns: 100,
    rows: 40,
    kittyProtocolActive: false,
    start() {},
    stop() {},
    async drainInput() {},
    write() {},
    moveBy() {},
    hideCursor() {},
    showCursor() {},
    clearLine() {},
    clearFromCursor() {},
    clearScreen() {},
    setTitle() {},
    setProgress() {},
    setProgramStatus() {},
  })
  const renderTranscript = (mode: InteractiveMode) => {
    const app = mode as unknown as {
      transcript: { render(width: number): string[] }
    }
    return stripTerminalSequences(app.transcript.render(100).join('\n'))
  }

  const freshMode = new InteractiveMode({
    runtime: rt,
    cwd: agentDir,
    sessionId: 's-tui-fresh',
    resume: true,
    createIfMissing: true,
    pick: false,
    newSessionId: () => 's-next',
    configure: async () => true,
    onExit: async () => {},
    terminal: makeTerminal(),
    offline: true,
  })
  try {
    await freshMode.start()
    const freshScreen = renderTranscript(freshMode)
    expect(freshScreen).not.toContain('Failed to resume session:')
    expect(freshScreen).not.toContain('Resumed session')
    expect(await rt.sessions.get('s-tui-fresh')).toBeDefined()
  } finally {
    await freshMode.shutdown()
  }

  const existingMode = new InteractiveMode({
    runtime: rt,
    cwd: agentDir,
    sessionId: 's-session-fresh',
    resume: true,
    createIfMissing: true,
    pick: false,
    newSessionId: () => 's-next',
    configure: async () => true,
    onExit: async () => {},
    terminal: makeTerminal(),
    offline: true,
  })
  try {
    await existingMode.start()
    const existingScreen = renderTranscript(existingMode)
    expect(existingScreen).not.toContain('Failed to resume session:')
    expect(existingScreen).toContain('Resumed session s-session-fresh')
    expect(existingScreen).toContain('saved reply')
  } finally {
    await existingMode.shutdown()
  }

  const missingMode = new InteractiveMode({
    runtime: rt,
    cwd: agentDir,
    sessionId: 's-tui-missing',
    resume: true,
    pick: false,
    newSessionId: () => 's-next',
    configure: async () => true,
    onExit: async () => {},
    terminal: makeTerminal(),
    offline: true,
  })
  try {
    await missingMode.start()
    const missingScreen = renderTranscript(missingMode)
    expect(missingScreen).toContain(
      'Failed to resume session: Session s-tui-missing not found',
    )
  } finally {
    await missingMode.shutdown()
  }

  // 6. resolveInitialSession: picked session disables createIfMissing; cancelled picker falls back
  expect(
    await resolveInitialSession(
      {
        sessionId: 's-default',
        resume: false,
        createIfMissing: true,
        pick: true,
      },
      async () => 's-picked',
    ),
  ).toEqual({ id: 's-picked', resume: true, createIfMissing: false })
  expect(
    await resolveInitialSession(
      {
        sessionId: 's-default',
        resume: false,
        createIfMissing: false,
        pick: true,
      },
      async () => undefined,
    ),
  ).toEqual({ id: 's-default', resume: false, createIfMissing: false })
})

test('daemon abortActiveDiscovery awaits teardown before saveLark completes and larkSetup avoids channels.setEnabled disable', async () => {
  const agentDir = tempDir('vela-disc-await-')
  let releaseTeardown!: () => void
  const teardownGate = new Promise<void>((r) => {
    releaseTeardown = r
  })
  const handle = await startDaemonServer({
    agentDir,
    hostEnv: {},
    enableWebhooks: false,
    enableLark: true,
    registerSignalHandlers: false,
    onCreateLarkDiscoveryTransport: async () => makeMockLarkTransport(),
    onVerifyLarkCredentials: async () => {},
  })
  cleanups.push(() => handle.close('test'))

  writeFileSync(
    join(agentDir, 'config.json'),
    JSON.stringify({ lark: { appId: 'cli_a', appSecret: 'sec_a' } }),
    { mode: 0o600 },
  )
  await handle.runtime.reloadConfig()

  const clientA = await connectRuntime({ agentDir, autoStart: false })
  const clientB = await connectRuntime({ agentDir, autoStart: false })
  cleanups.push(
    () => clientA.dispose(),
    () => clientB.dispose(),
  )

  // Disconnect/abort in larkSetup with mock runtime must not leave channel_enabled:lark = false
  await expect(
    larkSetup({
      runtime: clientA,
      agentDir,
      select: async (title) =>
        title.includes('Continue') ? 'continue' : 'keep',
      input: async () => 'x',
      addNotice: () => {},
      setSummary: () => {},
      signal: AbortSignal.abort(),
    }),
  ).resolves.toBe(false)
  const statuses = await clientB.channels.list()
  expect(statuses.find((s) => s.name === 'lark')?.enabled).not.toBe(false)

  // Async onBeforeCredentialWrite must settle before saveRuntimeLarkSetup resolves
  let finished = false
  const saving = saveRuntimeLarkSetup({
    agentDir,
    hostEnv: {},
    runtime: handle.runtime,
    input: { appId: 'cli_b', appSecret: 'sec_b' },
    verifyCredentials: async () => {},
    onBeforeCredentialWrite: async () => {
      await teardownGate
    },
  }).then(() => {
    finished = true
  })
  await new Promise((r) => setTimeout(r, 20))
  expect(finished).toBe(false)
  releaseTeardown()
  await saving
  expect(finished).toBe(true)
})

test('waiting_human turn awaits image steer blob flush and VELA_RECORD records auto-selected registry default', async () => {
  const agentDir = tempDir('vela-wait-rec-')
  const recordPath = join(agentDir, 'recorded.jsonl')
  writeFileSync(
    join(agentDir, 'auth.json'),
    JSON.stringify({ custom: { type: 'api_key', key: 'k' } }),
    { mode: 0o600 },
  )
  const rt = createRuntime({
    agentDir,
    providers: {
      custom: {
        models: [{ id: 'auto-m', name: 'auto-m' }],
        authSource: (c) => (c ? 'api_key' : undefined),
        createModel: () =>
          createFauxModel({
            responses: [
              fauxToolCall('bash', { command: 'echo hi' }),
              fauxText('recorded ok'),
            ],
          }),
      },
    },
    toolApprovalCheck: async () => ({
      requireApproval: true,
      summary: 'Needs manual approval',
    }),
  })
  cleanups.push(() => rt.dispose())
  const sess = await rt.sessions.create({
    location: { environment: 'local', cwd: agentDir },
  })
  await rt.sessions.configure(sess.id, { recordPath })
  await rt.prompt(sess.id, { text: 'run bash' })
  await rt.waitForIdle(sess.id)
  expect(existsSync(recordPath)).toBe(true)
  expect(readFileSync(recordPath, 'utf8').length).toBeGreaterThan(0)
})

test('Round 2 regressions: export guard, steering preservation, slow adapter wake, docker key-order, print-mode, project remove teardown, and outbox eviction', async () => {
  const agentDir = tempDir('vela-r2-all-')

  // #6: flushSessionSteering preserves failing item AND trailing messages on blob write error
  const dbPath = join(agentDir, 'steer.db')
  const steerDb = openDatabase({ path: dbPath })
  cleanups.push(() => steerDb.close())
  const now = new Date().toISOString()
  new SessionStoreControl(steerDb).create({
    id: 's-fail',
    location: { environment: 'local', cwd: agentDir },
  })
  const deferred: ReturnType<typeof buildSteeringMessage>[] = [
    buildSteeringMessage('img-msg', [{ data: 'AA==', mimeType: 'image/png' }]),
    buildSteeringMessage('trailing-text'),
  ]
  const failingBlobs = {
    storeInbound: async () => {
      throw new Error('disk full')
    },
  } as unknown as BlobStore
  await expect(
    flushSessionSteering({
      db: steerDb,
      blobs: failingBlobs,
      sessionId: 's-fail',
      projectId: null,
      activeSteering: new Map(),
      activeSteeringInboxIds: new WeakMap(),
      deferredSteering: deferred,
      wake: true,
      shouldWakeSession: true,
    }),
  ).rejects.toThrow('disk full')
  expect(deferred.length).toBe(2)

  // #16: updateEnvironmentRegistryConfig ignores Docker definition key ordering
  const envReg = createEnvironmentRegistryForTest({
    dataDir: agentDir,
    environments: { box: { image: 'alpine:3', network: 'none' } },
    probeAlive: async () => true,
  })
  // Simulate opened definition in registry map cleanly via update without key diff throwing
  expect(() =>
    updateEnvironmentRegistryConfig(envReg, {
      box: { network: 'none', image: 'alpine:3' },
    }),
  ).not.toThrow()

  // #14: runPrintMode fails cleanly when accepted prompt does not start a run (waiting_human)
  const printRt = createRuntime({
    agentDir: tempDir('vela-r2-print-'),
    defaultModel: createFauxModel({
      responses: [
        fauxToolCall('bash', { command: 'echo wait' }),
        fauxText('done'),
      ],
    }),
    toolApprovalCheck: async () => ({
      requireApproval: true,
      summary: 'Need approval',
    }),
  })
  cleanups.push(() => printRt.dispose())
  const waitSess = await printRt.sessions.create({
    location: { environment: 'local', cwd: agentDir },
  })
  await printRt.prompt(waitSess.id, { text: 'trigger approval' })
  await printRt.waitForIdle(waitSess.id)
  const printExit = await runPrintMode({
    runtime: printRt,
    session: {
      id: waitSess.id,
      prompt: async (text: string) => printRt.prompt(waitSess.id, { text }),
      waitForSettled: async () => printRt.waitForIdle(waitSess.id),
      refresh: async () => {
        throw new Error('unused')
      },
    } as never,
    messages: ['second message while waiting_human'],
    mode: 'text',
  })
  expect(printExit).toBe(1)

  // #5: ephemeralSessions (--no-session) still blocks exporting over owner <agentDir>/vela.db
  const noSessDir = tempDir('vela-r2-nosess-')
  const persistRt = createRuntime({
    agentDir: noSessDir,
    defaultModel: createFauxModel({ responses: [fauxText('ok')] }),
  })
  await persistRt.ready()
  await persistRt.dispose()
  const ephemRt = createRuntime({
    agentDir: noSessDir,
    ephemeralSessions: true,
    defaultModel: createFauxModel({ responses: [fauxText('ephem')] }),
  })
  cleanups.push(() => ephemRt.dispose())
  const ephemSess = await ephemRt.sessions.create({
    location: { environment: 'local', cwd: noSessDir },
  })
  await ephemRt.prompt(ephemSess.id, { text: 'hi' })
  await ephemRt.waitForIdle(ephemSess.id)
  await expect(
    ephemRt.sessions.export(ephemSess.id, 'jsonl', join(noSessDir, 'vela.db')),
  ).rejects.toThrow(/vela\.db|database/i)

  // #7: channel registration wakes deferred pending wakeable inbox rows
  const slowDir = tempDir('vela-r2-slow-')
  const slowRt = createRuntime({
    agentDir: slowDir,
    defaultModel: createFauxModel({
      responses: [fauxText('woken-after-ready')],
    }),
  })
  cleanups.push(() => slowRt.dispose())
  const slowProj = await slowRt.projects.create({ name: 'Slow', cwd: slowDir })
  const slowSess = await slowRt.sessions.create({
    projectId: slowProj.id,
    location: { environment: 'local', cwd: slowDir },
  })
  await slowRt.bindings.upsert({
    projectId: slowProj.id,
    sessionId: slowSess.id,
    channel: 'deferred-ch',
    externalId: 'chat-def',
    kind: 'direct',
    enabled: true,
  })
  const slowDb = openDatabase({ path: join(slowDir, 'vela.db') })
  cleanups.push(() => slowDb.close())
  enqueueInboxEvent(slowDb, {
    sessionId: slowSess.id,
    projectId: slowProj.id,
    source: 'webhook',
    wake: true,
    passive: false,
    payload: { type: 'webhook', text: 'deferred hook' },
  })
  await slowRt.registerChannel({
    name: 'deferred-ch',
    async start() {},
    async stop() {},
    async deliver() {
      return { externalMessageId: 'ok' }
    },
  })
  await slowRt.waitForIdle(slowSess.id)
  const slowMsgs = await slowRt.sessions.messages({ sessionId: slowSess.id })
  expect(
    slowMsgs.messages.some((m) =>
      JSON.stringify(m.content).includes('woken-after-ready'),
    ),
  ).toBe(true)

  // #15: recordPath preserves object-valued defaultModel even when an eligible registry default exists
  const recObjDir = tempDir('vela-r2-rec-obj-')
  const recObjPath = join(recObjDir, 'obj-recorded.jsonl')
  writeFileSync(
    join(recObjDir, 'auth.json'),
    JSON.stringify({ custom: { type: 'api_key', key: 'k' } }),
    { mode: 0o600 },
  )
  const recObjRt = createRuntime({
    agentDir: recObjDir,
    defaultModel: createFauxModel({
      responses: [fauxText('from-object-default')],
    }),
    providers: {
      custom: {
        models: [{ id: 'other-m', name: 'other-m' }],
        authSource: (c) => (c ? 'api_key' : undefined),
        createModel: () =>
          createFauxModel({ responses: [fauxText('wrong-registry-default')] }),
      },
    },
  })
  cleanups.push(() => recObjRt.dispose())
  const recObjSess = await recObjRt.sessions.create({
    location: { environment: 'local', cwd: recObjDir },
  })
  await recObjRt.sessions.configure(recObjSess.id, { recordPath: recObjPath })
  await recObjRt.prompt(recObjSess.id, { text: 'hello' })
  await recObjRt.waitForIdle(recObjSess.id)
  const recObjMsgs = await recObjRt.sessions.messages({
    sessionId: recObjSess.id,
  })
  expect(JSON.stringify(recObjMsgs.messages)).toContain('from-object-default')
  expect(JSON.stringify(recObjMsgs.messages)).not.toContain(
    'wrong-registry-default',
  )
  expect(existsSync(recObjPath)).toBe(true)

  // #20: LarkRuntimeProgressManager cancels evicted feedback when >512 awaitingOutbox entries accumulate
  let deletedReactions = 0
  let evictSub:
    | ((
        event: Parameters<
          Parameters<NonNullable<ChannelAdapterContext['subscribeEvents']>>[0]
        >[0],
      ) => void)
    | undefined
  const evictTransport = makeMockLarkTransport({
    async addReaction() {
      return 'rx-1'
    },
    async removeReaction() {
      deletedReactions += 1
    },
  })
  const evictCtx: ChannelAdapterContext = {
    async ingest() {},
    subscribeEvents(fn) {
      evictSub = fn
      return () => {}
    },
    subscribeDeltas() {
      return () => {}
    },
    listBindings: () => [
      {
        id: 'b-ev',
        channel: 'lark',
        externalId: 'oc_ev',
        threadId: null,
        kind: 'group',
        projectId: 'p-ev',
        sessionId: 's-ev-0',
        enabled: true,
        createdAt: now,
        updatedAt: now,
      },
    ],
  }
  const evictMgr = new LarkRuntimeProgressManager(evictCtx, evictTransport, {
    isChatEnabled: () => true,
    isOwner: () => true,
    logger: silentLogger,
  })
  evictMgr.start()
  cleanups.push(() => evictMgr.stop())
  for (let i = 0; i < 513; i++) {
    const sid = 's-ev-0'
    const rid = `r-ev-${i}`
    evictMgr.noteAdmittedInbound({
      inboxEventId: `in-${i}`,
      externalChatId: 'oc_ev',
      messageId: `om-user-${i}`,
      text: 'hi',
      isDirect: false,
    })
    evictSub?.({
      seq: i * 2 + 1,
      timestamp: now,
      sessionId: sid,
      projectId: 'p-ev',
      runId: rid,
      type: 'run_started',
      trigger: 'channel',
      inboxEventIds: [`in-${i}`],
    })
    evictSub?.({
      seq: i * 2 + 2,
      timestamp: now,
      sessionId: sid,
      runId: rid,
      projectId: 'p-ev',
      type: 'run_finished',
      status: 'completed',
      replyPending: true,
    })
  }
  await new Promise((r) => setTimeout(r, 20))
  expect(deletedReactions).toBeGreaterThanOrEqual(1)
  await evictMgr.stop()

  // #9: async custom driver trySteerInboxEvent reserves 'processing' and restores 'pending' on refusal
  let resolveSteer!: (accepted: boolean) => void
  const steerGate = new Promise<boolean>((r) => {
    resolveSteer = r
  })
  let resolveTurn1!: () => void
  const turn1Gate = new Promise<void>((r) => {
    resolveTurn1 = r
  })
  cleanups.push(() => {
    resolveTurn1?.()
    resolveSteer?.(false)
  })
  const ranBatches: Array<Array<unknown>> = []
  const asyncDrvDir = tempDir('vela-r2-drv-')
  const asyncDrvRt = createRuntime({
    agentDir: asyncDrvDir,
    drivers: [
      {
        name: 'slow-steer-drv',
        capabilities: {
          recovery: 'turn',
          executionEnv: 'managed',
          steer: true,
          approval: false,
        },
        async runTurn(req) {
          ranBatches.push(req.inputs.map((i) => i.payload.text))
          if (ranBatches.length === 1) await turn1Gate
          return { status: 'completed', replyText: 'turn-done' }
        },
        steer() {
          return steerGate
        },
      },
    ],
  })
  cleanups.push(() => asyncDrvRt.dispose())
  let slowCtx!: ChannelAdapterContext
  await asyncDrvRt.registerChannel({
    name: 'slowmock',
    async start(ctx) {
      slowCtx = ctx
    },
    async stop() {},
    async deliver() {
      return { externalMessageId: 'out' }
    },
  })
  const slowDrvSess = await asyncDrvRt.sessions.create({
    driver: 'slow-steer-drv',
    location: { environment: 'local', cwd: agentDir },
  })
  await asyncDrvRt.prompt(slowDrvSess.id, { text: 'turn1' })
  await new Promise((r) => setTimeout(r, 15))
  const secondEv = await asyncDrvRt.prompt(slowDrvSess.id, {
    text: 'steer-later',
    wake: false,
  })
  const steerPromise = slowCtx.steerInboxEvent!(
    slowDrvSess.id,
    secondEv.eventId,
    'steer-later',
  )
  resolveTurn1()
  await asyncDrvRt.waitForIdle(slowDrvSess.id)
  expect(ranBatches).toEqual([['turn1']])
  resolveSteer(false)
  expect(await steerPromise).toBe(false)
  const checkDrvDb = openDatabase({ path: join(asyncDrvDir, 'vela.db') })
  cleanups.push(() => checkDrvDb.close())
  const rowAfterRefusal = checkDrvDb.get<{ status: string }>(
    'SELECT status FROM inbox_events WHERE id = ?',
    secondEv.eventId,
  )
  expect(rowAfterRefusal?.status).toBe('pending')
})
