import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  type CreateRuntimeOptions,
  createLocalExecutionEnv,
  createRuntime,
  type ExecutionEnv,
} from '@glows777/vela'
import {
  createFauxModel,
  fauxText,
  fauxToolCall,
  tempDir,
} from '@glows777/vela/testing'
import { openDatabase } from '../../packages/vela/src/db/sqlite.ts'
import { createEnvironmentRegistryForTest } from '../../packages/vela/src/runtime/environments.ts'

interface LedgerRecord {
  kind: string
  label: string
  version?: number
  session?: string
  cwd?: string
}

function setup(
  denied = false,
  host: Pick<
    CreateRuntimeOptions,
    'db' | 'environments' | 'ephemeralSessions'
  > = {},
) {
  const dir = tempDir()
  const a = join(dir.path, 'A')
  const b = join(dir.path, 'B')
  const agentDir = join(dir.path, 'user')
  const ledger = join(dir.path, 'ledger.jsonl')
  mkdirSync(agentDir, { recursive: true })

  const probeSource = (label: string, version: number) => `
import { appendFileSync } from 'node:fs'
import { z } from ${JSON.stringify(import.meta.resolve('zod'))}
const label = ${JSON.stringify(label)}
const version = ${version}
const record = (kind, extra = {}) => appendFileSync(${JSON.stringify(ledger)}, JSON.stringify({kind, label, ...extra}) + '\\n')
record('import', {version})
export default function projectProbe(api) {
  record('factory', {version, cwd: api.cwd})
  api.onShutdown(() => record('dispose', {version}))
  api.on('session_start', (_event, ctx) => record('session_start', {version, session: ctx.session.id}))
  api.on('session_shutdown', (_event, ctx) => record('session_shutdown', {version, session: ctx.session.id}))
  api.on('before_agent_start', (event, ctx) => { record('hook', {version, session: ctx.session.id, cwd: ctx.cwd}); event.sections.project = label + '_VERSION_' + version })
  api.registerTool({name:'who', description: label + ' project tool', inputSchema:z.object({}), execute:async () => { record('tool', {version}); return label + '_TOOL_' + version }})
  api.registerCommand('where', {description: label + ' command', handler:(_args, ctx) => record('command', {version, session:ctx.session.id, cwd:ctx.cwd})})
}
`

  const settings = (
    cwd: string,
    version: number,
    label = cwd === b ? 'B' : 'A',
  ) => {
    const subDir = join(cwd, '.vela', `v${version}`)
    mkdirSync(subDir, { recursive: true })
    writeFileSync(join(subDir, 'projectProbe.ts'), probeSource(label, version))
    writeFileSync(
      join(cwd, '.vela/config.json'),
      JSON.stringify({
        extensions: [`./v${version}/projectProbe.ts`],
      }),
    )
  }

  for (const [cwd, label] of [
    [a, 'A'],
    [b, 'B'],
  ] as const) {
    mkdirSync(join(cwd, '.vela'), { recursive: true })
    settings(cwd, 1, label)
  }

  const read = (): LedgerRecord[] =>
    existsSync(ledger)
      ? readFileSync(ledger, 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line))
      : []

  const model = createFauxModel({ responses: [] })
  const reports: string[] = []
  const hostSeen: { session: string; cwd: string }[] = []
  const runtime = createRuntime({
    agentDir,
    hostEnv: {},
    mcp: false,
    ...host,
    logger: {
      debug: () => {},
      info: (message) => reports.push(message),
      warn: (message) => reports.push(message),
      error: (message) => reports.push(message),
    },
    defaultModel: model,
    trustOverride: (loc) => !(denied && loc.cwd === b),
    extensions: [
      function hostObserver(api) {
        api.on('before_agent_start', (_event, ctx) => {
          hostSeen.push({ session: ctx.session.id, cwd: ctx.cwd })
        })
      },
    ],
  })

  const runTurn = async (sessionId: string, text: string) => {
    await runtime.prompt(sessionId, { text })
    await runtime.waitForIdle(sessionId)
  }

  return {
    dir,
    a,
    b,
    agentDir,
    model,
    runtime,
    runTurn,
    read,
    settings,
    hostSeen,
    reports,
  }
}

