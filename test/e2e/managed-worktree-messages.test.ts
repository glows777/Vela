import { afterEach, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import {
  cleanupTestVelas,
  createTestVela,
  fauxText,
  tempDir,
} from '@glows777/vela/testing'
import { toDesktopMessage } from '../../apps/desktop/src/main/runtime-history.ts'
import { openDatabase } from '../../packages/vela/src/db/index.ts'
import { readProjectSessionMessages } from '../../packages/vela/src/runtime/control-ops.ts'

let dir: ReturnType<typeof tempDir>
afterEach(async () => {
  try {
    await cleanupTestVelas()
  } finally {
    dir?.cleanup()
  }
}, 30000)

test('a managed child commits and exports the human input and replays its original checkout to the model', async () => {
  dir = tempDir()
  const t = createTestVela({
    cwd: dir.path,
    responses: [fauxText('Received.')],
    extensions: [
      (api) => {
        api.on('input', (event) => ({
          action: 'transform',
          text: `From input hook: ${event.text}`,
        }))
      },
    ],
    files: {
      '.vela-data/config.json': JSON.stringify({
        worktreeBasePath: join(dir.path, 'trees'),
      }),
    },
  })
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim()
  git(t.cwd, 'init', '-q', '-b', 'main')
  git(
    t.cwd,
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.invalid',
    'commit',
    '--allow-empty',
    '-qm',
    'initial',
  )
  await t.ready()
  const project = await t.runtime.projects.getByCwd(t.cwd)
  const child = await t.runtime.sessions.create({
    projectId: project!.id,
    kind: 'work',
  })
  const tree = await t.runtime.worktrees.get(child.worktreeId!)
  const text = 'Review line one.\n\nKeep line two.'
  await t.runtime.prompt(child.id, { text, clientMessageId: 'from-desktop' })
  await t.runtime.waitForIdle(child.id)
  const first = t.model.calls[0]!
  const prefix = '[Managed worktree] '
  const context = JSON.parse(
    first.lastUserText.split('\n\n')[0]!.slice(prefix.length),
  )
  expect(context).toMatchObject({
    worktreeId: tree!.id,
    cwd: tree!.path,
    branch: tree!.branch,
    status: 'active',
    head: git(t.cwd, 'rev-parse', 'HEAD'),
    currentBranch: tree!.branch,
  })
  expect(first.lastUserText).toEndWith(`\n\nFrom input hook: ${text}`)
  expect(first.system).not.toContain(tree!.path)
  const page = await t.runtime.sessions.messages({ sessionId: child.id })
  const user = page.messages.find(
    (row) => row.kind === 'message' && row.role === 'user',
  )!
  expect(user).toMatchObject({
    text,
    content: text,
    clientMessageIds: ['from-desktop'],
  })
  expect(toDesktopMessage(user)?.text).toBe(text)
  const sessions = t.runtime.sessions
  const inspection = await sessions.inspect(child.id)
  const treeView = await sessions.tree(child.id)
  for (const view of [
    inspection.entries,
    inspection.branch,
    treeView,
    await sessions.navigateTree(child.id, treeView.leafId!),
  ]) {
    expect(JSON.stringify(view)).not.toContain('managedWorktreeModelText')
    expect(JSON.stringify(view)).not.toContain(prefix)
  }
  const db = openDatabase({ path: join(t.dataDir, 'vela.db'), readonly: true })
  try {
    expect(
      db.get<{ text: string }>(
        "SELECT json_extract(content_json, '$.content') AS text FROM vela_messages WHERE session_id = ? AND id = ?",
        child.id,
        user.id,
      )?.text,
    ).toBe(text)
  } finally {
    db.close()
  }
  expect(
    t.eventsOf('message_committed').find((event) => event.messageId === user.id)
      ?.message.content,
  ).toBe(text)
  for (const format of ['html', 'jsonl'] as const) {
    const path = await t.runtime.sessions.export(
      child.id,
      format,
      join(t.cwd, `history.${format}`),
    )
    const exported = await Bun.file(path).text()
    expect(exported).not.toContain(prefix)
    if (format === 'jsonl') {
      const entry = exported
        .trimEnd()
        .split('\n')
        .map((line) => JSON.parse(line))
        .find((entry) => entry.id === user.id)
      expect(entry.message.content).toBe(text)
    } else expect(exported).toContain(`<div class="text">${text}</div>`)
  }
  await t.cleanup()
  const resumed = createTestVela({
    cwd: t.cwd,
    dataDir: t.dataDir,
    responses: [fauxText('Done.')],
  })
  await resumed.ready()
  git(tree!.path, 'switch', '-qc', 'review')
  await resumed.runtime.prompt(child.id, { text: 'Continue.' })
  await resumed.runtime.waitForIdle(child.id)
  const next = resumed.model.calls[0]!
  expect(next.system).toBe(first.system)
  expect(next.lastUserText).toContain('"currentBranch":"review"')
  expect(JSON.stringify(next.prompt)).toContain(
    JSON.stringify(first.lastUserText),
  )
}, 30000)

test('legacy checkout headers stay out of first and last previews, navigation and session_read', async () => {
  const t = createTestVela({ responses: [fauxText('reply')] })
  await t.run('human question')
  const sessions = t.runtime.sessions
  const id = t.sessionId
  const user = (await sessions.branchInfo(id)).entries[0]!
  const db = openDatabase({ path: join(t.dataDir, 'vela.db') })
  try {
    const header =
      '[Managed worktree] {"worktreeId":"old","cwd":"/old","branch":"old","status":"active"}'
    db.run(
      'UPDATE vela_messages SET content_json=?, details_json=? WHERE session_id=? AND id=?',
      JSON.stringify({ role: 'user', content: header + '\n\nhuman question' }),
      JSON.stringify({ inboxEventIds: ['input'] }),
      id,
      user.id,
    )
    const nav = await sessions.navigateTree(id, user.id, { exact: true })
    expect(nav.branch[0]).toMatchObject({
      message: { content: 'human question' },
    })
    expect(
      (await sessions.listSummaries()).find((s) => s.id === id),
    ).toMatchObject({
      firstMessage: 'human question',
      lastMessage: 'human question',
    })
    expect(
      readProjectSessionMessages(db, {
        callerSessionId: id,
        targetSessionId: id,
      }).messages.map((m) => m.text),
    ).toEqual(['human question'])
  } finally {
    db.close()
  }
})

test('legacy checkout headers are hidden on history, export and event catch-up while literal input and model replay survive', async () => {
  dir = tempDir()
  const t = createTestVela({
    cwd: dir.path,
    responses: [fauxText('Received.'), fauxText('Received.')],
  })
  const header =
    '[Managed worktree] {"worktreeId":"old-id","cwd":"/previous/checkout","branch":"vela/old","status":"active"}'
  const literal = `${header}\n\nI pasted this header myself.`
  await t.run(literal)
  await t.run('/quoted')
  const legacy = t
    .eventsOf('message_committed')
    .find((event) => event.message.content === '/quoted')!
  const modelText = `${header}\n\nExpanded template body.`
  // Re-create the on-disk message and event written before the fix, including an inline attachment.
  const image = { type: 'image', data: 'AQID', mimeType: 'image/png' }
  const oldMessage = {
    role: 'user',
    content: [{ type: 'text', text: modelText }, image],
  }
  const visible = [{ type: 'text', text: '/quoted' }, image]
  const db = openDatabase({ path: join(t.dataDir, 'vela.db') })
  try {
    db.run(
      'UPDATE vela_messages SET content_json = ? WHERE session_id = ? AND id = ?',
      JSON.stringify(oldMessage),
      t.sessionId,
      legacy.messageId,
    )
    db.run(
      "UPDATE events SET payload_json = json_set(payload_json, '$.message', json(?)) WHERE seq = ?",
      JSON.stringify(oldMessage),
      legacy.seq,
    )
  } finally {
    db.close()
  }
  await t.cleanup()
  const restored = createTestVela({
    cwd: dir.path,
    responses: [fauxText('Done.')],
  })
  await restored.ready()
  const sessionId = restored.sessionId
  const { messages } = await restored.runtime.sessions.messages({ sessionId })
  expect(
    messages.filter((row) => row.role === 'user').map((row) => row.content),
  ).toEqual([literal, visible])
  const entries = (
    await Bun.file(
      await restored.runtime.sessions.export(
        sessionId,
        'jsonl',
        join(dir.path, 'old.jsonl'),
      ),
    ).text()
  )
    .trimEnd()
    .split('\n')
    .map((line) => JSON.parse(line))
  expect(
    entries.find((entry) => entry.id === legacy.messageId).message.content,
  ).toEqual(visible)
  const html = await Bun.file(
    await restored.runtime.sessions.export(
      sessionId,
      'html',
      join(dir.path, 'old.html'),
    ),
  ).text()
  expect(html).toContain('<div class="text">/quoted</div>')
  expect(html).not.toContain('Expanded template body.')
  const events = await restored.runtime.events.list({
    sessionId,
    afterSeq: legacy.seq - 1,
    limit: 1,
  })
  expect(events[0]).toMatchObject({
    type: 'message_committed',
    message: { content: visible },
  })
  await restored.run('Continue.')
  const prompt = JSON.stringify(restored.model.calls[0]!.prompt)
  expect(prompt).toContain(JSON.stringify(modelText))
  expect(prompt).toContain(JSON.stringify(literal))
}, 30000)
