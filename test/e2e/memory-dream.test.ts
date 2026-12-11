import { afterEach, expect, spyOn, test } from 'bun:test'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { CliSessionClient } from '../../packages/vela/src/cli/runtime-client.ts'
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
  captureConsole,
  cleanupTestVelas,
  createTestVela,
  type TestVela,
} from '../support/vela.ts'

afterEach(cleanupTestVelas)
const deploy = {
  name: 'deploy-day',
  description: 'Deployment day',
  type: 'project' as const,
  content: 'Deploys happen on Friday',
}
const update = (source: string) => ({
  action: 'update',
  filename: 'project_deploy-day.md',
  ...deploy,
  content: 'Deploys happen on Monday',
  reason: 'The user corrected the schedule',
  source,
})
const result = (
  ops: unknown[] = [],
  report = 'Consolidated recent conversations',
) => fauxText(JSON.stringify({ ops, report }))
const text = (file: string) => readFileSync(file, 'utf8')
const notices = (t: TestVela) =>
  t
    .eventsOf('notify')
    .map((e) => e.message)
    .join('\n')

async function projectMemory(t: TestVela) {
  await t.ready()
  const project = (await t.runtime.projects.getByCwd(t.cwd))!
  const memoryDir = resolveMemoryDirs(t.agentDir, project.id).localDir
  return { projectId: project.id, memoryDir }
}

async function storeOf(t: TestVela): Promise<MemoryStore> {
  const { memoryDir } = await projectMemory(t)
  return new MemoryStore(memoryDir, undefined, t.cwd)
}

