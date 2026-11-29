import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createRuntime,
  type RuntimeEvent,
  type VelaRuntime,
} from '@glows777/vela'
import { createFauxModel, fauxToolCall } from '@glows777/vela/testing'
import {
  openLocalDesktopProject,
  stopDesktopTarget,
  toDesktopSession,
} from '../src/main/runtime-bridge.ts'
import { createReconnectableEventCatchUp } from '../src/main/runtime-events.ts'
import { readDesktopLarkSettings } from '../src/main/runtime-routines.ts'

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

test('openLocalDesktopProject promotes cliImplicit projects and readDesktopLarkSettings reads timezone', async () => {
  const agentDir = tempDir('vela-desktop-lark-tz-')
  writeFileSync(
    join(agentDir, 'config.json'),
    JSON.stringify({ lark: { timezone: 'Asia/Shanghai' } }),
  )
  expect(readDesktopLarkSettings(agentDir)).toEqual({
    timezone: 'Asia/Shanghai',
  })

  const cwd = realpathSync(tempDir('vela-cli-implicit-cwd-'))
  const rt = createRuntime({
    agentDir,
    defaultModel: createFauxModel({ responses: [] }),
    mcp: false,
  })
  cleanups.push(() => rt.dispose())
  await rt.ready()

  const cliCreated = await rt.projects.create({
    name: 'cli-folder',
    cwd,
    config: { cliImplicit: true },
  })
  expect(cliCreated.config?.cliImplicit).toBe(true)

  const opened = await openLocalDesktopProject(rt, { cwd })
  expect(opened.id).toBe(cliCreated.id)
  expect((await rt.projects.get(cliCreated.id))?.config?.cliImplicit).toBe(
    false,
  )
})

test('createReconnectableEventCatchUp replays missed afterSeq events in monotonic order without duplicates', async () => {
  const catchUp = createReconnectableEventCatchUp()
  const delivered: number[] = []
  let liveListener: ((evt: RuntimeEvent) => void) | undefined

  const makeEvent = (seq: number): RuntimeEvent => ({
    seq,
    sessionId: 's1',
    projectId: null,
    timestamp: new Date().toISOString(),
    type: 'notify',
    level: 'info',
    message: `evt-${seq}`,
  })

  let activeRt: VelaRuntime | undefined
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

  catchUp.bind(
    rt1,
    (evt) => delivered.push(evt.seq),
    () => activeRt === rt1,
  )
  liveListener!(makeEvent(10))
  expect(delivered).toEqual([10])

  let resolveList!: (events: RuntimeEvent[]) => void
  const rt2 = {
    events: {
      subscribe: (fn: (e: RuntimeEvent) => void) => {
        liveListener = fn
        return () => {}
      },
      list: () =>
        new Promise<RuntimeEvent[]>((resolve) => {
          resolveList = resolve
        }),
    },
  } as unknown as VelaRuntime
  activeRt = rt2

  catchUp.bind(
    rt2,
    (evt) => delivered.push(evt.seq),
    () => activeRt === rt2,
  )
  // Live event 13 arrives while afterSeq catch-up for 11..13 is still in flight
  liveListener!(makeEvent(13))
  liveListener!(makeEvent(14))
  expect(delivered).toEqual([10])

  resolveList([makeEvent(11), makeEvent(12), makeEvent(13)])
  await new Promise((r) => setTimeout(r, 10))
  expect(delivered).toEqual([10, 11, 12, 13, 14])
})
