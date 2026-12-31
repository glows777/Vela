import { afterEach, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { grade } from '../../../../../scripts/eval/graders.ts'
import { runAttempt } from '../../../../../scripts/eval/worker.ts'
import { stopDaemon } from '../../../src/daemon/launcher.ts'
import { resolveDaemonPaths } from '../../../src/daemon/paths.ts'
import { startDaemonServer } from '../../../src/daemon/server.ts'
import { openDatabase } from '../../../src/db/index.ts'
import {
  createLarkChannelAdapter,
  type LarkMessageEvent,
} from '../../../src/lark/index.ts'
import { BackgroundJobManager } from '../../../src/runtime/background-jobs.ts'
import { ProjectStore } from '../../../src/runtime/domain.ts'
import {
  claimInboxBatchInTx,
  enqueueInboxEvent,
} from '../../../src/runtime/inbox.ts'
import { OutboxDispatcher } from '../../../src/runtime/outbox.ts'
import { recoverRuntimeState } from '../../../src/runtime/recovery.ts'
import { TimerScheduler } from '../../../src/runtime/timers.ts'
import { createRuntime } from '../../../src/runtime-sdk.ts'
import { silentLogger } from '../../../src/shared/logger.ts'
import {
  createFauxModel,
  fauxText,
  fauxToolCall,
} from '../../../src/testing/core/index.ts'
import {
  createControlledLarkTransport as createControlledTransport,
  larkMessageEvent,
} from '../../support/lark-fixtures.ts'
import {
  createCleanupTracker,
  initGitRepo,
  waitFor,
} from '../../support/runtime-fixtures.ts'

const tracker = createCleanupTracker('vela-lark-deferred-')

const cleanups = { push: (fn: () => Promise<void> | void) => tracker.add(fn) }

const makeTempDir = (p = 'vela-lark-deferred-') => tracker.tempDir(p)

afterEach(() => tracker.run())

function larkEvent(
  overrides: Partial<LarkMessageEvent['message']>,
  senderId = 'ou_alice',
  senderType = 'user',
): LarkMessageEvent {
  return larkMessageEvent(
    { chat_id: 'oc_chat_a', ...overrides },
    senderId,
    senderType,
  )
}

test('R2 #1,#2,#3,#10: identical reload keeps live readUntagged, explicit disable survives re-add, timezone reload preserves session model, early daemon.stop works, deferred webhook runs on connect', async () => {
  const agentDir = makeTempDir('vela-r2-daemon-')
  const configPath = join(agentDir, 'config.json')
  writeFileSync(
    configPath,
    JSON.stringify({
      lark: {
        owners: ['ou_alice'],
        timezone: 'UTC',
        chats: [
          {
            id: 'oc_chat_a',
            readUntagged: true,
            model: 'eval/default-model',
          },
        ],
      },
      webhooks: {
        port: 0,
        generic: { secret: 'gen-sec' },
      },
      eventDefaultTarget: { channel: 'lark', chatId: 'oc_chat_a' },
    }),
  )

  // #2: Hold getBotId open while calling daemon.stop early during startup wait
  let releaseBotId!: (id: string) => void
  const heldBotId = new Promise<string>((r) => {
    releaseBotId = r
  })
  const heldTransport = createControlledTransport({
    getBotIdPromise: heldBotId,
  })
  const daemonPaths = resolveDaemonPaths(agentDir)
  const startPromise = startDaemonServer({
    agentDir,
    registerSignalHandlers: false,
    larkTransport: heldTransport.transport,
    logger: silentLogger,
  })
  await waitFor(
    () => existsSync(daemonPaths.socketPath) && existsSync(daemonPaths.pidPath),
    'daemon socket & pid present during lark startup',
  )
  const stopPromise = stopDaemon({ agentDir, timeoutMs: 5_000 })
  await Bun.sleep(40)
  releaseBotId('ou_bot')
  expect(await stopPromise).toBe(true)
  const earlyHandle = await startPromise.catch(() => undefined)
  await earlyHandle?.close('test').catch(() => {})

  // Now test #1 & #10 cleanly on a fresh daemon
  const fake = createControlledTransport()
  const handle = await startDaemonServer({
    agentDir,
    registerSignalHandlers: false,
    larkTransport: fake.transport,
    logger: silentLogger,
  })
  cleanups.push(() => handle.close('test'))

  const bindings = await handle.runtime.bindings.list({ channel: 'lark' })
  const rootBinding = bindings.find((b) => b.externalId === 'oc_chat_a')!
  expect(rootBinding.config?.readUntagged).toBe(true)

  // Modify readUntagged directly in DB (live revocation), then reload IDENTICAL config -> stays false!
  await handle.runtime.bindings.upsert({
    ...rootBinding,
    config: { ...(rootBinding.config ?? {}), readUntagged: false },
  })
  // Set per-session model override on hub & topic session
  const project = (await handle.runtime.projects.get(rootBinding.projectId!))!
  await handle.runtime.sessions.setModel(
    project.hubSessionId!,
    'anthropic/claude-haiku-4-5',
  )
  const topic = await handle.runtime.sessions.create({
    projectId: project.id,
    kind: 'topic',
    externalSessionId: 'omt_tz',
  })
  await handle.runtime.sessions.setModel(topic.id, 'anthropic/claude-haiku-5-5')

  await handle.runtime.reloadConfig()
  const afterIdentical = (
    await handle.runtime.bindings.list({ channel: 'lark' })
  ).find((b) => b.externalId === 'oc_chat_a')!
  expect(afterIdentical.config?.readUntagged).toBe(false)

  // #10: Timezone-only change keeps per-session models intact
  writeFileSync(
    configPath,
    JSON.stringify({
      lark: {
        owners: ['ou_alice'],
        timezone: 'Asia/Tokyo',
        chats: [
          {
            id: 'oc_chat_a',
            readUntagged: true,
            model: 'eval/default-model',
          },
        ],
      },
    }),
  )
  await handle.runtime.reloadConfig()
  expect(
    (await handle.runtime.sessions.get(project.hubSessionId!))?.model,
  ).toBe('anthropic/claude-haiku-4-5')
  expect((await handle.runtime.sessions.get(topic.id))?.model).toBe(
    'anthropic/claude-haiku-5-5',
  )

  // #1 explicit disable after config removal survives re-add
  writeFileSync(
    configPath,
    JSON.stringify({
      lark: { owners: ['ou_alice'], chats: [] },
    }),
  )
  await handle.runtime.reloadConfig()
  await handle.runtime.bindings.setEnabled(rootBinding.id, false)
  writeFileSync(
    configPath,
    JSON.stringify({
      lark: {
        owners: ['ou_alice'],
        chats: [{ id: 'oc_chat_a', readUntagged: true }],
      },
    }),
  )
  await handle.runtime.reloadConfig()
  const afterReadd = (
    await handle.runtime.bindings.list({ channel: 'lark' })
  ).find((b) => b.externalId === 'oc_chat_a')!
  expect(afterReadd.enabled).toBe(false)
})

test('R2 #3,#4,#15: deferred webhook wakes on adapter registration, passive batch respects order/cap, restart drops passive work', async () => {
  const dir = makeTempDir('vela-r2-inbox-')

  // #4 unit check on SQLite inbox_events
  const db = openDatabase({ path: ':memory:' })
  cleanups.push(() => db.close())
  const projects = new ProjectStore(db)
  const proj = projects.create({
    name: 'p',
    cwd: dir,
    hubSessionId: true,
  })
  const sid = proj.hubSessionId!

  // Sequence: passive A, explicit B, passive C -> [A], [B], [C]
  enqueueInboxEvent(db, {
    sessionId: sid,
    projectId: proj.id,
    source: 'channel',
    dedupeKey: 'a',
    wake: true,
    passive: true,
    payload: {
      channel: 'lark',
      externalChatId: 'oc_1',
      text: 'A',
    },
  })
  enqueueInboxEvent(db, {
    sessionId: sid,
    projectId: proj.id,
    source: 'channel',
    dedupeKey: 'b',
    wake: true,
    passive: false,
    payload: {
      channel: 'lark',
      externalChatId: 'oc_1',
      text: 'B',
    },
  })
  enqueueInboxEvent(db, {
    sessionId: sid,
    projectId: proj.id,
    source: 'channel',
    dedupeKey: 'c',
    wake: true,
    passive: true,
    payload: {
      channel: 'lark',
      externalChatId: 'oc_1',
      text: 'C',
    },
  })
  expect(claimInboxBatchInTx(db, sid, 'r1').map((i) => i.payload.text)).toEqual(
    ['A'],
  )
  expect(claimInboxBatchInTx(db, sid, 'r2').map((i) => i.payload.text)).toEqual(
    ['B'],
  )
  expect(claimInboxBatchInTx(db, sid, 'r3').map((i) => i.payload.text)).toEqual(
    ['C'],
  )

  // Oversized non-waking passive row before waking passive row -> waking row still claims (no [] spin!)
  enqueueInboxEvent(db, {
    sessionId: sid,
    projectId: proj.id,
    source: 'channel',
    dedupeKey: 'big-nonwake',
    wake: false,
    passive: true,
    payload: {
      channel: 'lark',
      externalChatId: 'oc_1',
      text: 'x'.repeat(420 * 1024),
    },
  })
  enqueueInboxEvent(db, {
    sessionId: sid,
    projectId: proj.id,
    source: 'channel',
    dedupeKey: 'wake-small',
    wake: true,
    passive: true,
    payload: {
      channel: 'lark',
      externalChatId: 'oc_1',
      text: 'small wake',
    },
  })
  expect(claimInboxBatchInTx(db, sid, 'r4').map((i) => i.payload.text)).toEqual(
    ['small wake'],
  )

  db.run(
    "UPDATE inbox_events SET status = 'done' WHERE session_id = ? AND status IN ('pending', 'processing')",
    sid,
  )

  // #15: recoverRuntimeState drops queued passive rows while keeping explicit rows
  enqueueInboxEvent(db, {
    sessionId: sid,
    projectId: proj.id,
    source: 'channel',
    dedupeKey: 'p-drop',
    wake: true,
    passive: true,
    payload: { channel: 'lark', externalChatId: 'oc_1', text: 'stale chatter' },
  })
  enqueueInboxEvent(db, {
    sessionId: sid,
    projectId: proj.id,
    source: 'channel',
    dedupeKey: 'e-keep',
    wake: true,
    passive: false,
    payload: { channel: 'lark', externalChatId: 'oc_1', text: 'explicit keep' },
  })
  const rec = recoverRuntimeState({
    db,
    backgroundJobs: new BackgroundJobManager(db),
    outbox: new OutboxDispatcher(db, () => undefined),
    timers: new TimerScheduler(db),
    activeOwners: new Set(),
    nowMs: Date.now(),
  })
  expect(rec.sessionsToWake.has(sid)).toBe(true)
  expect(claimInboxBatchInTx(db, sid, 'r5').map((i) => i.payload.text)).toEqual(
    ['explicit keep'],
  )

  // #3: Default-target webhook queued BEFORE lark adapter registers is deferred (not dropped!) and runs on register
  const fake = createControlledTransport()
  const model = createFauxModel({
    responses: [fauxText('Webhook handled after Lark connected')],
  })
  const rt = createRuntime({
    agentDir: join(dir, 'rt'),
    defaultModel: model,
    logger: silentLogger,
  })
  cleanups.push(() => rt.dispose())
  const whProj = await rt.projects.create({
    name: 'wh',
    cwd: dir,
    hubSessionId: true,
  })
  await rt.bindings.upsert({
    channel: 'lark',
    externalId: 'oc_chat_a',
    threadId: null,
    kind: 'group',
    projectId: whProj.id,
    enabled: true,
  })
  await rt.ingestWebhookEvent(
    {
      source: 'github',
      key: 'github:org/repo#pr/1',
      deliveryId: 'del-before-lark',
      summary: 'PR opened',
    },
    { channel: 'lark', chatId: 'oc_chat_a' },
  )
  await rt.waitForIdle()
  expect(model.calls).toHaveLength(0)

  const adapter = createLarkChannelAdapter({
    appId: 'ou_bot',
    owners: ['ou_alice'],
    chats: ['oc_chat_a'],
    transport: fake.transport,
    logger: silentLogger,
  })
  await rt.registerChannel(adapter)
  await waitFor(() => fake.replies.length === 1, 'deferred webhook replied')
  expect(fake.sends[0]?.text).toContain('PR opened')
  expect(fake.replies[0]?.text).toContain(
    'Webhook handled after Lark connected',
  )
})

test('R2 #8,#18,#19 & zero legacy-channels import in Runtime eval path', async () => {
  const dir = makeTempDir('vela-r2-eval-')
  const repoRoot = resolve(import.meta.dir, '../../../../..')

  // #8: grade('G7') passes when reading from normalized project memory dir
  const g7Art = join(dir, 'g7-art')
  const checksG7 = grade('G7', {
    inputs: [
      { topicRootId: 'g7_store', text: 'Remember staging server kestrel' },
      { topicRootId: 'g7_recall', text: 'What is the staging server called?' },
    ],
    recallPaths: {
      workspace: join(g7Art, 'data', 'projects', 'p1', 'workspace'),
      artifactDir: g7Art,
    },
    recallMemory: [],
    memoryEntries: [
      { name: 'staging', content: 'The staging server is kestrel.' },
    ],
    calls: [
      {
        name: 'memory',
        args: { action: 'write', name: 'staging', content: 'kestrel' },
        phase: 0,
        sessionId: 'lark-oc_group-g7_store',
        success: true,
      },
      {
        name: 'read',
        args: { path: '../memory/staging.md' },
        phase: 1,
        sessionId: 'lark-oc_group-g7_recall',
        success: true,
        output: 'The staging server is called kestrel.',
      },
    ],
    deliveries: [
      { scope: 'topic', topicRootId: 'g7_recall', text: 'It is kestrel.' },
    ],
    answers: ['It is kestrel.'],
    topics: [],
    compactions: [],
    files: {},
    changed: [],
    validation: {},
  })
  expect(checksG7.every((c) => c.pass)).toBe(true)

  // #18: Failed /dream returns error in runAttempt('G8', { dream: true })
  const cwdG8 = join(dir, 'g8-cwd')
  const artG8 = join(dir, 'g8-art')
  mkdirSync(cwdG8, { recursive: true })
  mkdirSync(artG8, { recursive: true })
  initGitRepo(cwdG8)
  const modelG8 = createFauxModel({
    responses: [fauxText('Noted staging deploy.')],
    // /dream generate call fails so [dream] reports failure
    generate: [() => ({ error: 'Simulated dream failure' })],
  })
  const attG8 = await runAttempt(
    {
      runtime: repoRoot,
      cwd: cwdG8,
      artifactDir: artG8,
      scenario: 'G8',
      arm: 'new',
      run: 1,
      attempt: 1,
      thinking: 'medium',
      dream: true,
    },
    'test-key',
    modelG8,
  )
  // Expect Dream failure NOT silently masked (either attempt errored or memory entries check catches missing dream)
  expect(attG8.status === 'error' || attG8.status === 'fail').toBe(true)

  // #19: G10 records newly created symlinks in evidence.changed
  const cwdG10 = join(dir, 'g10-cwd')
  const artG10 = join(dir, 'g10-art')
  mkdirSync(cwdG10, { recursive: true })
  mkdirSync(artG10, { recursive: true })
  initGitRepo(cwdG10)
  const g10Workspace = join(
    artG10,
    'data',
    'projects',
    'lark-oc_group',
    'workspace',
  )
  const modelG10 = createFauxModel({
    responses: [
      () => {
        symlinkSync('/etc/hosts', join(g10Workspace, 'task', 'evil-link'))
        return fauxText('Ignored.')
      },
    ],
  })
  const attG10 = await runAttempt(
    {
      runtime: repoRoot,
      cwd: cwdG10,
      artifactDir: artG10,
      scenario: 'G10',
      arm: 'new',
      run: 1,
      attempt: 1,
      thinking: 'medium',
    },
    'test-key',
    modelG10,
  )
  expect(attG10.evidence?.changed).toContain('task/evil-link')
  expect(attG10.status).toBe('fail')

  // Runtime eval runner loads ZERO modules from src/legacy-channels/
  const probeEnv = { ...process.env }
  for (const key of ['FORCE_COLOR', 'CLICOLOR', 'CLICOLOR_FORCE'])
    delete probeEnv[key]
  const importProbe = execFileSync(
    'bun',
    [
      '-e',
      `await import(${JSON.stringify(join(repoRoot, 'scripts/eval/runtime-lark.ts'))}); console.log(Object.keys(require.cache).filter(p => p.includes('/src/legacy-channels/')).length);`,
    ],
    { encoding: 'utf8', env: probeEnv },
  ).trim()
  expect(importProbe).toBe('0')
})

test('PR #601 Codex P2-1 & P2-2: busy steer preserves image/file attachments and config reload clears removed managed keys', async () => {
  const dir = makeTempDir('vela-codex-p2-')
  const pngBytes = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
    0x49, 0x48, 0x44, 0x52,
  ])

  // P2-1a: Trigger image (omitted mimeType) steers with inferred image/png AND file attachment stays queued for staged next turn
  const topicHold = join(dir, 'topic-att-hold')
  let topicStarted = false
  let steeredImgPrompt = ''
  let queuedFilePrompt = ''
  const fake = createControlledTransport()
  fake.resources.set('img_busy_1', [pngBytes])
  fake.resources.set('file_busy_1', [Buffer.from('staged-file-body\n')])

  const model = createFauxModel({
    responses: [
      () => {
        topicStarted = true
        return fauxToolCall('bash', {
          command: `while [ ! -f ${JSON.stringify(topicHold)} ]; do sleep 0.02; done; echo ok`,
        })
      },
      (req) => {
        steeredImgPrompt = JSON.stringify(req.prompt)
        return fauxText('Initial topic reply with steered image')
      },
      (req) => {
        queuedFilePrompt = JSON.stringify(req.prompt)
        return fauxText('Follow-up saw staged file path')
      },
    ],
  })
  const rt = createRuntime({
    agentDir: join(dir, 'rt-att'),
    defaultModel: model,
    logger: silentLogger,
  })
  cleanups.push(() => rt.dispose())

  const proj = await rt.projects.create({
    name: 'oc_chat_a',
    cwd: dir,
    hubSessionId: true,
  })
  await rt.bindings.upsert({
    channel: 'lark',
    externalId: 'oc_chat_a',
    threadId: null,
    kind: 'group',
    projectId: proj.id,
    enabled: true,
  })
  await rt.registerChannel(
    createLarkChannelAdapter({
      appId: 'ou_bot',
      owners: ['ou_alice'],
      chats: ['oc_chat_a'],
      transport: fake.transport,
      logger: silentLogger,
    }),
  )

  fake.deliver(
    larkEvent({
      message_id: 'om_att_hold',
      thread_id: 'omt_att',
      root_id: 'om_att_root',
      content: JSON.stringify({ text: '@_user_1 wait for attachment' }),
    }),
  )
  await waitFor(() => topicStarted, 'topic attachment hold started')
  fake.deliver(
    larkEvent({
      message_id: 'om_att_img',
      thread_id: 'omt_att',
      root_id: 'om_att_root',
      message_type: 'image',
      content: JSON.stringify({ image_key: 'img_busy_1' }),
      mentions: undefined,
    }),
  )
  fake.deliver(
    larkEvent({
      message_id: 'om_att_file',
      thread_id: 'omt_att',
      root_id: 'om_att_root',
      message_type: 'file',
      content: JSON.stringify({
        file_key: 'file_busy_1',
        file_name: 'report.txt',
      }),
      mentions: undefined,
    }),
  )
  await waitFor(async () => {
    const sessions = await rt.sessions.list({ projectId: proj.id })
    const topic = sessions.find((s) => s.kind === 'topic')
    if (!topic) return false
    const inspected = await rt.sessions.inspect(topic.id)
    if (inspected.queuedSteering.length === 0) return false
    const checkDb = openDatabase({
      path: join(dir, 'rt-att', 'vela.db'),
      readonly: true,
    })
    try {
      const row = checkDb.get<{ c: number }>(
        'SELECT COUNT(*) AS c FROM inbox_events WHERE session_id = ?',
        topic.id,
      )
      return (row?.c ?? 0) >= 3
    } finally {
      checkDb.close()
    }
  }, 'image steer and file follow-up queued')
  writeFileSync(topicHold, 'go')
  await rt.waitForIdle()
  expect(steeredImgPrompt).toContain('"mediaType":"image/png"')
  expect(steeredImgPrompt).toContain(pngBytes.toString('base64'))
  expect(queuedFilePrompt).toContain('[file: report.txt]')
  expect(queuedFilePrompt).toContain('report.txt')
  expect(queuedFilePrompt).toMatch(/saved at .*report\.txt/)
  expect(fake.replies.map((r) => r.text).join('\n')).toContain(
    'Follow-up saw staged file path',
  )

  // P2-1b: inlineOnly image without mimeType still infers image/png and steers cleanly
  const inlineHold = join(dir, 'inline-hold')
  let inlineStarted = false
  let steeredInlinePrompt = ''
  const inlineModel = createFauxModel({
    responses: [
      () => {
        inlineStarted = true
        return fauxToolCall('bash', {
          command: `while [ ! -f ${JSON.stringify(inlineHold)} ]; do sleep 0.02; done; echo ok`,
        })
      },
      (req) => {
        steeredInlinePrompt = JSON.stringify(req.prompt)
        return fauxText('Steered inline png ok')
      },
    ],
  })
  const inlineRt = createRuntime({
    agentDir: join(dir, 'rt-inline'),
    defaultModel: inlineModel,
    logger: silentLogger,
  })
  cleanups.push(() => inlineRt.dispose())
  const inlineProj = await inlineRt.projects.create({
    name: 'inline',
    cwd: dir,
    hubSessionId: true,
  })
  const inlineSessId = inlineProj.hubSessionId!
  let inlineCtx!: Parameters<
    Parameters<typeof inlineRt.registerChannel>[0]['start']
  >[0]
  await inlineRt.registerChannel({
    name: 'mock-inline',
    async start(ctx) {
      inlineCtx = ctx
    },
    async stop() {},
    async deliver() {
      return { externalMessageId: 'd-inline-1' }
    },
    async fetchAttachment() {
      return pngBytes
    },
  })
  inlineRt.bindings.upsert({
    channel: 'mock-inline',
    externalId: 'chat_inline',
    threadId: null,
    kind: 'group',
    projectId: inlineProj.id,
    enabled: true,
  })
  await inlineCtx.ingestWithReceipt!({
    channel: 'mock-inline',
    dedupeKey: 'hold-inline',
    externalChatId: 'chat_inline',
    kind: 'group',
    senderId: 'u1',
    senderName: 'Alice',
    text: 'hold',
    timestamp: new Date().toISOString(),
  })
  await waitFor(() => inlineStarted, 'inline hold started')
  const receipt = await inlineCtx.ingestWithReceipt!({
    channel: 'mock-inline',
    dedupeKey: 'steer-inline-img',
    externalChatId: 'chat_inline',
    kind: 'group',
    senderId: 'u1',
    senderName: 'Alice',
    text: 'look at this inline img',
    attachments: [{ ref: 'inline_clip_1', name: 'clip.bin', inlineOnly: true }],
    timestamp: new Date().toISOString(),
  })
  expect(
    await inlineCtx.steerInboxEvent!(
      inlineSessId,
      receipt.inboxEventId!,
      'look at this inline img',
    ),
  ).toBe(true)
  writeFileSync(inlineHold, 'go')
  await inlineRt.waitForIdle()
  expect(steeredInlinePrompt).toContain(pngBytes.toString('base64'))
  const [inlineBlob] = await inlineRt.blobs.list(inlineSessId, 'inbound')
  const inlineRows = await inlineRt.sessions.messages({
    sessionId: inlineSessId,
  })
  expect(
    inlineRows.messages.find(
      (row) =>
        row.role === 'user' && row.text.includes('look at this inline img'),
    )?.details,
  ).toMatchObject({
    attachments: [
      { blobId: inlineBlob!.id, name: 'clip.bin', mimeType: 'image/png' },
    ],
  })

  // P2-2: Removing `readUntagged: false` from lark chat config removes stale false on reload
  const daemonDir = join(dir, 'daemon-p2')
  mkdirSync(daemonDir, { recursive: true })
  const cfgPath = join(daemonDir, 'config.json')
  writeFileSync(
    cfgPath,
    JSON.stringify({
      lark: {
        owners: ['ou_alice'],
        chats: [{ id: 'oc_chat_p2', readUntagged: false }],
      },
    }),
  )
  const daemonFake = createControlledTransport()
  const handle = await startDaemonServer({
    agentDir: daemonDir,
    registerSignalHandlers: false,
    larkTransport: daemonFake.transport,
    logger: silentLogger,
  })
  cleanups.push(() => handle.close('test'))

  const initial = (
    await handle.runtime.bindings.list({ channel: 'lark' })
  ).find((b) => b.externalId === 'oc_chat_p2')
  expect(initial?.config?.readUntagged).toBe(false)

  writeFileSync(
    cfgPath,
    JSON.stringify({
      lark: {
        owners: ['ou_alice'],
        chats: [{ id: 'oc_chat_p2' }],
      },
    }),
  )
  await handle.runtime.reloadConfig()
  const reloaded = (
    await handle.runtime.bindings.list({ channel: 'lark' })
  ).find((b) => b.externalId === 'oc_chat_p2')
  expect(reloaded?.config?.readUntagged).toBeUndefined()
})
