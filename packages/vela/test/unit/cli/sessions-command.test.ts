import { afterEach, expect, spyOn, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tempDir } from '../../../../../test/support/vela.ts'
import { runSessionsCommand } from '../../../src/cli/sessions-command.ts'
import { parseArgs, type SessionsCommand } from '../../../src/cli/setup.ts'
import { startDaemonServer } from '../../../src/daemon/index.ts'
import { openDatabase } from '../../../src/db/index.ts'
import { appendDurableEvent } from '../../../src/runtime/event-bus.ts'
import {
  createRuntime,
  type LocalVelaRuntime,
} from '../../../src/runtime-sdk.ts'
import { createFauxModel, fauxText } from '../../../src/testing/core/faux.ts'

const runtimes: LocalVelaRuntime[] = []
const dbs: ReturnType<typeof openDatabase>[] = []
const dirs: { cleanup(): void }[] = []

afterEach(async () => {
  for (const rt of runtimes.splice(0)) await rt.dispose()
  for (const db of dbs.splice(0)) db.close()
  for (const dir of dirs.splice(0)) dir.cleanup()
})

async function createTestRuntime(responses: ReturnType<typeof fauxText>[]) {
  const rt = createRuntime({
    ephemeral: true,
    defaultModel: createFauxModel({ responses }),
  })
  runtimes.push(rt)
  await rt.ready()
  return rt
}

async function execSessions(
  runtime: LocalVelaRuntime,
  argv: string[],
  cwd = process.cwd(),
) {
  const parsed = parseArgs(['sessions', ...argv])
  expect(parsed.sessions).toBeDefined()
  let stdout = ''
  let stderr = ''
  const code = await runSessionsCommand({
    command: parsed.sessions as SessionsCommand,
    agentDir: runtime.agentDir,
    cwd,
    hostEnv: {},
    runtime,
    writeOut: (text) => {
      stdout += text
    },
    writeErr: (text) => {
      stderr += text
    },
  })
  return { code, stdout, stderr }
}

async function seedStandaloneSession(
  rt: LocalVelaRuntime,
  id: string,
  cwd: string,
  prompts: string[],
) {
  await rt.sessions.create({
    id,
    driver: 'vela',
    projectId: null,
    location: { environment: 'local', cwd },
  })
  for (const text of prompts) {
    await rt.prompt(id, { text })
    await rt.waitForIdle(id)
  }
}

test('list supports optional --cwd, --limit, and excludes Project, Lark, and external sessions', async () => {
  const root = tempDir()
  dirs.push(root)
  const dirA = join(root.path, 'repo-a')
  const dirB = join(root.path, 'repo-b')
  mkdirSync(dirA, { recursive: true })
  mkdirSync(dirB, { recursive: true })

  const rt = await createTestRuntime([
    fauxText('reply-a'),
    fauxText('reply-b'),
    fauxText('reply-project'),
    fauxText('reply-lark'),
  ])

  await seedStandaloneSession(rt, 'standalone-a', dirA, ['hello from repo A'])
  await rt.sessions.rename('standalone-a', 'Repo A Chat')
  await seedStandaloneSession(rt, 'standalone-b', dirB, ['hello from repo B'])

  const project = await rt.projects.create({ name: 'Team', cwd: dirA })
  await rt.sessions.create({
    id: 'project-sess',
    driver: 'vela',
    projectId: project.id,
    location: { environment: 'local', cwd: dirA },
  })
  await rt.prompt('project-sess', { text: 'project prompt' })
  await rt.waitForIdle('project-sess')

  await seedStandaloneSession(rt, 'lark-dm', dirA, ['lark hello'])
  await rt.bindings.upsert({
    channel: 'lark',
    externalId: 'ou_user_1',
    kind: 'direct',
    projectId: null,
    sessionId: 'lark-dm',
    enabled: true,
  })

  rt.registerDriver({
    name: 'custom-other',
    capabilities: {
      approval: false,
      steer: false,
      recovery: 'turn',
      executionEnv: 'self',
    },
    runTurn: async () => ({ status: 'completed' }),
  })
  await rt.sessions.create({
    id: 'external-other',
    driver: 'custom-other',
    projectId: null,
    location: { environment: 'local', cwd: dirA },
  })

  // Without --cwd: returns both standalone local sessions and excludes ineligible ones
  const all = await execSessions(rt, ['list', '--json'], root.path)
  expect(all.code, all.stderr).toBe(0)
  expect(all.stderr).toBe('')
  const allJson = JSON.parse(all.stdout) as {
    sessions: Array<{
      id: string
      name?: string
      firstMessage: string
      cwd: string
      messageCount: number
      updatedAt: string
    }>
  }
  expect(allJson.sessions.map((s) => s.id).sort()).toEqual([
    'standalone-a',
    'standalone-b',
  ])
  const sessA = allJson.sessions.find((s) => s.id === 'standalone-a')!
  expect(sessA.name).toBe('Repo A Chat')
  expect(sessA.firstMessage).toBe('hello from repo A')
  expect(sessA.messageCount).toBeGreaterThanOrEqual(2)
  expect(sessA.cwd).toBeTruthy()
  expect(sessA.updatedAt).toBeTruthy()

  // With --cwd (relative path resolved against CLI cwd)
  const onlyA = await execSessions(
    rt,
    ['list', '--cwd', './repo-a', '--json'],
    root.path,
  )
  expect(onlyA.code, onlyA.stderr).toBe(0)
  const onlyAJson = JSON.parse(onlyA.stdout) as {
    sessions: Array<{ id: string }>
  }
  expect(onlyAJson.sessions.map((s) => s.id)).toEqual(['standalone-a'])

  // With --limit
  const limited = await execSessions(
    rt,
    ['list', '--limit', '1', '--json'],
    root.path,
  )
  expect(limited.code, limited.stderr).toBe(0)
  const limitedJson = JSON.parse(limited.stdout) as {
    sessions: Array<{ id: string }>
  }
  expect(limitedJson.sessions).toHaveLength(1)

  // Plain text output
  const plain = await execSessions(rt, ['list'], root.path)
  expect(plain.code, plain.stderr).toBe(0)
  expect(plain.stdout).toContain('standalone-a')
  expect(plain.stdout).toContain('Repo A Chat')
  expect(plain.stdout).toContain('standalone-b')
  expect(plain.stdout).not.toContain('project-sess')
  expect(plain.stdout).not.toContain('lark-dm')
})

