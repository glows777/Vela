import { afterEach, expect, test } from 'bun:test'
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runPrintMode } from '../../src/cli/print-mode.ts'
import { ensureCliProject } from '../../src/cli/runtime-client.ts'
import { openDatabase } from '../../src/db/index.ts'
import { importExtension } from '../../src/driver/config/extensions.ts'
import type { VelaExtension } from '../../src/extension-api.ts'
import { resolveDockerGuestPath } from '../../src/runtime/docker/adapter.ts'
import { TimerScheduler } from '../../src/runtime/timers.ts'
import { createRuntime } from '../../src/runtime-sdk.ts'
import {
  createFauxModel,
  fauxText,
  fauxToolCall,
} from '../../src/testing/core/index.ts'

const cleanups: Array<() => Promise<void> | void> = []

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()
    await fn?.()
  }
})

test('resolveDockerGuestPath prefers explicit path and locates sibling/dist guest.cjs', () => {
  const custom = join(tempDir('vela-guest-'), 'custom-guest.cjs')
  writeFileSync(custom, '// guest')
  expect(resolveDockerGuestPath(custom)).toBe(custom)
  expect(resolveDockerGuestPath()).toMatch(/guest\.cjs$/)
})

test('openDatabase readonly falls back to immutable=1 on cleanly checkpointed WAL without -wal/-shm', () => {
  const dir = tempDir('vela-ro-wal-')
  const dbPath = join(dir, 'vela.db')
  const rw = openDatabase({ path: dbPath })
  rw.run(
    'INSERT INTO kv_meta (key, value_json, updated_at) VALUES (?, ?, ?)',
    'k',
    '"v"',
    new Date().toISOString(),
  )
  rw.close()

  const ro = openDatabase({ path: dbPath, readonly: true })
  cleanups.push(() => ro.close())
  const row = ro.get<{ value_json: string }>(
    'SELECT value_json FROM kv_meta WHERE key = ?',
    'k',
  )
  expect(row?.value_json).toBe('"v"')
})

test('importExtension loads standalone .ts extensions via portable jiti without Bun.build', async () => {
  const dir = tempDir('vela-jiti-ext-')
  const extFile = join(dir, 'hello.ts')
  writeFileSync(
    extFile,
    `import { z } from 'zod'
import { defineJsonSchemaTool, createJsonSchema } from '@glows777/vela/extension-api'
export default function (vela: { registerTool(tool: unknown): void }) {
  const parsed = z.string().parse('ok')
  vela.registerTool(defineJsonSchemaTool({
    name: 'probe_' + parsed,
    description: 'probe',
    inputSchema: createJsonSchema({ type: 'object', properties: {} }),
    async execute() { return 'done' },
  }))
}
`,
  )
  const loaded = await importExtension(extFile, 'hello')
  const names: string[] = []
  await loaded({
    registerTool(tool: { name: string }) {
      names.push(tool.name)
    },
  } as never)
  expect(names).toEqual(['probe_ok'])
})

test('runPrintMode prints wait_for_input question to stdout and auto-denies non-interactive tool approvals', async () => {
  const dir = tempDir('vela-print-wait-')
  const waitModel = createFauxModel({
    responses: [
      [fauxToolCall('wait_for_input', { reason: 'Need target port' })],
      fauxText('Which port should I bind to?'),
    ],
  })
  const waitRt = createRuntime({
    agentDir: dir,
    defaultModel: waitModel,
    mcp: false,
    trustOverride: () => true,
  })
  cleanups.push(() => waitRt.dispose())
  await waitRt.ready()
  const waitSession = await waitRt.sessions.create({
    location: { environment: 'local', cwd: dir },
  })

  const chunks: string[] = []
  const origWrite = process.stdout.write.bind(process.stdout)
  const origError = console.error
  process.stdout.write = ((chunk: string | Uint8Array) => {
    chunks.push(
      typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'),
    )
    return true
  }) as typeof process.stdout.write
  console.error = () => {}
  let exitWait = 0
  try {
    exitWait = await runPrintMode({
      runtime: waitRt,
      session: {
        id: waitSession.id,
        prompt: (text: string) => waitRt.prompt(waitSession.id, { text }),
        waitForSettled: () => waitRt.waitForIdle(waitSession.id),
        refresh: async () => {
          throw new Error('unused')
        },
      } as never,
      messages: ['Deploy app'],
      mode: 'text',
    })
  } finally {
    process.stdout.write = origWrite
    console.error = origError
  }
  expect(exitWait).toBe(1)
  expect(chunks.join('')).toContain('Which port should I bind to?')

  // Non-interactive tool approval in print mode auto-denies without wedging session
  const confirmExt: VelaExtension = (vela) => {
    vela.on('tool_call', (evt) => {
      if (evt.toolName === 'bash') {
        return { approval: { summary: 'Confirm bash in -p' } }
      }
      return undefined
    })
  }
  const approvalModel = createFauxModel({
    responses: [
      fauxToolCall('bash', { command: 'echo dangerous' }),
      (req) => fauxText(`Result: ${req.toolResults[0]?.output ?? ''}`),
    ],
  })
  const approvalRt = createRuntime({
    agentDir: tempDir('vela-print-deny-'),
    defaultModel: approvalModel,
    extensions: [confirmExt],
    mcp: false,
    trustOverride: () => true,
  })
  cleanups.push(() => approvalRt.dispose())
  await approvalRt.ready()
  const approvalSession = await approvalRt.sessions.create({
    location: { environment: 'local', cwd: dir },
  })
  const out2: string[] = []
  process.stdout.write = ((chunk: string | Uint8Array) => {
    out2.push(
      typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'),
    )
    return true
  }) as typeof process.stdout.write
  console.error = () => {}
  let exitDeny = 1
  try {
    exitDeny = await runPrintMode({
      runtime: approvalRt,
      session: {
        id: approvalSession.id,
        prompt: (text: string) =>
          approvalRt.prompt(approvalSession.id, { text }),
        waitForSettled: () => approvalRt.waitForIdle(approvalSession.id),
        refresh: async () => {
          throw new Error('unused')
        },
      } as never,
      messages: ['Run bash'],
      mode: 'text',
    })
  } finally {
    process.stdout.write = origWrite
    console.error = origError
  }
  expect(exitDeny).toBe(0)
  expect(out2.join('')).toContain(
    'Tool approval requires an interactive session',
  )
  expect(
    (await approvalRt.sessions.status(approvalSession.id)).session.state,
  ).toBe('idle')
})

