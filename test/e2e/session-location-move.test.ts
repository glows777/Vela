import { expect, test } from 'bun:test'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  createLocalExecutionEnv,
  createRuntime,
  type ExecutionEnv,
  type ExecutionLocation,
  type LocalVelaRuntime,
} from '@glows777/vela'
import {
  createFauxModel,
  fauxHang,
  fauxText,
  fauxToolCall,
  tempDir,
} from '@glows777/vela/testing'
import { openDatabase } from '../../packages/vela/src/db/sqlite.ts'
import { buildSessionPath } from '../../packages/vela/src/driver/diagnostics.ts'
import { SessionStore } from '../../packages/vela/src/driver/session/index.ts'
import { createEnvironmentRegistryForTest } from '../../packages/vela/src/runtime/environments.ts'

function fixture(
  responses = [
    fauxText('first'),
    fauxToolCall('read', { path: 'marker' }),
    fauxText('done'),
    fauxText('again'),
  ],
) {
  const dir = tempDir('vela-move-')
  const agentDir = join(dir.path, 'data')
  mkdirSync(agentDir, { recursive: true })
  const local: ExecutionLocation = {
    environment: 'local',
    cwd: join(dir.path, 'local'),
  }
  const remote: ExecutionLocation = {
    environment: 'sandbox',
    cwd: join(dir.path, 'remote'),
  }
  for (const target of [local, remote]) {
    mkdirSync(target.cwd)
    writeFileSync(
      join(target.cwd, 'AGENTS.md'),
      `${target.environment} instructions`,
    )
    writeFileSync(join(target.cwd, 'marker'), `${target.environment} file`)
  }
  const disk = createLocalExecutionEnv({ cwd: remote.cwd })
  Object.defineProperty(disk, 'id', { value: 'fixture:isolated' })
  const db = openDatabase({ path: join(agentDir, 'vela.db') })
  const state = {
    operations: 0,
    down: false,
    refuseSave: false,
    failDiscovery: false,
  }
  // Count every environment operation on the sandbox adapter.
  const backend = new Proxy(disk, {
    get(target, key) {
      if (key === 'cwd') return remote.cwd
      if (key === 'cleanup') return async () => {}
      const method = Reflect.get(target, key)
      if (typeof method !== 'function') return method
      return (...args: unknown[]) => {
        state.operations++
        if (key === 'readTextFile' && state.failDiscovery) {
          return Promise.resolve({
            ok: false,
            error: Object.assign(new Error('resource read unavailable'), {
              code: 'unavailable',
            }),
          })
        }
        return Reflect.apply(method, target, args)
      }
    },
  }) as ExecutionEnv

  const setRefuseSave = (refuse: boolean) => {
    state.refuseSave = refuse
    db.exec('DROP TRIGGER IF EXISTS refuse_location_update;')
    if (refuse) {
      db.exec(`
        CREATE TRIGGER refuse_location_update
        BEFORE UPDATE OF location_json ON sessions
        BEGIN
          SELECT RAISE(ABORT, 'storage unavailable');
        END;
      `)
    }
  }

  const model = createFauxModel({
    cache: true,
    responses,
  })

  const runtimes: LocalVelaRuntime[] = []
  const openRuntime = () => {
    const environments = createEnvironmentRegistryForTest({
      dataDir: agentDir,
      environments: { sandbox: { image: 'alpine:3', network: 'off' } },
      openDocker: async () => {
        if (state.down) throw new Error('sandbox unavailable')
        return backend
      },
      probeAlive: async () => !state.down,
    })
    const runtime = createRuntime({
      agentDir,
      db,
      hostEnv: {},
      mcp: false,
      defaultModel: model,
      environments,
      trustOverride: () => true,
    })
    runtimes.push(runtime)
    return runtime
  }

  const runtime = openRuntime()

  const initSession = async () => {
    await runtime.ready()
    const proj = await runtime.projects.create({
      name: 'move-proj',
      cwd: local.cwd,
    })
    await runtime.sessions.create({
      id: 'move',
      projectId: proj.id,
      kind: 'hub',
    })
    return proj
  }

  const moveSession = async (
    rt: LocalVelaRuntime,
    projectId: string,
    target: ExecutionLocation,
  ) => {
    const prev = (await rt.projects.get(projectId))!
    await rt.projects.update(projectId, {
      defaultLocation: target,
      ...(target.environment === 'local' ? { cwd: target.cwd } : {}),
    })
    try {
      await rt.reconcileProjectSessions!(projectId, { location: true })
      await rt.sessions.inspect('move')
    } catch (error) {
      // Restore previous project/session location if target validation or DB update failed
      await rt.projects.update(projectId, {
        cwd: prev.cwd,
        defaultLocation: prev.defaultLocation,
      })
      if (!state.refuseSave) {
        await rt.reconcileProjectSessions!(projectId, { location: true })
      }
      throw error
    }
  }

  const runTurn = async (
    rt: LocalVelaRuntime,
    sessionId: string,
    text: string,
  ) => {
    const events: Array<{ status?: string; error?: string }> = []
    const unsub = rt.events.subscribe((ev) => {
      if (ev.sessionId === sessionId && ev.type === 'run_finished') {
        events.push({ status: ev.status, error: ev.error })
      }
    })
    try {
      await rt.prompt(sessionId, { text })
      await rt.waitForIdle(sessionId)
      const last = events.at(-1)
      if (last?.status === 'failed') {
        throw new Error(last.error ?? 'Run failed')
      }
    } finally {
      unsub()
    }
  }

  return {
    dir,
    agentDir,
    local,
    remote,
    model,
    runtime,
    openRuntime,
    initSession,
    moveSession,
    runTurn,
    state,
    db,
    setRefuseSave,
    cleanup: async () => {
      setRefuseSave(false)
      for (const rt of runtimes) await rt.dispose()
      if (db.open) db.close()
      dir.cleanup()
    },
  }
}

