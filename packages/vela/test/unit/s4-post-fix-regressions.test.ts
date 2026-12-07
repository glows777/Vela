import { afterEach, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { runPrintMode } from '../../src/cli/print-mode.ts'
import { ensureCliProject } from '../../src/cli/runtime-client.ts'
import {
  approvePendingCommand,
  promptToolApprovalInTui,
} from '../../src/cli/tui/approval-prompt.ts'
import { openDatabase } from '../../src/db/index.ts'
import { importExtension } from '../../src/driver/config/extensions.ts'
import type { VelaExtension } from '../../src/extension-api.ts'
import type { ChannelAdapterContext } from '../../src/runtime/channels.ts'
import { resolveDockerGuestPath } from '../../src/runtime/docker/adapter.ts'
import type { RuntimeEvent } from '../../src/runtime/events.ts'
import { TimerScheduler } from '../../src/runtime/timers.ts'
import { createRuntime, type VelaRuntime } from '../../src/runtime-sdk.ts'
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

test('openDatabase readonly falls back to immutable=1 when directory is non-writable (SQLITE_CANTOPEN / SQLITE_READONLY_CANTINIT)', () => {
  const dir = tempDir('vela-ro-wal-')
  const dbPath = join(dir, 'vela.db')
  cleanups.push(() => {
    try {
      chmodSync(dir, 0o700)
      if (existsSync(dbPath)) chmodSync(dbPath, 0o600)
    } catch {}
  })

  if (process.platform === 'win32' || process.getuid?.() === 0) {
    // POSIX 0o555 directory write-denial does not apply under root or Windows ACLs.
    return
  }

  const srcDbIndexUrl = pathToFileURL(
    resolve(import.meta.dir, '../../src/db/index.ts'),
  ).href
  const nodeProbe = spawnSync(
    'node',
    [
      '--no-warnings',
      '--experimental-strip-types',
      '--input-type=module',
      '-e',
      `import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { openDatabase } from ${JSON.stringify(srcDbIndexUrl)};
const dir = ${JSON.stringify(dir)};
const dbPath = ${JSON.stringify(dbPath)};
const rw = openDatabase({ path: dbPath });
rw.run('INSERT INTO kv_meta (key, value_json, updated_at) VALUES (?, ?, ?)', 'k', '"v"', new Date().toISOString());
rw.close();
fs.chmodSync(dbPath, 0o444);
fs.chmodSync(dir, 0o555);
let rawErrCode = null;
try {
  const raw = new DatabaseSync(dbPath, { readOnly: true });
  raw.prepare('SELECT value_json FROM kv_meta WHERE key = ?').get('k');
  raw.close();
} catch (err) {
  rawErrCode = err?.errcode ?? err?.message ?? 'failed';
}
if (!rawErrCode) throw new Error('Expected raw DatabaseSync readOnly to fail without immutable=1');
const ro = openDatabase({ path: dbPath, readonly: true });
const row = ro.get('SELECT value_json FROM kv_meta WHERE key = ?', 'k');
ro.close();
console.log(JSON.stringify({ rawErrCode, value: row?.value_json }));`,
    ],
    { encoding: 'utf8' },
  )
  expect(nodeProbe.stderr).toBe('')
  expect(nodeProbe.status).toBe(0)
  expect(JSON.parse(nodeProbe.stdout.trim())).toMatchObject({
    value: '"v"',
  })

  const ro = openDatabase({ path: dbPath, readonly: true })
  cleanups.push(() => ro.close())
  const row = ro.get<{ value_json: string }>(
    'SELECT value_json FROM kv_meta WHERE key = ?',
    'k',
  )
  expect(row?.value_json).toBe('"v"')
  expect(existsSync(`${dbPath}-wal`)).toBe(false)
  expect(existsSync(`${dbPath}-shm`)).toBe(false)
})

test('importExtension preserves import.meta.{dir,path,url}, @glows777/vela/testing subpaths, and local-first packages', async () => {
  const dir = tempDir('vela-jiti-ext-')
  mkdirSync(join(dir, 'sub'), { recursive: true })
  writeFileSync(join(dir, 'sub', 'asset.txt'), 'sibling-asset-ok')
  writeFileSync(
    join(dir, 'sub', 'helper.ts'),
    `import { readFileSync } from 'node:fs'
import { join } from 'node:path'
export function readSibling(): string {
  const { dir, dirname, path, filename, file, require: metaReq } = import.meta as unknown as {
    dir: string; dirname: string; path: string; filename: string; file: string; require: (id: string) => unknown
  }
  if (!path.endsWith('helper.ts') || filename !== path || dirname !== dir || file !== 'helper.ts') {
    throw new Error('bad import.meta fields: ' + JSON.stringify({ dir, dirname, path, filename, file }))
  }
  if (typeof metaReq('node:path') !== 'object') throw new Error('bad import.meta.require')
  return readFileSync(join(dir, 'asset.txt'), 'utf8') + ':' + import.meta.dir.endsWith('/sub')
}
`,
  )
  const extFile = join(dir, 'hello.ts')
  writeFileSync(
    extFile,
    `import { z } from 'zod'
import { defineJsonSchemaTool, createJsonSchema } from '@glows777/vela/extension-api'
import { createFauxModel } from '@glows777/vela/testing'
import { readSibling } from './sub/helper.ts'
export default function (vela: { registerTool(tool: unknown): void }) {
  const parsed = z.string().parse(readSibling())
  if (typeof createFauxModel !== 'function') throw new Error('missing testing export')
  vela.registerTool(defineJsonSchemaTool({
    name: 'probe_' + (parsed.startsWith('sibling-asset-ok:true') ? 'ok' : 'bad'),
    description: import.meta.path,
    inputSchema: createJsonSchema({ type: 'object', properties: {} }),
    async execute() { return 'done' },
  }))
}
`,
  )
  const loaded = await importExtension(extFile, 'hello')
  const tools: Array<{ name: string; description: string }> = []
  await loaded({
    registerTool(tool: { name: string; description: string }) {
      tools.push(tool)
    },
  } as never)
  expect(tools[0]?.name).toBe('probe_ok')
  expect(tools[0]?.description).toBe(extFile)

  // Local-first rule for third-party deps (zod) while keeping host SDK instanceof identity
  const localDir = tempDir('vela-jiti-local-pkg-')
  const localZodDir = join(localDir, 'node_modules', 'zod')
  const localVelaDir = join(localDir, 'node_modules', '@glows777', 'vela')
  mkdirSync(localZodDir, { recursive: true })
  mkdirSync(localVelaDir, { recursive: true })
  writeFileSync(
    join(localZodDir, 'package.json'),
    JSON.stringify({ name: 'zod', type: 'module', main: './index.mjs' }),
  )
  writeFileSync(
    join(localZodDir, 'index.mjs'),
    'export const LOCAL_ZOD_MARKER = "from-local-zod";\n',
  )
  writeFileSync(
    join(localVelaDir, 'package.json'),
    JSON.stringify({
      name: '@glows777/vela',
      type: 'module',
      exports: { './extension-api': './ext.mjs' },
    }),
  )
  writeFileSync(
    join(localVelaDir, 'ext.mjs'),
    'export class ToolExecutionResult {}\n',
  )
  const localExtFile = join(localDir, 'local-ext.ts')
  writeFileSync(
    localExtFile,
    `import { LOCAL_ZOD_MARKER } from 'zod'
import { ToolExecutionResult } from '@glows777/vela/extension-api'
export default function (vela: { registerTool(tool: unknown): void }) {
  vela.registerTool({
    name: String(LOCAL_ZOD_MARKER),
    res: new ToolExecutionResult({ ok: true }, [{ type: 'text', text: 'ok' }]),
  })
}
`,
  )
  const hostExtApi = await import('../../src/extension-api.ts')
  const loadedLocal = await importExtension(localExtFile, 'localExt')
  const localTools: Array<{ name: string; res: unknown }> = []
  await loadedLocal({
    registerTool(tool: { name: string; res: unknown }) {
      localTools.push(tool)
    },
  } as never)
  expect(localTools[0]?.name).toBe('from-local-zod')
  expect(localTools[0]?.res instanceof hostExtApi.ToolExecutionResult).toBe(
    true,
  )
})

test('runPrintMode prints wait_for_input question, auto-denies own tool approvals (including wait_for_input pre-hook), and ignores other runs', async () => {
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

  // Extension approval BEFORE executing wait_for_input has toolCallId !== approvalId and must be auto-denied
  const preHookExt: VelaExtension = (vela) => {
    vela.on('tool_call', (evt) => {
      if (evt.toolName === 'wait_for_input') {
        return { approval: { summary: 'Confirm wait_for_input execution' } }
      }
      return undefined
    })
  }
  const approvalModel = createFauxModel({
    responses: [
      fauxToolCall('wait_for_input', { reason: 'Ask user' }),
      (req) => fauxText(`Result: ${req.toolResults[0]?.output ?? ''}`),
    ],
  })
  const approvalRt = createRuntime({
    agentDir: tempDir('vela-print-deny-'),
    defaultModel: approvalModel,
    extensions: [preHookExt],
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
      messages: ['Run gated wait_for_input'],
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

  // Concurrent foreign run on the same session must NOT have its approval denied
  let emitEvent!: (e: RuntimeEvent) => void
  const deniedIds: string[] = []
  const fakeRuntime = {
    events: {
      subscribe(fn: (e: RuntimeEvent) => void) {
        emitEvent = fn
        return () => {}
      },
      subscribeDeltas: () => () => {},
    },
    approvals: {
      resolve: async (input: { approvalId: string }) => {
        deniedIds.push(input.approvalId)
        return { approval: {} as never, shouldWake: false }
      },
    },
    sessions: {
      status: async () => ({ session: { state: 'idle' } }),
    },
  } as unknown as VelaRuntime

  process.stdout.write = (() => true) as typeof process.stdout.write
  console.error = () => {}
  try {
    const rc = await runPrintMode({
      runtime: fakeRuntime,
      session: {
        id: 'shared-s',
        prompt: async () => {
          emitEvent({
            seq: 1,
            sessionId: 'shared-s',
            projectId: null,
            timestamp: new Date().toISOString(),
            type: 'run_started',
            runId: 'foreign-run',
            trigger: 'timer',
            inboxEventIds: ['foreign-inbox'],
          })
          emitEvent({
            seq: 2,
            sessionId: 'shared-s',
            projectId: null,
            timestamp: new Date().toISOString(),
            type: 'approval_requested',
            runId: 'foreign-run',
            approvalId: 'foreign-approval',
            toolCallId: 'tc-1',
            toolName: 'bash',
            summary: 'timer bash',
            input: {},
          })
          emitEvent({
            seq: 3,
            sessionId: 'shared-s',
            projectId: null,
            timestamp: new Date().toISOString(),
            type: 'run_started',
            runId: 'own-run',
            trigger: 'user',
            inboxEventIds: ['own-inbox'],
          })
          emitEvent({
            seq: 4,
            sessionId: 'shared-s',
            projectId: null,
            timestamp: new Date().toISOString(),
            type: 'message_committed',
            runId: 'own-run',
            messageId: 'm1',
            message: { role: 'assistant', content: 'own reply' },
          })
          emitEvent({
            seq: 5,
            sessionId: 'shared-s',
            projectId: null,
            timestamp: new Date().toISOString(),
            type: 'run_finished',
            runId: 'own-run',
            status: 'completed',
          })
          // Older background job finishing after own-run started must NOT have its approval denied
          emitEvent({
            seq: 6,
            sessionId: 'shared-s',
            projectId: null,
            timestamp: new Date().toISOString(),
            type: 'run_started',
            runId: 'foreign-job-run',
            trigger: 'job',
            inboxEventIds: ['job_older-run_123'],
          })
          emitEvent({
            seq: 7,
            sessionId: 'shared-s',
            projectId: null,
            timestamp: new Date().toISOString(),
            type: 'approval_requested',
            runId: 'foreign-job-run',
            approvalId: 'foreign-job-approval',
            toolCallId: 'tc-job-1',
            toolName: 'bash',
            summary: 'foreign job bash',
            input: {},
          })
          return { handledCommand: false, eventId: 'own-inbox' }
        },
        waitForSettled: async () => {},
        refresh: async () => {
          throw new Error('unused')
        },
      } as never,
      messages: ['hello'],
      mode: 'text',
    })
    expect(rc).toBe(0)
    expect(deniedIds).toEqual([])
  } finally {
    process.stdout.write = origWrite
    console.error = origError
  }
})

test('TUI approval helpers sanitize control chars, leave Esc dismissal pending, skip wait_for_input on /approve, and stop run on cancel', async () => {
  const dir = tempDir('vela-tui-approval-')
  const rt = createRuntime({
    agentDir: dir,
    defaultModel: createFauxModel({
      responses: [
        fauxToolCall('bash', { command: 'echo dangerous' }),
        fauxText('should never wake after cancel'),
      ],
    }),
    toolApprovalCheck: async () => ({
      requireApproval: true,
      summary: 'rm \x1b[31m-rf\x1b[0m\x07 /tmp/x',
    }),
    mcp: false,
    trustOverride: () => true,
  })
  cleanups.push(() => rt.dispose())
  await rt.ready()

  const sess = await rt.sessions.create({
    location: { environment: 'local', cwd: dir },
  })
  await rt.prompt(sess.id, { text: 'run' })
  await rt.waitForIdle(sess.id)

  const pending = await rt.approvals.list(sess.id)
  expect(pending.length).toBe(1)

  const titles: string[] = []
  const notices: string[] = []
  // 1) Esc dismissal (select returns undefined) leaves approval pending instead of denying
  await promptToolApprovalInTui(
    {
      runtime: rt,
      getSession: () => ({ id: sess.id }) as never,
      isShuttingDown: () => false,
      select: async (title) => {
        titles.push(title)
        return undefined
      },
      addNotice: (text) => notices.push(text),
    },
    {
      seq: 1,
      sessionId: sess.id,
      projectId: null,
      timestamp: new Date().toISOString(),
      type: 'approval_requested',
      runId: pending[0]!.runId,
      approvalId: pending[0]!.id,
      toolCallId: 'tc-bash',
      toolName: 'bash\x1b[2J',
      summary: pending[0]!.summary,
      input: {},
    },
  )
  expect(titles[0]).not.toContain('\x1b')
  expect(notices.join('\n')).not.toContain('\x1b')
  expect(notices.join('\n')).not.toContain('\x07')
  expect((await rt.approvals.list(sess.id)).length).toBe(1)

  // 2) Cancel run (/approve cancel) stops the run cleanly instead of waking the model
  await approvePendingCommand(
    {
      runtime: rt,
      getSession: () => ({ id: sess.id }) as never,
      isShuttingDown: () => false,
      select: async () => 'cancelled',
      addNotice: (text) => notices.push(text),
    },
    'cancel',
  )
  await rt.waitForIdle(sess.id)
  expect((await rt.approvals.list(sess.id)).length).toBe(0)
  expect((await rt.sessions.status(sess.id)).session.state).toBe('idle')

  // 3) /approve yes does NOT resolve a genuine wait_for_input human question
  const waitRt = createRuntime({
    agentDir: tempDir('vela-tui-wait-skip-'),
    defaultModel: createFauxModel({
      responses: [
        fauxToolCall('wait_for_input', { reason: 'Pick env' }),
        fauxText('Staging or prod?'),
      ],
    }),
    mcp: false,
    trustOverride: () => true,
  })
  cleanups.push(() => waitRt.dispose())
  const waitSess = await waitRt.sessions.create({
    location: { environment: 'local', cwd: dir },
  })
  await waitRt.prompt(waitSess.id, { text: 'deploy' })
  await waitRt.waitForIdle(waitSess.id)
  expect((await waitRt.approvals.list(waitSess.id)).length).toBe(1)

  const waitNotices: string[] = []
  await approvePendingCommand(
    {
      runtime: waitRt,
      getSession: () => ({ id: waitSess.id }) as never,
      isShuttingDown: () => false,
      select: async () => 'approved',
      addNotice: (t) => waitNotices.push(t),
    },
    'yes',
  )
  expect((await waitRt.approvals.list(waitSess.id)).length).toBe(1)
  expect(waitNotices.join('\n')).toContain('waiting for your reply')
})

test.each(['approved', 'denied', 'block'] as const)(
  'channel extension decision %s gates execution',
  async (decision) => {
    const dir = tempDir('vela-chan-approval-')
    const confirmExt: VelaExtension = (vela) => {
      vela.on('tool_call', (evt) => {
        if (evt.toolName === 'bash') {
          if (decision === 'block')
            return { block: true, reason: 'Blocked by extension' }
          return { approval: { summary: 'Confirm channel bash' } }
        }
        return undefined
      })
    }
    const model = createFauxModel({
      responses: [
        fauxToolCall('bash', { command: 'echo once >> channel-effect.txt' }),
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
    let ingest!: ChannelAdapterContext['ingest']
    await rt.registerChannel({
      name: 'mockchat',
      start: async (ctx) => {
        ingest = ctx.ingest
      },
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
    const send = (text: string) =>
      ingest({
        channel: 'mockchat',
        externalChatId: 'chat_1',
        dedupeKey: text,
        kind: 'group',
        senderId: 'member',
        senderName: 'Member',
        mentioned: true,
        text,
        timestamp: new Date().toISOString(),
      })
    await send('run in channel')
    await rt.waitForIdle(proj.hubSessionId!)
    const id = proj.hubSessionId!
    const effect = join(dir, 'channel-effect.txt')
    expect(existsSync(effect)).toBe(false)
    const pending = await rt.approvals.list(id)
    if (decision === 'block') {
      expect(pending).toHaveLength(0)
      expect(model.calls[1]?.toolResults[0]?.output).toContain(
        'Blocked by extension',
      )
    } else {
      expect(pending).toHaveLength(1)
      expect((await rt.sessions.status(id)).session.state).toBe('waiting_human')
      expect(model.calls).toHaveLength(1)
      const approvalId = pending[0]!.id
      await expect(
        rt.approvals.resolve({
          approvalId,
          decision: 'approved',
          optionId: 'yes',
        }),
      ).rejects.toThrow(/option/i)
      await send('yes')
      expect(await rt.approvals.list(id)).toEqual(pending)
      expect(existsSync(effect)).toBe(false)
      await rt.approvals.resolve({ approvalId, decision })
      await rt.waitForIdle(id)
      if (decision === 'approved')
        expect(await Bun.file(effect).text()).toBe('once\n')
      else expect(existsSync(effect)).toBe(false)
    }
  },
)

test('stop emits run_finished on waiting_human', async () => {
  const dir = tempDir('vela-stop-work-')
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

test('open session keeps prompt-cache snapshot stable across disk edits until new session or reloadConfig, and reloadConfig retires runners', async () => {
  const agentDir = tempDir('vela-reload-snap-agent-')
  const workDir = tempDir('vela-reload-snap-work-')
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
    responses: [
      fauxText('turn 1'),
      fauxText('turn 2'),
      fauxText('turn 3'),
      fauxText('turn 4'),
    ],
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

  // Editing AGENTS.md mid-session preserves the already-prepared session's system prompt prefix
  writeFileSync(join(workDir, 'AGENTS.md'), 'Updated workspace rule v2')
  await rt.prompt(sess.id, { text: 'second' })
  await rt.waitForIdle(sess.id)
  expect(model.calls[1]?.system).toBe(model.calls[0]?.system)

  // A new session immediately reads the updated AGENTS.md
  const freshSess = await rt.sessions.create({
    projectId: proj.id,
    kind: 'work',
    location: { environment: 'local', cwd: workDir },
  })
  await rt.prompt(freshSess.id, { text: 'fresh' })
  await rt.waitForIdle(freshSess.id)
  expect(model.calls[2]?.system).toContain('Updated workspace rule v2')

  // reloadConfig() retires idle session extension runners AND refreshes snapshots
  await rt.reloadConfig()
  expect(hostShutdowns).toBe(1)
  await rt.prompt(sess.id, { text: 'after reload' })
  await rt.waitForIdle(sess.id)
  expect(model.calls[3]?.system).toContain('Updated workspace rule v2')
})

test('hubless Local Project default routine never hijacks a user session named Routines and cleans up ownership on delete', async () => {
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
  // User work session happens to share display name "Routines"
  const humanNamedRoutines = await rt.sessions.create({
    projectId: localProj.id,
    kind: 'work',
    name: 'Routines',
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
  expect(allProjectSessions.length).toBe(2)
  const dedicated = allProjectSessions.find(
    (s) => s.id !== humanNamedRoutines.id,
  )!
  expect(dedicated).toBeDefined()

  const queuedOnHuman = db.all<{ id: string }>(
    'SELECT id FROM inbox_events WHERE session_id = ?',
    humanNamedRoutines.id,
  )
  const queuedOnDedicated = db.all<{ id: string }>(
    'SELECT id FROM inbox_events WHERE session_id = ?',
    dedicated.id,
  )
  expect(queuedOnHuman).toEqual([])
  expect(queuedOnDedicated.length).toBe(1)

  // Deleting the scheduler-owned session clears project_routine_session:<projectId>
  await rt.sessions.delete(dedicated.id)
  expect(
    db.get(
      'SELECT value_json FROM kv_meta WHERE key = ?',
      `project_routine_session:${localProj.id}`,
    ),
  ).toBeUndefined()
})

test('CachedSessionRunner disposal is idempotent and rejected projects.remove preserves prepared snapshots', async () => {
  const { releaseCachedSessionRunner, retireOrDisposeCachedRunner } =
    await import('../../src/driver/runtime-dispose.ts')
  let sessionShutdowns = 0
  let runnerShutdowns = 0
  let hostReleases = 0
  const entry = {
    key: 'k1',
    runner: {
      sessionShutdown: async () => {
        sessionShutdowns += 1
      },
      shutdown: async () => {
        runnerShutdowns += 1
      },
    } as never,
    registry: {} as never,
    errors: [],
    hostSnapshot: { superseded: true },
    releaseHost: () => {
      hostReleases += 1
    },
    started: true,
    lastView: {} as never,
    refs: 1,
  }
  await releaseCachedSessionRunner(entry)
  await retireOrDisposeCachedRunner(entry)
  expect({ sessionShutdowns, runnerShutdowns, hostReleases }).toEqual({
    sessionShutdowns: 1,
    runnerShutdowns: 1,
    hostReleases: 1,
  })

  // Refused projects.remove (due to active run) must NOT invalidate prepared session snapshot
  const agentDir = tempDir('vela-refused-rm-agent-')
  const workDir = tempDir('vela-refused-rm-work-')
  writeFileSync(join(workDir, 'AGENTS.md'), 'Pinned rule v1')
  let unblockTool!: () => void
  const toolGate = new Promise<void>((r) => {
    unblockTool = r
  })
  const holdExt: VelaExtension = (vela) => {
    vela.registerTool({
      name: 'hold_tool',
      description: 'hold',
      parameters: { type: 'object', properties: {} },
      execute: async () => {
        await toolGate
        return 'released'
      },
    } as never)
  }
  const model = createFauxModel({
    responses: [
      fauxToolCall('hold_tool', {}),
      fauxText('done 1'),
      fauxText('done 2'),
    ],
  })
  const rt = createRuntime({
    agentDir,
    defaultModel: model,
    extensions: [holdExt],
    mcp: false,
    trustOverride: () => true,
  })
  cleanups.push(() => rt.dispose())
  await rt.ready()

  const proj = await rt.projects.create({ name: 'BusyProj', cwd: workDir })
  const sess = await rt.sessions.create({
    projectId: proj.id,
    kind: 'work',
    location: { environment: 'local', cwd: workDir },
  })
  let startedResolve!: () => void
  const startedPromise = new Promise<void>((r) => {
    startedResolve = r
  })
  rt.events.subscribe((ev) => {
    if (ev.sessionId === sess.id && ev.type === 'tool_started') startedResolve()
  })
  await rt.prompt(sess.id, { text: 'hold' })
  await startedPromise

  writeFileSync(join(workDir, 'AGENTS.md'), 'Edited rule v2')
  await expect(rt.projects.remove(proj.id)).rejects.toThrow(/Cannot delete/)

  unblockTool()
  await rt.waitForIdle(sess.id)

  await rt.prompt(sess.id, { text: 'next turn' })
  await rt.waitForIdle(sess.id)
  expect(model.calls[2]?.system).toBe(model.calls[0]?.system)
})
