import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRuntime } from '@glows777/vela'
import { createFauxModel, fauxText } from '@glows777/vela/testing'
import { applySessionEngine } from '../src/main/engine-selection.ts'
import { handleDesktopOwnerRequest } from '../src/main/runtime-owner.ts'

test('a cross-engine handoff carries recent transcript text into a new thread without another source turn', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'vela-desktop-handoff-'))
  const model = createFauxModel({
    responses: [fauxText('Summary input from the assistant.')],
  })
  const rt = createRuntime({ agentDir: dir, mcp: false, defaultModel: model })
  const inputs: string[] = []
  rt.registerDriver({
    name: 'codex',
    capabilities: {
      steer: false,
      approval: false,
      recovery: 'turn',
      executionEnv: 'self',
    },
    async runTurn(run) {
      inputs.push(String(run.inputs[0]?.payload.text))
      return { status: 'completed', replyText: 'ok' }
    },
  })
  try {
    const project = await rt.projects.create({ name: 'Handoff', cwd: dir })
    const id = project.hubSessionId!
    await rt.prompt(id, {
      text: `First turn.${'x'.repeat(8000)} Final detail.`,
    })
    await rt.waitForIdle(id)
    const initial = await rt.sessions.get(id)
    await expect(
      applySessionEngine(rt, id, { driver: 'codex' }, false),
    ).rejects.toThrow('blank')
    const target = await applySessionEngine(
      rt,
      id,
      { driver: 'codex', model: 'test-model' },
      true,
    )
    await rt.waitForIdle(target.record.id)
    expect(target.record).toMatchObject({
      kind: 'work',
      projectId: project.id,
      parentSessionId: id,
      driver: 'codex',
      model: 'test-model',
    })
    const used = await rt.sessions.create({
      projectId: project.id,
      kind: 'work',
      driver: 'codex',
      model: 'test-model',
      externalSessionId: 'native-used',
    })
    await expect(
      applySessionEngine(rt, used.id, { driver: 'codex' }, false),
    ).rejects.toThrow('specific model')
    expect((await rt.sessions.get(used.id))?.model).toBe('test-model')
    expect(inputs).toHaveLength(1)
    expect(inputs[0]).toContain(id)
    expect(inputs[0]).toContain('Final detail.')
    expect(inputs[0]).toContain('Summary input from the assistant.')
    expect(inputs[0]!.length).toBeLessThanOrEqual(6000)
    expect(model.calls).toHaveLength(1)
    expect(await rt.sessions.get(id)).toEqual(initial)
  } finally {
    await rt.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('General writes both slots, keeps unrelated project config, and applies Main to its blank hub', async () => {
  const rt = createRuntime({ ephemeral: true, mcp: false })
  try {
    const project = await rt.projects.create({
      name: 'Selection',
      config: { timezone: 'UTC' },
    })
    const update = (
      patch: import('../src/shared/bridge.ts').ProjectUpdatePatch,
    ) =>
      handleDesktopOwnerRequest(
        rt,
        '',
        { method: 'updateProject', projectId: project.id, patch },
        () => {},
      )
    await update({ defaultDriver: 'codex', defaultModel: 'codex-native' })
    await update({
      workerEngine: { driver: 'pi', model: 'pi-native', thinkingLevel: 'high' },
    })
    expect(await rt.sessions.get(project.hubSessionId!)).toMatchObject({
      driver: 'codex',
      model: 'codex-native',
    })
    expect(
      await rt.sessions.create({ projectId: project.id, kind: 'work' }),
    ).toMatchObject({ driver: 'pi', model: 'pi-native', thinkingLevel: 'high' })
    await update({
      defaultDriver: 'codex',
      defaultModel: null,
      defaultThinkingLevel: null,
    })
    expect(await rt.sessions.get(project.hubSessionId!)).toMatchObject({
      driver: 'codex',
      model: null,
      thinkingLevel: null,
    })
    await update({ workerEngine: {} })
    expect((await rt.projects.get(project.id))?.config).toEqual({
      timezone: 'UTC',
    })
    expect(
      await rt.sessions.create({ projectId: project.id, kind: 'work' }),
    ).toMatchObject({ driver: 'codex', model: null })
  } finally {
    await rt.dispose()
  }
})

test.each(['warm', 'cold'] as const)(
  'Codex model switch persists a compatible effort on a %s session (#936)',
  async (temperature) => {
    const dir = mkdtempSync(join(tmpdir(), 'vela-desktop-codex-effort-'))
    const log = join(dir, 'requests.jsonl')
    const fixture = join(
      import.meta.dir,
      '../../../test/fixtures/driver-turns.mjs',
    )
    writeFileSync(
      join(dir, 'config.json'),
      JSON.stringify({
        drivers: {
          codex: { command: process.execPath, args: [fixture, 'codex', log] },
        },
      }),
    )
    const open = () =>
      createRuntime({
        agentDir: dir,
        hostEnv: { HOME: dir, TEST_CODEX_MODEL_MATRIX: 'disjoint' },
      })
    let rt = open()
    const updates = () =>
      readFileSync(log, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
        .filter((row) => row.req?.method === 'thread/settings/update')
        .map((row) => row.req.params)
    try {
      const project = await rt.projects.create({
        name: 'Codex effort',
        cwd: dir,
        defaultDriver: 'codex',
      })
      const id = project.hubSessionId!
      await rt.sessions.setModel(id, 'a')
      await rt.sessions.setThinkingLevel(id, 'xhigh')
      await rt.prompt(id, { text: 'Start with the saved XHigh effort' })
      await rt.waitForIdle(id)
      const original = (await rt.sessions.get(id))!
      expect(original).toMatchObject({ model: 'a', thinkingLevel: 'xhigh' })
      expect(original.externalSessionId).toBeTruthy()
      if (temperature === 'cold') {
        await rt.dispose()
        rt = open()
      }

      const selected = await applySessionEngine(
        rt,
        id,
        { driver: 'codex', model: 'b' },
        false,
      )
      expect(selected.record).toMatchObject({
        model: 'b',
        thinkingLevel: 'high',
      })
      expect(await rt.sessions.get(id)).toMatchObject({
        model: 'b',
        thinkingLevel: 'high',
        externalSessionId: original.externalSessionId,
      })
      expect(updates().filter((params) => params.model === 'b')).toEqual([
        { threadId: original.externalSessionId, model: 'b', effort: 'high' },
      ])

      // A different supported level chosen in the picker must also reach the session.
      await rt.sessions.setModel(id, 'a')
      expect((await rt.sessions.get(id))?.thinkingLevel).toBe('xhigh')
      const applied = await applySessionEngine(
        rt,
        id,
        { driver: 'codex', model: 'b', thinkingLevel: 'medium' },
        false,
      )
      expect(applied.record).toMatchObject({
        model: 'b',
        thinkingLevel: 'medium',
      })
      expect(await rt.sessions.get(id)).toMatchObject({
        model: 'b',
        thinkingLevel: 'medium',
        externalSessionId: original.externalSessionId,
      })
    } finally {
      await rt.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  },
  15_000,
)
