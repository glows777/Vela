import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { connectRuntime, type RuntimeEvent } from '@glows777/vela'
import { createFauxModel, fauxText, fauxToolCall } from '@glows777/vela/testing'
import { ensureCliProject } from '../../packages/vela/src/cli/runtime-client.ts'
import { startDaemonServer } from '../../packages/vela/src/daemon/index.ts'
import { openDatabase } from '../../packages/vela/src/db/sqlite.ts'

const cleanup: Array<() => void | Promise<void>> = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
})
function directory() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'vela-hub-')))
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}
async function daemon(agentDir: string, model = createFauxModel()) {
  const server = await startDaemonServer({
    agentDir,
    defaultModel: model,
    registerSignalHandlers: false,
    hostEnv: {},
    enableLark: false,
    enableWebhooks: false,
  })
  cleanup.push(() => server.close())
  return server
}
async function client(agentDir: string) {
  const rpc = await connectRuntime({ agentDir, hostEnv: {}, autoStart: false })
  cleanup.push(() => rpc.dispose())
  return rpc
}

test('explicit project creation promotes the CLI project and persists an SDK opt-out across restarts', async () => {
  const agentDir = directory()
  const cwd = directory()
  const first = await daemon(agentDir)
  const rpc = await client(agentDir)
  const id = await ensureCliProject(rpc, cwd)
  expect((await rpc.projects.ensureHub(id))?.hubSessionId).toBeNull()
  const thread = await rpc.sessions.create({ projectId: id, kind: 'work' })
  const project = await rpc.projects.create({
    name: 'Promoted',
    cwd,
    hubSessionId: true,
    defaultDriver: 'custom',
    defaultModel: 'test/model',
    defaultThinkingLevel: 'high',
  })
  expect(project.id).toBe(id)
  expect(project.hubSessionId).toBe(`hub-${id}`)
  expect(await rpc.projects.list()).toEqual([project])
  expect(await rpc.sessions.get(project.hubSessionId!)).toMatchObject({
    kind: 'hub',
    driver: 'custom',
    model: 'test/model',
    thinkingLevel: 'high',
    location: { environment: 'local', cwd },
  })
  expect(await rpc.sessions.get(thread.id)).toEqual(thread)
  for (const value of [false, null]) {
    const disabled = await rpc.projects.create({
      id: String(value),
      name: 'No coordinator',
      hubSessionId: value,
    })
    await rpc.projects.update(disabled.id, { config: { edited: true } })
    expect((await rpc.projects.ensureHub(disabled.id))?.hubSessionId).toBeNull()
  }
  await rpc.projects.update(id, { hubSessionId: null })
  await rpc.dispose()
  await first.close()
  await daemon(agentDir)
  const reopened = await client(agentDir)
  for (const key of [id, 'false', 'null'])
    expect((await reopened.projects.ensureHub(key))?.hubSessionId).toBeNull()
  await reopened.projects.update(id, { hubSessionId: project.hubSessionId })
  const replacementCandidate = await reopened.sessions.create({
    projectId: id,
    kind: 'hub',
  })
  await reopened.sessions.delete(project.hubSessionId!)
  expect((await reopened.projects.ensureHub(id))?.hubSessionId).toBe(
    replacementCandidate.id,
  )
  await reopened.projects.remove('false')
  expect(
    (await reopened.projects.create({ id: 'false', name: 'Reused id' }))
      .hubSessionId,
  ).toBe('hub-false')
  expect(await reopened.projects.ensureHub('missing')).toBeUndefined()
})

