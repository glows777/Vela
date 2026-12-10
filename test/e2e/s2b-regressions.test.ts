import { afterEach, expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { openDatabase } from '../../packages/vela/src/db/sqlite.ts'
import type { ExtensionAPI } from '../../packages/vela/src/driver/extensions/types.ts'
import { SessionStore } from '../../packages/vela/src/driver/session/index.ts'
import { prepareSeedBranch } from '../../packages/vela/src/driver/session/seed-clone.ts'
import type { ExecutionEnv } from '../../packages/vela/src/index.ts'
import {
  createFauxModel,
  fauxHang,
  fauxText,
  fauxToolCall,
} from '../../packages/vela/src/testing/core/index.ts'
import { cleanupTestVelas, createTestVela, tempDir } from '../support/vela.ts'

afterEach(cleanupTestVelas)

test('SQLite /tree labels update in place, /fork preserves ancestry, and list/listSummaries/archive work end to end', async () => {
  const t = createTestVela({
    responses: [
      fauxText('a1', { usage: { input: 50, output: 10 } }),
      fauxText('a2', { usage: { input: 60, output: 12 } }),
      fauxText('forked-reply'),
    ],
    generate: [
      fauxText(
        '## Goal\nSummary\n\n## Constraints & Preferences\n- (none)\n\n## Progress\n### Done\n- [x] Done\n### In Progress\n- [ ] (none)\n### Blocked\n- (none)\n\n## Key Decisions\n- (none)\n\n## Next Steps\n1. None\n\n## Critical Context\n- none',
      ),
    ],
  })
  await t.run('first question')
  await t.run('second question')

  const treeBefore = await t.runtime.sessions.tree(t.sessionId)
  const entries = treeBefore.entries
  const target = entries.find(
    (e) => e.type === 'message' && JSON.stringify(e).includes('first question'),
  )!
  const beforeCount = entries.length
  await t.runtime.sessions.setLabel(t.sessionId, target.id, 'milestone-1')
  expect((await t.runtime.sessions.tree(t.sessionId)).entries).toHaveLength(
    beforeCount,
  )

  const db = openDatabase({ path: join(t.dataDir, 'vela.db') })
  try {
    expect(
      db.get<{ label: string | null }>(
        'SELECT label FROM vela_messages WHERE id = ?',
        target.id,
      )?.label,
    ).toBe('milestone-1')

    // Fork into new session
    const secondUser = entries.find(
      (e) =>
        e.type === 'message' && JSON.stringify(e).includes('second question'),
    )!
    const forked = await t.runtime.sessions.fork(t.sessionId, secondUser.id, {
      sessionId: 'branched',
    })
    expect(forked.sessionId).toBe('branched')
    await t.runtime.prompt('branched', { text: 'in fork' })
    await t.runtime.waitForIdle('branched')

    expect(
      db.get<{ parent_session_id: string | null }>(
        'SELECT parent_session_id FROM sessions WHERE id = ?',
        'branched',
      )?.parent_session_id,
    ).toBe('default')

    // list / summaries / archive
    expect((await t.runtime.sessions.list()).map((s) => s.id).sort()).toEqual([
      'branched',
      'default',
    ])
    expect(
      (await t.runtime.sessions.listSummaries()).map((s) => s.id).sort(),
    ).toEqual(['branched', 'default'])
    db.run("UPDATE sessions SET archived = 1 WHERE id = 'branched'")
    expect((await t.runtime.sessions.list()).map((s) => s.id)).toEqual([
      'default',
    ])
    expect(
      (await t.runtime.sessions.list({ includeArchived: true }))
        .map((s) => s.id)
        .sort(),
    ).toEqual(['branched', 'default'])

    // usage_records kinds: main + summary
    await t.runtime.sessions.compact(t.sessionId)
    const kinds = db
      .all<{ kind: string }>('SELECT DISTINCT kind FROM usage_records')
      .map((r) => r.kind)
      .sort()
    expect(kinds).toEqual(['main', 'summary'])

    // --export / export html from SQLite
    const htmlPath = join(t.cwd, 'export.html')
    await t.runtime.sessions.export(t.sessionId, 'html', htmlPath, t.cwd)
    expect(readFileSync(htmlPath, 'utf8')).toContain('first question')

    expect(
      (await t.runtime.sessions.tree(t.sessionId)).tree[0]!.entry.label,
    ).toBe('milestone-1')
    const reopened = createTestVela({ cwd: t.cwd })
    await reopened.ready()
    expect(
      (await reopened.runtime.sessions.tree(reopened.sessionId)).tree[0]!.entry
        .label,
    ).toBe('milestone-1')
  } finally {
    db.close()
  }
})

test('!cmd sanitizes ANSI sequences and carriage returns, and mid-stream abort marks include_in_context=0', async () => {
  const t = createTestVela({
    responses: [
      fauxText('ok'),
      fauxHang('partial answer before abort'),
      fauxText('after abort'),
    ],
  })
  await t.ready()
  const bash = await t.runtime.sessions.execBash(
    t.sessionId,
    "printf 'line1\\x1b[31mred\\x1b[0m\\rline2\\n'",
  )
  expect(bash.output).not.toContain('\x1b')
  expect(bash.output).not.toContain('\r')
  await t.run('describe bash')
  expect(t.model.calls[0]!.lastUserText).not.toContain('\x1b')

  const aborted = t.run('hang now')
  while (!t.streamedText().includes('partial answer')) await Bun.sleep(1)
  await t.runtime.stop(t.sessionId)
  await aborted

  const db = openDatabase({ path: join(t.dataDir, 'vela.db'), readonly: true })
  try {
    const row = db.get<{
      include_in_context: number
      stop_reason: string | null
    }>(
      "SELECT include_in_context, stop_reason FROM vela_messages WHERE session_id = 'default' ORDER BY seq DESC LIMIT 1",
    )
    expect(row?.stop_reason).toBe('aborted')
    expect(row?.include_in_context).toBe(0)
  } finally {
    db.close()
  }

  await t.run('next question')
  expect(JSON.stringify(t.model.calls.at(-1)!.prompt)).not.toContain(
    'partial answer before abort',
  )
})

test('R1 #10/#12/#14/#15: spill confinement + remote copy, fork/clone rejects waiting_human, root leaf_message_id NULL persists, per-entry choice & details round-trip', async () => {
  // R1 #14: navigateTree to first user message persists leaf_message_id = NULL across resume
  const tLeaf = createTestVela({
    responses: [fauxText('first reply')],
  })
  await tLeaf.run('first prompt')
  const firstUser = (await tLeaf.runtime.sessions.tree(tLeaf.sessionId))
    .entries[0]!
  const nav = await tLeaf.runtime.sessions.navigateTree(
    tLeaf.sessionId,
    firstUser.id,
  )
  expect(nav.editorText).toBe('first prompt')
  expect((await tLeaf.runtime.sessions.tree(tLeaf.sessionId)).leafId).toBeNull()
  const reopenedLeaf = createTestVela({ cwd: tLeaf.cwd })
  await reopenedLeaf.ready()
  expect(
    (await reopenedLeaf.runtime.sessions.tree(reopenedLeaf.sessionId)).leafId,
  ).toBeNull()
  expect(reopenedLeaf.messages).toHaveLength(0)

  // R1 #15: per-entry model & thinkingLevel persist across resume for fork, without leaking _choice, plus primitive details round-trip
  const m1 = createFauxModel({
    modelId: 'm1',
    responses: [fauxText('m1 reply')],
  })
  const m2 = createFauxModel({
    modelId: 'm2',
    responses: [fauxText('m2 reply')],
  })
  const switchProviders = {
    switch: {
      models: [{ id: 'm1' }, { id: 'm2' }],
      createModel: (id: string) => (id === 'm1' ? m1 : m2),
    },
  }
  const choiceDir = tempDir('vela-r1-choice-')
  try {
    const tChoice = createTestVela({
      cwd: choiceDir.path,
      model: 'switch/m1',
      providers: switchProviders,
      thinkingLevel: 'low',
    })
    await tChoice.ready()
    await tChoice.runtime.sessions.setModel(tChoice.sessionId, 'switch/m1')
    await tChoice.runtime.sessions.setThinkingLevel(tChoice.sessionId, 'high')
    await tChoice.run('turn 1 high')
    await tChoice.runtime.sessions.setModel(tChoice.sessionId, 'switch/m2')
    await tChoice.runtime.sessions.setThinkingLevel(tChoice.sessionId, 'off')
    await tChoice.run('turn 2 off')

    const choiceDb = openDatabase({ path: join(tChoice.dataDir, 'vela.db') })
    try {
      const store = new SessionStore(tChoice.sessionId, choiceDb)
      await store.loadSaved()
      store.appendCustomMessage(
        { role: 'user', content: 'custom note' },
        {
          customType: 'note',
          display: true,
          details: ['tag-1', 'tag-2'],
        },
      )
      await store.flush()
    } finally {
      choiceDb.close()
    }
    await tChoice.cleanup()

    const resumedChoice = createTestVela({
      cwd: choiceDir.path,
      model: 'switch/m1',
      providers: switchProviders,
    })
    await resumedChoice.ready()
    const resumedEntries = (
      await resumedChoice.runtime.sessions.tree(resumedChoice.sessionId)
    ).entries
    // _choice must never leak onto visible entry details
    for (const e of resumedEntries) {
      if (e.type === 'message') {
        expect(
          (e.details as Record<string, unknown> | undefined)?._choice,
        ).toBeUndefined()
      }
    }
    const customLoaded = resumedEntries.find(
      (e) => e.type === 'custom_message',
    )!
    expect(customLoaded.type).toBe('custom_message')
    if (customLoaded.type === 'custom_message') {
      expect(customLoaded.details).toEqual(['tag-1', 'tag-2'])
    }
    const turn2User = resumedEntries.find(
      (e) => e.type === 'message' && JSON.stringify(e).includes('turn 2 off'),
    )!
    const forkedChoice = await resumedChoice.runtime.sessions.fork(
      resumedChoice.sessionId,
      turn2User.id,
      { sessionId: 'fork-branch1-choice' },
    )
    expect(forkedChoice.sessionId).toBe('fork-branch1-choice')
    const forkDb = openDatabase({
      path: join(resumedChoice.dataDir, 'vela.db'),
      readonly: true,
    })
    try {
      const forkChoiceRow = forkDb.get<{ choice_json: string | null }>(
        "SELECT choice_json FROM vela_messages WHERE session_id = 'fork-branch1-choice' AND choice_json IS NOT NULL ORDER BY seq DESC LIMIT 1",
      )
      expect(JSON.parse(forkChoiceRow?.choice_json ?? '{}')).toEqual({
        model: 'switch/m1',
        thinkingLevel: 'high',
      })
    } finally {
      forkDb.close()
    }
    await resumedChoice.cleanup()
  } finally {
    choiceDir.cleanup()
  }

  // A parked owner blocks every fork until the decision is resolved, including a clean prefix.
  const tApp = createTestVela({
    extensions: [
      function appExt(api: ExtensionAPI) {
        api.registerTool({
          name: 'danger',
          description: 'danger',
          inputSchema: z.object({}),
          execute: async () => 'done',
        })
        api.on('tool_call', (ev) => {
          if (ev.toolName === 'appExt_danger')
            return { approval: { summary: 'Confirm danger' } }
        })
      },
    ],
    responses: [
      fauxText('safe reply'),
      fauxToolCall('appExt_danger', {}),
      fauxText('settled'),
    ],
  })
  await tApp.run('safe turn')
  await tApp.run('unsafe turn')
  const appTree = await tApp.runtime.sessions.tree(tApp.sessionId)
  const unsafeUser = appTree.entries.find(
    (e) => e.type === 'message' && JSON.stringify(e).includes('unsafe turn'),
  )!
  await expect(
    tApp.runtime.sessions.clone(tApp.sessionId, { sessionId: 'bad-clone' }),
  ).rejects.toThrow(/unresolved|awaiting-approval/i)
  await expect(
    tApp.runtime.sessions.fork(tApp.sessionId, appTree.leafId!, {
      position: 'at',
      sessionId: 'bad-fork',
    }),
  ).rejects.toThrow(/unresolved|awaiting-approval/i)
  await expect(
    tApp.runtime.sessions.fork(tApp.sessionId, unsafeUser.id),
  ).rejects.toThrow(/human decision/i)
  const [decision] = await tApp.runtime.approvals.list(tApp.sessionId)
  await tApp.runtime.approvals.resolve({
    approvalId: decision!.id,
    decision: 'denied',
  })
  await tApp.runtime.waitForIdle(tApp.sessionId)
  const cleanFork = await tApp.runtime.sessions.fork(
    tApp.sessionId,
    unsafeUser.id,
    {
      position: 'before',
      sessionId: 'clean-before-wait',
    },
  )
  expect(cleanFork.cancelled).toBe(false)

  // R1 #10: local spill confinement ignores outside files/symlinks; remote copy uses ExecutionEnv
  const tmp = mkdtempSync(join(tmpdir(), 'vela-spill-sec-'))
  try {
    const parentSpillDir = join(tmp, 'parent-spill')
    const targetSpillDir = join(tmp, 'target-spill')
    const secretFile = join(tmp, 'host-secret.txt')
    const escapedLink = join(parentSpillDir, 'escape-link.txt')
    const validFile = join(parentSpillDir, 'valid-out.txt')
    mkdirSync(parentSpillDir, { recursive: true })
    writeFileSync(secretFile, 'TOP_SECRET_KEY')
    writeFileSync(validFile, 'VALID_SPILL')
    symlinkSync(secretFile, escapedLink)

    const db = openDatabase({ path: join(tmp, 'spill.db') })
    const pStore = new SessionStore('parent', db)
    const cStore = new SessionStore('child', db)
    const branch = [
      pStore.appendBashExecution({
        type: 'bash_execution',
        command: 'cat',
        output: 'prev',
        cancelled: false,
        truncated: true,
        fullOutputPath: validFile,
      }),
      pStore.appendBashExecution({
        type: 'bash_execution',
        command: 'sec',
        output: 'sec',
        cancelled: false,
        truncated: true,
        fullOutputPath: secretFile,
      }),
      pStore.appendBashExecution({
        type: 'bash_execution',
        command: 'lnk',
        output: 'lnk',
        cancelled: false,
        truncated: true,
        fullOutputPath: escapedLink,
      }),
    ]
    const preparedLocal = await prepareSeedBranch({
      db,
      branch,
      parentId: 'parent',
      targetId: cStore.id,
      targetBlobs: cStore.blobs,
      resolveEnv: async () => {
        throw new Error('local fork must not resolve remote env')
      },
      parentSpillDir,
      spillDir: targetSpillDir,
    })
    expect(existsSync(join(targetSpillDir, 'valid-out.txt'))).toBe(true)
    expect(existsSync(join(targetSpillDir, 'host-secret.txt'))).toBe(false)
    expect(existsSync(join(targetSpillDir, 'escape-link.txt'))).toBe(false)
    expect(preparedLocal.spillRewrites.size).toBe(1)

    // Remote ExecutionEnv copy
    let wroteRemote = false
    const fakeRemoteEnv = {
      id: 'remote:ssh',
      cwd: '/remote',
      openBinaryReader: async (p: string) => ({
        ok: p === '/remote/spill.txt',
        value: {
          info: async () => ({ ok: true, value: { kind: 'file', size: 6 } }),
          read: async () => ({
            ok: true,
            value: new TextEncoder().encode('REMOTE'),
          }),
          close: async () => {},
        },
        error: { code: 'not_found' },
      }),
      createTempFile: async () => ({
        ok: true,
        value: '/remote/new-spill.txt',
      }),
      writeFile: async () => {
        wroteRemote = true
        return { ok: true, value: undefined }
      },
    } as unknown as ExecutionEnv
    const preparedRemote = await prepareSeedBranch({
      db,
      branch: [
        {
          ...branch[0]!,
          id: 'r1',
          fullOutputPath: '/remote/spill.txt',
        },
      ],
      parentId: 'parent',
      targetId: cStore.id,
      targetBlobs: cStore.blobs,
      resolveEnv: async () => fakeRemoteEnv,
      parentLocation: { environment: 'docker', cwd: '/remote' },
      targetLocation: { environment: 'docker', cwd: '/remote' },
    })
    expect(wroteRemote).toBe(true)
    expect(preparedRemote.spillRewrites.get('/remote/spill.txt')).toBe(
      '/remote/new-spill.txt',
    )
    db.close()
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('R2 #9/#10/#12/#13: cross-env spill clone after relocate, ephemeralSessions memory persistence, open override & tree model/thinking restore, and custom_message details', async () => {
  // #10: ephemeralSessions: true uses in-memory SQLite without writing session DB to disk
  const tmpFile = mkdtempSync(join(tmpdir(), 'vela-r2-e2e-'))
  try {
    const tEph = createTestVela({
      cwd: tmpFile,
      dataDir: tmpFile,
      ephemeralSessions: true,
      responses: [fauxText('ephemeral reply')],
    })
    await tEph.run('hello ephemeral')
    const ephSnap = await tEph.runtime.sessions.inspect(tEph.sessionId)
    expect(ephSnap.persistence).toEqual({ type: 'memory' })
    expect(existsSync(join(tmpFile, 'vela.db'))).toBe(false)
    await tEph.cleanup()
  } finally {
    rmSync(tmpFile, { recursive: true, force: true })
  }

  // #12 & #13: open model/thinking override persisted + navigateTree restores & syncs store model/thinking + custom_message reserved keys
  const m1 = createFauxModel({
    modelId: 'm1',
    responses: [fauxText('r1'), fauxText('r3')],
  })
  const m2 = createFauxModel({
    modelId: 'm2',
    responses: [fauxText('r2')],
    generate: [fauxText('Left m2 branch summary')],
  })
  const providers = {
    switch: {
      models: [{ id: 'm1' }, { id: 'm2' }],
      createModel: (id: string) => (id === 'm1' ? m1 : m2),
    },
  }
  const treeDir = tempDir('vela-r2-tree-')
  try {
    const t = createTestVela({
      cwd: treeDir.path,
      model: 'switch/m1',
      providers,
      thinkingLevel: 'medium',
    })
    await t.ready()
    await t.runtime.sessions.setModel(t.sessionId, 'switch/m1')
    await t.runtime.sessions.setThinkingLevel(t.sessionId, 'medium')
    await t.run('first turn')
    const firstAssistantId = (await t.runtime.sessions.tree(t.sessionId))
      .leafId!
    await t.runtime.sessions.setModel(t.sessionId, 'switch/m2')
    await t.runtime.sessions.setThinkingLevel(t.sessionId, 'low')

    const customDb = openDatabase({ path: join(t.dataDir, 'vela.db') })
    try {
      const store = new SessionStore(t.sessionId, customDb)
      await store.loadSaved()
      store.appendCustomMessage(
        { role: 'user', content: 'hello' },
        {
          customType: 'note',
          display: true,
          details: { _choice: 'keep-me', _primitiveDetails: 42 },
        },
      )
      await store.flush()
    } finally {
      customDb.close()
    }

    await t.run('second turn')
    const snapBeforeNav = await t.runtime.sessions.inspect(t.sessionId)
    expect(snapBeforeNav.modelInfo?.ref).toBe('switch/m2')
    expect(snapBeforeNav.thinkingLevel).toBe('low')

    await t.runtime.sessions.navigateTree(t.sessionId, firstAssistantId, {
      summarize: true,
    })
    const snapAfterNav = await t.runtime.sessions.inspect(t.sessionId)
    expect(snapAfterNav.modelInfo?.ref).toBe('switch/m1')
    expect(snapAfterNav.thinkingLevel).toBe('medium')

    // Verify branch_summary entry, subsequent turn, and resume all reflect target branch's historical choice
    const dbCheck = openDatabase({
      path: join(t.dataDir, 'vela.db'),
      readonly: true,
    })
    try {
      const sumRow = dbCheck.get<{ choice_json: string | null }>(
        "SELECT choice_json FROM vela_messages WHERE session_id = 'default' AND kind = 'branch_summary' LIMIT 1",
      )
      expect(JSON.parse(sumRow?.choice_json ?? '{}')).toEqual({
        model: 'switch/m1',
        thinkingLevel: 'medium',
      })
    } finally {
      dbCheck.close()
    }
    await t.run('third turn after summarize')
    await t.cleanup()

    const resumeTree = createTestVela({ cwd: treeDir.path, providers })
    await resumeTree.ready()
    const resumedSnap = await resumeTree.runtime.sessions.inspect(
      resumeTree.sessionId,
    )
    expect(resumedSnap.modelInfo?.ref).toBe('switch/m1')
    expect(resumedSnap.thinkingLevel).toBe('medium')
    await resumeTree.cleanup()

    const reopen = createTestVela({
      cwd: treeDir.path,
      providers,
    })
    await reopen.ready()
    await reopen.runtime.sessions.configure(reopen.sessionId, {
      model: 'switch/m1',
      thinkingLevel: 'high',
    })
    const dbRead = openDatabase({
      path: join(reopen.dataDir, 'vela.db'),
      readonly: true,
    })
    try {
      const row = dbRead.get<{
        model: string | null
        thinking_level: string | null
      }>("SELECT model, thinking_level FROM sessions WHERE id = 'default'")
      expect(row?.model).toBe('switch/m1')
      expect(row?.thinking_level).toBe('high')

      const customRow = dbRead.get<{ details_json: string | null }>(
        "SELECT details_json FROM vela_messages WHERE session_id = 'default' AND kind = 'custom_message' LIMIT 1",
      )
      expect(JSON.parse(customRow?.details_json ?? '{}')).toEqual({
        _choice: 'keep-me',
        _primitiveDetails: 42,
      })
    } finally {
      dbRead.close()
    }
    await reopen.cleanup()
  } finally {
    treeDir.cleanup()
  }

  // #9: local -> remote and remote -> local spill cloning using per-row/entry location_json
  const dir = mkdtempSync(join(tmpdir(), 'vela-r2-spill-'))
  try {
    const db = openDatabase({ path: join(dir, 'vela.db') })
    const pSpillDir = join(dir, 'p-spill')
    const cSpillDir = join(dir, 'c-spill')
    mkdirSync(pSpillDir, { recursive: true })
    const localSpill = join(pSpillDir, 'local.txt')
    writeFileSync(localSpill, 'from-local-disk')

    const pStore = new SessionStore('p-loc', db, {
      location: { environment: 'docker', cwd: '/remote' },
    })
    const cStore = new SessionStore('c-loc', db, {
      location: { environment: 'local', cwd: dir },
    })
    const e1 = pStore.appendBashExecution({
      type: 'bash_execution',
      command: 'echo hi',
      output: 'hi',
      cancelled: false,
      truncated: true,
      fullOutputPath: '/remote/from-docker.txt',
    })
    const fakeRemoteEnv = {
      id: 'docker:box1',
      cwd: '/remote',
      openBinaryReader: async (p: string) => ({
        ok: p === '/remote/from-docker.txt',
        value: {
          info: async () => ({ ok: true, value: { kind: 'file', size: 11 } }),
          read: async () => ({
            ok: true,
            value: new TextEncoder().encode('from-docker'),
          }),
          close: async () => {},
        },
      }),
    } as unknown as ExecutionEnv
    const branch = pStore.getBranch()
    const prepared = await prepareSeedBranch({
      db,
      branch,
      parentId: 'p-loc',
      targetId: cStore.id,
      targetBlobs: cStore.blobs,
      resolveEnv: async () => {
        throw new Error('local target env does not need remote')
      },
      resolveSourceEnv: async () => fakeRemoteEnv,
      parentLocation: { environment: 'local', cwd: dir },
      targetLocation: { environment: 'local', cwd: dir },
      entryLocations: new Map([
        [e1.id, { environment: 'docker', cwd: '/remote' }],
      ]),
      parentSpillDir: pSpillDir,
      spillDir: cSpillDir,
    })
    const copiedLocal = prepared.spillRewrites.get('/remote/from-docker.txt')!
    expect(copiedLocal.startsWith(cSpillDir)).toBe(true)
    expect(readFileSync(copiedLocal, 'utf8')).toBe('from-docker')

    // Local spill -> remote target
    let remoteWrittenText = ''
    const remoteTarget = {
      id: 'docker:box2',
      cwd: '/remote2',
      createTempFile: async () => ({ ok: true, value: '/remote2/spill-1.txt' }),
      writeFile: async (_p: string, data: Uint8Array) => {
        remoteWrittenText = new TextDecoder().decode(data)
        return { ok: true, value: undefined }
      },
    } as unknown as ExecutionEnv
    const preparedL2R = await prepareSeedBranch({
      db,
      branch: [
        {
          ...e1,
          id: 'l1',
          fullOutputPath: localSpill,
        },
      ],
      parentId: 'p-loc',
      targetId: cStore.id,
      targetBlobs: cStore.blobs,
      resolveEnv: async () => remoteTarget,
      parentLocation: { environment: 'local', cwd: dir },
      targetLocation: { environment: 'docker', cwd: '/remote2' },
      entryLocations: new Map([['l1', { environment: 'local', cwd: dir }]]),
      parentSpillDir: pSpillDir,
      spillDir: cSpillDir,
    })
    expect(preparedL2R.spillRewrites.get(localSpill)).toBe(
      '/remote2/spill-1.txt',
    )
    expect(remoteWrittenText).toBe('from-local-disk')
    db.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