test('same-named project tools and commands stay in A or B, with an unchanged A request prefix after B', async () => {
  const t = setup()
  try {
    await t.runtime.ready()
    t.model.push(
      fauxToolCall('projectProbe_who', {}),
      fauxText('A done'),
      fauxToolCall('projectProbe_who', {}),
      fauxText('B done'),
      fauxText('A again'),
    )
    await t.runtime.sessions.create({
      id: 'a',
      location: { environment: 'local', cwd: t.a },
    })
    await t.runtime.sessions.create({
      id: 'b',
      location: { environment: 'local', cwd: t.b },
    })

    await t.runTurn('a', 'run the project tool')
    expect(
      t
        .read()
        .filter((e) => e.kind === 'tool')
        .map((e) => e.label),
    ).toEqual(['A'])
    expect((await t.runtime.sessions.runCommand('a', '/where')).handled).toBe(
      true,
    )
    await t.runTurn('b', 'run the project tool')
    expect((await t.runtime.sessions.runCommand('b', '/where')).handled).toBe(
      true,
    )
    await t.runTurn('a', 'continue A')

    expect(
      t
        .read()
        .filter((e) => e.kind === 'tool')
        .map((e) => e.label),
    ).toEqual(['A', 'B'])
    expect(
      t
        .read()
        .filter((e) => e.kind === 'command')
        .map((e) => [e.label, e.session, e.cwd]),
    ).toEqual([
      ['A', 'a', t.a],
      ['B', 'b', t.b],
    ])
    expect(
      t.model.calls[1]!.toolResults.map((r) => r.output).join(' '),
    ).toContain('A_TOOL_1')
    expect(
      t.model.calls[3]!.toolResults.map((r) => r.output).join(' '),
    ).toContain('B_TOOL_1')
    expect(t.model.calls[4]!.system).toBe(t.model.calls[0]!.system)
    expect(JSON.stringify(t.model.calls[4]!.tools)).toBe(
      JSON.stringify(t.model.calls[0]!.tools),
    )
    expect(
      t
        .read()
        .filter((e) => e.kind === 'hook' && e.session === 'b')
        .every((e) => e.label === 'B'),
    ).toBe(true)
  } finally {
    await t.runtime.dispose()
    t.dir.cleanup()
  }
})

test('a host extension receives B as ctx.cwd when it handles a B session', async () => {
  const t = setup()
  try {
    await t.runtime.ready()
    t.model.push(fauxText('done'))
    await t.runtime.sessions.create({
      id: 'b',
      location: { environment: 'local', cwd: t.b },
    })
    await t.runTurn('b', 'hello')
    expect(t.hostSeen).toEqual([{ session: 'b', cwd: t.b }])
  } finally {
    await t.runtime.dispose()
    t.dir.cleanup()
  }
})

test('denied B imports no project code and inherits no A registration', async () => {
  const t = setup(true)
  try {
    await t.runtime.ready()
    t.model.push(fauxText('A'), fauxText('B'))
    await t.runtime.sessions.create({
      id: 'a',
      location: { environment: 'local', cwd: t.a },
    })
    await t.runtime.sessions.create({
      id: 'b',
      location: { environment: 'local', cwd: t.b },
    })
    await t.runTurn('a', 'hello')
    await t.runTurn('b', 'hello')
    expect(
      t
        .read()
        .filter((e) => e.kind === 'import')
        .map((e) => e.label),
    ).toEqual(['A'])
    expect(t.read().filter((e) => e.session === 'b')).toEqual([])
    expect(t.model.calls[1]!.tools).not.toContain('projectProbe_who')
  } finally {
    await t.runtime.dispose()
    t.dir.cleanup()
  }
})

test('a session reuses its cached project extension runner across turns until closed', async () => {
  const t = setup()
  try {
    await t.runtime.ready()
    t.model.push(fauxText('one'), fauxText('two'))
    await t.runtime.sessions.create({
      id: 'a1',
      location: { environment: 'local', cwd: t.a },
    })
    await t.runTurn('a1', 'hello')
    await t.runTurn('a1', 'hello again')
    expect(t.read().filter((e) => e.kind === 'factory')).toEqual([
      { kind: 'factory', label: 'A', version: 1, cwd: t.a },
    ])
    expect(t.read().filter((e) => e.kind === 'dispose')).toHaveLength(0)

    await t.runtime.sessions.delete('a1')
    expect(t.read().filter((e) => e.kind === 'dispose')).toEqual([
      { kind: 'dispose', label: 'A', version: 1 },
    ])
    await t.runtime.dispose()
    expect(t.read().filter((e) => e.kind === 'dispose')).toHaveLength(1)
  } finally {
    await t.runtime.dispose()
    t.dir.cleanup()
  }
})