test('read-only discovery preserves legacy rows and concurrent opens recover one coordinator', async () => {
  const agentDir = directory()
  const cwd = directory()
  const db = openDatabase({ path: join(agentDir, 'vela.db') })
  try {
    // Pre-v5 rows have neither a linked hub nor an opt-out marker.
    for (const id of ['legacy', 'bound', 'archived'])
      db.run(
        'INSERT INTO projects(id,name,cwd,archived,created_at,updated_at) VALUES(?,?,?,?,?,?)',
        id,
        id,
        id === 'legacy' ? cwd : null,
        id === 'archived' ? 1 : 0,
        '2026-01-01',
        '2026-01-01',
      )
    db.run(
      "INSERT INTO channel_bindings(id,channel,external_id,kind,project_id,enabled,created_at,updated_at) VALUES('binding','test','chat','group','bound',0,'2026-01-01','2026-01-01')",
    )
  } finally {
    db.close()
  }
  const first = await daemon(
    agentDir,
    createFauxModel({ responses: [fauxText('Original reply')] }),
  )
  const a = await client(agentDir)
  const b = await client(agentDir)
  const childLocation = { environment: 'local', cwd: directory() }
  await a.sessions.create({
    id: 'child',
    projectId: 'legacy',
    kind: 'work',
    location: childLocation,
  })
  await a.prompt('child', { text: 'Original message' })
  await a.waitForIdle('child')
  const before = await a.sessions.messages({ sessionId: 'child' })
  expect(before.messages.at(-1)?.text).toBe('Original reply')
  for (const row of await a.projects.list({ includeArchived: true }))
    expect(row.hubSessionId).toBeNull()
  expect((await a.projects.getByCwd(cwd))?.hubSessionId).toBeNull()
  expect((await a.projects.get('legacy'))?.hubSessionId).toBeNull()
  expect(await a.sessions.list({ projectId: 'legacy' })).toHaveLength(1)
  for (const id of ['bound', 'archived'])
    expect((await a.projects.ensureHub(id))?.hubSessionId).toBeNull()
  const opened = await Promise.all([
    a.projects.ensureHub('legacy'),
    b.projects.ensureHub('legacy'),
  ])
  expect(opened.map((p) => p?.hubSessionId)).toEqual([
    'hub-legacy',
    'hub-legacy',
  ])
  await a.dispose()
  await b.dispose()
  await first.close()
  await daemon(agentDir)
  const again = await client(agentDir)
  expect((await again.projects.ensureHub('legacy'))?.hubSessionId).toBe(
    'hub-legacy',
  )
  expect(
    await again.sessions.list({ projectId: 'legacy', includeArchived: true }),
  ).toHaveLength(2)
  expect((await again.sessions.get('child'))?.location).toEqual(childLocation)
  expect(await again.sessions.messages({ sessionId: 'child' })).toEqual(before)
  const standalone = await again.sessions.create()
  expect(standalone.projectId).toBeNull()
})