test('channel-bound sessions block extension approval hooks cleanly and stop emits run_finished on waiting_human', async () => {
  const dir = tempDir('vela-chan-approval-')
  const confirmExt: VelaExtension = (vela) => {
    vela.on('tool_call', (evt) => {
      if (evt.toolName === 'bash') {
        return { approval: { summary: 'Confirm channel bash' } }
      }
      return undefined
    })
  }
  const model = createFauxModel({
    responses: [
      fauxToolCall('bash', { command: 'echo blocked-in-channel' }),
      (req) => fauxText(`Channel saw: ${req.toolResults[0]?.output ?? ''}`),
    ],
  })
  const rt = createRuntime({
    agentDir: dir,
    defaultModel: model,
    extensions: [confirmExt],
    mcp: false,
    trustOverride: () => true,
  })
  cleanups.push(() => rt.dispose())
  await rt.ready()
  await rt.registerChannel({
    name: 'mockchat',
    start: async () => {},
    stop: async () => {},
    deliver: async () => ({ externalMessageId: 'm1' }),
  })
  const proj = await rt.projects.create({
    name: 'ChatProj',
    cwd: dir,
    hubSessionId: true,
  })
  await rt.bindings.upsert({
    channel: 'mockchat',
    externalId: 'chat_1',
    kind: 'group',
    projectId: proj.id,
    sessionId: proj.hubSessionId!,
    enabled: true,
  })
  await rt.prompt(proj.hubSessionId!, { text: 'run in channel' })
  await rt.waitForIdle(proj.hubSessionId!)
  expect(model.calls[1]?.toolResults[0]?.output).toContain(
    'unavailable in mockchat sessions',
  )
  expect((await rt.sessions.status(proj.hubSessionId!)).session.state).toBe(
    'idle',
  )

  // Stopping a waiting_human session emits run_finished(status: 'stopped')
  const waitRt = createRuntime({
    agentDir: tempDir('vela-stop-wait-'),
    defaultModel: createFauxModel({
      responses: [fauxToolCall('bash', { command: 'echo hold' })],
    }),
    toolApprovalCheck: async () => ({
      requireApproval: true,
      summary: 'Hold for stop',
    }),
    mcp: false,
    trustOverride: () => true,
  })
  cleanups.push(() => waitRt.dispose())
  const s = await waitRt.sessions.create({
    location: { environment: 'local', cwd: dir },
  })
  const finishedStatuses: string[] = []
  waitRt.events.subscribe((evt) => {
    if (evt.sessionId === s.id && evt.type === 'run_finished') {
      finishedStatuses.push(evt.status)
    }
  })
  await waitRt.prompt(s.id, { text: 'pause me' })
  await waitRt.waitForIdle(s.id)
  expect(finishedStatuses).toEqual(['waiting_human'])
  const pending = await waitRt.approvals.list(s.id)
  expect(pending.length).toBe(1)
  const stopped = await waitRt.stop(s.id, 'User clicked Stop', {
    expectedRunId: pending[0]!.runId,
  })
  expect(stopped).toBe(true)
  expect(finishedStatuses).toEqual(['waiting_human', 'stopped'])
})