test('edited project config gives a new session a new instance without mutating the old snapshot', async () => {
  const t = setup()
  try {
    await t.runtime.ready()
    t.model.push(fauxText('old'), fauxText('new'))
    await t.runtime.sessions.create({
      id: 'old',
      location: { environment: 'local', cwd: t.a },
    })
    await t.runTurn('old', 'hello')
    t.settings(t.a, 2)
    await t.runtime.sessions.create({
      id: 'fresh',
      location: { environment: 'local', cwd: t.a },
    })
    await t.runTurn('fresh', 'hello')
    expect(
      t
        .read()
        .filter((e) => e.kind === 'factory')
        .map((e) => e.version),
    ).toEqual([1, 2])
    await t.runtime.sessions.runCommand('old', '/where')
    await t.runtime.sessions.runCommand('fresh', '/where')
    expect(
      t
        .read()
        .filter((e) => e.kind === 'factory')
        .map((e) => e.version),
    ).toEqual([1, 2])
    expect(
      t
        .read()
        .filter((e) => e.kind === 'command')
        .map((e) => [e.session, e.version]),
    ).toEqual([
      ['old', 1],
      ['fresh', 2],
    ])
    await t.runtime.sessions.delete('old')
    await t.runtime.sessions.delete('fresh')
    await t.runtime.dispose()
    expect(
      t
        .read()
        .filter((e) => e.kind === 'dispose')
        .map((e) => e.version)
        .sort(),
    ).toEqual([1, 2])
  } finally {
    await t.runtime.dispose()
    t.dir.cleanup()
  }
})

test('a project provider registration is diagnosed rather than added to host identity', async () => {
  const t = setup()
  try {
    await t.runtime.ready()
    writeFileSync(
      join(t.a, '.vela/v1/projectProbe.ts'),
      `export default function projectProbe(api) { api.registerProvider('projectForbidden', { models: [{id:'test',contextWindow:32000}], createModel() { throw new Error('Project provider must not run') } }) }`,
    )
    t.model.push(fauxText('done'))
    await t.runtime.sessions.create({
      id: 'a',
      location: { environment: 'local', cwd: t.a },
    })
    await t.runTurn('a', 'hello')
    expect(t.reports.join('\n')).toMatch(/provider/i)
    expect(
      (await t.runtime.models({ all: true })).some(
        (model) => model.ref === 'projectForbidden/test',
      ),
    ).toBe(false)
    await expect(
      t.runtime.sessions.setModel('a', 'projectForbidden/test'),
    ).rejects.toThrow()
  } finally {
    await t.runtime.dispose()
    t.dir.cleanup()
  }
})

test('a failed async project factory reports extensionErrors, disposes once, and does not break B', async () => {
  const t = setup()
  const ledger = join(t.dir.path, 'ledger.jsonl')
  try {
    await t.runtime.ready()
    writeFileSync(
      join(t.a, '.vela/v1/projectProbe.ts'),
      `import {appendFileSync} from 'node:fs'; export default async function projectProbe(api) {
      api.onShutdown(() => appendFileSync(${JSON.stringify(ledger)}, JSON.stringify({kind:'dispose',label:'A'})+'\\n'))
      await new Promise(resolve=>setTimeout(resolve,10)); throw new Error('A initialization failed')
    }`,
    )
    await t.runtime.sessions.create({
      id: 'failed',
      location: { environment: 'local', cwd: t.a },
    })
    const snap = await t.runtime.sessions.inspect('failed')
    expect(snap.extensionErrors.join('\n')).toContain('A initialization failed')

    t.model.push(fauxText('B works'))
    await t.runtime.sessions.create({
      id: 'b',
      location: { environment: 'local', cwd: t.b },
    })
    await t.runTurn('b', 'hello')
    expect(t.model.calls).toHaveLength(1)
    expect(t.read().some((e) => e.kind === 'hook' && e.label === 'B')).toBe(
      true,
    )
    await t.runtime.sessions.delete('failed')
    expect(
      t.read().filter((e) => e.kind === 'dispose' && e.label === 'A'),
    ).toHaveLength(1)
    await t.runtime.dispose()
    expect(
      t.read().filter((e) => e.kind === 'dispose' && e.label === 'A'),
    ).toHaveLength(1)
  } finally {
    await t.runtime.dispose()
    t.dir.cleanup()
  }
})