test('read supports --recent, --before pagination, metadata/title, missing and ineligible errors', async () => {
  const root = tempDir()
  dirs.push(root)

  const rt = await createTestRuntime([
    fauxText('answer one'),
    fauxText('answer two'),
    fauxText('answer three'),
    fauxText('project answer'),
    fauxText('lark answer'),
  ])

  await seedStandaloneSession(rt, 'paged-sess', root.path, [
    'first user message for title',
    'second user turn',
    'third user turn',
  ])
  await rt.sessions.setThinkingLevel('paged-sess', 'high')

  // Recent page of 2 messages
  const recentRes = await execSessions(rt, [
    'read',
    'paged-sess',
    '--recent',
    '--limit',
    '2',
    '--json',
  ])
  expect(recentRes.code, recentRes.stderr).toBe(0)
  expect(recentRes.stderr).toBe('')
  const recentJson = JSON.parse(recentRes.stdout) as {
    session: {
      id: string
      name?: string
      title?: string
      cwd: string
      model?: string
      thinkingLevel?: string
      createdAt: string
    }
    messages: Array<{ seq: number; role: string; text: string }>
    prevCursor?: string
  }
  expect(recentJson.session.id).toBe('paged-sess')
  expect(recentJson.session.name).toBeUndefined()
  expect(recentJson.session.title).toBe('first user message for title')
  expect(recentJson.session.cwd).toBeTruthy()
  expect(recentJson.session.model).toBeTruthy()
  expect(recentJson.session.thinkingLevel).toBe('high')
  expect(recentJson.session.createdAt).toBeTruthy()
  expect(recentJson.messages).toHaveLength(2)
  expect(recentJson.messages.map((m) => m.text)).toEqual([
    'third user turn',
    'answer three',
  ])
  expect(recentJson.prevCursor).toBeDefined()

  // Older page using --before
  const olderRes = await execSessions(rt, [
    'read',
    'paged-sess',
    '--before',
    recentJson.prevCursor!,
    '--limit',
    '2',
    '--json',
  ])
  expect(olderRes.code, olderRes.stderr).toBe(0)
  const olderJson = JSON.parse(olderRes.stdout) as {
    messages: Array<{ seq: number; role: string; text: string }>
    prevCursor?: string
  }
  expect(olderJson.messages.map((m) => m.text)).toEqual([
    'second user turn',
    'answer two',
  ])
  expect(olderJson.prevCursor).toBeDefined()

  // Earliest page
  const oldestRes = await execSessions(rt, [
    'read',
    'paged-sess',
    '--before',
    olderJson.prevCursor!,
    '--limit',
    '10',
    '--json',
  ])
  expect(oldestRes.code, oldestRes.stderr).toBe(0)
  const oldestJson = JSON.parse(oldestRes.stdout) as {
    messages: Array<{ text: string }>
    prevCursor?: string
  }
  expect(oldestJson.messages.map((m) => m.text)).toEqual([
    'first user message for title',
    'answer one',
  ])
  expect(oldestJson.prevCursor).toBeUndefined()

  // Explicit rename takes precedence as both name and title
  await rt.sessions.rename('paged-sess', 'Explicit Name')
  const namedRes = await execSessions(rt, [
    'read',
    'paged-sess',
    '--limit',
    '1',
    '--json',
  ])
  expect(namedRes.code, namedRes.stderr).toBe(0)
  const namedJson = JSON.parse(namedRes.stdout) as {
    session: { name?: string; title?: string }
  }
  expect(namedJson.session.name).toBe('Explicit Name')
  expect(namedJson.session.title).toBe('Explicit Name')

  // Plain text output
  const plainRes = await execSessions(rt, [
    'read',
    'paged-sess',
    '--limit',
    '2',
  ])
  expect(plainRes.code, plainRes.stderr).toBe(0)
  expect(plainRes.stdout).toContain('Session: paged-sess (Explicit Name)')
  expect(plainRes.stdout).toContain(`Model: ${recentJson.session.model}`)
  expect(plainRes.stdout).toContain('Thinking: high')
  expect(plainRes.stdout).toContain('[user] third user turn')
  expect(plainRes.stdout).toContain('[assistant] answer three')
  expect(plainRes.stdout).toContain('Older messages available: --before ')

  // Missing session exits 1 with "not found" on stderr
  const missing = await execSessions(rt, ['read', 'does-not-exist', '--json'])
  expect(missing.code).toBe(1)
  expect(missing.stdout).toBe('')
  expect(missing.stderr).toContain('Session does-not-exist not found')

  // Existing 0-message blank standalone session (leafMessageId === null)
  await rt.sessions.create({
    id: 'blank-sess',
    driver: 'vela',
    projectId: null,
    location: { environment: 'local', cwd: root.path },
  })
  const blankJsonRes = await execSessions(rt, ['read', 'blank-sess', '--json'])
  expect(blankJsonRes.code, blankJsonRes.stderr).toBe(0)
  const blankJson = JSON.parse(blankJsonRes.stdout) as {
    session: { id: string; name?: string; title?: string; createdAt: string }
    messages: unknown[]
    prevCursor?: string
  }
  expect(blankJson.session.id).toBe('blank-sess')
  expect(blankJson.session.name).toBeUndefined()
  expect(blankJson.session.title).toBeUndefined()
  expect(blankJson.session.createdAt).toBeTruthy()
  expect(blankJson.messages).toEqual([])
  expect(blankJson.prevCursor).toBeUndefined()

  const blankPlainRes = await execSessions(rt, ['read', 'blank-sess'])
  expect(blankPlainRes.code, blankPlainRes.stderr).toBe(0)
  expect(blankPlainRes.stdout).toContain('Session: blank-sess')
  expect(blankPlainRes.stdout).toContain('(no messages)')

  // Ineligible Project and Lark sessions are refused
  const project = await rt.projects.create({ name: 'Proj', cwd: root.path })
  await rt.sessions.create({
    id: 'proj-read',
    driver: 'vela',
    projectId: project.id,
    location: { environment: 'local', cwd: root.path },
  })
  await rt.prompt('proj-read', { text: 'inside project' })
  await rt.waitForIdle('proj-read')

  const projRead = await execSessions(rt, ['read', 'proj-read', '--json'])
  expect(projRead.code).toBe(1)
  expect(projRead.stdout).toBe('')
  expect(projRead.stderr).toContain('unavailable in the CLI')

  await seedStandaloneSession(rt, 'lark-read', root.path, ['dm message'])
  await rt.bindings.upsert({
    channel: 'lark',
    externalId: 'ou_read_1',
    kind: 'direct',
    projectId: null,
    sessionId: 'lark-read',
    enabled: true,
  })
  const larkRead = await execSessions(rt, ['read', 'lark-read', '--json'])
  expect(larkRead.code).toBe(1)
  expect(larkRead.stdout).toBe('')
  expect(larkRead.stderr).toContain('unavailable in the CLI')
})

