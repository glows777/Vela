import { afterEach, expect, spyOn, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { openDatabase } from '../../packages/vela/src/db/sqlite.ts'
import { MemoryDream } from '../../packages/vela/src/driver/memory/dream.ts'
import {
  MemoryStore,
  resolveMemoryDirs,
} from '../../packages/vela/src/runtime/memory/index.ts'
import {
  fauxText,
  fauxToolCall,
} from '../../packages/vela/src/testing/core/index.ts'
import {
  cleanupTestVelas,
  createTestVela,
  type TestVela,
} from '../support/vela.ts'

afterEach(cleanupTestVelas)

const source = {
  name: 'deploy-source',
  description: 'Unique deployment reminder',
  type: 'project' as const,
  content: 'Release manager approval is required before every deployment.',
}
const target = {
  name: 'deploy-target',
  description: 'Deployment schedule',
  type: 'project' as const,
  content: 'Deployments happen on Monday.',
}
const sourceFile = 'project_deploy-source.md'
const targetFile = 'project_deploy-target.md'
const liveDescription = 'Deployment schedule verified by the release manager'
const result = (ops: unknown[] = []) =>
  fauxText(JSON.stringify({ ops, report: 'Merged deployment reminders' }))
const removeSource = {
  action: 'delete',
  filename: 'project_deploy-source.md',
  reason: 'The target now preserves the unique release approval reminder',
  source: 'default',
}
const mergeTarget = {
  action: 'update',
  filename: 'project_deploy-target.md',
  ...target,
  content: `${target.content}\n${source.content}`,
  reason: 'Keep both deployment facts in one note',
  source: 'default',
}
const notices = (t: TestVela) =>
  t
    .eventsOf('notify')
    .map((event) => event.message)
    .join('\n')

async function projectMemory(t: TestVela) {
  await t.ready()
  const project = (await t.runtime.projects.getByCwd(t.cwd))!
  const memoryDir = resolveMemoryDirs(t.agentDir, project.id).localDir
  return { projectId: project.id, memoryDir }
}

async function readNote(t: TestVela, filename: string) {
  const { memoryDir } = await projectMemory(t)
  return readFileSync(join(memoryDir, filename), 'utf8')
}

async function noteExists(t: TestVela, filename: string) {
  const { memoryDir } = await projectMemory(t)
  return existsSync(join(memoryDir, filename))
}

async function dreamAudit(t: TestVela) {
  const { projectId, memoryDir } = await projectMemory(t)
  const db = openDatabase({ path: join(t.dataDir, 'vela.db'), readonly: true })
  try {
    return new MemoryDream(new MemoryStore(memoryDir), db, {
      kind: 'project',
      projectId,
    }).auditState()
  } finally {
    db.close()
  }
}

async function runIn(t: TestVela, sid: string, input: string) {
  const { projectId } = await projectMemory(t)
  if (!(await t.runtime.sessions.get(sid))) {
    await t.runtime.sessions.create({
      id: sid,
      projectId,
      kind: 'work',
      location: { environment: 'local', cwd: t.cwd },
    })
  }
  if (input.trimStart().startsWith('/')) {
    const cmd = await t.runtime.sessions.runCommand(sid, input)
    if (cmd.handled) return
  }
  await t.runtime.prompt(sid, { text: input })
  await t.runtime.waitForIdle(sid)
}

function gateGeneration(t: TestVela) {
  const entered = Promise.withResolvers<void>()
  const released = Promise.withResolvers<void>()
  const generate = t.model.doGenerate.bind(t.model)
  const spy = spyOn(t.model, 'doGenerate').mockImplementation(async (opts) => {
    entered.resolve()
    await released.promise
    return generate(opts)
  })
  return {
    entered: entered.promise,
    release: () => released.resolve(),
    restore: () => spy.mockRestore(),
  }
}

for (const deletionOrder of ['before', 'after']) {
  test(`a stale merge target invalidates the whole batch with deletion ${deletionOrder} update, then retries from refreshed notes`, async () => {
    const ops =
      deletionOrder === 'before'
        ? [removeSource, mergeTarget]
        : [mergeTarget, removeSource]
    const t = createTestVela({
      responses: [
        [
          fauxToolCall('memory', { action: 'save', ...source }),
          fauxToolCall('memory', { action: 'save', ...target }),
        ],
        fauxText('Both notes saved'),
        fauxText('Merge requested'),
        fauxToolCall('memory', {
          action: 'save',
          ...target,
          description: liveDescription,
        }),
        fauxText('Updated only the target description'),
      ],
      generate: [result(ops)],
    })
    await t.run('Save both separate deployment notes')
    await t.run('Merge the source reminder into the target note')
    const sourceBefore = await readNote(t, sourceFile)
    const gate = gateGeneration(t)
    const dreaming = t.run('/dream')
    let liveTarget = ''
    let liveIndex = ''
    let queuedIds: string[] = []
    try {
      await gate.entered
      await runIn(
        t,
        'live',
        'Change only the description of the deployment target',
      )
      liveTarget = await readNote(t, targetFile)
      liveIndex = await readNote(t, 'MEMORY.md')
      queuedIds = (await dreamAudit(t)).pendingTurns.map((turn) => turn.id)
    } finally {
      gate.release()
      await dreaming
      gate.restore()
    }
    const audit = await dreamAudit(t)
    expect({
      sourceStillExists: await noteExists(t, sourceFile),
      target: await readNote(t, targetFile),
      index: await readNote(t, 'MEMORY.md'),
      pendingIds: audit.pendingTurns.map((turn) => turn.id),
      hasLegacyDreamDir: await noteExists(t, '.dream'),
    }).toEqual({
      sourceStillExists: true,
      target: liveTarget,
      index: liveIndex,
      pendingIds: queuedIds,
      hasLegacyDreamDir: false,
    })
    expect(await readNote(t, sourceFile)).toBe(sourceBefore)
    expect(notices(t)).toMatch(/skip|conflict/i)
    expect(audit.logs.at(-1)?.report).toMatch(/skip|conflict/i)
    expect(audit.lastRun?.changes).toBe(0)

    t.model.pushGenerate((request) => {
      const input = JSON.parse(request.lastUserText)
      expect(input.notes).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            filename: 'project_deploy-source.md',
            content: source.content,
          }),
          expect.objectContaining({
            filename: 'project_deploy-target.md',
            description: liveDescription,
            content: target.content,
          }),
        ]),
      )
      expect(input.inbox).toHaveLength(3)
      return result([
        { ...mergeTarget, description: liveDescription },
        removeSource,
      ])
    })
    t.model.push(fauxText('New conversation stays queued for the next dream'))
    const retryGate = gateGeneration(t)
    const retrying = t.run('/dream')
    let latestId = ''
    try {
      await retryGate.entered
      await runIn(t, 'latest', 'A new fact after the retry snapshot')
      latestId = (await dreamAudit(t)).pendingTurns.at(-1)!.id
    } finally {
      retryGate.release()
      await retrying
      retryGate.restore()
    }
    expect(await noteExists(t, sourceFile)).toBe(false)
    expect(await readNote(t, targetFile)).toContain(source.content)
    expect(await readNote(t, targetFile)).toContain(target.content)
    expect(await readNote(t, targetFile)).toContain(liveDescription)
    expect((await dreamAudit(t)).pendingTurns).toEqual([
      expect.objectContaining({
        id: latestId,
        sessionId: 'latest',
        user: 'A new fact after the retry snapshot',
      }),
    ])
    expect(
      t.model.calls.filter((call) => call.kind === 'generate'),
    ).toHaveLength(2)
  })
}