test('concurrent session inspections serialize factory startup, and resetting retires the scope before a fresh command', async () => {
  const t = setup()
  const ledger = join(t.dir.path, 'ledger.jsonl')
  const gate = join(t.dir.path, 'factory-started')
  const release = join(t.dir.path, 'release-factory')
  try {
    await t.runtime.ready()
    writeFileSync(
      join(t.a, '.vela/v1/projectProbe.ts'),
      `import {appendFileSync,writeFileSync,existsSync} from 'node:fs';let instance=0;export default async function projectProbe(api){
      const version=++instance; const record=kind=>appendFileSync(${JSON.stringify(ledger)},JSON.stringify({kind,label:'A',version})+'\\n');record('factory');api.onShutdown(()=>record('dispose'));
      writeFileSync(${JSON.stringify(gate)},'started');while(!existsSync(${JSON.stringify(release)})) await new Promise(resolve=>setTimeout(resolve,5));
      api.registerCommand('where',{handler:()=>record('command')})
    }`,
    )
    await t.runtime.sessions.create({
      id: 'overlap',
      location: { environment: 'local', cwd: t.a },
    })
    const firstInspect = t.runtime.sessions.inspect('overlap')
    const secondInspect = t.runtime.sessions.inspect('overlap')
    const deadline = Date.now() + 5000
    while (!existsSync(gate)) {
      if (Date.now() > deadline) throw new Error('Factory did not start')
      await Bun.sleep(5)
    }
    writeFileSync(release, 'continue')
    await Promise.all([firstInspect, secondInspect])
    expect(
      t
        .read()
        .filter((e) => e.kind === 'factory')
        .map((e) => e.version),
    ).toEqual([1])

    await t.runtime.sessions.reset('overlap')
    expect(
      t
        .read()
        .filter((e) => e.kind === 'dispose')
        .map((e) => e.version),
    ).toEqual([1])

    await t.runtime.sessions.runCommand('overlap', '/where')
    expect(
      t
        .read()
        .filter((e) => e.kind === 'command')
        .map((e) => e.version),
    ).toEqual([2])
    await t.runtime.sessions.delete('overlap')
    await t.runtime.dispose()
    expect(
      t
        .read()
        .filter((e) => e.kind === 'dispose')
        .map((e) => e.version),
    ).toEqual([1, 2])
  } finally {
    writeFileSync(release, 'continue')
    await t.runtime.dispose()
    t.dir.cleanup()
  }
})

test('a started hub session reconciled from project A to project B shuts down A and starts B exactly once', async () => {
  const t = setup()
  try {
    await t.runtime.ready()
    const proj = await t.runtime.projects.create({
      name: 'movable',
      cwd: t.a,
    })
    await t.runtime.sessions.create({
      id: 'restore',
      projectId: proj.id,
      kind: 'hub',
    })
    const offset = t.read().length
    await t.runtime.sessions.runCommand('restore', '/where')

    await t.runtime.projects.update(proj.id, {
      cwd: t.b,
      defaultLocation: { environment: 'local', cwd: t.b },
    })
    await t.runtime.reconcileProjectSessions?.(proj.id, { location: true })

    await t.runtime.sessions.runCommand('restore', '/where')
    await t.runtime.sessions.delete('restore')
    expect(
      t
        .read()
        .slice(offset)
        .filter(
          (e) => e.kind === 'session_start' || e.kind === 'session_shutdown',
        )
        .map((e) => [e.kind, e.label, e.session]),
    ).toEqual([
      ['session_start', 'A', 'restore'],
      ['session_shutdown', 'A', 'restore'],
      ['session_start', 'B', 'restore'],
      ['session_shutdown', 'B', 'restore'],
    ])
    expect(
      t
        .read()
        .slice(offset)
        .filter((e) => e.kind === 'command')
        .map((e) => [e.label, e.cwd]),
    ).toEqual([
      ['A', t.a],
      ['B', t.b],
    ])
  } finally {
    await t.runtime.dispose()
    t.dir.cleanup()
  }
})

