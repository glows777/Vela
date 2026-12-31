import { afterEach, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { openDatabase } from '../../../../packages/vela/src/db/index.ts'
import { INITIAL_SCHEMA_SQL } from '../../../../packages/vela/src/db/schema.ts'
import { createImageThumbnailCache } from '../../src/main/herdr/image-cache.ts'
import { isMissingTranscriptError } from '../../src/main/herdr/parsers/normalize.ts'
import { discoverLocalPastSessions } from '../../src/main/herdr/past-sessions.ts'
import { REMOTE_PAST_SESSIONS_PYTHON_SCRIPT } from '../../src/main/herdr/past-sessions-remote-script.ts'
import { HerdrTranscriptService } from '../../src/main/herdr/transcript-service.ts'
import {
  createDirectHerdrVelaAdapters,
  fetchLocalVelaSessionDirect,
  fetchLocalVelaTitleDirect,
  listLocalVelaCandidatesDirect,
} from '../../src/main/herdr/vela-direct-read.ts'
import { readLocalVelaOutputImage } from '../../src/main/herdr/vela-output-images.ts'
import { applyVelaRpcEarlierPage } from '../../src/main/herdr/vela-rpc-merge.ts'
import type { HerdrSnapshot, HerdrTerminal } from '../../src/shared/herdr.ts'
import { createTempDirTracker } from '../support/fixtures.ts'

const tempDirs = createTempDirTracker()
const activeServices: HerdrTranscriptService[] = []

const makeTempDir = (prefix: string) =>
  tempDirs.makeTempDir(prefix, { realpath: true })

function createRealVelaDb(agentDir: string): {
  dbPath: string
  db: DatabaseSync
} {
  const dbPath = join(agentDir, 'vela.db')
  const db = new DatabaseSync(dbPath)
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;')
  db.exec(INITIAL_SCHEMA_SQL)
  return { dbPath, db }
}

afterEach(() => {
  for (const svc of activeServices.splice(0)) svc.dispose()
  tempDirs.cleanup()
})

describe('vela-remote decoupling & direct read-only vela.db query (0 vela daemon)', () => {
  test('reads active-branch messages, folds tool results, handles cross-page pagination, merges post-reset notices, and works on checkpointed WAL', async () => {
    const agentDir = makeTempDir('vela-db-direct-')
    const cwdA = makeTempDir('vela-cwd-a-')
    const cwdB = makeTempDir('vela-cwd-b-')
    const { dbPath, db } = createRealVelaDb(agentDir)

    try {
      db.prepare(
        `INSERT INTO sessions (id, project_id, kind, driver, name, archived, model, thinking_level, location_json, leaf_message_id, state, created_at, updated_at)
         VALUES (?, NULL, 'chat', 'vela', ?, 0, ?, ?, ?, ?, 'idle', ?, ?)`,
      ).run(
        'sess-alpha-1',
        'Direct Read Check',
        'anthropic/claude-sonnet-4-6',
        'high',
        JSON.stringify({ environment: 'local', cwd: cwdA }),
        'm4',
        '2026-12-27T01:00:00.000Z',
        '2026-12-27T01:05:00.000Z',
      )

      const insertMsg = db.prepare(
        `INSERT INTO vela_messages (session_id, id, parent_id, seq, run_id, kind, role, content_json, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, created_at)
         VALUES (?, ?, ?, ?, ?, 'message', ?, ?, ?, ?, ?, ?, ?)`,
      )
      // Active branch: m1 -> m2 (tool_call tc1) -> m3 (tool_result tc1) -> m4 (assistant final)
      insertMsg.run(
        'sess-alpha-1',
        'm1',
        null,
        1,
        'r1',
        'user',
        JSON.stringify({ role: 'user', content: 'Check package version' }),
        null,
        null,
        null,
        null,
        '2026-12-27T01:00:01.000Z',
      )
      insertMsg.run(
        'sess-alpha-1',
        'm2',
        'm1',
        2,
        'r1',
        'assistant',
        JSON.stringify({
          role: 'assistant',
          content: [
            { type: 'thinking', text: 'Inspecting package.json' },
            {
              type: 'tool_call',
              toolCallId: 'tc1',
              toolName: 'read_file',
              input: { path: 'package.json' },
            },
          ],
        }),
        120,
        40,
        0,
        0,
        '2026-12-27T01:00:02.000Z',
      )
      // Off-branch abandoned node (must NOT appear in active branch output)
      insertMsg.run(
        'sess-alpha-1',
        'm-abandoned',
        'm1',
        3,
        'r0',
        'assistant',
        JSON.stringify({
          role: 'assistant',
          content: [{ type: 'text', text: 'Abandoned branch reply' }],
        }),
        null,
        null,
        null,
        null,
        '2026-12-27T01:00:02.500Z',
      )
      insertMsg.run(
        'sess-alpha-1',
        'm3',
        'm2',
        4,
        'r1',
        'tool',
        JSON.stringify({
          role: 'tool',
          content: [
            {
              type: 'tool_result',
              toolCallId: 'tc1',
              toolName: 'read_file',
              output: { type: 'text', value: '{"version":"0.14.29"}' },
            },
          ],
        }),
        null,
        null,
        null,
        null,
        '2026-12-27T01:00:03.000Z',
      )
      insertMsg.run(
        'sess-alpha-1',
        'm4',
        'm3',
        5,
        'r1',
        'assistant',
        JSON.stringify({
          role: 'assistant',
          content: [{ type: 'text', text: 'Version is 0.14.29.' }],
        }),
        300,
        50,
        100,
        0,
        '2026-12-27T01:00:04.000Z',
      )

      // Pre-reset notice (must be ignored) + session_reset + post-reset notice (must merge)
      const insertEvent = db.prepare(
        `INSERT INTO events (session_id, type, payload_json, created_at) VALUES (?, ?, ?, ?)`,
      )
      insertEvent.run(
        'sess-alpha-1',
        'notify',
        JSON.stringify({ level: 'info', message: 'Stale pre-reset notice' }),
        '2026-12-27T00:59:00.000Z',
      )
      insertEvent.run(
        'sess-alpha-1',
        'session_reset',
        JSON.stringify({}),
        '2026-12-27T00:59:30.000Z',
      )
      insertEvent.run(
        'sess-alpha-1',
        'notify',
        JSON.stringify({ level: 'info', message: 'Compaction completed' }),
        '2026-12-27T01:00:03.500Z',
      )

      // Unnamed session in cwdB (tests first-user fallback title & cwd filter)
      db.prepare(
        `INSERT INTO sessions (id, project_id, kind, driver, name, archived, location_json, leaf_message_id, state, created_at, updated_at)
         VALUES (?, NULL, 'chat', 'vela', NULL, 0, ?, ?, 'idle', ?, ?)`,
      ).run(
        'sess-beta-2',
        JSON.stringify({ environment: 'local', cwd: cwdB }),
        'b1',
        '2026-12-27T01:01:00.000Z',
        '2026-12-27T01:06:00.000Z',
      )
      insertMsg.run(
        'sess-beta-2',
        'b1',
        null,
        1,
        'rb1',
        'user',
        JSON.stringify({
          role: 'user',
          content: 'Fix flaky websocket reconnect',
        }),
        null,
        null,
        null,
        null,
        '2026-12-27T01:01:01.000Z',
      )

      // Channel-bound Lark session & legacy channel session (both must be excluded from candidates)
      db.prepare(
        `INSERT INTO sessions (id, project_id, kind, driver, name, archived, location_json, state, created_at, updated_at)
         VALUES ('sess-lark-3', NULL, 'chat', 'vela', 'Lark Chat', 0, ?, 'idle', '2026-12-27T01:02:00.000Z', '2026-12-27T01:07:00.000Z')`,
      ).run(JSON.stringify({ environment: 'local', cwd: cwdA }))
      db.prepare(
        `INSERT INTO channel_bindings (id, channel, external_id, kind, session_id, enabled, created_at, updated_at)
         VALUES ('cb1', 'lark', 'oc_123', 'group', 'sess-lark-3', 1, '2026-12-27T01:02:00.000Z', '2026-12-27T01:02:00.000Z')`,
      ).run()

      db.prepare(
        `INSERT INTO sessions (id, project_id, kind, driver, name, archived, location_json, state, created_at, updated_at)
         VALUES ('sess-legacy-4', NULL, 'chat', 'vela', 'Legacy Channel', 0, ?, 'idle', '2026-12-27T01:03:00.000Z', '2026-12-27T01:08:00.000Z')`,
      ).run(JSON.stringify({ environment: 'local', cwd: cwdA }))
      db.prepare(
        `INSERT INTO kv_meta (key, value_json, updated_at) VALUES ('legacy_session_channel:sess-legacy-4', '"lark"', '2026-12-27T01:03:00.000Z')`,
      ).run()

      // 1. Full read of active branch
      const full = await fetchLocalVelaSessionDirect(agentDir, {
        sessionId: 'sess-alpha-1',
        recent: true,
        limit: 80,
      })
      expect(full.title).toBe('Direct Read Check')
      expect(full.model).toBe('anthropic/claude-sonnet-4-6')
      expect(full.effort).toBe('high')
      expect(full.contextUsage?.usedTokens).toBe(450)
      expect(full.prevCursor).toBeUndefined()
      expect(full.messages.map((m) => m.id)).toEqual([
        'm1',
        'm2',
        'notify:3',
        'm4',
      ])
      expect(full.messages.some((m) => m.id === 'm-abandoned')).toBe(false)
      expect(full.messages[1]?.thinking).toBe('Inspecting package.json')
      expect(full.messages[1]?.tools?.[0]).toMatchObject({
        id: 'tc1',
        name: 'read_file',
        status: 'done',
        output: '{"version":"0.14.29"}',
      })

      // 2. Cross-page pagination splits tool_call (m2) and tool_result (m3)
      const tail = await fetchLocalVelaSessionDirect(agentDir, {
        sessionId: 'sess-alpha-1',
        recent: true,
        limit: 2, // returns m3 (tool) + m4 (assistant)
      })
      expect(tail.prevCursor).toBe('4')
      expect(tail.unmatchedToolRows?.length).toBe(1)
      // notify:3 (01:00:03.500Z) precedes m4 (01:00:04.000Z), so minCreatedAt filtering holds it back
      expect(tail.messages.map((m) => m.id)).toEqual(['m4'])

      const older = await fetchLocalVelaSessionDirect(agentDir, {
        sessionId: 'sess-alpha-1',
        before: tail.prevCursor,
        limit: 2, // returns m1 + m2
      })
      expect(older.prevCursor).toBeUndefined()
      const merged = applyVelaRpcEarlierPage({
        address: 't1',
        binding: {
          kind: 'vela-rpc',
          engine: 'vela',
          sessionId: 'sess-alpha-1',
          source: 'label',
        },
        cached: {
          terminal: 't1',
          binding: {
            kind: 'vela-rpc',
            engine: 'vela',
            sessionId: 'sess-alpha-1',
            source: 'label',
          },
          messages: tail.messages,
          hasEarlier: true,
          totalLines: tail.messages.length,
        },
        pendingRemoteToolRows: tail.unmatchedToolRows,
        page: older,
      })
      const toolMsg = merged.state.messages.find((m) => m.id === 'm2')
      expect(toolMsg?.tools?.[0]?.status).toBe('done')
      expect(toolMsg?.tools?.[0]?.output).toBe('{"version":"0.14.29"}')

      // 3. Title resolution (named + unnamed first-user fallback)
      expect(await fetchLocalVelaTitleDirect(agentDir, 'sess-alpha-1')).toBe(
        'Direct Read Check',
      )
      expect(await fetchLocalVelaTitleDirect(agentDir, 'sess-beta-2')).toBe(
        'Fix flaky websocket reconnect',
      )
      expect(
        await fetchLocalVelaTitleDirect(agentDir, 'sess-does-not-exist'),
      ).toBeUndefined()

      // 4. Candidate listing & cwd filtering & channel exclusion
      const allCandidates = await listLocalVelaCandidatesDirect(
        agentDir,
        '',
        20,
      )
      expect(allCandidates.map((c) => c.sessionId)).toEqual([
        'sess-beta-2',
        'sess-alpha-1',
      ])
      const cwdACandidates = await listLocalVelaCandidatesDirect(
        agentDir,
        cwdA,
        20,
      )
      expect(cwdACandidates.map((c) => c.sessionId)).toEqual(['sess-alpha-1'])

      // 5. Missing session throws ENOENT recognized by isMissingTranscriptError
      let missingErr: unknown
      try {
        await fetchLocalVelaSessionDirect(agentDir, {
          sessionId: 'sess-missing-99',
          recent: true,
        })
      } catch (error) {
        missingErr = error
      }
      expect(isMissingTranscriptError(missingErr)).toBe(true)

      // 6. Cleanly checkpointed WAL database (no -wal/-shm sidecars) still opens read-only
      db.exec('PRAGMA wal_checkpoint(TRUNCATE);')
    } finally {
      db.close()
    }

    // Remove checkpointed empty WAL sidecars to exercise the read-only `immutable=1` fallback
    rmSync(`${dbPath}-wal`, { force: true })
    rmSync(`${dbPath}-shm`, { force: true })
    expect(existsSync(`${dbPath}-wal`)).toBe(false)
    const afterClose = await fetchLocalVelaSessionDirect(agentDir, {
      sessionId: 'sess-alpha-1',
      recent: true,
    })
    expect(afterClose.messages.length).toBe(4)
    expect(existsSync(`${dbPath}-wal`)).toBe(false)

    // 7. End-to-end HerdrTranscriptService integration with ZERO vela daemon
    const terminal: HerdrTerminal = {
      address: 'vela-pane-1',
      id: 'vela-pane-1',
      machine: null,
      cwd: cwdA,
      argv: ['vela'],
      labels: { 'vela.session': 'vela:id:sess-alpha-1' },
      state: 'live',
      turn: 2,
      cols: 120,
      rows: 40,
      pid: 99999,
      created_at: '2026-12-27T01:00:00.000Z',
    }
    const snapshot: HerdrSnapshot = {
      connection: 'connected',
      socketPath: '/tmp/unused.sock',
      version: '0.1.23',
      coreName: 'local',
      features: [],
      terminals: [terminal],
      machines: [],
      docs: {},
      templates: [],
      herdrAppAvailable: false,
      sessionTitles: {},
    }
    const adapters = createDirectHerdrVelaAdapters({
      getAgentDir: () => agentDir,
      listLocalVelaModels: async () => [],
    })
    const svc = new HerdrTranscriptService({
      client: {
        getSnapshot: () => snapshot,
        subscribe: () => () => {},
        fileRead: async () => {
          throw new Error('unused')
        },
        machineExec: async () => {
          throw new Error('unused')
        },
      },
      fetchVelaMessages: adapters.fetchVelaMessages,
      listLocalVelaCandidates: adapters.listVelaCandidates,
      homeDir: agentDir,
    })
    activeServices.push(svc)

    const loaded = await svc.getTranscript('vela-pane-1', false, true)
    expect(loaded.binding).toMatchObject({
      kind: 'vela-rpc',
      engine: 'vela',
      sessionId: 'sess-alpha-1',
    })
    expect(loaded.messages.map((m) => m.id)).toEqual([
      'm1',
      'm2',
      'notify:3',
      'm4',
    ])
    expect(loaded.model).toBe('anthropic/claude-sonnet-4-6')

    const candidates = await svc.listCandidates('vela-pane-1')
    expect(candidates.map((c) => c.sessionId)).toEqual(['sess-alpha-1'])
  })

  test('handles absent vela.db gracefully without creating a database file', async () => {
    const emptyAgentDir = makeTempDir('vela-db-empty-')
    expect(await listLocalVelaCandidatesDirect(emptyAgentDir, '', 10)).toEqual(
      [],
    )
    expect(
      await fetchLocalVelaTitleDirect(emptyAgentDir, 'sess-any-1'),
    ).toBeUndefined()
    await expect(
      fetchLocalVelaSessionDirect(emptyAgentDir, { sessionId: 'sess-any-1' }),
    ).rejects.toThrow(/not found/)
    expect(existsSync(join(emptyAgentDir, 'vela.db'))).toBe(false)
  })

  test('reads local vela transcript output images (inline & outbound blobs) with strict containment and zero daemon', async () => {
    const agentDir = makeTempDir('vela-out-img-')
    const outsideDir = makeTempDir('vela-out-outside-')
    const dbPath = join(agentDir, 'vela.db')
    const pngBase64 =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
    const pngBytes = Buffer.from(pngBase64, 'base64')
    const pngSha = createHash('sha256').update(pngBytes).digest('hex')

    const shardDir = join(agentDir, 'blobs', pngSha.slice(0, 2))
    mkdirSync(shardDir, { recursive: true })
    const goodBlobPath = join(shardDir, 'blob-good-chart.png')
    writeFileSync(goodBlobPath, pngBytes)

    const outsidePng = join(outsideDir, 'secret.png')
    writeFileSync(outsidePng, pngBytes)
    const symlinkBlobPath = join(shardDir, 'blob-symlink.png')
    symlinkSync(outsidePng, symlinkBlobPath)

    const db = new DatabaseSync(dbPath)
    try {
      db.exec(INITIAL_SCHEMA_SQL)
      db.prepare(
        `INSERT INTO sessions (id, name, model, thinking_level, leaf_message_id, location_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        'sess-img-1',
        'Image Session',
        'openai/gpt-5',
        'low',
        'm-asst',
        JSON.stringify({ cwd: agentDir }),
        '2026-12-27T01:00:00.000Z',
        '2026-12-27T01:05:00.000Z',
      )
      // Active branch: m-user -> m-tool-call -> m-tool-res -> m-asst
      // Off-branch sibling: m-off-branch (parent m-user, not in active branch)
      const insertMsg = db.prepare(
        `INSERT INTO vela_messages (id, session_id, parent_id, run_id, seq, kind, role, content_json, details_json, created_at)
         VALUES (?, ?, ?, ?, ?, 'message', ?, ?, ?, ?)`,
      )
      insertMsg.run(
        'm-user',
        'sess-img-1',
        null,
        'r1',
        1,
        'user',
        JSON.stringify({ role: 'user', content: 'Plot metrics' }),
        null,
        '2026-12-27T01:00:01.000Z',
      )
      insertMsg.run(
        'm-tool-call',
        'sess-img-1',
        'm-user',
        'r1',
        2,
        'assistant',
        JSON.stringify({
          role: 'assistant',
          content: [
            {
              type: 'tool_call',
              toolCallId: 'tc-img',
              toolName: 'render_chart',
              input: {},
            },
          ],
        }),
        null,
        '2026-12-27T01:00:02.000Z',
      )
      insertMsg.run(
        'm-tool-res',
        'sess-img-1',
        'm-tool-call',
        'r1',
        3,
        'tool',
        JSON.stringify({
          role: 'tool',
          content: [
            {
              type: 'tool_result',
              toolCallId: 'tc-img',
              toolName: 'render_chart',
              output: [
                {
                  type: 'image-ref',
                  blobId: 'blob-good',
                  name: 'chart.png',
                  width: 1,
                  height: 1,
                },
                { type: 'image-ref', blobId: 'blob-symlink', name: 'sym.png' },
                { type: 'image-ref', blobId: 'blob-outside', name: 'out.png' },
                { type: 'image-ref', blobId: 'blob-bad-sha', name: 'sha.png' },
                { type: 'image-ref', blobId: 'blob-inbound', name: 'in.png' },
              ],
            },
          ],
        }),
        null,
        '2026-12-27T01:00:03.000Z',
      )
      insertMsg.run(
        'm-asst',
        'sess-img-1',
        'm-tool-res',
        'r1',
        4,
        'assistant',
        JSON.stringify({
          role: 'assistant',
          content: [
            { type: 'text', text: 'Here is the chart:' },
            {
              type: 'image',
              name: 'inline.png',
              data: `data:image/png;base64,${pngBase64}`,
            },
          ],
        }),
        null,
        '2026-12-27T01:00:04.000Z',
      )
      insertMsg.run(
        'm-off-branch',
        'sess-img-1',
        'm-user',
        'r0',
        5,
        'assistant',
        JSON.stringify({
          role: 'assistant',
          content: [
            {
              type: 'image',
              name: 'abandoned.png',
              data: `data:image/png;base64,${pngBase64}`,
            },
          ],
        }),
        null,
        '2026-12-27T01:00:05.000Z',
      )

      const insertBlob = db.prepare(
        `INSERT INTO blobs (id, session_id, project_id, message_id, direction, filename, mime_type, size_bytes, sha256, storage_path, created_at)
         VALUES (?, ?, NULL, ?, ?, ?, 'image/png', ?, ?, ?, '2026-12-27T01:00:03.000Z')`,
      )
      insertBlob.run(
        'blob-good',
        'sess-img-1',
        'm-tool-res',
        'outbound',
        'chart.png',
        pngBytes.length,
        pngSha,
        goodBlobPath,
      )
      insertBlob.run(
        'blob-symlink',
        'sess-img-1',
        'm-tool-res',
        'outbound',
        'sym.png',
        pngBytes.length,
        pngSha,
        symlinkBlobPath,
      )
      insertBlob.run(
        'blob-outside',
        'sess-img-1',
        'm-tool-res',
        'outbound',
        'out.png',
        pngBytes.length,
        pngSha,
        outsidePng,
      )
      insertBlob.run(
        'blob-bad-sha',
        'sess-img-1',
        'm-tool-res',
        'outbound',
        'sha.png',
        pngBytes.length,
        '0'.repeat(64),
        goodBlobPath,
      )
      insertBlob.run(
        'blob-inbound',
        'sess-img-1',
        'm-tool-res',
        'inbound',
        'in.png',
        pngBytes.length,
        pngSha,
        goodBlobPath,
      )
      db.exec('PRAGMA wal_checkpoint(TRUNCATE);')
    } finally {
      db.close()
    }
    rmSync(`${dbPath}-wal`, { force: true })
    rmSync(`${dbPath}-shm`, { force: true })

    // Verify fetched messages expose the expected refs that TranscriptImage passes to readOutputImage.
    const page = await fetchLocalVelaSessionDirect(agentDir, {
      sessionId: 'sess-img-1',
      recent: true,
    })
    const toolMsg = page.messages.find((m) => m.id === 'm-tool-call')
    const toolBlock = toolMsg?.tools?.[0]?.resultBlocks?.[0]
    expect(toolBlock?.type).toBe('image')
    const toolRef =
      toolBlock?.type === 'image' ? toolBlock.image.ref : undefined
    expect(toolRef).toEqual({
      kind: 'message',
      messageId: 'm-tool-res',
      part: 0,
      callId: 'tc-img',
      item: 0,
    })

    const asstMsg = page.messages.find((m) => m.id === 'm-asst')
    const asstImgBlock = asstMsg?.blocks?.find((b) => b.type === 'image')
    const asstRef =
      asstImgBlock?.type === 'image' ? asstImgBlock.image.ref : undefined
    expect(asstRef).toEqual({
      kind: 'message',
      messageId: 'm-asst',
      part: 1,
    })

    const cache = createImageThumbnailCache()
    const expectedUrl = `data:image/png;base64,${pngBase64}`
    expect(
      await readLocalVelaOutputImage(
        agentDir,
        { sessionId: 'sess-img-1', ref: toolRef! },
        cache,
      ),
    ).toBe(expectedUrl)
    expect(
      await readLocalVelaOutputImage(
        agentDir,
        { sessionId: 'sess-img-1', ref: toolRef!, thumbnail: true },
        cache,
      ),
    ).toBe(expectedUrl)
    expect(
      await readLocalVelaOutputImage(
        agentDir,
        { sessionId: 'sess-img-1', ref: asstRef! },
        cache,
      ),
    ).toBe(expectedUrl)

    // Containment, integrity, direction, active-branch, and HMAC guards fail closed.
    for (const badItem of [1, 2, 3, 4]) {
      expect(
        await readLocalVelaOutputImage(
          agentDir,
          {
            sessionId: 'sess-img-1',
            ref: {
              kind: 'message',
              messageId: 'm-tool-res',
              part: 0,
              callId: 'tc-img',
              item: badItem,
            },
          },
          cache,
        ),
      ).toBeUndefined()
    }
    expect(
      await readLocalVelaOutputImage(
        agentDir,
        {
          sessionId: 'sess-img-1',
          ref: { kind: 'message', messageId: 'm-off-branch', part: 0 },
        },
        cache,
      ),
    ).toBeUndefined()
    expect(
      await readLocalVelaOutputImage(
        agentDir,
        {
          sessionId: 'sess-img-1',
          ref: {
            kind: 'delivered',
            messageId: 'm-tool-res',
            blobId: 'blob-good',
            proof: 'forged-proof',
          },
        },
        cache,
      ),
    ).toBeUndefined()
    // Read-only immutable open must not create WAL sidecars.
    expect(existsSync(`${dbPath}-wal`)).toBe(false)
    expect(existsSync(`${dbPath}-shm`)).toBe(false)
  })

  test('resolves local vela contextUsage maxTokens and percent across config.json, models.json, catalog, heuristic, and unknown models', async () => {
    const agentDir = makeTempDir('vela-ctx-ring-')
    const { db } = createRealVelaDb(agentDir)
    try {
      const insertSess = db.prepare(
        `INSERT INTO sessions (id, project_id, kind, driver, name, archived, model, thinking_level, leaf_message_id, state, created_at, updated_at)
         VALUES (?, NULL, 'chat', 'vela', ?, 0, ?, 'medium', ?, 'idle', '2026-12-28T01:00:00.000Z', '2026-12-28T01:05:00.000Z')`,
      )
      const insertMsg = db.prepare(
        `INSERT INTO vela_messages (session_id, id, parent_id, seq, run_id, kind, role, content_json, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, created_at)
         VALUES (?, ?, NULL, 1, 'r1', 'message', 'assistant', ?, ?, ?, ?, ?, '2026-12-28T01:01:00.000Z')`,
      )
      const addSession = (id: string, model: string | null, tokens: number) => {
        insertSess.run(id, id, model, `${id}-m1`)
        insertMsg.run(
          id,
          `${id}-m1`,
          JSON.stringify({
            role: 'assistant',
            content: [{ type: 'text', text: 'ok' }],
          }),
          tokens,
          0,
          0,
          0,
        )
      }

      addSession('s-catalog', 'deepseek/deepseek-flash', 820_000)
      addSession('s-config', 'magpie/deepseek/deepseek-flash', 860_000)
      addSession('s-override', 'anthropic/claude-sonnet-4-6', 160_000)
      addSession('s-legacy', 'local-gw/my-local-model', 54_000)
      addSession('s-heuristic', 'proxy/gpt-4o-custom', 64_000)
      addSession(
        's-unlisted-builtin',
        'anthropic/claude-3-5-sonnet-20241022',
        100_000,
      )
      addSession('s-unknown-builtin', 'openai/my-finetuned-model', 100_000)
      addSession('s-extra-catalog', 'xai/grok-4.5', 100_000)
      addSession('s-unknown', 'custom/unrecognized-model', 42_000)
      addSession('s-nomodel', null, 12_000)
      db.exec('PRAGMA wal_checkpoint(TRUNCATE);')
    } finally {
      db.close()
    }

    writeFileSync(
      join(agentDir, 'config.json'),
      JSON.stringify({
        providers: {
          magpie: {
            api: 'openai-completions',
            baseUrl: 'https://example.invalid/v1',
            models: [
              { id: 'deepseek/deepseek-flash', contextWindow: 1_048_576 },
            ],
          },
          anthropic: {
            models: [{ id: 'claude-sonnet-4-6', contextWindow: 200_000 }],
          },
        },
      }),
    )
    writeFileSync(
      join(agentDir, 'models.json'),
      JSON.stringify({
        providers: {
          'local-gw': {
            models: [{ id: 'my-local-model', contextWindow: 65_536 }],
          },
        },
      }),
    )

    const catalog = await fetchLocalVelaSessionDirect(agentDir, {
      sessionId: 's-catalog',
      recent: true,
    })
    expect(catalog.contextUsage).toEqual({
      usedTokens: 820_000,
      maxTokens: 1_000_000,
      percent: 82,
    })

    const configured = await fetchLocalVelaSessionDirect(agentDir, {
      sessionId: 's-config',
      recent: true,
    })
    expect(configured.contextUsage).toEqual({
      usedTokens: 860_000,
      maxTokens: 1_048_576,
      percent: 82,
    })

    // config.json explicit contextWindow overrides built-in catalog (200k instead of 1M)
    const overridden = await fetchLocalVelaSessionDirect(agentDir, {
      sessionId: 's-override',
      recent: true,
    })
    expect(overridden.contextUsage).toEqual({
      usedTokens: 160_000,
      maxTokens: 200_000,
      percent: 80,
    })

    // Legacy models.json custom contextWindow fallback
    const legacy = await fetchLocalVelaSessionDirect(agentDir, {
      sessionId: 's-legacy',
      recent: true,
    })
    expect(legacy.contextUsage).toEqual({
      usedTokens: 54_000,
      maxTokens: 65_536,
      percent: 82,
    })

    // Heuristic inferKnownContextWindow fallback for non-catalog known families
    const heuristic = await fetchLocalVelaSessionDirect(agentDir, {
      sessionId: 's-heuristic',
      recent: true,
    })
    expect(heuristic.contextUsage).toEqual({
      usedTokens: 64_000,
      maxTokens: 128_000,
      percent: 50,
    })

    // Unlisted model under a built-in provider must not pick models[0] from the provider catalog
    const unlistedBuiltin = await fetchLocalVelaSessionDirect(agentDir, {
      sessionId: 's-unlisted-builtin',
      recent: true,
    })
    expect(unlistedBuiltin.contextUsage).toEqual({
      usedTokens: 100_000,
      maxTokens: 200_000,
      percent: 50,
    })

    const unknownBuiltin = await fetchLocalVelaSessionDirect(agentDir, {
      sessionId: 's-unknown-builtin',
      recent: true,
    })
    expect(unknownBuiltin.contextUsage).toEqual({
      usedTokens: 100_000,
      maxTokens: null,
      percent: null,
    })

    // Non-default catalog provider (e.g. xai) still resolves its exact catalog entry
    const extraCatalog = await fetchLocalVelaSessionDirect(agentDir, {
      sessionId: 's-extra-catalog',
      recent: true,
    })
    expect(extraCatalog.contextUsage).toEqual({
      usedTokens: 100_000,
      maxTokens: 500_000,
      percent: 20,
    })

    // Completely unknown / absent model degrades gracefully to null maxTokens & percent
    const unknown = await fetchLocalVelaSessionDirect(agentDir, {
      sessionId: 's-unknown',
      recent: true,
    })
    expect(unknown.contextUsage).toEqual({
      usedTokens: 42_000,
      maxTokens: null,
      percent: null,
    })

    const noModel = await fetchLocalVelaSessionDirect(agentDir, {
      sessionId: 's-nomodel',
      recent: true,
    })
    expect(noModel.contextUsage).toEqual({
      usedTokens: 12_000,
      maxTokens: null,
      percent: null,
    })
  })

  test('direct read, local past discovery, and remote Python script work seamlessly on Schema v5 vela.db without project_id', async () => {
    const root = makeTempDir('vela-db-v5-compat-')
    const fakeHome = join(root, 'home')
    const velaDir = join(fakeHome, '.vela')
    mkdirSync(velaDir, { recursive: true })
    const wsPath = '/workspaces/schema-v5-compat'
    const nowMs = Date.UTC(2026, 11, 31, 12, 0, 0)
    const nowIso = new Date(nowMs - 5_000).toISOString()
    const locJson = JSON.stringify({ environment: 'local', cwd: wsPath })

    // Create a genuine Schema v5 vela.db (sessions table has NO project_id column)
    const dbPath = join(velaDir, 'vela.db')
    const v5Db = openDatabase({ path: dbPath })
    try {
      expect(v5Db.schemaVersion).toBe(5)
      const cols = v5Db
        .all<{ name: string }>('PRAGMA table_info(sessions)')
        .map((c) => c.name)
      expect(cols).not.toContain('project_id')

      const insertSess = (
        id: string,
        kind: 'chat' | 'hub' | 'topic' | 'work',
        name: string | null,
        parentSessionId: string | null,
        leafMessageId: string | null,
      ) => {
        v5Db.run(
          `INSERT INTO sessions (
             id, kind, driver, name, archived, location_json, leaf_message_id,
             parent_session_id, state, followup_streak, created_at, updated_at
           ) VALUES (?, ?, 'vela', ?, 0, ?, ?, ?, 'idle', 0, ?, ?)`,
          id,
          kind,
          name,
          locJson,
          leafMessageId,
          parentSessionId,
          nowIso,
          nowIso,
        )
      }

      insertSess('sess-v5-standalone', 'chat', 'Standalone v5 Chat', null, 'm1')
      insertSess('sess-v5-hub', 'hub', 'Lark Group Hub', null, null)
      insertSess('sess-v5-topic', 'topic', 'Lark Topic', 'sess-v5-hub', null)
      insertSess(
        'sess-v5-child-work',
        'work',
        'Lark Group Work Child',
        'sess-v5-hub',
        null,
      )
      insertSess('sess-v5-bound', 'chat', 'Direct Bound Chat', null, null)

      v5Db.run(
        `INSERT INTO vela_messages (
           session_id, id, parent_id, seq, kind, role, content_json, created_at
         ) VALUES ('sess-v5-standalone', 'm1', NULL, 1, 'message', 'user', ?, ?)`,
        JSON.stringify({ role: 'user', content: 'Hello from Schema v5' }),
        nowIso,
      )
      v5Db.run(
        `INSERT INTO channel_bindings (
           id, channel, external_id, kind, session_id, enabled, created_at, updated_at
         ) VALUES ('cb-v5-direct', 'lark', 'oc_dm', 'direct', 'sess-v5-bound', 1, ?, ?)`,
        nowIso,
        nowIso,
      )
      v5Db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    } finally {
      v5Db.close()
    }

    // 1. Direct Herdr candidate discovery (vela-direct-read.ts)
    const candidates = await listLocalVelaCandidatesDirect(velaDir, wsPath, 10)
    expect(candidates.map((c) => c.sessionId)).toEqual(['sess-v5-standalone'])
    expect(candidates[0]?.title).toBe('Standalone v5 Chat')

    // 2. Local Past Sessions discovery (past-sessions.ts)
    const localPast = discoverLocalPastSessions({
      workspaces: [{ cwd: wsPath, machine: null }],
      homeDir: fakeHome,
      velaAgentDir: velaDir,
      nowMs,
    })
    expect(localPast.hadErrors).toBe(false)
    expect(localPast.sessions.map((s) => s.sessionId)).toEqual([
      'sess-v5-standalone',
    ])

    // 3. Remote SSH Python script (past-sessions-remote-script.ts)
    if (process.platform !== 'win32') {
      const py = spawnSync(
        'python3',
        ['-c', REMOTE_PAST_SESSIONS_PYTHON_SCRIPT],
        {
          input: JSON.stringify({
            workspaces: [wsPath],
            cutoffMs: nowMs - 60_000,
            limitPerWorkspace: 10,
          }),
          encoding: 'utf8',
          env: { ...process.env, HOME: fakeHome },
        },
      )
      expect(py.status).toBe(0)
      expect(py.stderr).toBe('')
      const parsed = JSON.parse(py.stdout) as {
        sessions: Array<{ engine: string; sessionId: string; title: string }>
      }
      expect(
        parsed.sessions
          .filter((s) => s.engine === 'vela')
          .map((s) => [s.sessionId, s.title]),
      ).toEqual([['sess-v5-standalone', 'Standalone v5 Chat']])
    }
  })
})