test('a concurrent create collision prevents an earlier source deletion and retains all inbox evidence', async () => {
  const t = createTestVela({
    responses: [
      fauxToolCall('memory', { action: 'save', ...source }),
      fauxText('Source note saved'),
      fauxToolCall('memory', { action: 'save', ...target }),
      fauxText('New target saved live'),
    ],
    generate: [result([removeSource, { ...mergeTarget, action: 'create' }])],
  })
  await t.run('Save the unique release approval reminder')
  const sourceBefore = await readNote(t, sourceFile)
  const gate = gateGeneration(t)
  const dreaming = t.run('/dream')
  let liveTarget = ''
  let queuedIds: string[] = []
  try {
    await gate.entered
    await runIn(t, 'live', 'Save the deployment target note now')
    liveTarget = await readNote(t, targetFile)
    queuedIds = (await dreamAudit(t)).pendingTurns.map((turn) => turn.id)
  } finally {
    gate.release()
    await dreaming
    gate.restore()
  }
  const audit = await dreamAudit(t)
  expect({
    sourceStillExists: await noteExists(t, sourceFile),
    target: await readNote(t, targetFile),
    pendingIds: audit.pendingTurns.map((turn) => turn.id),
    hasLegacyDreamDir: await noteExists(t, '.dream'),
  }).toEqual({
    sourceStillExists: true,
    target: liveTarget,
    pendingIds: queuedIds,
    hasLegacyDreamDir: false,
  })
  expect(await readNote(t, sourceFile)).toBe(sourceBefore)
  expect(notices(t)).toMatch(/skip|conflict/i)
  expect(audit.logs.at(-1)?.report).toMatch(/skip|conflict/i)
})