test('a trusted move changes the tool and prompt together, pins resources and survives reopen', async () => {
  const t = fixture()
  try {
    const proj = await t.initSession()
    await t.runTurn(t.runtime, 'move', 'first')
    expect((await t.runtime.sessions.get('move'))?.location).toEqual(t.local)

    await t.moveSession(t.runtime, proj.id, t.remote)
    expect((await t.runtime.sessions.get('move'))?.location).toEqual(t.remote)
    const prepared = await t.runtime.sessions.inspect('move')
    expect(prepared.resources.contextFiles.map((f) => f.content)).toContain(
      'sandbox instructions',
    )

    const coldOperations = t.state.operations
    await t.runtime.sessions.inspect('move')
    expect(t.state.operations).toBe(coldOperations)

    await t.runTurn(t.runtime, 'move', 'read marker')
    expect(t.model.calls[2]!.toolResults[0]!.output).toContain('sandbox file')
    const afterTool = t.state.operations
    expect(afterTool).toBeGreaterThan(coldOperations)

    await t.runTurn(t.runtime, 'move', 'ordinary wake')
    expect(t.state.operations).toBe(afterTool)
    expect(t.model.calls[3]!.system).toBe(t.model.calls[2]!.system)
    expect(t.model.calls[3]!.tools).toEqual(t.model.calls[2]!.tools)
    const systemAfterMove = (
      await t.runtime.sessions.inspect('move', { previewPrompt: true })
    ).promptSnapshot!.systemPrompt
    expect(systemAfterMove).not.toContain('local instructions')

    await t.runtime.dispose()
    const reopened = t.openRuntime()
    await reopened.ready()
    expect((await reopened.sessions.get('move'))?.location).toEqual(t.remote)
    expect(
      (await reopened.sessions.execBash('move', 'cat marker')).output,
    ).toBe('sandbox file')
    await t.moveSession(reopened, proj.id, t.local)
    expect(
      (await reopened.sessions.execBash('move', 'cat marker')).output,
    ).toBe('local file')
  } finally {
    await t.cleanup()
  }
})

test.each(['resolver', 'discovery', 'persistence'] as const)(
  'a failed %s does not switch live or durable location, context or tools',
  async (failure) => {
    const t = fixture()
    try {
      const proj = await t.initSession()
      await t.runTurn(t.runtime, 'move', 'first')
      const before = await t.runtime.sessions.inspect('move', {
        previewPrompt: true,
      })
      const prefix = before.promptSnapshot!.systemPrompt
      const tools = before.activeTools

      t.state.down = failure === 'resolver'
      t.state.failDiscovery = failure === 'discovery'
      t.setRefuseSave(failure === 'persistence')

      await expect(t.moveSession(t.runtime, proj.id, t.remote)).rejects.toThrow(
        failure === 'persistence' ? 'storage unavailable' : 'unavailable',
      )
      t.setRefuseSave(false)

      expect((await t.runtime.sessions.get('move'))?.location).toEqual(t.local)
      const after = await t.runtime.sessions.inspect('move', {
        previewPrompt: true,
      })
      expect(after.promptSnapshot!.systemPrompt).toBe(prefix)
      expect(after.activeTools).toEqual(tools)
      expect(
        (await t.runtime.sessions.execBash('move', 'cat marker')).output,
      ).toBe('local file')

      await t.runtime.dispose()
      const reopened = t.openRuntime()
      await reopened.ready()
      expect((await reopened.sessions.get('move'))?.location).toEqual(t.local)
    } finally {
      await t.cleanup()
    }
  },
)

test('active turn refuses session deletion and compaction while preserving location', async () => {
  const t = fixture([fauxHang('working')])
  try {
    await t.initSession()
    await t.runtime.prompt('move', { text: 'busy turn' })
    const deadline = Date.now() + 3000
    while (
      !(await t.runtime.sessions.inspect('move')).isRunning &&
      Date.now() < deadline
    ) {
      await Bun.sleep(5)
    }
    await expect(t.runtime.sessions.delete('move')).rejects.toThrow(
      /actively executing/i,
    )
    await expect(t.runtime.sessions.compact('move')).rejects.toThrow(/running/i)
    await t.runtime.stop('move')
    await t.runtime.waitForIdle('move')
    expect((await t.runtime.sessions.get('move'))?.location).toEqual(t.local)
  } finally {
    await t.cleanup()
  }
})