test('read omits Model line and reports Thinking separately when session has no model', async () => {
  const root = tempDir()
  dirs.push(root)

  const rt = createRuntime({ ephemeral: true })
  runtimes.push(rt)
  await rt.ready()

  await rt.sessions.create({
    id: 'no-model-sess',
    driver: 'vela',
    projectId: null,
    location: { environment: 'local', cwd: root.path },
  })

  const plainRes = await execSessions(rt, ['read', 'no-model-sess'])
  expect(plainRes.code, plainRes.stderr).toBe(0)
  expect(plainRes.stdout).toContain('Session: no-model-sess')
  expect(plainRes.stdout).not.toContain('Model:')
  expect(plainRes.stdout).toContain('Thinking: medium')
  expect(plainRes.stdout).toContain('(no messages)')
})

test('read propagates inspect and activity failures loudly instead of swallowing them', async () => {
  const root = tempDir()
  dirs.push(root)

  const rt = await createTestRuntime([fauxText('hello reply')])
  await seedStandaloneSession(rt, 'err-sess', root.path, ['hello prompt'])

  const inspectSpy = spyOn(rt.sessions, 'inspect').mockRejectedValueOnce(
    new Error('inspect boom'),
  )
  const inspectFail = await execSessions(rt, ['read', 'err-sess', '--json'])
  inspectSpy.mockRestore()
  expect(inspectFail.code).toBe(1)
  expect(inspectFail.stdout).toBe('')
  expect(inspectFail.stderr).toContain('inspect boom')

  const activitySpy = spyOn(rt.sessions, 'activity').mockRejectedValueOnce(
    new Error('activity boom'),
  )
  const activityFail = await execSessions(rt, ['read', 'err-sess', '--json'])
  activitySpy.mockRestore()
  expect(activityFail.code).toBe(1)
  expect(activityFail.stdout).toBe('')
  expect(activityFail.stderr).toContain('activity boom')

  const eventsSpy = spyOn(rt.events, 'list').mockRejectedValueOnce(
    new Error('events boom'),
  )
  const eventsFail = await execSessions(rt, ['read', 'err-sess', '--json'])
  eventsSpy.mockRestore()
  expect(eventsFail.code).toBe(1)
  expect(eventsFail.stdout).toBe('')
  expect(eventsFail.stderr).toContain('events boom')
})