test('reloadConfig retires idle session extension runners and local AGENTS.md edits invalidate cached prompt snapshot', async () => {
  const agentDir = tempDir('vela-reload-mtime-agent-')
  const workDir = tempDir('vela-reload-mtime-work-')
  let hostShutdowns = 0
  const extPath = join(agentDir, 'extensions')
  mkdirSync(extPath, { recursive: true })
  const counterGlobal = globalThis as unknown as {
    __velaHostTestShutdowns?: () => void
  }
  counterGlobal.__velaHostTestShutdowns = () => {
    hostShutdowns += 1
  }
  cleanups.push(() => {
    delete counterGlobal.__velaHostTestShutdowns
  })
  writeFileSync(
    join(extPath, 'probe.ts'),
    `export default function (vela: { onShutdown(fn: () => void): void }) {
  vela.onShutdown(() => {
    (globalThis as unknown as { __velaHostTestShutdowns?: () => void }).__velaHostTestShutdowns?.()
  })
}
`,
  )
  writeFileSync(join(workDir, 'AGENTS.md'), 'Initial workspace rule v1')

  const model = createFauxModel({
    responses: [fauxText('turn 1'), fauxText('turn 2')],
  })
  const rt = createRuntime({
    agentDir,
    defaultModel: model,
    mcp: false,
    trustOverride: () => true,
  })
  cleanups.push(() => rt.dispose())
  await rt.ready()

  const proj = await rt.projects.create({ name: 'Work', cwd: workDir })
  const sess = await rt.sessions.create({
    projectId: proj.id,
    kind: 'work',
    location: { environment: 'local', cwd: workDir },
  })

  await rt.prompt(sess.id, { text: 'first' })
  await rt.waitForIdle(sess.id)
  expect(model.calls[0]?.system).toContain('Initial workspace rule v1')

  // Reloading config while session is idle immediately shuts down superseded host snapshot
  await rt.reloadConfig()
  expect(hostShutdowns).toBe(1)

  // Editing AGENTS.md on disk updates system prompt on next turn without daemon restart
  const agentsFile = join(workDir, 'AGENTS.md')
  writeFileSync(agentsFile, 'Updated workspace rule v2')
  const future = new Date(Date.now() + 5_000)
  utimesSync(agentsFile, future, future)

  await rt.prompt(sess.id, { text: 'second' })
  await rt.waitForIdle(sess.id)
  expect(model.calls[1]?.system).toContain('Updated workspace rule v2')
})

test('hubless Local Project default routine creates/reuses dedicated Routines session and ensureCliProject marks cliImplicit', async () => {
  const dir = tempDir('vela-routine-target-')
  const db = openDatabase({ path: join(dir, 'vela.db') })
  cleanups.push(() => db.close())
  const rt = createRuntime({
    agentDir: dir,
    db,
    defaultModel: createFauxModel({ responses: [fauxText('ok')] }),
    mcp: false,
  })
  cleanups.push(() => rt.dispose())
  await rt.ready()

  const cliProjId = await ensureCliProject(rt, dir)
  const cliProj = await rt.projects.get(cliProjId)
  expect(cliProj?.config?.cliImplicit).toBe(true)

  const localProj = await rt.projects.create({
    name: 'LocalNoHub',
    cwd: dir,
    hubSessionId: false,
  })
  const codingSession = await rt.sessions.create({
    projectId: localProj.id,
    kind: 'work',
    name: 'Active coding work',
  })

  const routine = await rt.timers.createRoutine({
    projectId: localProj.id,
    sessionId: null,
    message: 'Nightly check',
    schedule: { time: '00:00' },
    timezone: 'UTC',
    nowMs: Date.parse('2026-11-28T23:00:00Z'),
  })
  const scheduler = new TimerScheduler(db)
  const fired = scheduler.tick(Date.parse('2026-11-29T01:00:00Z'))
  expect(fired.fired).toEqual([routine.id])

  const allProjectSessions = await rt.sessions.list({ projectId: localProj.id })
  const routineSession = allProjectSessions.find((s) => s.name === 'Routines')
  expect(routineSession).toBeDefined()
  expect(routineSession!.id).not.toBe(codingSession.id)

  const queuedOnCoding = db.all<{ id: string }>(
    'SELECT id FROM inbox_events WHERE session_id = ?',
    codingSession.id,
  )
  const queuedOnRoutine = db.all<{ id: string }>(
    'SELECT id FROM inbox_events WHERE session_id = ?',
    routineSession!.id,
  )
  expect(queuedOnCoding).toEqual([])
  expect(queuedOnRoutine.length).toBe(1)
})
