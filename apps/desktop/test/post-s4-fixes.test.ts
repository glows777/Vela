import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  createRuntime,
  type RuntimeEvent,
  type VelaRuntime,
} from '@glows777/vela'
import {
  createFauxModel,
  fauxError,
  fauxToolCall,
} from '@glows777/vela/testing'
import { build as viteBuild } from 'vite'
import {
  fetchDesktopMessages,
  openLocalDesktopProject,
  resolveSessionOwnership,
  stopDesktopTarget,
  toDesktopSession,
} from '../src/main/runtime-bridge.ts'
import { createReconnectableEventCatchUp } from '../src/main/runtime-events.ts'
import { handleDesktopRoutineRequest } from '../src/main/runtime-routines.ts'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn()
  }
})

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('vite.daemon.config.mjs emits guest.cjs without rewriting Docker guest paths to data: URLs', async () => {
  const desktopRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
  const built = await viteBuild({
    root: desktopRoot,
    configFile: resolve(desktopRoot, 'vite.daemon.config.mjs'),
    logLevel: 'silent',
    build: { write: false },
  })
  const outputs = (Array.isArray(built) ? built : [built]).flatMap((r) =>
    'output' in r ? r.output : [],
  )
  const fileNames = outputs.map((o) => o.fileName)
  expect(fileNames).toContain('daemon.mjs')
  expect(fileNames).toContain('guest.cjs')
  const daemonChunk = outputs.find(
    (o): o is Extract<(typeof outputs)[number], { type: 'chunk' }> =>
      o.type === 'chunk' && o.fileName === 'daemon.mjs',
  )
  expect(daemonChunk).toBeDefined()
  expect(daemonChunk!.code).toContain('resolveDockerGuestPath')
  expect(daemonChunk!.code).not.toMatch(/new URL\([^)]*guest\.cjs/)
})

test('stopDesktopTarget stops waiting_human sessions and toDesktopSession carries waitingRunId', async () => {
  const cwd = tempDir('vela-desktop-stop-wait-')
  const rt = createRuntime({
    agentDir: tempDir('vela-desktop-stop-agent-'),
    defaultModel: createFauxModel({
      responses: [fauxToolCall('bash', { command: 'echo pause' })],
    }),
    toolApprovalCheck: async () => ({
      requireApproval: true,
      summary: 'Need confirmation',
    }),
    mcp: false,
    trustOverride: () => true,
  })
  cleanups.push(() => rt.dispose())
  await rt.ready()

  const proj = await rt.projects.create({
    name: 'WaitProj',
    cwd,
    hubSessionId: false,
  })
  const sess = await rt.sessions.create({
    projectId: proj.id,
    kind: 'work',
    location: { environment: 'local', cwd },
  })
  await rt.prompt(sess.id, { text: 'pause' })
  await rt.waitForIdle(sess.id)

  const record = (await rt.sessions.get(sess.id))!
  expect(record.state).toBe('waiting_human')
  const status = await rt.sessions.status(sess.id)
  const approvals = await rt.approvals.list(sess.id)
  expect(approvals.length).toBe(1)

  const desktopSess = toDesktopSession(
    record,
    {
      channel: 'local',
      chatId: proj.id,
      chatKind: 'direct',
      projectId: proj.id,
    },
    status,
    undefined,
    undefined,
    approvals[0]!.runId,
  )
  expect(desktopSess.state).toBe('waiting')
  expect(desktopSess.runId).toBe(approvals[0]!.runId)

  const stopped = await stopDesktopTarget(rt, {
    method: 'stop',
    channel: 'local',
    target: { sessionId: sess.id, chatId: proj.id },
    runId: approvals[0]!.runId,
  })
  expect(stopped).toBe(true)
  expect((await rt.sessions.get(sess.id))?.state).toBe('idle')
})