test('read --json includes valid session.usage and post-reset notices with cap, filtering, and --before omission', async () => {
  const root = tempDir()
  dirs.push(root)
  const db = openDatabase({ path: ':memory:' })
  dbs.push(db)
  const rt = createRuntime({
    db,
    ephemeral: true,
    defaultModel: createFauxModel({
      responses: [fauxText('turn 1'), fauxText('turn 2'), fauxText('turn 3')],
    }),
    extensions: [
      (api) => {
        api.registerCommand('note', {
          handler: (args, ctx) => {
            const [level, ...rest] = args.split(' ')
            ctx.notify(
              rest.join(' '),
              (level as 'info' | 'warning' | 'error') || 'info',
            )
          },
        })
      },
    ],
  })
  runtimes.push(rt)
  await rt.ready()

  await seedStandaloneSession(rt, 'rich-sess', root.path, [
    'first prompt',
    'second prompt',
  ])

  // Without notices yet: usage is present (exact 3 fields, no totals) and notices is omitted
  const initialRes = await execSessions(rt, [
    'read',
    'rich-sess',
    '--recent',
    '--limit',
    '2',
    '--json',
  ])
  expect(initialRes.code, initialRes.stderr).toBe(0)
  const initialJson = JSON.parse(initialRes.stdout) as {
    session: {
      usage?: { tokens: number; contextWindow: number; percent: number }
    }
    prevCursor?: string
    notices?: unknown
  }
  expect(initialJson.session.usage).toBeDefined()
  expect(Object.keys(initialJson.session.usage!).sort()).toEqual([
    'contextWindow',
    'percent',
    'tokens',
  ])
  expect(initialJson.session.usage!.tokens).toBeGreaterThanOrEqual(0)
  expect(initialJson.session.usage!.contextWindow).toBeGreaterThan(0)
  expect(initialJson.session.usage!.percent).toBeGreaterThanOrEqual(0)
  expect(initialJson.notices).toBeUndefined()

  // Emit pre-reset notices via real extension command, then reset via sessions.reset()
  await rt.sessions.runCommand('rich-sess', '/note info before reset')
  await rt.sessions.reset('rich-sess')
  await rt.sessions.runCommand('rich-sess', '/note info after session reset')

  // Real non-navigation branch_changed (setLabel) must NOT clear notices
  await rt.prompt('rich-sess', { text: 'post reset turn' })
  await rt.waitForIdle('rich-sess')
  const tree = await rt.sessions.tree('rich-sess')
  const firstEntryId = tree.branch[0]!.id
  await rt.sessions.setLabel('rich-sess', firstEntryId, 'checkpoint')
  await rt.sessions.runCommand('rich-sess', '/note warning after label')

  const afterLabelRes = await execSessions(rt, ['read', 'rich-sess', '--json'])
  expect(afterLabelRes.code, afterLabelRes.stderr).toBe(0)
  const afterLabelJson = JSON.parse(afterLabelRes.stdout) as {
    notices?: Array<{
      seq: number
      level: 'info' | 'warning' | 'error'
      message: string
      createdAt: string
    }>
  }
  expect(afterLabelJson.notices?.map((n) => `${n.level}:${n.message}`)).toEqual(
    ['info:after session reset', 'warning:after label'],
  )
  expect(afterLabelJson.notices![0]!.seq).toBeLessThan(
    afterLabelJson.notices![1]!.seq,
  )
  expect(afterLabelJson.notices![0]!.createdAt).toBeTruthy()

  // Real navigation branch_changed (navigateTree) MUST clear prior notices
  await rt.sessions.navigateTree('rich-sess', firstEntryId)
  await rt.sessions.runCommand('rich-sess', '/note error after nav')

  const afterNavRes = await execSessions(rt, ['read', 'rich-sess', '--json'])
  expect(afterNavRes.code, afterNavRes.stderr).toBe(0)
  const afterNavJson = JSON.parse(afterNavRes.stdout) as {
    notices?: Array<{ level: string; message: string }>
  }
  expect(afterNavJson.notices?.map((n) => `${n.level}:${n.message}`)).toEqual([
    'error:after nav',
  ])

  // --before omits notices and does not even query events.list (while still returning session.usage)
  const eventsSpy = spyOn(rt.events, 'list')
  const beforeRes = await execSessions(rt, [
    'read',
    'rich-sess',
    '--before',
    '999999',
    '--json',
  ])
  expect(beforeRes.code, beforeRes.stderr).toBe(0)
  const beforeJson = JSON.parse(beforeRes.stdout) as {
    session: {
      usage?: { tokens: number; contextWindow: number; percent: number }
    }
    notices?: unknown
  }
  expect(beforeJson.session.usage).toBeDefined()
  expect(beforeJson.notices).toBeUndefined()
  expect(eventsSpy).not.toHaveBeenCalled()

  // Plain-text read also skips events.list
  const plainRes = await execSessions(rt, ['read', 'rich-sess'])
  expect(plainRes.code, plainRes.stderr).toBe(0)
  expect(eventsSpy).not.toHaveBeenCalled()
  eventsSpy.mockRestore()

  // Invalid inspect.usage values omit session.usage cleanly
  for (const badUsage of [
    { tokens: -1, contextWindow: 1000, percent: 0 },
    { tokens: 10, contextWindow: 0, percent: 0 },
    { tokens: 10, contextWindow: 1000, percent: -1 },
    { tokens: Number.NaN, contextWindow: 1000, percent: 0 },
    { tokens: 10, contextWindow: Number.POSITIVE_INFINITY, percent: 0 },
  ]) {
    const realInspect = rt.sessions.inspect.bind(rt.sessions)
    const inspectSpy = spyOn(rt.sessions, 'inspect').mockImplementationOnce(
      async (id, opts) => {
        const snap = await realInspect(id, opts)
        return {
          ...snap,
          usage: { ...snap.usage, ...badUsage },
        }
      },
    )
    const badRes = await execSessions(rt, ['read', 'rich-sess', '--json'])
    inspectSpy.mockRestore()
    expect(badRes.code, badRes.stderr).toBe(0)
    const badJson = JSON.parse(badRes.stdout) as {
      session: { usage?: unknown }
    }
    expect(badJson.session.usage).toBeUndefined()
  }

  // Cap at 50 most recent non-empty notices, filter blank messages, and handle >200 non-nav branch_changed after reset
  await rt.sessions.create({
    id: 'capped-sess',
    driver: 'vela',
    projectId: null,
    location: { environment: 'local', cwd: root.path },
  })
  appendDurableEvent(db, {
    sessionId: 'capped-sess',
    projectId: null,
    payload: { type: 'notify', level: 'info', message: 'stale pre-nav notice' },
  })
  appendDurableEvent(db, {
    sessionId: 'capped-sess',
    projectId: null,
    payload: { type: 'branch_changed', navigation: true },
  })
  for (let i = 1; i <= 205; i++) {
    appendDurableEvent(db, {
      sessionId: 'capped-sess',
      projectId: null,
      payload: { type: 'branch_changed', navigation: false },
    })
  }
  for (let i = 1; i <= 55; i++) {
    appendDurableEvent(db, {
      sessionId: 'capped-sess',
      projectId: null,
      payload: { type: 'notify', level: 'info', message: `notice-${i}` },
    })
  }
  // Trailing empty / whitespace-only notices must be skipped without reducing the 50 valid notices
  for (const empty of ['', '   ', '\n\t']) {
    appendDurableEvent(db, {
      sessionId: 'capped-sess',
      projectId: null,
      payload: { type: 'notify', level: 'warning', message: empty },
    })
  }

  const cappedRes = await execSessions(rt, [
    'read',
    'capped-sess',
    '--recent',
    '--json',
  ])
  expect(cappedRes.code, cappedRes.stderr).toBe(0)
  const cappedJson = JSON.parse(cappedRes.stdout) as {
    notices?: Array<{ seq: number; message: string }>
  }
  expect(cappedJson.notices).toHaveLength(50)
  expect(cappedJson.notices![0]!.message).toBe('notice-6')
  expect(cappedJson.notices![49]!.message).toBe('notice-55')
  for (let i = 1; i < cappedJson.notices!.length; i++) {
    expect(cappedJson.notices![i]!.seq).toBeGreaterThan(
      cappedJson.notices![i - 1]!.seq,
    )
  }
})