test('hub subscribers receive durable lifecycle events and a resolved child reopens only on accepted wake', async () => {
  const agentDir = directory()
  const cwd = directory()
  const longReply = 'Visible reply '.repeat(18).trim()
  const model = createFauxModel({
    responses: [fauxText(longReply), fauxText('Fresh reply')],
  })
  await daemon(agentDir, model)
  const writer = await client(agentDir)
  const viewer = await client(agentDir)
  const project = await writer.projects.create({ name: 'Local', cwd })
  const hub = project.hubSessionId!
  const seen: RuntimeEvent[] = []
  const off = viewer.events.subscribe((event) => {
    if (event.sessionId === hub) seen.push(event)
  })
  // A request on this socket orders the subscription before the writer starts.
  await viewer.ready()
  const child = await writer.sessions.create({
    id: 'worker',
    projectId: project.id,
    kind: 'work',
  })
  await writer.sessions.rename(child.id, 'Investigate')
  expect(
    await writer.sessions.listSummaries({ projectId: project.id }),
  ).toEqual([])
  await writer.prompt(child.id, { text: 'First question', dedupeKey: 'first' })
  await writer.waitForIdle(child.id)
  const first = (
    await writer.sessions.messages({ sessionId: child.id })
  ).messages.at(-1)!
  expect(
    (await writer.sessions.listSummaries({ projectId: project.id }))[0]
      ?.lastMessage,
  ).toBe(longReply.slice(0, 160))
  await expect(writer.sessions.setArchived(hub, true)).rejects.toThrow(
    'projects.update',
  )
  await writer.sessions.setArchived(child.id, true)
  await writer.sessions.setArchived(child.id, true)
  const initial = await viewer.events.list({ sessionId: hub })
  expect(seen).toEqual(initial)
  expect(
    initial.filter((e) => e.type === 'thread_updated').map((e) => e.reason),
  ).toEqual([
    'created',
    'renamed',
    'state_changed',
    'state_changed',
    'archived',
  ])
  expect(
    initial.every(
      (e) =>
        e.type === 'thread_updated' &&
        e.threadSessionId === child.id &&
        e.projectId === project.id,
    ),
  ).toBe(true)
  const cursor = initial.at(-1)!.seq
  off()
  await viewer.dispose()
  expect(
    await writer.sessions.listSummaries({ projectId: project.id }),
  ).toEqual([])
  expect(
    (
      await writer.sessions.listSummaries({
        projectId: project.id,
        includeArchived: true,
      })
    )[0]?.archived,
  ).toBe(true)
  expect(
    (await writer.prompt(child.id, { text: 'Duplicate', dedupeKey: 'first' }))
      .inserted,
  ).toBe(false)
  await writer.prompt(child.id, { text: 'Passive notice', passive: true })
  await writer.prompt(child.id, {
    text: 'Background note',
    source: 'handoff',
    wake: false,
  })
  expect((await writer.sessions.get(child.id))?.archived).toBe(true)
  await writer.prompt(child.id, { text: 'Fresh question' })
  await writer.waitForIdle(child.id)
  expect((await writer.sessions.get(child.id))?.archived).toBe(false)
  expect(
    (await writer.sessions.listSummaries({ projectId: project.id }))[0]
      ?.lastMessage,
  ).toBe('Fresh reply')
  await writer.sessions.navigateTree(child.id, first.id)
  expect(
    (await writer.sessions.listSummaries({ projectId: project.id }))[0]
      ?.lastMessage,
  ).toBe(longReply.slice(0, 160))
  await writer.sessions.setArchived(child.id, true)
  await writer.sessions.setArchived(child.id, false)
  await writer.sessions.setArchived(child.id, false)
  expect(await writer.sessions.delete(child.id)).toBe(true)
  const reconnected = await client(agentDir)
  const catchup = await reconnected.events.list({
    sessionId: hub,
    afterSeq: cursor,
  })
  expect(catchup).toEqual(
    await reconnected.events.list({ projectId: project.id, afterSeq: cursor }),
  )
  expect(
    catchup.filter((e) => e.type === 'thread_updated').map((e) => e.reason),
  ).toEqual([
    'reopened',
    'state_changed',
    'state_changed',
    'archived',
    'reopened',
    'deleted',
  ])
  expect(model.calls).toHaveLength(2)
})

test('the coordinator can list and forward to a resolved child through its existing tools', async () => {
  const dir = directory()
  let hubCalls = 0
  const model = createFauxModel({
    responses: Array.from({ length: 5 }, () => (req) => {
      if (!req.system.includes('You are the hub session'))
        return fauxText('Worker resumed')
      switch (hubCalls++) {
        case 0:
          return fauxToolCall('session_list', { include_archived: true })
        case 1:
          return fauxToolCall('session_forward', {
            session_id: 'worker',
            text: 'Continue the task',
          })
        default:
          return fauxText('Forwarded')
      }
    }),
  })
  await daemon(dir, model)
  const rpc = await client(dir)
  const project = await rpc.projects.create({ name: 'Local', cwd: directory() })
  const child = await rpc.sessions.create({
    id: 'worker',
    projectId: project.id,
    kind: 'work',
  })
  await rpc.sessions.setArchived(child.id, true)
  await rpc.prompt(project.hubSessionId!, {
    text: 'List resolved threads and resume worker',
  })
  await rpc.waitForIdle()
  const list = model.calls
    .flatMap((c) => c.toolResults)
    .find((r) => r.toolName === 'session_list')
  expect(list?.output).toContain('"archived": true')
  expect((await rpc.sessions.get(child.id))?.archived).toBe(false)
  expect(
    (await rpc.sessions.messages({ sessionId: child.id })).messages.at(-1)
      ?.text,
  ).toBe('Worker resumed')
})