test('the first plain input loads its project input handler before contacting the model', async () => {
  const t = setup()
  try {
    await t.runtime.ready()
    for (const [cwd, label] of [
      [t.a, 'A'],
      [t.b, 'B'],
    ] as const) {
      writeFileSync(
        join(cwd, '.vela/v1/projectProbe.ts'),
        `export default function projectProbe(api) { api.on('input', event => ({action:'transform',text:${JSON.stringify(label)} + ':' + event.text})) }`,
      )
    }
    t.model.push(fauxText('A'), fauxText('B'), fauxText('A again'))
    await t.runtime.sessions.create({
      id: 'a',
      location: { environment: 'local', cwd: t.a },
    })
    await t.runtime.sessions.create({
      id: 'b',
      location: { environment: 'local', cwd: t.b },
    })
    await t.runTurn('a', 'first')
    await t.runTurn('b', 'first')
    await t.runTurn('a', 'second')
    expect(t.model.calls.map((call) => call.lastUserText)).toEqual([
      'A:first',
      'B:first',
      'A:second',
    ])
  } finally {
    await t.runtime.dispose()
    t.dir.cleanup()
  }
})

test('Runtime memory stays host-owned across two projects without loading project memory config', async () => {
  const dir = tempDir()
  const aDir = join(dir.path, 'A')
  const bDir = join(dir.path, 'B')
  const agentDir = join(dir.path, 'user')
  mkdirSync(agentDir)
  const ownerConfigPath = join(agentDir, 'config.json')
  writeFileSync(
    ownerConfigPath,
    JSON.stringify({
      extensions: ['builtin:memory'],
      memory: { dream: false },
    }),
  )
  for (const cwd of [aDir, bDir]) {
    mkdirSync(join(cwd, '.vela'), { recursive: true })
    writeFileSync(
      join(cwd, '.vela/config.json'),
      JSON.stringify({
        memory: { dream: true },
      }),
    )
  }
  const backdateDreamTurns = () => {
    const db = openDatabase({ path: join(agentDir, 'vela.db') })
    try {
      const staleTime = Date.now() - 3 * 24 * 3600_000
      const rows = db.all<{ key: string; value_json: string }>(
        "SELECT key, value_json FROM kv_meta WHERE key LIKE 'memory_dream:%'",
      )
      for (const row of rows) {
        const parsed = JSON.parse(row.value_json) as {
          pendingRefs?: Array<{ time?: number }>
        }
        if (Array.isArray(parsed.pendingRefs)) {
          for (const entry of parsed.pendingRefs) {
            entry.time = staleTime
          }
          db.run(
            'UPDATE kv_meta SET value_json = ? WHERE key = ?',
            JSON.stringify(parsed),
            row.key,
          )
        }
      }
    } finally {
      db.close()
    }
  }
  const countDreamRuns = (): number => {
    const db = openDatabase({ path: join(agentDir, 'vela.db') })
    try {
      const rows = db.all<{ value_json: string }>(
        "SELECT value_json FROM kv_meta WHERE key LIKE 'memory_dream:%'",
      )
      let runs = 0
      for (const row of rows) {
        const parsed = JSON.parse(row.value_json) as { lastRun?: unknown }
        if (parsed.lastRun) runs += 1
      }
      return runs
    } finally {
      db.close()
    }
  }

  const offModel = createFauxModel({
    responses: [fauxText('A'), fauxText('B'), fauxText('B again')],
  })
  const offRuntime = createRuntime({
    agentDir,
    defaultModel: offModel,
    hostEnv: {},
    mcp: false,
  })
  try {
    await offRuntime.ready()
    await offRuntime.trust.approve(aDir, true)
    await offRuntime.trust.approve(bDir, true)
    const a = await offRuntime.sessions.create({
      location: { environment: 'local', cwd: aDir },
    })
    const b = await offRuntime.sessions.create({
      location: { environment: 'local', cwd: bDir },
    })
    await offRuntime.prompt(a.id, { text: 'A' })
    await offRuntime.waitForIdle(a.id)
    await offRuntime.prompt(b.id, { text: 'B' })
    await offRuntime.waitForIdle(b.id)
    backdateDreamTurns()
    await offRuntime.prompt(b.id, { text: 'B remains active' })
    await offRuntime.waitForIdle(b.id)
    const inspectedB = await offRuntime.sessions.inspect(b.id)
    expect(inspectedB.activeTools).toContain('memory')
    expect(inspectedB.extensionErrors).toEqual([])
  } finally {
    await offRuntime.dispose()
  }
  expect(offModel.calls).toHaveLength(3)
  expect(countDreamRuns()).toBe(0)

  // Control: enabling memory.dream in the owner config causes the backdated turn to dream.
  writeFileSync(
    ownerConfigPath,
    JSON.stringify({
      extensions: ['builtin:memory'],
      memory: { dream: true },
    }),
  )
  const onModel = createFauxModel({
    responses: [
      fauxText('A enabled'),
      fauxText(JSON.stringify({ summary: 'Consolidated', actions: [] })),
    ],
  })
  const onRuntime = createRuntime({
    agentDir,
    defaultModel: onModel,
    hostEnv: {},
    mcp: false,
  })
  try {
    await onRuntime.ready()
    const a2 = await onRuntime.sessions.create({
      location: { environment: 'local', cwd: aDir },
    })
    await onRuntime.prompt(a2.id, { text: 'trigger dream check' })
    await onRuntime.waitForIdle(a2.id)
    for (let i = 0; i < 50 && onModel.calls.length < 2; i++) {
      await new Promise((r) => setTimeout(r, 10))
    }
  } finally {
    await onRuntime.dispose()
    dir.cleanup()
  }
  expect(onModel.calls.length).toBeGreaterThanOrEqual(2)
})