test('delete enforces --parent guard, idempotency on missing sessions, and CLI boundary', async () => {
  const root = tempDir()
  dirs.push(root)

  const rt = await createTestRuntime([
    fauxText('parent reply'),
    fauxText('project reply'),
    fauxText('lark reply'),
  ])

  await seedStandaloneSession(rt, 'parent-sess', root.path, ['parent turn'])
  const cloned = await rt.sessions.clone('parent-sess', {
    sessionId: 'child-sess',
  })
  expect(cloned.sessionId).toBe('child-sess')

  // Refuses deleting parent itself when --parent equals sessionId
  const selfDelete = await execSessions(rt, [
    'delete',
    'parent-sess',
    '--parent',
    'parent-sess',
    '--json',
  ])
  expect(selfDelete.code).toBe(1)
  expect(selfDelete.stdout).toBe('')
  expect(selfDelete.stderr).toContain('Refusing to delete parent session')
  expect(await rt.sessions.get('parent-sess')).toBeDefined()

  // Refuses deleting child when --parent does not match
  const mismatch = await execSessions(rt, [
    'delete',
    'child-sess',
    '--parent',
    'other-parent',
    '--json',
  ])
  expect(mismatch.code).toBe(1)
  expect(mismatch.stdout).toBe('')
  expect(mismatch.stderr).toContain(
    'Refusing to delete session child-sess: parent mismatch',
  )
  expect(await rt.sessions.get('child-sess')).toBeDefined()

  // Refuses deleting non-child session when --parent is given
  const noParent = await execSessions(rt, [
    'delete',
    'parent-sess',
    '--parent',
    'other-parent',
    '--json',
  ])
  expect(noParent.code).toBe(1)
  expect(noParent.stderr).toContain('parent mismatch')
  expect(await rt.sessions.get('parent-sess')).toBeDefined()

  // Succeeds when --parent matches cloned child's parentSessionId
  const okChild = await execSessions(rt, [
    'delete',
    'child-sess',
    '--parent',
    'parent-sess',
    '--json',
  ])
  expect(okChild.code, okChild.stderr).toBe(0)
  expect(JSON.parse(okChild.stdout)).toEqual({
    ok: true,
    deleted: true,
    sessionId: 'child-sess',
  })
  expect(await rt.sessions.get('child-sess')).toBeUndefined()
  expect(await rt.sessions.get('parent-sess')).toBeDefined()

  // Idempotent exit 0 when session is already missing
  const alreadyGone = await execSessions(rt, [
    'delete',
    'child-sess',
    '--parent',
    'parent-sess',
    '--json',
  ])
  expect(alreadyGone.code, alreadyGone.stderr).toBe(0)
  expect(JSON.parse(alreadyGone.stdout)).toEqual({
    ok: true,
    deleted: false,
    alreadyGone: true,
    sessionId: 'child-sess',
  })

  // Refuses deleting Project and Lark sessions and leaves them intact
  const project = await rt.projects.create({ name: 'KeepMe', cwd: root.path })
  await rt.sessions.create({
    id: 'proj-del',
    driver: 'vela',
    projectId: project.id,
    location: { environment: 'local', cwd: root.path },
  })
  await rt.prompt('proj-del', { text: 'keep project' })
  await rt.waitForIdle('proj-del')

  const projDel = await execSessions(rt, ['delete', 'proj-del', '--json'])
  expect(projDel.code).toBe(1)
  expect(projDel.stdout).toBe('')
  expect(projDel.stderr).toContain('unavailable in the CLI')
  expect(await rt.sessions.get('proj-del')).toBeDefined()

  await seedStandaloneSession(rt, 'lark-del', root.path, ['keep lark'])
  await rt.bindings.upsert({
    channel: 'lark',
    externalId: 'ou_del_1',
    kind: 'direct',
    projectId: null,
    sessionId: 'lark-del',
    enabled: true,
  })
  const larkDel = await execSessions(rt, ['delete', 'lark-del', '--json'])
  expect(larkDel.code).toBe(1)
  expect(larkDel.stdout).toBe('')
  expect(larkDel.stderr).toContain('unavailable in the CLI')
  expect(await rt.sessions.get('lark-del')).toBeDefined()

  // Refuses deleting a non-Vela standalone session before calling sessions.get
  rt.registerDriver({
    name: 'custom-other',
    capabilities: {
      approval: false,
      steer: false,
      recovery: 'turn',
      executionEnv: 'self',
    },
    runTurn: async () => ({ status: 'completed' }),
  })
  await rt.sessions.create({
    id: 'external-other-del',
    driver: 'custom-other',
    projectId: null,
    location: { environment: 'local', cwd: root.path },
  })
  const getSpy = spyOn(rt.sessions, 'get')
  const extDel = await execSessions(rt, [
    'delete',
    'external-other-del',
    '--json',
  ])
  expect(extDel.code).toBe(1)
  expect(extDel.stdout).toBe('')
  expect(extDel.stderr).toContain('unavailable in the CLI')
  expect(getSpy).not.toHaveBeenCalled()
  getSpy.mockRestore()
  expect(await rt.sessions.get('external-other-del')).toBeDefined()

  // Deletes standalone session without --parent (plain text) and without force: true
  const deleteSpy = spyOn(rt.sessions, 'delete')
  const plainDel = await execSessions(rt, ['delete', 'parent-sess'])
  expect(plainDel.code, plainDel.stderr).toBe(0)
  expect(plainDel.stdout).toBe('Deleted session parent-sess\n')
  expect(deleteSpy).toHaveBeenCalledWith('parent-sess')
  deleteSpy.mockRestore()
  expect(await rt.sessions.get('parent-sess')).toBeUndefined()
})

