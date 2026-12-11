import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRuntime } from '@glows777/vela'
import { createFauxModel, fauxText, fauxToolCall } from '@glows777/vela/testing'
import { applySessionEngine } from '../src/main/engine-selection.ts'
import { handleDesktopOwnerRequest } from '../src/main/runtime-owner.ts'

test('a cross-engine handoff carries the transcript into a new thread and the hub can silence its status', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'vela-desktop-handoff-'))
  const model = createFauxModel({
    responses: [
      fauxText('Summary input from the assistant.'),
      fauxToolCall('skip_reply', {}),
      fauxText(''),
    ],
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
    await rt.waitForIdle()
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
    expect(model.calls).toHaveLength(3)
    expect(model.calls[1]?.lastUserText).toContain(target.record.id)
    expect(model.calls[1]?.lastUserText).toContain('completed')
    const hubEvents = await rt.events.list({ sessionId: id })
    expect(hubEvents.filter((e) => e.type === 'run_started')).toEqual([
      expect.objectContaining({ trigger: 'user' }),
      expect.objectContaining({ trigger: 'handoff' }),
    ])
    expect(
      hubEvents.filter((e) => e.type === 'run_finished').at(-1),
    ).toMatchObject({ status: 'completed', silent: true })
    expect(await rt.sessions.get(id)).toMatchObject({
      id,
      driver: initial?.driver,
      model: initial?.model,
      thinkingLevel: initial?.thinkingLevel,
      location: initial?.location,
    })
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