test('preparing a same-cwd nonlocal target cannot inherit local project authority or prematurely replace its tools', async () => {
  const db = openDatabase({ path: ':memory:' })
  const envDir = tempDir('vela-guest-reg-')
  let targetCwd = ''
  const environments = createEnvironmentRegistryForTest({
    dataDir: envDir.path,
    environments: { guest: { image: 'alpine:3', network: 'off' } },
    openDocker: async () => {
      const env: ExecutionEnv = Object.assign(
        createLocalExecutionEnv({ cwd: targetCwd }),
        {
          id: 'fixture:guest',
          cleanup: async () => {},
        },
      )
      return env
    },
    probeAlive: async () => true,
  })
  const t = setup(false, { db, environments })
  targetCwd = t.a
  try {
    await t.runtime.ready()
    const proj = await t.runtime.projects.create({
      name: 'scoped-proj',
      cwd: t.a,
    })
    await t.runtime.sessions.create({
      id: 'scoped-move',
      projectId: proj.id,
      kind: 'hub',
    })
    const target = { environment: 'guest', cwd: t.a }
    t.model.push(
      fauxText('start'),
      fauxToolCall('projectProbe_who', {}),
      fauxText('old tool'),
      fauxText('moved'),
    )
    await t.runTurn('scoped-move', 'source')
    db.exec(`
      CREATE TRIGGER refuse_location_update BEFORE UPDATE OF location_json ON sessions
      BEGIN
        SELECT RAISE(ABORT, 'write refused');
      END;
    `)
    await t.runtime.projects.update(proj.id, { defaultLocation: target })
    await expect(
      t.runtime.reconcileProjectSessions!(proj.id, { location: true }),
    ).rejects.toThrow('write refused')
    db.exec('DROP TRIGGER refuse_location_update;')

    await t.runTurn('scoped-move', 'which project')
    expect(t.model.calls[2]!.toolResults[0]!.output).toContain('A_TOOL_1')
    expect(t.model.calls[2]!.system).toBe(t.model.calls[0]!.system)
    expect(t.read().filter((e) => e.kind === 'session_shutdown')).toHaveLength(
      0,
    )

    await t.runtime.reconcileProjectSessions!(proj.id, { location: true })
    const movedSnap = await t.runtime.sessions.inspect('scoped-move')
    expect(movedSnap.activeTools).not.toContain('projectProbe_who')
    expect(movedSnap.commands.some((c) => c.name === 'where')).toBe(false)

    await t.runTurn('scoped-move', 'inspect guest')
    expect(t.model.calls[3]!.system).not.toContain('A_VERSION_1')
    expect(t.read().filter((e) => e.kind === 'factory')).toHaveLength(1)
    expect(t.read().filter((e) => e.kind === 'session_shutdown')).toHaveLength(
      1,
    )
  } finally {
    await t.runtime.dispose()
    db.close()
    envDir.cleanup()
    t.dir.cleanup()
  }
})