test('delete preserves lossless dirty-worktree guard and never forces worktree removal', async () => {
  const root = tempDir()
  dirs.push(root)
  const repo = join(realpathSync(root.path), 'repo')
  mkdirSync(repo)
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      [
        '-C',
        repo,
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@example.invalid',
        ...args,
      ],
      { encoding: 'utf8' },
    ).trim()
  git('init', '-q', '-b', 'main')
  git('commit', '--allow-empty', '-qm', 'initial')

  const owner = join(root.path, 'owner')
  mkdirSync(owner)
  writeFileSync(
    join(owner, 'config.json'),
    JSON.stringify({ worktreeBasePath: join(root.path, 'trees') }),
  )
  const rt = createRuntime({
    agentDir: owner,
    offline: true,
    defaultModel: createFauxModel({ responses: [fauxText('worktree reply')] }),
  })
  runtimes.push(rt)
  await rt.ready()

  await rt.sessions.create({
    id: 'wt-standalone',
    driver: 'vela',
    projectId: null,
    location: { environment: 'local', cwd: repo },
  })
  await rt.prompt('wt-standalone', { text: 'work in tree', worktree: true })
  await rt.waitForIdle('wt-standalone')

  const record = await rt.sessions.get('wt-standalone')
  expect(record?.worktreeId).toBeTruthy()
  const worktreeCwd = record?.location?.cwd
  expect(worktreeCwd).toBeTruthy()
  const dirtyFile = join(worktreeCwd!, 'uncommitted.txt')
  writeFileSync(dirtyFile, 'keep my uncommitted work\n')

  const deleteSpy = spyOn(rt.sessions, 'delete')
  const res = await execSessions(rt, ['delete', 'wt-standalone', '--json'])
  expect(deleteSpy).toHaveBeenCalledWith('wt-standalone')
  deleteSpy.mockRestore()

  expect(res.code).toBe(1)
  expect(res.stdout).toBe('')
  expect(res.stderr.trim().length).toBeGreaterThan(0)
  expect(existsSync(dirtyFile)).toBe(true)
  expect(await rt.sessions.get('wt-standalone')).toBeDefined()
}, 15_000)