test('a saved remote target that is offline on reopen cannot run a local tool', async () => {
  const t = fixture()
  try {
    const proj = await t.initSession()
    await t.moveSession(t.runtime, proj.id, t.remote)
    await t.runtime.dispose()

    t.state.down = true
    const reopened = t.openRuntime()
    await reopened.ready()
    expect((await reopened.sessions.get('move'))?.location).toEqual(t.remote)
    await expect(reopened.sessions.inspect('move')).rejects.toThrow(
      'unavailable',
    )
    await expect(
      t.runTurn(reopened, 'move', 'try to read marker'),
    ).rejects.toThrow('unavailable')
    expect(t.model.calls).toHaveLength(0)

    t.state.down = false
    expect(
      (await reopened.sessions.execBash('move', 'cat marker')).output,
    ).toBe('sandbox file')
  } finally {
    await t.cleanup()
  }
})

test('concurrent rename and location reconciliation preserve both name and moved location', async () => {
  const t = fixture()
  try {
    const proj = await t.initSession()
    await t.runTurn(t.runtime, 'move', 'first')
    await Promise.all([
      t.runtime.sessions.rename('move', 'retained'),
      t.moveSession(t.runtime, proj.id, t.remote),
    ])
    await t.runtime.dispose()

    const reopened = t.openRuntime()
    await reopened.ready()
    const record = await reopened.sessions.get('move')
    expect(record?.name).toBe('retained')
    expect(record?.location).toEqual(t.remote)
  } finally {
    await t.cleanup()
  }
})

test('legacy history without saved location honors an explicit local configure cwd and never inherits a remote default', async () => {
  const t = fixture()
  try {
    await t.initSession()
    await t.runTurn(t.runtime, 'move', 'first')
    t.db.run("UPDATE sessions SET location_json = NULL WHERE id = 'move'")
    const localOverride = { environment: 'local', cwd: t.remote.cwd }
    await t.runtime.sessions.configure('move', { cwd: t.remote.cwd })
    expect((await t.runtime.sessions.get('move'))?.location).toEqual(
      localOverride,
    )
  } finally {
    await t.cleanup()
  }
})

test('a remote clone reopens on its own saved location and ordinary custom history cannot reroute it', async () => {
  const t = fixture()
  try {
    const proj = await t.initSession()
    await t.moveSession(t.runtime, proj.id, t.remote)
    await t.runTurn(t.runtime, 'move', 'first')
    const fork = await t.runtime.sessions.clone('move', { sessionId: 'copy' })
    expect(fork.sessionId).toBe('copy')
    expect((await t.runtime.sessions.get('copy'))?.location).toEqual(t.remote)

    const store = new SessionStore('copy', t.db)
    await store.loadSaved()
    store.appendCustom('vela.session.location', t.local)
    await store.flush()
    await t.runtime.dispose()

    const reopened = t.openRuntime()
    await reopened.ready()
    expect((await reopened.sessions.get('copy'))?.location).toEqual(t.remote)
    expect(
      (await reopened.sessions.execBash('copy', 'cat marker')).output,
    ).toBe('sandbox file')
    await t.moveSession(reopened, proj.id, t.local)
    expect((await reopened.sessions.get('copy'))?.location).toEqual(t.remote)
  } finally {
    await t.cleanup()
  }
})

test('an offline export and archiving a session preserve the conversation after a move', async () => {
  const t = fixture()
  try {
    const proj = await t.initSession()
    await t.runTurn(t.runtime, 'move', 'history to retain')
    const beforeMove = await t.runtime.sessions.tree('move')
    const messageCount = buildSessionPath(
      beforeMove.entries,
      beforeMove.leafId,
    ).filter((e) => e.type === 'message').length

    await t.moveSession(t.runtime, proj.id, t.remote)
    t.state.down = true
    const exportPath = join(t.dir.path, 'offline-export.jsonl')
    await t.runtime.sessions.export('move', 'jsonl', exportPath, t.dir.path)
    expect(readFileSync(exportPath, 'utf8')).toContain('history to retain')

    t.db.run("UPDATE sessions SET archived = 1 WHERE id = 'move'")
    await t.runtime.dispose()

    t.state.down = false
    const reopened = t.openRuntime()
    await reopened.ready()
    const afterTree = await reopened.sessions.tree('move')
    expect(
      buildSessionPath(afterTree.entries, afterTree.leafId).filter(
        (e) => e.type === 'message',
      ),
    ).toHaveLength(messageCount)
    expect((await reopened.sessions.get('move'))?.location).toEqual(t.remote)
  } finally {
    await t.cleanup()
  }
})