test('cliImplicit sessions stay hidden until promoted, atomic promotion preserves sibling config, and daemon interpolates $LARK_TZ', async () => {
  const agentDir = tempDir('vela-desktop-lark-tz-')
  writeFileSync(
    join(agentDir, 'config.json'),
    JSON.stringify({
      lark: {
        appId: 'cli_a1',
        appSecret: 'sec_1',
        owners: ['ou_1'],
        timezone: '$LARK_TZ',
      },
    }),
  )

  const cwd = realpathSync(tempDir('vela-cli-implicit-cwd-'))
  const rt = createRuntime({
    agentDir,
    hostEnv: { LARK_TZ: 'Asia/Tokyo' },
    defaultModel: createFauxModel({ responses: [] }),
    mcp: false,
  })
  cleanups.push(() => rt.dispose())
  await rt.ready()

  const cliCreated = await rt.projects.create({
    name: 'cli-folder',
    cwd,
    config: { cliImplicit: true, sdkCustomFlag: 'preserved' },
  })
  const cliSess = await rt.sessions.create({
    projectId: cliCreated.id,
    kind: 'work',
    location: { environment: 'local', cwd },
  })

  // Unpromoted CLI project's sessions are filtered from Desktop ownership
  expect(
    resolveSessionOwnership(
      cliSess,
      [],
      new Set(),
      new Map([[cliCreated.id, cliCreated]]),
    ),
  ).toBeUndefined()

  const opened = await openLocalDesktopProject(rt, { cwd })
  expect(opened.id).toBe(cliCreated.id)
  const promoted = (await rt.projects.get(cliCreated.id))!
  expect(promoted.config?.cliImplicit).toBeUndefined()
  expect(promoted.config?.sdkCustomFlag).toBe('preserved')
  expect(
    resolveSessionOwnership(
      cliSess,
      [],
      new Set(),
      new Map([[promoted.id, promoted]]),
    )?.chatId,
  ).toBe(promoted.id)

  // Lark routine timezone comes interpolated from daemon hostEnv ($LARK_TZ -> Asia/Tokyo)
  const larkProj = await rt.projects.create({
    name: 'LarkGroup',
    hubSessionId: true,
  })
  await rt.bindings.upsert({
    channel: 'lark',
    externalId: 'oc_tz_group',
    kind: 'group',
    projectId: larkProj.id,
    sessionId: larkProj.hubSessionId,
    enabled: true,
  })
  const listed = (await handleDesktopRoutineRequest(rt, undefined, {
    method: 'listRoutines',
    channel: 'lark',
    chatId: 'oc_tz_group',
  })) as { timezone: string }
  expect(listed.timezone).toBe('Asia/Tokyo')

  // Malformed config.json surfaces an error instead of silently picking machine timezone
  writeFileSync(join(agentDir, 'config.json'), '{ invalid json')
  await expect(
    handleDesktopRoutineRequest(rt, undefined, {
      method: 'listRoutines',
      channel: 'lark',
      chatId: 'oc_tz_group',
    }),
  ).rejects.toThrow()
})

test('fetchDesktopMessages evicts cached failure messages when a session ID is deleted and recreated', async () => {
  const dir = tempDir('vela-desktop-fail-cache-')
  const rt = createRuntime({
    agentDir: dir,
    defaultModel: createFauxModel({
      responses: [fauxError('401 Invalid API key')],
    }),
    mcp: false,
    trustOverride: () => true,
  })
  cleanups.push(() => rt.dispose())
  await rt.ready()

  const first = await rt.sessions.create({
    id: 'reused-session',
    location: { environment: 'local', cwd: dir },
  })
  await rt.prompt(first.id, { text: 'fail once' })
  await rt.waitForIdle(first.id)

  const page1 = await fetchDesktopMessages(
    rt,
    { sessionId: 'reused-session' },
    new Map(),
  )
  expect(page1.messages.some((m) => m.text.includes('Task failed:'))).toBe(true)

  await rt.sessions.delete('reused-session')
  await rt.sessions.create({
    id: 'reused-session',
    location: { environment: 'local', cwd: dir },
  })

  const page2 = await fetchDesktopMessages(
    rt,
    { sessionId: 'reused-session' },
    new Map(),
  )
  expect(page2.messages).toEqual([])
})