test('CLI spawn supports -- flag terminator and vela sessions list|read|delete over daemon IPC', async () => {
  const root = tempDir()
  dirs.push(root)
  const agentDir = join(root.path, 'agent')
  const extDir = join(agentDir, 'extensions')
  mkdirSync(extDir, { recursive: true })
  writeFileSync(
    join(extDir, 'notice-test.ts'),
    `export default function (api) {
      api.registerCommand('emitnotice', {
        handler: (args, ctx) => ctx.notify(args, 'warning'),
      })
    }\n`,
  )
  const socketPath = join(root.path, 'ipc.sock')
  const mainTs = join(import.meta.dir, '../../../src/cli/main.ts')
  const server = await startDaemonServer({
    agentDir,
    socketPath,
    hostEnv: {},
    enableWebhooks: false,
    enableLark: false,
    defaultModel: createFauxModel({
      responses: [fauxText('mock dash reply')],
    }),
  })
  const baseEnv: Record<string, string | undefined> = {
    PATH: process.env.PATH,
    HOME: root.path,
    VELA_DIR: agentDir,
    VELA_TEST_ROOT: root.path,
    VELA_DAEMON_SOCKET: socketPath,
    VELA_OFFLINE: '1',
    VELA_SKIP_VERSION_CHECK: '1',
  }

  const runCli = async (argv: string[]) => {
    const child = Bun.spawn([process.execPath, mainTs, ...argv], {
      cwd: root.path,
      env: baseEnv,
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      child.stdout.text(),
      child.stderr.text(),
    ])
    return { code, stdout, stderr }
  }

  try {
    // --help works without touching daemon
    const help = await runCli(['sessions', '--help'])
    expect(help.code, help.stderr).toBe(0)
    expect(help.stdout).toContain('vela sessions list')

    // -- flag terminator passes -foo --bar as prompt text
    const promptRes = await runCli([
      '-p',
      '--session',
      'dash-prompt-sess',
      '--',
      '-foo --bar',
    ])
    expect(promptRes.code, promptRes.stderr).toBe(0)
    expect(promptRes.stdout.trim()).toBe('mock dash reply')

    // sessions list without --cwd round-trips over daemon IPC with pure JSON stdout
    const listRes = await runCli(['sessions', 'list', '--json'])
    expect(listRes.code, listRes.stderr).toBe(0)
    const listJson = JSON.parse(listRes.stdout) as {
      sessions: Array<{ id: string; firstMessage: string }>
    }
    const found = listJson.sessions.find((s) => s.id === 'dash-prompt-sess')
    expect(found).toBeDefined()
    expect(found?.firstMessage).toBe('-foo --bar')

    // Emit a durable notify event through the daemon and verify read --json surfaces usage + notices over IPC
    await server.runtime.sessions.runCommand(
      'dash-prompt-sess',
      '/emitnotice daemon notice',
    )

    // sessions read returns pure JSON with the persisted -foo --bar message, usage, and post-reset notices
    const readRes = await runCli([
      'sessions',
      'read',
      'dash-prompt-sess',
      '--recent',
      '--json',
    ])
    expect(readRes.code, readRes.stderr).toBe(0)
    const readJson = JSON.parse(readRes.stdout) as {
      session: {
        id: string
        title?: string
        usage?: { tokens: number; contextWindow: number; percent: number }
      }
      messages: Array<{ role: string; text: string }>
      notices?: Array<{
        seq: number
        level: string
        message: string
        createdAt: string
      }>
    }
    expect(readJson.session.id).toBe('dash-prompt-sess')
    expect(readJson.session.title).toBe('-foo --bar')
    expect(readJson.session.usage?.contextWindow).toBeGreaterThan(0)
    expect(readJson.messages.some((m) => m.text === '-foo --bar')).toBe(true)
    expect(readJson.notices).toHaveLength(1)
    expect(readJson.notices![0]).toMatchObject({
      level: 'warning',
      message: 'daemon notice',
    })
    expect(readJson.notices![0]!.createdAt).toBeTruthy()

    // sessions delete removes the session via daemon IPC
    const delRes = await runCli([
      'sessions',
      'delete',
      'dash-prompt-sess',
      '--json',
    ])
    expect(delRes.code, delRes.stderr).toBe(0)
    expect(JSON.parse(delRes.stdout)).toEqual({
      ok: true,
      deleted: true,
      sessionId: 'dash-prompt-sess',
    })
  } finally {
    await server.close()
  }
}, 15_000)