async function readNote(t: TestVela, filename: string): Promise<string> {
  const { memoryDir } = await projectMemory(t)
  return readFileSync(join(memoryDir, filename), 'utf8')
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

async function runIn(t: TestVela, sid: string, input: string): Promise<void> {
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

async function until(check: () => boolean | Promise<boolean>) {
  const deadline = Date.now() + 2000
  while (!(await check())) {
    if (Date.now() > deadline)
      throw new Error('Timed out waiting for background dream')
    await Bun.sleep(1)
  }
}

test('a real memory save and later correction consolidate offline with provenance, audit and usage', async () => {
  const t = createTestVela({
    sessionId: 'first',
    responses: [
      fauxToolCall('memory', { action: 'save', ...deploy }),
      fauxText('Saved'),
      fauxText('Monday it is'),
    ],
    generate: [
      (req) => {
        expect(req.kind).toBe('generate')
        expect(req.tools).toEqual([])
        expect(JSON.stringify(req.prompt)).toContain('Deploys happen on Friday')
        expect(JSON.stringify(req.prompt)).toContain('Deploys moved to Monday')
        return {
          ...result([update('second')], 'Corrected deployment day'),
          usage: { input: 123, output: 45 },
        }
      },
    ],
  })
  await t.run('Remember deploys happen on Friday')
  await runIn(t, 'second', 'Deploys moved to Monday')
  const before = JSON.stringify(
    (await t.runtime.sessions.inspect('second', { includeEntries: true }))
      .branch,
  )
  await runIn(t, 'second', '/dream')
  const after = JSON.stringify(
    (await t.runtime.sessions.inspect('second', { includeEntries: true }))
      .branch,
  )
  expect(after).toBe(before)
  const note = await readNote(t, 'project_deploy-day.md')
  expect(note).toContain('Deploys happen on Monday')
  expect(note).toMatch(/sources:.*second/)
  const { memoryDir } = await projectMemory(t)
  expect(existsSync(join(memoryDir, '.dream'))).toBe(false)
  const audit = await dreamAudit(t)
  expect(audit.logs.at(-1)?.report).toContain('Corrected deployment day')
  expect(audit.pendingTurns).toEqual([])
  const db = openDatabase({ path: join(t.dataDir, 'vela.db'), readonly: true })
  try {
    const ledger = db.all<{ kind: string; input_tokens: number }>(
      "SELECT kind, input_tokens FROM usage_records WHERE kind = 'dream' ORDER BY created_at",
    )
    expect(ledger).toHaveLength(1)
    expect(ledger.at(-1)!.input_tokens).toBe(123)
  } finally {
    db.close()
  }
  const secondClient = new CliSessionClient(t.runtime, 'second')
  try {
    await secondClient.refresh()
    const { output } = await captureConsole(() => {
      t.ctx.session = secondClient
      return t.command('/usage')
    })
    expect(output).toContain('2 steps total')
  } finally {
    secondClient.dispose()
  }
  await runIn(t, 'second', '/memory')
  expect(notices(t)).toMatch(/dream/i)
  expect(notices(t)).toMatch(/inbox/i)
})

test('dream reads the human text of a legacy checkout turn without recorded dreamHumanText', async () => {
  const t = createTestVela({ responses: [fauxText('reply')] })
  await t.run('remember this')
  const db = openDatabase({ path: join(t.dataDir, 'vela.db') })
  try {
    const content =
      '[Managed worktree] {"worktreeId":"old","cwd":"/old","branch":"old","status":"active"}\n\nremember this'
    db.run(
      `UPDATE vela_messages SET content_json=?, details_json='{"inboxEventIds":["input"]}' WHERE session_id=? AND role='user'`,
      JSON.stringify({ role: 'user', content }),
      t.sessionId,
    )
    expect((await dreamAudit(t)).pendingTurns.map((turn) => turn.user)).toEqual(
      ['remember this'],
    )
  } finally {
    db.close()
  }
})

test('dream excludes assistant-only requirements from collected evidence', async () => {
  const user =
    'Deploys have moved to Monday permanently. Draft a short announcement of the new schedule.'
  const invented =
    "Merge and release prep must be ready before Monday's deploy window."
  const assistant = `Deploys now happen on Monday permanently. ${invented}`
  const t = createTestVela({
    responses: [fauxText(assistant)],
    generate: [
      (req) => {
        // Replay the observed copying failure only when its source is exposed.
        const copied = req.lastUserText.includes(invented) ? ` ${invented}` : ''
        return result([
          {
            ...update('default'),
            content: `Deploys happen on Monday permanently.${copied}`,
          },
        ])
      },
    ],
  })
  ;(await storeOf(t)).save(deploy)
  await t.run(user)
  const { memoryDir } = await projectMemory(t)
  expect(existsSync(join(memoryDir, '.dream'))).toBe(false)
  const before = JSON.stringify(t.messages)
  await t.run('/dream')
  const note = await readNote(t, 'project_deploy-day.md')
  expect(note).toContain('Deploys happen on Monday permanently.')
  expect(note).not.toContain(invented)
  const call = t.model.calls.find((item) => item.kind === 'generate')!
  expect(call.system).toContain('User messages are the evidence')
  const input = JSON.parse(call.lastUserText)
  expect(input.inbox[0].user).toBe(user)
  expect(input.inbox[0].sessionId).toBe('default')
  expect(input.inbox[0]).not.toHaveProperty('assistant')
  expect(call.lastUserText).not.toContain(invented)
  expect(JSON.stringify(t.messages)).toBe(before)
  expect((await dreamAudit(t)).pendingTurns).toEqual([])
})

test('assistant-only keywords cannot select dream notes over the budget', async () => {
  let sentNotes: { filename: string }[] = []
  const t = createTestVela({
    responses: [fauxText('Nebularium')],
    generate: [
      (req) => {
        sentNotes = JSON.parse(req.lastUserText).notes
        return result()
      },
    ],
  })
  const store = await storeOf(t)
  for (let i = 0; i < 40; i++)
    store.save({
      name: `legacy-${String(i).padStart(3, '0')}`,
      description: i === 39 ? 'Nebularium' : 'Deployment checklist',
      type: 'project',
      content: 'Keep the verified release checklist. '.repeat(60).trim(),
    })
  await t.run('Consolidate old notes')
  await t.run('/dream')
  expect(sentNotes.some((n) => n.filename === 'project_legacy-039.md')).toBe(
    false,
  )
  expect(sentNotes[0]?.filename).toBe('project_legacy-000.md')
})

test('a live save during an isolated dream is preserved and the skipped overwrite is reported', async () => {
  const t = createTestVela({
    responses: [
      fauxText('Monday'),
      fauxToolCall('memory', {
        action: 'save',
        ...deploy,
        content: 'Deploys happen on Tuesday',
      }),
      fauxText('Saved Tuesday'),
    ],
    generate: [result([update('default')])],
  })
  ;(await storeOf(t)).save(deploy)
  await t.run('Deploys moved to Monday')
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const generate = t.model.doGenerate.bind(t.model)
  let started = false
  spyOn(t.model, 'doGenerate').mockImplementation(async (opts) => {
    started = true
    await gate
    return generate(opts)
  })
  const dreaming = t.run('/dream')
  try {
    await until(() => started)
    await runIn(t, 'live', 'Actually save Tuesday now')
  } finally {
    release()
  }
  await dreaming
  expect(await readNote(t, 'project_deploy-day.md')).toContain('Tuesday')
  expect(notices(t)).toMatch(/skip/i)
  expect((await dreamAudit(t)).logs.at(-1)?.report).toMatch(/skip/i)
})

test('over 200 index entries remain discoverable and dream condenses the injected index', async () => {
  const t = createTestVela({
    responses: [fauxText('OK')],
    generate: [
      result(
        Array.from({ length: 204 }, (_, i) => ({
          action: 'delete',
          filename: `project_entry-${i}.md`,
          reason: 'Duplicate deployment advice',
          source: 'default',
        })),
      ),
    ],
  })
  const store = await storeOf(t)
  for (let i = 0; i < 205; i++)
    store.save({
      ...deploy,
      name: `entry-${i}`,
      description: `Deployment advice duplicate ${i}`,
    })
  expect(
    (await readNote(t, 'MEMORY.md'))
      .split('\n')
      .filter((line) => line.startsWith('- ')),
  ).toHaveLength(205)
  await t.run('Consolidate these duplicate deployment notes')
  expect(JSON.stringify(t.model.calls[0]!.prompt)).toMatch(
    /\d+ more entries not shown; use memory search/,
  )
  await t.run('/memory')
  expect(notices(t)).toMatch(/not shown|truncat|limit/i)
  await t.run('/dream')
  expect(store.list()).toHaveLength(1)
  expect(store.loadIndex().length).toBeLessThan(4000)
  expect(store.loadIndex()).toContain('entry-204')
})

for (const trigger of ['20 turns', 'older than 24 hours']) {
  test(`automatic dream after ${trigger} does not delay a reply`, async () => {
    let now = Date.now()
    const clock =
      trigger === '20 turns'
        ? undefined
        : spyOn(Date, 'now').mockImplementation(() => now)
    const turns = trigger === '20 turns' ? 20 : 2
    const t = createTestVela({
      responses: Array.from({ length: turns }, () =>
        fauxText('Immediate answer'),
      ),
      generate: [result()],
    })
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let started = false
    const generate = t.model.doGenerate.bind(t.model)
    spyOn(t.model, 'doGenerate').mockImplementation(async (opts) => {
      started = true
      await gate
      return generate(opts)
    })
    try {
      for (let i = 0; i < turns; i++) {
        await t.run(`Turn ${i}`)
        if (trigger !== '20 turns' && i === 0) {
          now += 25 * 3600_000
        }
      }
      expect(t.lastAssistantText()).toBe('Immediate answer')
      await until(() => started)
      expect((await t.runtime.sessions.inspect(t.sessionId)).isRunning).toBe(
        false,
      )
    } finally {
      release()
      clock?.mockRestore()
    }
    await until(async () => (await dreamAudit(t)).logs.length > 0)
    const { memoryDir } = await projectMemory(t)
    expect(existsSync(join(memoryDir, '.dream'))).toBe(false)
    expect(
      t.model.calls.filter((call) => call.kind === 'generate'),
    ).toHaveLength(1)
  })
}

test('automatic dream can be disabled while the manual command remains available', async () => {
  const t = createTestVela({
    extensionConfig: { memory: { dream: false } },
    responses: Array.from({ length: 21 }, () => fauxText('OK')),
    generate: [result()],
  })
  for (let i = 0; i < 21; i++) await t.run(`Turn ${i}`)
  expect(t.model.calls.filter((call) => call.kind === 'generate')).toHaveLength(
    0,
  )
  expect((await dreamAudit(t)).pendingTurns).toHaveLength(21)
  await t.run('/dream')
  expect(t.model.calls.filter((call) => call.kind === 'generate')).toHaveLength(
    1,
  )
})

test('memory-denied sessions neither collect inbox records nor run a dream', async () => {
  const t = createTestVela({
    session: { tools: ['-memory'] },
    responses: [fauxText('Private answer')],
  })
  await t.run('Do not store this')
  await t.run('/dream')
  const { memoryDir } = await projectMemory(t)
  expect(existsSync(join(memoryDir, '.dream'))).toBe(false)
  expect((await dreamAudit(t)).pendingTurns).toEqual([])
  expect(t.model.calls).toHaveLength(1)
  expect(notices(t)).toContain('Memory is not enabled')
})

for (const invalid of [
  'not JSON',
  JSON.stringify({
    ops: [{ ...update('default'), filename: '../escape.md' }],
    report: 'Unsafe filename',
  }),
  JSON.stringify({
    ops: [{ ...update('default'), type: 'unknown' }],
    report: 'Invalid type',
  }),
]) {
  test(`invalid dream response retains inbox and notes: ${invalid.slice(0, 32)}`, async () => {
    const t = createTestVela({
      responses: [fauxText('Noted')],
      generate: [fauxText(invalid), fauxText(invalid)],
    })
    ;(await storeOf(t)).save(deploy)
    await t.run('Deploys moved to Monday')
    const pendingBefore = (await dreamAudit(t)).pendingTurns
    const note = await readNote(t, 'project_deploy-day.md')
    await t.run('/dream')
    expect((await dreamAudit(t)).pendingTurns).toEqual(pendingBefore)
    expect(await readNote(t, 'project_deploy-day.md')).toBe(note)
    expect(notices(t)).toMatch(/fail|invalid|error/i)
    // One correction round, then the run fails: no third call and no loop.
    expect(
      t.model.calls.filter((call) => call.kind === 'generate'),
    ).toHaveLength(2)
    expect((await dreamAudit(t)).lastRun?.failed).not.toContain('\n')
  })
}

test('the private inbox caps each side, excludes tool output and counts dropped old records', async () => {
  const t = createTestVela({
    extensionConfig: { memory: { dream: false } },
    responses: [
      fauxToolCall('memory', { action: 'list' }),
      fauxText('A'.repeat(5000)),
      ...Array.from({ length: 55 }, () => fauxText('A'.repeat(5000))),
    ],
  })
  ;(await storeOf(t)).save({
    ...deploy,
    description: 'TOOL_OUTPUT_SECRET',
  })
  for (let i = 0; i < 56; i++) await t.run(`Turn ${i}: ${'U'.repeat(5000)}`)
  const { memoryDir } = await projectMemory(t)
  expect(existsSync(join(memoryDir, '.dream'))).toBe(false)
  const audit = await dreamAudit(t)
  expect(audit.pendingTurns.length).toBeLessThan(56)
  expect(audit.pendingTurns.at(-1)!.user).toContain('Turn 55:')
  for (const row of audit.pendingTurns) {
    expect(row.user.length).toBeLessThanOrEqual(2100)
    expect(row.sessionId).toBe('default')
    expect(typeof row.time).toBe('number')
    expect(Array.isArray(row.tools)).toBe(true)
  }
  expect(JSON.stringify(audit.pendingTurns)).not.toContain('TOOL_OUTPUT_SECRET')
  expect(audit.dropped).toBe(56 - audit.pendingTurns.length)
})

test('an unknown provenance session rejects the pass and retains its evidence', async () => {
  const t = createTestVela({
    responses: [fauxText('Noted')],
    generate: [
      result([update('another-groups-session')]),
      result([update('another-groups-session')]),
    ],
  })
  ;(await storeOf(t)).save(deploy)
  await t.run('Deploys moved to Monday')
  const pendingBefore = (await dreamAudit(t)).pendingTurns
  await t.run('/dream')
  expect((await dreamAudit(t)).pendingTurns).toEqual(pendingBefore)
  expect(await readNote(t, 'project_deploy-day.md')).toContain('Friday')
})

test('a failed isolated model call keeps inbox evidence for a later successful retry', async () => {
  const t = createTestVela({
    responses: [fauxText('Noted')],
    generate: [{ error: 'Dream unavailable' }, result([update('default')])],
  })
  ;(await storeOf(t)).save(deploy)
  await t.run('Deploys moved to Monday')
  const pendingBefore = (await dreamAudit(t)).pendingTurns
  await t.run('/dream')
  expect((await dreamAudit(t)).pendingTurns).toEqual(pendingBefore)
  expect(notices(t)).toMatch(/fail|unavailable|error/i)
  await t.run('/dream')
  expect(await readNote(t, 'project_deploy-day.md')).toContain('Monday')
  expect((await dreamAudit(t)).pendingTurns).toEqual([])
})

test('ops apply without a reason or description, and the report names the fallbacks', async () => {
  const t = createTestVela({
    responses: [fauxText('Noted')],
    generate: [
      result([
        {
          action: 'update',
          filename: 'project_deploy-day.md',
          name: 'deploy-day',
          type: 'project',
          content: 'Deploys happen on Monday',
          source: 'default',
        },
        {
          action: 'create',
          filename: 'project_release-day.md',
          name: 'release-day',
          type: 'project',
          content: 'Releases happen on Thursday',
          source: 'default',
        },
      ]),
    ],
  })
  ;(await storeOf(t)).save(deploy)
  await t.run('Deploys moved to Monday and releases moved to Thursday')
  await t.run('/dream')
  expect(await readNote(t, 'project_deploy-day.md')).toContain('Monday')
  expect(await readNote(t, 'project_release-day.md')).toContain(
    'description: release-day',
  )
  expect(notices(t)).toContain('no reason given')
  expect(t.model.calls.filter((call) => call.kind === 'generate')).toHaveLength(
    1,
  )
})

test('a rejected reply is corrected once with its own text and a one-line error', async () => {
  const unsafe = JSON.stringify({
    ops: [{ ...update('default'), filename: '../escape.md' }],
    report: 'Unsafe filename',
  })
  const t = createTestVela({
    responses: [fauxText('Noted')],
    generate: [fauxText(unsafe), result([update('default')])],
  })
  ;(await storeOf(t)).save(deploy)
  await t.run('Deploys moved to Monday')
  await t.run('/dream')
  const calls = t.model.calls.filter((call) => call.kind === 'generate')
  expect(calls).toHaveLength(2)
  const correction = calls[1]!.lastUserText
  expect(correction).toContain('could not be applied')
  expect(correction).toContain('Invalid memory filename')
  // The rejected reply and the evidence are both in the correction prompt.
  expect(correction).toContain(unsafe)
  expect(correction).toContain('"triggeringSessionId":"default"')
  expect(correction).toContain('Deploys moved to Monday')
  const { memoryDir } = await projectMemory(t)
  expect(existsSync(join(memoryDir, '..', 'escape.md'))).toBe(false)
  expect(await readNote(t, 'project_deploy-day.md')).toContain('Monday')
  expect((await dreamAudit(t)).pendingTurns).toEqual([])
  const db = openDatabase({ path: join(t.dataDir, 'vela.db'), readonly: true })
  try {
    expect(
      db.all<{ id: string }>(
        "SELECT id FROM usage_records WHERE kind = 'dream'",
      ),
    ).toHaveLength(2)
  } finally {
    db.close()
  }
})

test('an empty reply is corrected once instead of failing the run', async () => {
  const t = createTestVela({
    responses: [fauxText('Noted')],
    generate: [fauxText(''), result([update('default')])],
  })
  ;(await storeOf(t)).save(deploy)
  await t.run('Deploys moved to Monday')
  await t.run('/dream')
  const calls = t.model.calls.filter((call) => call.kind === 'generate')
  expect(calls).toHaveLength(2)
  expect(calls[1]!.lastUserText).toContain('(empty reply)')
  expect(await readNote(t, 'project_deploy-day.md')).toContain('Monday')
})

test('inbox captures tool names but never tool output, even before any record is dropped', async () => {
  const t = createTestVela({
    responses: [fauxToolCall('memory', { action: 'list' }), fauxText('Noted')],
  })
  ;(await storeOf(t)).save({
    ...deploy,
    description: 'ONLY_TOOL_OUTPUT',
  })
  await t.run('List memories')
  const inbox = (await dreamAudit(t)).pendingTurns
  expect(inbox).toHaveLength(1)
  expect(inbox[0]!.tools).toEqual(['memory'])
  expect(inbox[0]!.user).toBe('List memories')
  expect(JSON.stringify(inbox)).not.toContain('ONLY_TOOL_OUTPUT')
})

for (const inbox of ['empty', 'no matching conversations'] as const) {
  test(`manual dream cleans a legacy store over the note budget with ${inbox} inbox`, async () => {
    const content =
      `Legacy deployment checklist: ${'Keep the verified release checklist. '.repeat(60)}`.trim()
    let sentNotes: { filename: string; content: string }[] = []
    const t = createTestVela({
      responses: inbox === 'empty' ? [] : [fauxText('Zyxwvutsrq')],
      generate: [
        (req) => {
          expect(req.kind).toBe('generate')
          expect(req.tools).toEqual([])
          sentNotes = JSON.parse(req.lastUserText).notes
          return result(
            [
              {
                action: 'delete',
                filename: 'project_legacy-000.md',
                reason: 'Merge duplicate legacy deployment checklists',
                source: 'default',
              },
            ],
            'Removed a duplicate legacy checklist',
          )
        },
      ],
    })
    const store = await storeOf(t)
    for (let i = 0; i < 40; i++) {
      store.save({
        name: `legacy-${String(i).padStart(3, '0')}`,
        description: 'Duplicate deployment checklist',
        type: 'project',
        content,
      })
    }
    expect(JSON.stringify(store.list()).length).toBeGreaterThan(60_000)
    if (inbox !== 'empty') await t.run('Qwertyuiopasdfghjkl')
    else expect((await dreamAudit(t)).pendingTurns).toEqual([])
    const before = JSON.stringify(t.messages)
    await t.run('/dream')
    expect(
      sentNotes.find((note) => note.filename === 'project_legacy-000.md')
        ?.content,
    ).toBe(content)
    expect(store.list()).toHaveLength(39)
    const { memoryDir } = await projectMemory(t)
    expect(existsSync(join(memoryDir, 'project_legacy-000.md'))).toBe(false)
    expect((await dreamAudit(t)).logs.at(-1)?.report).toContain(
      'Removed a duplicate legacy checklist',
    )
    expect(JSON.stringify(t.messages)).toBe(before)
  })
}

for (const action of ['update', 'delete'] as const) {
  test(`dream skips ${action} when a direct edit changes the note without its timestamp`, async () => {
    const op =
      action === 'update'
        ? update('default')
        : {
            action,
            filename: 'project_deploy-day.md',
            reason: 'Remove the obsolete schedule',
            source: 'default',
          }
    const t = createTestVela({
      responses: [fauxText('Monday noted')],
      generate: [result([op])],
    })
    ;(await storeOf(t)).save(deploy)
    await t.run('Deploys moved to Monday')
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const generate = t.model.doGenerate.bind(t.model)
    let started = false
    spyOn(t.model, 'doGenerate').mockImplementation(async (opts) => {
      started = true
      await gate
      return generate(opts)
    })
    const { memoryDir } = await projectMemory(t)
    const path = join(memoryDir, 'project_deploy-day.md')
    const dreaming = t.run('/dream')
    let edited = ''
    try {
      await until(() => started)
      const original = text(path)
      edited = original.replace(
        'Deploys happen on Friday',
        'Deploys happen on Tuesday',
      )
      expect(edited).not.toBe(original)
      expect(edited.match(/^lastWriteAt:.*$/m)?.[0]).toBe(
        original.match(/^lastWriteAt:.*$/m)?.[0],
      )
      writeFileSync(path, edited)
    } finally {
      release()
    }
    await dreaming
    expect(existsSync(path)).toBe(true)
    expect(text(path)).toBe(edited)
    expect(notices(t)).toMatch(/skip/i)
    expect((await dreamAudit(t)).logs.at(-1)?.report).toMatch(/skip/i)
  })
}

test('dream provenance keeps the last five distinct source sessions in most-recent order', async () => {
  const t = createTestVela({
    sessionId: 'a',
    responses: [fauxText('Monday noted'), fauxText('Tuesday noted')],
    generate: [
      result([update('a')]),
      result([{ ...update('f'), content: 'Deploys happen on Tuesday' }]),
    ],
  })
  const store = await storeOf(t)
  store.save({ ...deploy, sources: ['a', 'b', 'c', 'd', 'e'] })
  await t.run('Deploys moved to Monday')
  await t.run('/dream')
  await runIn(t, 'f', 'Deploys moved again to Tuesday')
  await runIn(t, 'f', '/dream')
  expect(store.list()[0]?.content).toBe('Deploys happen on Tuesday')
  expect(store.list()[0]?.sources).toEqual(['c', 'd', 'e', 'a', 'f'])
  const frontmatter = await readNote(t, 'project_deploy-day.md')
  expect(JSON.parse(frontmatter.match(/^sources: (.+)$/m)![1]!)).toEqual([
    'c',
    'd',
    'e',
    'a',
    'f',
  ])
})