test('createReconnectableEventCatchUp handles >1024 overlapping events, initial empty baseline, and unacknowledged backlog on disconnect', async () => {
  const makeEvent = (seq: number): RuntimeEvent => ({
    seq,
    sessionId: 's1',
    projectId: null,
    timestamp: new Date().toISOString(),
    type: 'notify',
    level: 'info',
    message: `evt-${seq}`,
  })

  // 1) Initial empty DB disconnect before first live event still replays 1..3 on reconnect
  const catchUp = createReconnectableEventCatchUp({ retryDelayMs: 5 })
  const delivered: number[] = []
  let activeRt: VelaRuntime | undefined
  let liveListener: ((evt: RuntimeEvent) => void) | undefined

  const rt1 = {
    events: {
      subscribe: (fn: (e: RuntimeEvent) => void) => {
        liveListener = fn
        return () => {}
      },
      list: async () => [],
    },
  } as unknown as VelaRuntime
  activeRt = rt1
  const unsub1 = catchUp.bind(
    rt1,
    (evt) => {
      delivered.push(evt.seq)
    },
    () => activeRt === rt1,
  )
  await catchUp.drain()
  // Disconnect before any live event arrived on rt1!
  unsub1()

  // Next connection has 1,100 events in SQLite AND receives overlapping live events 50..1150 during replay
  const allDbEvents = Array.from({ length: 1100 }, (_, i) => makeEvent(i + 1))
  let triggerPage1!: () => void
  const page1Gate = new Promise<void>((r) => {
    triggerPage1 = r
  })
  let firstListCall = true
  const rt2 = {
    events: {
      subscribe: (fn: (e: RuntimeEvent) => void) => {
        liveListener = fn
        return () => {}
      },
      list: async ({
        afterSeq = 0,
        limit = 200,
      }: {
        afterSeq?: number
        limit?: number
      } = {}) => {
        if (firstListCall) {
          firstListCall = false
          await page1Gate
        }
        return allDbEvents.filter((e) => e.seq > afterSeq).slice(0, limit)
      },
    },
  } as unknown as VelaRuntime
  activeRt = rt2

  let holdAt1151!: () => void
  const gate1151 = new Promise<void>((r) => {
    holdAt1151 = r
  })
  const unsub2 = catchUp.bind(
    rt2,
    async (evt) => {
      if (evt.seq === 1151) {
        await gate1151
        if (activeRt !== rt2) return
      }
      delivered.push(evt.seq)
    },
    () => activeRt === rt2,
  )
  for (let seq = 50; seq <= 1150; seq++) {
    liveListener!(makeEvent(seq))
  }
  triggerPage1()
  await catchUp.drain()

  expect(delivered.length).toBe(1150)
  expect(delivered[0]).toBe(1)
  expect(delivered[1149]).toBe(1150)
  for (let i = 0; i < 1150; i++) {
    if (delivered[i] !== i + 1) {
      throw new Error(
        `Expected seq ${i + 1} at index ${i}, got ${delivered[i]}`,
      )
    }
  }

  // 2) Disconnect while seq 1151 is awaiting async host work: seq 1151 is NOT acked and replays on rt3
  liveListener!(makeEvent(1151))
  await new Promise((r) => setTimeout(r, 5))
  activeRt = undefined
  unsub2()
  holdAt1151()
  await catchUp.drain()
  expect(delivered.includes(1151)).toBe(false)

  const rt3 = {
    events: {
      subscribe: () => () => {},
      list: async ({ afterSeq = 0 }: { afterSeq?: number } = {}) =>
        [makeEvent(1151), makeEvent(1152)].filter((e) => e.seq > afterSeq),
    },
  } as unknown as VelaRuntime
  activeRt = rt3
  catchUp.bind(
    rt3,
    (evt) => {
      delivered.push(evt.seq)
    },
    () => activeRt === rt3,
  )
  await catchUp.drain()
  expect(delivered.slice(-2)).toEqual([1151, 1152])
})