test('a changed read-only merge destination prevents duplicate deletion and retains the inbox', async () => {
  const duplicateContent = `${target.content}\n${source.content}`
  const t = createTestVela({
    responses: [
      [
        fauxToolCall('memory', { action: 'save', ...source }),
        fauxToolCall('memory', {
          action: 'save',
          ...target,
          content: duplicateContent,
        }),
      ],
      fauxText('Both notes contain the approval requirement'),
      fauxToolCall('memory', { action: 'save', ...target }),
      fauxText('The target now contains only the deployment schedule'),
    ],
    generate: [
      (request) => {
        const input = JSON.parse(request.lastUserText)
        expect(input.notes).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              filename: 'project_deploy-source.md',
              content: source.content,
            }),
            expect.objectContaining({
              filename: 'project_deploy-target.md',
              content: duplicateContent,
            }),
          ]),
        )
        return result([removeSource])
      },
    ],
  })
  await t.run('Save these overlapping deployment notes')
  const sourceBefore = await readNote(t, sourceFile)
  const gate = gateGeneration(t)
  const dreaming = t.run('/dream')
  let liveTarget = ''
  let liveIndex = ''
  let queuedIds: string[] = []
  try {
    await gate.entered
    await runIn(
      t,
      'live',
      'Keep only the deployment schedule in the target note',
    )
    liveTarget = await readNote(t, targetFile)
    liveIndex = await readNote(t, 'MEMORY.md')
    queuedIds = (await dreamAudit(t)).pendingTurns.map((turn) => turn.id)
  } finally {
    gate.release()
    await dreaming
    gate.restore()
  }
  const audit = await dreamAudit(t)
  expect(liveTarget).not.toContain(source.content)
  expect({
    sourceStillExists: await noteExists(t, sourceFile),
    target: await readNote(t, targetFile),
    index: await readNote(t, 'MEMORY.md'),
    pendingIds: audit.pendingTurns.map((turn) => turn.id),
    hasLegacyDreamDir: await noteExists(t, '.dream'),
  }).toEqual({
    sourceStillExists: true,
    target: liveTarget,
    index: liveIndex,
    pendingIds: queuedIds,
    hasLegacyDreamDir: false,
  })
  expect(await readNote(t, sourceFile)).toBe(sourceBefore)
  expect(notices(t)).toMatch(/skip|conflict/i)
  expect(notices(t)).toContain('project_deploy-target.md')
  expect(audit.logs.at(-1)?.report).toMatch(/skip|conflict/i)
  expect(audit.lastRun?.changes).toBe(0)
})
