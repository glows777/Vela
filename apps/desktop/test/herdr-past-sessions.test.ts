import { afterEach, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  type HerdrArchiveClient,
  HerdrArchiveService,
} from '../src/main/herdr/archive-service.ts'
import {
  isPastChatId,
  loadArchiveStore,
  makePastChatId,
  PAST_MAX_AGE_MS,
  PAST_PER_WORKSPACE_PER_ENGINE,
  pastSessionKey,
} from '../src/main/herdr/archive-store.ts'
import {
  encodeClaudeCwd,
  encodePiCwd,
} from '../src/main/herdr/parsers/normalize.ts'
import {
  clearPastHeadCacheForTest,
  discoverLocalPastSessions,
  type LocalPastDiscoveryError,
} from '../src/main/herdr/past-sessions.ts'
import { RemotePastSessionsScanner } from '../src/main/herdr/past-sessions-remote.ts'
import {
  collectKnownWorkspaces,
  isExcludedWorkspacePath,
  parseClaudePastHead,
  parsePiPastHead,
} from '../src/main/herdr/past-sessions-scope.ts'
import { fetchLocalVelaSessionDirect } from '../src/main/herdr/vela-direct-read.ts'
import type {
  HerdrArchivedChat,
  HerdrSnapshot,
  HerdrTerminal,
} from '../src/shared/herdr.ts'
import {
  applyHerdrSnapshotDelta,
  diffHerdrSnapshot,
} from '../src/shared/herdr-snapshot-delta.ts'
import { archiveIdSchema } from '../src/shared/protocol/herdr-extras-schemas.ts'

const tempDirs: string[] = []
const activeServices: HerdrArchiveService[] = []

function makeTempDir(prefix = 'vela-past-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const svc of activeServices.splice(0)) svc.dispose()
  clearPastHeadCacheForTest()
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function setMtime(filePath: string, ms: number): void {
  const sec = ms / 1000
  utimesSync(filePath, sec, sec)
}

function makeTerminal(
  address: string,
  overrides: Partial<HerdrTerminal> = {},
): HerdrTerminal {
  return {
    address,
    machine: null,
    engine: 'claude',
    name: null,
    title: 'Agent',
    labels: {},
    argv: ['claude'],
    cwd: '/workspaces/alpha',
    state: 'live',
    created_ms: 1_000,
    finished_ms: null,
    pid: 100,
    parent: null,
    cols: 120,
    rows: 40,
    keep: true,
    reason: null,
    exit_code: null,
    signal: null,
    turn: 1,
    reported: true,
    status: { state: 'idle', app: 'claude-code' },
    status_ms: 1_000,
    records: {},
    foreground: {
      pid: 101,
      name: 'claude',
      argv: ['claude'],
      cwd: '/workspaces/alpha',
    },
    first_message: null,
    template: null,
    identity: address,
    ...overrides,
  }
}

function makeSnapshot(overrides: Partial<HerdrSnapshot> = {}): HerdrSnapshot {
  return {
    connection: 'connected',
    socketPath: '/tmp/hc.sock',
    version: '0.1.24',
    coreName: 'herdr-core',
    features: [],
    terminals: [],
    machines: [],
    docs: {},
    templates: [],
    herdrAppAvailable: false,
    sessionTitles: {},
    ...overrides,
  }
}

function seedFiveEngineHome(homeDir: string, wsAlpha: string, nowMs: number) {
  const oldMs = nowMs - PAST_MAX_AGE_MS - 3_600_000
  const recentMs = nowMs - 60_000

  // 1. Claude: valid custom-title, summary, ask, sdk-* (skip), no-prompt (skip), subagent (skip), old (skip), symlink escape (skip)
  const claudeDir = join(
    homeDir,
    '.claude',
    'projects',
    encodeClaudeCwd(wsAlpha),
  )
  mkdirSync(join(claudeDir, 'subagents'), { recursive: true })
  const claudeId = '11111111-1111-4111-8111-111111111111'
  const claudeFile = join(claudeDir, `${claudeId}.jsonl`)
  writeFileSync(
    claudeFile,
    `${JSON.stringify({ type: 'user', uuid: 'u1', sessionId: claudeId, cwd: wsAlpha, timestamp: new Date(recentMs).toISOString(), message: { role: 'user', content: 'Refactor auth flow' } })}\n${JSON.stringify({ type: 'summary', summary: 'Summary title' })}\n${JSON.stringify({ type: 'custom-title', customTitle: 'Custom Auth Rename' })}\n`,
    'utf8',
  )
  setMtime(claudeFile, recentMs)

  const claudeSdkFile = join(
    claudeDir,
    '11111111-1111-4111-8111-111111111112.jsonl',
  )
  writeFileSync(
    claudeSdkFile,
    `${JSON.stringify({ type: 'user', entrypoint: 'sdk-ts', message: { role: 'user', content: 'SDK run' } })}\n`,
    'utf8',
  )
  setMtime(claudeSdkFile, recentMs)

  const claudeEmptyFile = join(
    claudeDir,
    '11111111-1111-4111-8111-111111111113.jsonl',
  )
  writeFileSync(
    claudeEmptyFile,
    `${JSON.stringify({ type: 'user', isMeta: true, message: { role: 'user', content: 'Meta only' } })}\n${JSON.stringify({ type: 'user', message: { role: 'user', content: '<command-name>/clear</command-name>' } })}\n`,
    'utf8',
  )
  setMtime(claudeEmptyFile, recentMs)

  const claudeSubagent = join(
    claudeDir,
    'subagents',
    '11111111-1111-4111-8111-111111111114.jsonl',
  )
  writeFileSync(
    claudeSubagent,
    `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'Subagent task' } })}\n`,
    'utf8',
  )
  setMtime(claudeSubagent, recentMs)

  const claudeOld = join(
    claudeDir,
    '11111111-1111-4111-8111-111111111115.jsonl',
  )
  writeFileSync(
    claudeOld,
    `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'Ancient session' } })}\n`,
    'utf8',
  )
  setMtime(claudeOld, oldMs)

  const outsideSecret = join(homeDir, 'outside-secret.jsonl')
  writeFileSync(
    outsideSecret,
    `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'Secret outside root' } })}\n`,
    'utf8',
  )
  symlinkSync(
    outsideSecret,
    join(claudeDir, '11111111-1111-4111-8111-111111111116.jsonl'),
  )

  // 2. Codex: state_2.sqlite (older) + state_5.sqlite (newest, checkpointed, no wal/shm)
  const codexDir = join(homeDir, '.codex')
  const codexRolloutDir = join(codexDir, 'sessions', '2026', '12', '28')
  mkdirSync(codexRolloutDir, { recursive: true })
  const codexId = '22222222-2222-4222-8222-222222222222'
  const codexRollout = join(codexRolloutDir, `rollout-2026-${codexId}.jsonl`)
  writeFileSync(
    codexRollout,
    `${JSON.stringify({ type: 'session_meta', payload: { id: codexId, cwd: wsAlpha } })}\n${JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'Codex prompt' } })}\n`,
    'utf8',
  )
  const codexEscapeId = '22222222-2222-4222-8222-222222222229'
  const codexDbOld = new DatabaseSync(join(codexDir, 'state_2.sqlite'))
  codexDbOld.exec(
    'CREATE TABLE threads (id TEXT, cwd TEXT, title TEXT, archived INTEGER, updated_at INTEGER)',
  )
  codexDbOld
    .prepare('INSERT INTO threads VALUES (?, ?, ?, 0, ?)')
    .run(
      '22222222-2222-4222-8222-222222222220',
      wsAlpha,
      'Old DB',
      Math.floor(recentMs / 1000),
    )
  codexDbOld.close()

  const codexDbPath = join(codexDir, 'state_5.sqlite')
  const codexDb = new DatabaseSync(codexDbPath)
  codexDb.exec(`
    CREATE TABLE threads (
      id TEXT, cwd TEXT, name TEXT, title TEXT, first_user_message TEXT,
      rollout_path TEXT, archived INTEGER, thread_source TEXT, source TEXT,
      updated_at INTEGER, updated_at_ms INTEGER
    )
  `)
  const insCodex = codexDb.prepare(
    'INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  )
  insCodex.run(
    codexId,
    wsAlpha,
    '',
    'Codex Bugfix',
    'first ask',
    codexRollout,
    0,
    null,
    'cli',
    Math.floor(recentMs / 1000),
    recentMs - 1_000,
  )
  insCodex.run(
    codexEscapeId,
    wsAlpha,
    'Escaped Rollout Session',
    '',
    '',
    outsideSecret,
    0,
    null,
    'cli',
    Math.floor(recentMs / 1000),
    recentMs - 2_000,
  )
  // Filtered out: subagent, guardian_review, exec, mcp, json source, archived, old, unknown cwd
  insCodex.run(
    '22222222-2222-4222-8222-222222222223',
    wsAlpha,
    'Sub',
    '',
    '',
    codexRollout,
    0,
    'subagent',
    'cli',
    Math.floor(recentMs / 1000),
    recentMs,
  )
  insCodex.run(
    '22222222-2222-4222-8222-222222222224',
    wsAlpha,
    'Exec',
    '',
    '',
    codexRollout,
    0,
    null,
    'exec',
    Math.floor(recentMs / 1000),
    recentMs,
  )
  insCodex.run(
    '22222222-2222-4222-8222-222222222225',
    wsAlpha,
    'Mcp',
    '',
    '',
    codexRollout,
    0,
    null,
    'mcp',
    Math.floor(recentMs / 1000),
    recentMs,
  )
  insCodex.run(
    '22222222-2222-4222-8222-222222222226',
    wsAlpha,
    'JsonSrc',
    '',
    '',
    codexRollout,
    0,
    null,
    '{"subagent":true}',
    Math.floor(recentMs / 1000),
    recentMs,
  )
  insCodex.run(
    '22222222-2222-4222-8222-222222222227',
    wsAlpha,
    'Archived',
    '',
    '',
    codexRollout,
    1,
    null,
    'cli',
    Math.floor(recentMs / 1000),
    recentMs,
  )
  insCodex.run(
    '22222222-2222-4222-8222-222222222228',
    wsAlpha,
    'TooOld',
    '',
    '',
    codexRollout,
    0,
    null,
    'cli',
    Math.floor(oldMs / 1000),
    oldMs,
  )
  insCodex.run(
    '22222222-2222-4222-8222-222222222230',
    '/workspaces/unknown',
    'OtherWs',
    '',
    '',
    codexRollout,
    0,
    null,
    'cli',
    Math.floor(recentMs / 1000),
    recentMs,
  )
  codexDb.close()

  // 3. Agy: conversation_summaries.db + brain transcript
  const agyDir = join(homeDir, '.gemini', 'antigravity-cli')
  const agyId = '33333333-3333-4333-8333-333333333333'
  const agyLogDir = join(agyDir, 'brain', agyId, '.system_generated', 'logs')
  mkdirSync(agyLogDir, { recursive: true })
  const agyTranscript = join(agyLogDir, 'transcript.jsonl')
  writeFileSync(
    agyTranscript,
    `${JSON.stringify({ type: 'USER_INPUT', content: 'Agy design question', created_at: new Date(recentMs).toISOString() })}\n`,
    'utf8',
  )
  const agyDbPath = join(agyDir, 'conversation_summaries.db')
  const agyDb = new DatabaseSync(agyDbPath)
  agyDb.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id TEXT, title TEXT, preview TEXT, workspace_uris TEXT,
      last_modified_time TEXT, step_count INTEGER, parent_conversation_id TEXT,
      nesting_depth INTEGER, non_top_level NUMERIC
    )
  `)
  const insAgy = agyDb.prepare(
    'INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
  )
  const agyUri = JSON.stringify([`file://${encodeURI(wsAlpha)}`])
  const isoRecent = new Date(recentMs - 3_000).toISOString()
  insAgy.run(
    agyId,
    'Agy Architecture',
    'fallback',
    agyUri,
    isoRecent,
    4,
    '',
    0,
    0,
  )
  // Filtered out: child conversation, non_top_level=1, step_count=0, old
  insAgy.run(
    '33333333-3333-4333-8333-333333333334',
    'SubAgy',
    '',
    agyUri,
    isoRecent,
    2,
    agyId,
    1,
    0,
  )
  insAgy.run(
    '33333333-3333-4333-8333-333333333335',
    'NonTop',
    '',
    agyUri,
    isoRecent,
    2,
    '',
    0,
    1,
  )
  insAgy.run(
    '33333333-3333-4333-8333-333333333336',
    'ZeroSteps',
    '',
    agyUri,
    isoRecent,
    0,
    '',
    0,
    0,
  )
  insAgy.run(
    '33333333-3333-4333-8333-333333333337',
    'OldAgy',
    '',
    agyUri,
    new Date(oldMs).toISOString(),
    3,
    '',
    0,
    0,
  )
  agyDb.close()

  // 4. Pi: valid session with session_info + user prompt, plus empty session (skip)
  const piDir = join(homeDir, '.pi', 'agent', 'sessions', encodePiCwd(wsAlpha))
  mkdirSync(piDir, { recursive: true })
  const piId = '44444444-4444-4444-8444-444444444444'
  const piFile = join(piDir, `2026-12-28T01-00-00-000Z_${piId}.jsonl`)
  writeFileSync(
    piFile,
    `${JSON.stringify({ type: 'session', version: 3, id: piId, cwd: wsAlpha })}\n${JSON.stringify({ type: 'message', id: 'm1', message: { role: 'user', content: [{ type: 'text', text: 'Initial pi question' }] } })}\n${JSON.stringify({ type: 'session_info', name: 'Pi Renamed Session' })}\n`,
    'utf8',
  )
  setMtime(piFile, recentMs - 4_000)
  const piEmptyFile = join(
    piDir,
    '2026-12-28T01-00-00-000Z_44444444-4444-4444-8444-444444444445.jsonl',
  )
  writeFileSync(
    piEmptyFile,
    `${JSON.stringify({ type: 'session', version: 3, id: '44444444-4444-4444-8444-444444444445', cwd: wsAlpha })}\n${JSON.stringify({ type: 'session_info', name: 'No Prompt Shell' })}\n`,
    'utf8',
  )
  setMtime(piEmptyFile, recentMs - 4_000)

  // 5. Vela: vela.db with normal session (title from first user msg), /btw side chat (skip), channel-bound (skip), legacy channel (skip), old (skip)
  const velaDir = join(homeDir, '.vela')
  mkdirSync(velaDir, { recursive: true })
  const velaDbPath = join(velaDir, 'vela.db')
  const velaDb = new DatabaseSync(velaDbPath)
  velaDb.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY, project_id TEXT, kind TEXT, driver TEXT, name TEXT,
      archived INTEGER, location_json TEXT, leaf_message_id TEXT,
      parent_session_id TEXT, model TEXT, thinking_level TEXT,
      created_at TEXT, updated_at TEXT
    );
    CREATE TABLE vela_messages (
      id TEXT PRIMARY KEY, session_id TEXT, parent_id TEXT, run_id TEXT,
      seq INTEGER, kind TEXT, role TEXT, content_json TEXT, details_json TEXT,
      input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER,
      cache_write_tokens INTEGER, created_at TEXT
    );
    CREATE TABLE events (
      seq INTEGER PRIMARY KEY, session_id TEXT, type TEXT, payload_json TEXT, created_at TEXT
    );
    CREATE TABLE channel_bindings (session_id TEXT);
    CREATE TABLE kv_meta (key TEXT PRIMARY KEY, value TEXT);
  `)
  const velaId = 'vela_past_01'
  const locJson = JSON.stringify({ environment: 'local', cwd: wsAlpha })
  const isoVela = new Date(recentMs - 5_000).toISOString()
  const insSess = velaDb.prepare(
    'INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  )
  insSess.run(
    velaId,
    null,
    'chat',
    'vela',
    null,
    0,
    locJson,
    'vm2',
    null,
    'claude-sonnet-4',
    null,
    isoVela,
    isoVela,
  )
  velaDb
    .prepare(
      'INSERT INTO vela_messages VALUES (?, ?, ?, NULL, ?, ?, ?, ?, NULL, NULL, NULL, NULL, NULL, ?)',
    )
    .run(
      'vm1',
      velaId,
      null,
      1,
      'message',
      'user',
      JSON.stringify({ content: 'Vela first user prompt' }),
      isoVela,
    )
  velaDb
    .prepare(
      'INSERT INTO vela_messages VALUES (?, ?, ?, NULL, ?, ?, ?, ?, NULL, NULL, NULL, NULL, NULL, ?)',
    )
    .run(
      'vm2',
      velaId,
      'vm1',
      2,
      'message',
      'assistant',
      JSON.stringify({ content: [{ type: 'text', text: 'Vela reply' }] }),
      isoVela,
    )
  // Filtered out: /btw side chat, channel_bindings, legacy channel, project session, old
  insSess.run(
    'vela_btw_02',
    null,
    'chat',
    'vela',
    'Side chat',
    0,
    locJson,
    null,
    velaId,
    null,
    null,
    isoVela,
    isoVela,
  )
  insSess.run(
    'vela_chan_03',
    null,
    'chat',
    'vela',
    'Lark group',
    0,
    locJson,
    null,
    null,
    null,
    null,
    isoVela,
    isoVela,
  )
  velaDb.prepare('INSERT INTO channel_bindings VALUES (?)').run('vela_chan_03')
  insSess.run(
    'vela_legacy_04',
    null,
    'chat',
    'vela',
    'Legacy chan',
    0,
    locJson,
    null,
    null,
    null,
    null,
    isoVela,
    isoVela,
  )
  velaDb
    .prepare('INSERT INTO kv_meta VALUES (?, ?)')
    .run('legacy_session_channel:vela_legacy_04', '1')
  insSess.run(
    'vela_proj_05',
    'proj-1',
    'work',
    'vela',
    'Project work',
    0,
    locJson,
    null,
    null,
    null,
    null,
    isoVela,
    isoVela,
  )
  insSess.run(
    'vela_old_06',
    null,
    'chat',
    'vela',
    'Old Vela',
    0,
    locJson,
    null,
    null,
    null,
    null,
    new Date(oldMs).toISOString(),
    new Date(oldMs).toISOString(),
  )
  velaDb.close()

  return {
    claudeId,
    claudeFile,
    codexId,
    codexEscapeId,
    codexDbPath,
    codexRollout,
    agyId,
    agyDbPath,
    agyTranscript,
    piId,
    piFile,
    velaId,
    velaDir,
    velaDbPath,
  }
}

describe('Slice 1: Past CLI Sessions Discovery (Local + Remote) & HerdrArchiveService', () => {
  test('discovers all 5 local engines strictly read-only without creating SQLite sidecars, applying filters and caps', () => {
    const dir = makeTempDir('vela-past-local-')
    const fakeHome = join(dir, 'home')
    mkdirSync(fakeHome, { recursive: true })
    const wsAlpha = '/workspaces/alpha repo'
    const nowMs = Date.UTC(2026, 11, 29, 2, 0, 0)
    const seeded = seedFiveEngineHome(fakeHome, wsAlpha, nowMs)

    const discovery = discoverLocalPastSessions({
      workspaces: [
        {
          cwd: wsAlpha,
          machine: null,
          spaceId: 'sp-alpha',
          spaceName: 'Alpha',
        },
      ],
      homeDir: fakeHome,
      nowMs,
    })
    expect(discovery.hadErrors).toBe(false)
    const results = discovery.sessions

    // Zero -wal/-shm sidecars created on checkpointed SQLite DBs!
    for (const dbPath of [
      seeded.codexDbPath,
      seeded.agyDbPath,
      seeded.velaDbPath,
    ]) {
      expect(existsSync(`${dbPath}-wal`)).toBe(false)
      expect(existsSync(`${dbPath}-shm`)).toBe(false)
    }

    const byKey = new Map(results.map((r) => [`${r.engine}:${r.sessionId}`, r]))
    expect(byKey.get(`claude:${seeded.claudeId}`)).toMatchObject({
      title: 'Custom Auth Rename',
      spaceId: 'sp-alpha',
      transcriptPath: seeded.claudeFile,
    })
    expect(byKey.get(`codex:${seeded.codexId}`)).toMatchObject({
      title: 'Codex Bugfix',
      transcriptPath: seeded.codexRollout,
    })
    // Escaped rollout_path is omitted safely while session remains listed.
    expect(
      byKey.get(`codex:${seeded.codexEscapeId}`)?.transcriptPath,
    ).toBeUndefined()
    expect(byKey.get(`agy:${seeded.agyId}`)).toMatchObject({
      title: 'Agy Architecture',
      transcriptPath: seeded.agyTranscript,
    })
    expect(byKey.get(`pi:${seeded.piId}`)).toMatchObject({
      title: 'Pi Renamed Session',
      transcriptPath: seeded.piFile,
    })
    expect(byKey.get(`vela:${seeded.velaId}`)?.title).toBe(
      'Vela first user prompt',
    )
    expect(byKey.get(`vela:${seeded.velaId}`)?.transcriptPath).toBeUndefined()
    // Exactly those 6 valid sessions (claude + 2 codex + agy + pi + vela).
    expect(results).toHaveLength(6)

    // Verify deterministic short IDs satisfy archiveIdSchema.
    for (const r of results) {
      const id = makePastChatId(r.machine, r.engine, r.sessionId)
      expect(isPastChatId(id)).toBe(true)
      expect(id.length).toBeLessThanOrEqual(36)
      expect(archiveIdSchema.safeParse(id).success).toBe(true)
    }

    // Verify 20-per-workspace-per-engine cap keeps newest 20.
    const claudeDir = join(
      fakeHome,
      '.claude',
      'projects',
      encodeClaudeCwd(wsAlpha),
    )
    for (let i = 0; i < 25; i++) {
      const id = `99999999-9999-4999-8999-${String(i).padStart(12, '0')}`
      const p = join(claudeDir, `${id}.jsonl`)
      writeFileSync(
        p,
        `${JSON.stringify({ type: 'user', message: { role: 'user', content: `Prompt ${i}` } })}\n`,
        'utf8',
      )
      setMtime(p, nowMs - (30 - i) * 1000)
    }
    const capped = discoverLocalPastSessions({
      workspaces: [{ cwd: wsAlpha, machine: null }],
      homeDir: fakeHome,
      nowMs,
    }).sessions.filter((r) => r.engine === 'claude')
    expect(capped).toHaveLength(PAST_PER_WORKSPACE_PER_ENGINE)
    expect(capped[0]?.title).toBe('Prompt 24')
  })

  test('head parsers and workspace exclusion rules enforce strict security and noise bounds', () => {
    expect(
      parseClaudePastHead(
        `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'A'.repeat(150) } })}\n`,
      )?.title.length,
    ).toBe(120)
    expect(
      parseClaudePastHead(
        '{"type":"user","message":{"role":"user","content":[{"type":"text","text":"Cut line text"},{"type":"image","data":"AAAA',
      )?.title,
    ).toBe('Cut line text')
    expect(
      parsePiPastHead(
        `${JSON.stringify({ type: 'session', id: 'p1' })}\n${JSON.stringify({ type: 'session_info', name: 'Only name' })}\n`,
      ),
    ).toBeNull()

    const opts = {
      isLocal: true,
      homeDir: '/Users/alice',
      velaAgentDir: '/Users/alice/.vela',
      tmpDir: '/custom-tmp',
      resolveRealpath: (p: string) =>
        p === '/Users/alice/sneaky-link' ? '/private/tmp/escape' : p,
    }
    expect(isExcludedWorkspacePath('/tmp/work', opts)).toBe(true)
    expect(isExcludedWorkspacePath('/private/tmp/work', opts)).toBe(true)
    expect(isExcludedWorkspacePath('/var/folders/ab/cd/T/foo', opts)).toBe(true)
    expect(isExcludedWorkspacePath('/custom-tmp/sub', opts)).toBe(true)
    expect(
      isExcludedWorkspacePath('/Users/alice/.vela/herdr-worktrees/w1', opts),
    ).toBe(true)
    expect(
      isExcludedWorkspacePath('/Users/alice/.vela/projects/p1', opts),
    ).toBe(true)
    expect(isExcludedWorkspacePath('/Users/alice/sneaky-link', opts)).toBe(true)
    expect(isExcludedWorkspacePath('/Users/alice/repos/vela', opts)).toBe(false)
    expect(isExcludedWorkspacePath('/tmp-not-tmp/repo', opts)).toBe(false)
  })

  test('remote 1-RTT python3 scanner discovers all 5 engines over real python3, blocks symlink escapes, caches 60s cooldown, and degrades offline hosts', async () => {
    const dir = makeTempDir('vela-past-remote-')
    const remoteHome = join(dir, 'remote-home')
    mkdirSync(remoteHome, { recursive: true })
    const wsRemote = '/srv/repos/alpha'
    let nowMs = Date.UTC(2026, 11, 29, 2, 0, 0)
    const seeded = seedFiveEngineHome(remoteHome, wsRemote, nowMs)

    const execCalls: string[] = []
    const scanner = new RemotePastSessionsScanner({
      homeDir: join(dir, 'local-home'),
      cooldownMs: 60_000,
      now: () => nowMs,
      machineExec: async (opts) => {
        execCalls.push(opts.on ?? '')
        if (opts.on === 'offline-host') {
          throw new Error('ssh: host unreachable')
        }
        const proc = spawnSync(opts.argv![0]!, opts.argv!.slice(1), {
          input: typeof opts.input === 'string' ? opts.input : '',
          encoding: 'utf8',
          env: { ...process.env, HOME: remoteHome },
        })
        return {
          stdout: proc.stdout ?? '',
          stderr: proc.stderr ?? '',
          code: proc.status ?? 1,
          timed_out: false,
          truncated: false,
        }
      },
    })

    const remoteWorkspaces = new Map([
      [
        'good-host',
        [
          {
            cwd: wsRemote,
            machine: 'good-host',
            spaceId: 'sp-r',
            spaceName: 'Remote Alpha',
          },
        ],
      ],
      ['offline-host', [{ cwd: '/srv/repos/beta', machine: 'offline-host' }]],
    ])
    const connected = new Set(['good-host', 'offline-host'])

    const firstRes = await scanner.discoverAll(remoteWorkspaces, connected)
    expect(firstRes.hadErrors).toBe(true)
    const first = firstRes.sessions
    expect(execCalls.sort()).toEqual(['good-host', 'offline-host'])
    // Zero -wal/-shm sidecars created on remote SQLite DBs!
    for (const dbPath of [
      seeded.codexDbPath,
      seeded.agyDbPath,
      seeded.velaDbPath,
    ]) {
      expect(existsSync(`${dbPath}-wal`)).toBe(false)
      expect(existsSync(`${dbPath}-shm`)).toBe(false)
    }

    const engines = new Set(first.map((s) => s.engine))
    expect(engines).toEqual(new Set(['claude', 'codex', 'agy', 'pi', 'vela']))
    const claudeItem = first.find((s) => s.engine === 'claude')!
    expect(claudeItem.transcriptPath).toBe(
      `.claude/projects/${encodeClaudeCwd(wsRemote)}/${seeded.claudeId}.jsonl`,
    )
    expect(claudeItem.spaceId).toBe('sp-r')
    // Symlink escape file was strictly rejected!
    expect(
      first.some((s) => s.sessionId === '11111111-1111-4111-8111-111111111116'),
    ).toBe(false)
    // Codex escaped rollout_path omitted safely.
    expect(
      first.find((s) => s.sessionId === seeded.codexEscapeId)?.transcriptPath,
    ).toBeUndefined()
    expect(
      first.find((s) => s.engine === 'vela')?.transcriptPath,
    ).toBeUndefined()

    // Within 60s cooldown -> 0 new machineExec calls!
    execCalls.length = 0
    nowMs += 30_000
    const cached = await scanner.discoverAll(remoteWorkspaces, connected)
    expect(execCalls).toHaveLength(0)
    expect(cached.sessions).toHaveLength(first.length)

    // After 60s cooldown -> re-probes cleanly.
    nowMs += 35_000
    await scanner.discoverAll(remoteWorkspaces, connected)
    expect(execCalls.sort()).toEqual(['good-host', 'offline-host'])
  })

  test('HerdrArchiveService migrates v1 JSON, deduplicates active/sleeping/manual/Projects, previews read-only, reopens (120s TTL), forgets non-destructively, and syncs pastChatsCount + snapshot deltas', async () => {
    const dir = makeTempDir('vela-past-svc-')
    const fakeHome = join(dir, 'home')
    const userDataDir = join(dir, 'userData')
    mkdirSync(fakeHome, { recursive: true })
    mkdirSync(userDataDir, { recursive: true })

    const wsAlpha = '/workspaces/alpha'
    let nowMs = Date.UTC(2026, 11, 29, 2, 0, 0)
    const seeded = seedFiveEngineHome(fakeHome, wsAlpha, nowMs)

    // Seed legacy v1 plain-array JSON with a manual archive matching codexId (manual must win!).
    const legacyManual: HerdrArchivedChat = {
      id: 'arch-legacy-codex',
      title: 'Manual Codex Archive Title',
      engine: 'codex',
      machine: null,
      cwd: wsAlpha,
      spaceId: 'sp-alpha',
      sessionId: seeded.codexId,
      transcriptPath: seeded.codexRollout,
      terminalAddress: 't-old',
      archivedAt: nowMs - 10_000,
      canReopen: true,
    }
    writeFileSync(
      join(userDataDir, 'herdr-archived-chats.json'),
      JSON.stringify([legacyManual]),
      'utf8',
    )

    // Active terminals: sleeping pi session + managed Projects v2 agy session.
    const snapshot = makeSnapshot({
      docs: {
        '': {
          machine: null,
          version: 1,
          spaces: [
            { id: 'sp-alpha', name: 'Alpha', folder: wsAlpha, tabs: [] },
          ],
        },
      },
      sleeping: {
        't-sleep-pi': {
          agent: 'pi',
          sessionId: seeded.piId,
          sleptAtMs: nowMs - 500,
          resting: true,
          cwd: wsAlpha,
        },
      },
    })

    const runCalls: unknown[] = []
    const publishedArchived: HerdrArchivedChat[][] = []
    const publishedPastCounts: number[] = []

    const client: HerdrArchiveClient = {
      getSnapshot: () => snapshot,
      get: async () => makeTerminal('t-new'),
      run: async (input) => {
        runCalls.push(input)
        return makeTerminal('t-reopened', { cwd: wsAlpha })
      },
      kill: async () => makeTerminal('t-killed', { state: 'finished' }),
      rm: async () => {},
      label: async () => makeTerminal('t-reopened'),
      fileRead: async ({ path }) => {
        const text = readFileSync(path, 'utf8')
        const lines = text.split('\n').filter(Boolean).length
        return { text, first: 1, last: lines, lines }
      },
      machineExec: async () => ({
        stdout: '{"sessions":[]}',
        stderr: '',
        stdoutBytes: new Uint8Array(),
        stderrBytes: new Uint8Array(),
        stdoutBase64: '',
        stderrBase64: '',
        code: 0,
        signal: null,
        truncated: false,
        timed_out: false,
        ms: 1,
      }),
      setArchivedChats: (chats) => publishedArchived.push([...chats]),
      setPastChatsCount: (count) => publishedPastCounts.push(count),
    }

    const svc = new HerdrArchiveService({
      client,
      userDataDir,
      homeDir: fakeHome,
      velaAgentDir: seeded.velaDir,
      fetchVelaMessages: (input) =>
        fetchLocalVelaSessionDirect(seeded.velaDir, input),
      getManagedProjectSessionIds: () => new Set([seeded.agyId]),
      now: () => nowMs,
    })
    activeServices.push(svc)

    // Snapshot archivedChats overlay stays bounded to manual archives only!
    expect(publishedArchived.at(-1)).toHaveLength(1)
    expect(publishedArchived.at(-1)?.[0]?.source).toBe('archived')

    // Cold-cache direct read-only transcript preview on past Claude session works without spawning any terminal!
    const pastClaudeId = makePastChatId(null, 'claude', seeded.claudeId)
    const preview = await svc.getArchivedTranscript(pastClaudeId)
    expect(preview.binding.kind).toBe('file')
    expect(preview.messages.length).toBeGreaterThanOrEqual(1)
    expect(runCalls).toHaveLength(0)

    // Direct read-only preview on past Vela session reads local vela.db directly.
    const pastVelaId = makePastChatId(null, 'vela', seeded.velaId)
    const velaPreview = await svc.getArchivedTranscript(pastVelaId)
    expect(velaPreview.binding.kind).toBe('vela-rpc')
    expect(velaPreview.messages.length).toBeGreaterThanOrEqual(2)

    // listArchivedChats merges manual + filtered past:
    // - codexId: manual archive wins (no duplicate past:codex)
    // - piId: excluded by sleeping terminal
    // - agyId: excluded by Projects v2 managed session ID
    // - claudeId, codexEscapeId, velaId: included as source: 'past'
    const all = await svc.listArchivedChats()
    expect(all.find((c) => c.id === 'arch-legacy-codex')?.source).toBe(
      'archived',
    )
    expect(
      all.some((c) => c.id === makePastChatId(null, 'codex', seeded.codexId)),
    ).toBe(false)
    expect(all.some((c) => c.sessionId === seeded.piId)).toBe(false)
    expect(all.some((c) => c.sessionId === seeded.agyId)).toBe(false)
    expect(all.filter((c) => c.source === 'past')).toHaveLength(3)
    expect(publishedPastCounts.at(-1)).toBe(3)

    // Reopen past Claude session -> calls resumeHerdrTerminal with matching cwd/spaceId, suppresses for 120s TTL!
    const reopened = await svc.reopenArchivedChat(pastClaudeId)
    expect(reopened.resumed).toBe(true)
    expect(runCalls).toHaveLength(1)
    const launchInput = runCalls[0] as {
      cwd?: string
      labels?: Record<string, string>
    }
    expect(launchInput.cwd).toBe(wsAlpha)
    expect(launchInput.labels?.['herdr.space']).toBe('sp-alpha')
    expect(launchInput.labels?.['vela.session']).toBe(
      `claude:id:${seeded.claudeId}`,
    )
    expect(
      (await svc.listArchivedChats()).some((c) => c.id === pastClaudeId),
    ).toBe(false)

    // Advance clock past 120s TTL without live terminal -> reappears cleanly.
    nowMs += 125_000
    expect(
      (await svc.listArchivedChats()).some((c) => c.id === pastClaudeId),
    ).toBe(true)

    // Non-destructive forget on past Claude session -> writes v2 JSON hidden list, NEVER deletes file on disk!
    expect(await svc.forgetArchivedChat(pastClaudeId)).toBe(true)
    expect(existsSync(seeded.claudeFile)).toBe(true)
    const persisted = JSON.parse(
      readFileSync(join(userDataDir, 'herdr-archived-chats.json'), 'utf8'),
    ) as { version: number; chats: HerdrArchivedChat[]; hidden: string[] }
    expect(persisted.version).toBe(2)
    expect(persisted.hidden).toContain(
      pastSessionKey(null, 'claude', seeded.claudeId),
    )
    expect(
      (await svc.listArchivedChats()).some((c) => c.id === pastClaudeId),
    ).toBe(false)

    // Reload from disk -> hidden suppression persists!
    const svcReloaded = new HerdrArchiveService({
      client,
      userDataDir,
      homeDir: fakeHome,
      velaAgentDir: seeded.velaDir,
      getManagedProjectSessionIds: () => new Set([seeded.agyId]),
      now: () => nowMs,
    })
    activeServices.push(svcReloaded)
    expect(
      (await svcReloaded.listArchivedChats()).some(
        (c) => c.id === pastClaudeId,
      ),
    ).toBe(false)

    // Verify HerdrSnapshotDelta round-trips pastChatsCount & HerdrArchivedChat.source cleanly.
    const s1 = makeSnapshot({
      archivedChats: [{ ...legacyManual, source: 'archived' }],
      pastChatsCount: 3,
    })
    const s2 = makeSnapshot({
      archivedChats: [{ ...legacyManual, source: 'archived' }],
      pastChatsCount: 5,
    })
    const s3 = makeSnapshot({
      archivedChats: [{ ...legacyManual, source: 'archived' }],
    })
    const d12 = diffHerdrSnapshot(s1, s2)
    expect(d12?.set?.pastChatsCount).toBe(5)
    expect(applyHerdrSnapshotDelta(s1, d12!)).toEqual(s2)
    const d23 = diffHerdrSnapshot(s2, s3)
    expect(d23?.unset).toContain('pastChatsCount')
    expect(applyHerdrSnapshotDelta(s2, d23!)).toEqual(s3)
  })

  test('supports cold-cache subagent target resolution, live/snoozed terminal dedup, CODEX_HOME/agyDataDir overrides, and clean observeSnapshot background refresh disposal', async () => {
    const dir = makeTempDir('vela-past-edge-')
    const fakeHome = join(dir, 'home')
    const userDataDir = join(dir, 'userData')
    const customCodexHome = join(dir, 'custom-codex')
    const customAgyDir = join(dir, 'custom-agy')
    mkdirSync(fakeHome, { recursive: true })
    mkdirSync(userDataDir, { recursive: true })
    mkdirSync(customCodexHome, { recursive: true })
    mkdirSync(customAgyDir, { recursive: true })

    const ws = '/workspaces/beta'
    const nowMs = Date.UTC(2026, 11, 29, 3, 0, 0)
    const seeded = seedFiveEngineHome(fakeHome, ws, nowMs)

    // Custom CODEX_HOME state_1.sqlite + custom agyDataDir conversation_summaries.db
    const customCodexId = '55555555-5555-4555-8555-555555555555'
    const cdb = new DatabaseSync(join(customCodexHome, 'state_1.sqlite'))
    cdb.exec(
      'CREATE TABLE threads (id TEXT, cwd TEXT, title TEXT, archived INTEGER, updated_at INTEGER)',
    )
    cdb
      .prepare('INSERT INTO threads VALUES (?, ?, ?, 0, ?)')
      .run(
        customCodexId,
        ws,
        'Custom Codex Home',
        Math.floor((nowMs - 5_000) / 1000),
      )
    cdb.close()

    const customAgyId = '66666666-6666-4666-8666-666666666666'
    const adb = new DatabaseSync(
      join(customAgyDir, 'conversation_summaries.db'),
    )
    adb.exec(
      'CREATE TABLE conversation_summaries (conversation_id TEXT, title TEXT, preview TEXT, workspace_uris TEXT, last_modified_time TEXT, step_count INTEGER, parent_conversation_id TEXT, nesting_depth INTEGER)',
    )
    adb
      .prepare(
        'INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        customAgyId,
        'Custom Agy Dir',
        '',
        JSON.stringify([`file://${ws}`]),
        new Date(nowMs - 4_000).toISOString(),
        2,
        '',
        0,
      )
    adb.close()

    const customDiscovered = discoverLocalPastSessions({
      workspaces: [{ cwd: ws, machine: null }],
      homeDir: fakeHome,
      agyDataDir: customAgyDir,
      env: { CODEX_HOME: customCodexHome },
      nowMs,
    }).sessions
    expect(
      customDiscovered.some(
        (s) => s.engine === 'codex' && s.sessionId === customCodexId,
      ),
    ).toBe(true)
    expect(
      customDiscovered.some(
        (s) => s.engine === 'agy' && s.sessionId === customAgyId,
      ),
    ).toBe(true)

    // Live terminal with vela.session label excludes claudeId; snoozed terminal with cached binding excludes piId.
    const liveClaude = makeTerminal('t-live-claude', {
      cwd: ws,
      labels: { 'vela.session': `claude:id:${seeded.claudeId}` },
    })
    const snoozedPi = makeTerminal('t-snoozed-pi', {
      engine: 'pi',
      cwd: ws,
      state: 'finished',
    })
    const snapshot = makeSnapshot({
      terminals: [liveClaude, snoozedPi],
      snoozed: {
        't-snoozed-pi': {
          terminal: 't-snoozed-pi',
          resumeAtMs: nowMs + 60_000,
          snoozedAtMs: nowMs - 1_000,
          reason: 'manual',
          auto: false,
        },
      },
      docs: {
        '': {
          machine: null,
          version: 1,
          spaces: [{ id: 'sp-beta', name: 'Beta', folder: ws, tabs: [] }],
        },
      },
    })

    const counts: number[] = []
    const svc = new HerdrArchiveService({
      client: {
        getSnapshot: () => snapshot,
        get: async () => liveClaude,
        run: async () => liveClaude,
        kill: async () => liveClaude,
        rm: async () => {},
        label: async () => liveClaude,
        fileRead: async () => ({ text: '', first: 1, last: 0, lines: 0 }),
        machineExec: async () => ({
          stdout: '{"sessions":[]}',
          stderr: '',
          stdoutBytes: new Uint8Array(),
          stderrBytes: new Uint8Array(),
          stdoutBase64: '',
          stderrBase64: '',
          code: 0,
          signal: null,
          truncated: false,
          timed_out: false,
          ms: 1,
        }),
        setArchivedChats: () => {},
        setPastChatsCount: (c) => counts.push(c),
      },
      transcriptService: {
        resolveActiveBinding: async () => null,
        getCachedBinding: (addr) =>
          addr === 't-snoozed-pi'
            ? {
                kind: 'file',
                engine: 'pi',
                sessionId: seeded.piId,
                path: seeded.piFile,
                source: 'label',
              }
            : null,
      },
      userDataDir,
      homeDir: fakeHome,
      velaAgentDir: seeded.velaDir,
      backgroundRefreshDebounceMs: 10,
      now: () => nowMs,
    })
    activeServices.push(svc)

    // Cold-cache resolveArchivedSubagentTarget works for past codex session.
    const pastCodexId = makePastChatId(null, 'codex', seeded.codexId)
    const subTarget = await svc.resolveArchivedSubagentTarget(pastCodexId)
    expect(subTarget?.isArchived).toBe(true)
    expect(subTarget?.binding.kind).toBe('file')

    // Live claude & snoozed pi are excluded; remaining 4 past items (2 codex + agy + vela) reported.
    const listed = await svc.listArchivedChats()
    expect(listed.some((c) => c.sessionId === seeded.claudeId)).toBe(false)
    expect(listed.some((c) => c.sessionId === seeded.piId)).toBe(false)
    expect(listed).toHaveLength(4)

    // observeSnapshot schedules background refresh and dispose cancels cleanly with 0 leaks.
    svc.observeSnapshot(snapshot)
    await new Promise((r) => setTimeout(r, 30))
    expect(counts.at(-1)).toBe(4)
    svc.dispose()
  })

  test('Fix 1 & Fix 3: remote connect/disconnect invalidates archive cache and in-flight coalescing re-runs on topology or force change', async () => {
    const dir = makeTempDir('vela-past-fix13-')
    const fakeHome = join(dir, 'home')
    const userDataDir = join(dir, 'userData')
    mkdirSync(fakeHome, { recursive: true })
    mkdirSync(userDataDir, { recursive: true })

    const wsRemote = '/srv/repos/remote-one'
    const nowMs = Date.UTC(2026, 11, 29, 4, 0, 0)
    let machineConnected = false
    let remoteCallCount = 0
    let releaseFirstRemote: (() => void) | null = null
    let firstRemoteEntered: (() => void) | null = null
    const firstEnteredPromise = new Promise<void>((resolve) => {
      firstRemoteEntered = resolve
    })

    const getSnap = (): HerdrSnapshot =>
      makeSnapshot({
        machines: [
          {
            name: 'devbox',
            host: 'devbox.local',
            state: machineConnected ? 'connected' : 'offline',
            error: null,
          },
        ],
        docs: {
          devbox: {
            machine: 'devbox',
            version: 1,
            spaces: [
              { id: 'sp-r1', name: 'Remote One', folder: wsRemote, tabs: [] },
            ],
          },
        },
      })

    const svc = new HerdrArchiveService({
      client: {
        getSnapshot: getSnap,
        get: async () => makeTerminal('t1'),
        run: async () => makeTerminal('t1'),
        kill: async () => makeTerminal('t1'),
        rm: async () => {},
        label: async () => makeTerminal('t1'),
        fileRead: async () => ({ text: '', first: 1, last: 0, lines: 0 }),
        machineExec: async () => {
          remoteCallCount++
          const callNum = remoteCallCount
          if (callNum === 1) {
            firstRemoteEntered?.()
            await new Promise<void>((resolve) => {
              releaseFirstRemote = resolve
            })
          }
          return {
            stdout: JSON.stringify({
              sessions: [
                {
                  engine: 'claude',
                  sessionId: `aaaaaaaa-aaaa-4aaa-8aaa-00000000000${callNum}`,
                  title: `Remote Session #${callNum}`,
                  cwd: wsRemote,
                  updatedAtMs: nowMs - 1_000,
                },
              ],
            }),
            stderr: '',
            stdoutBytes: new Uint8Array(),
            stderrBytes: new Uint8Array(),
            stdoutBase64: '',
            stderrBase64: '',
            code: 0,
            signal: null,
            truncated: false,
            timed_out: false,
            ms: 1,
          }
        },
        setArchivedChats: () => {},
        setPastChatsCount: () => {},
      },
      userDataDir,
      homeDir: fakeHome,
      pastLocalTtlMs: 30_000,
      pastRemoteCooldownMs: 60_000,
      now: () => nowMs,
    })
    activeServices.push(svc)

    // Initial scan while remote is offline -> 0 remote calls, 0 sessions.
    expect(await svc.listArchivedChats()).toHaveLength(0)
    expect(remoteCallCount).toBe(0)

    // Fix 1: Remote connects within 30s TTL -> refreshSig changes, immediately probes remote!
    machineConnected = true
    const scan1Promise = svc.listArchivedChats()
    await firstEnteredPromise

    // Fix 3: While scan1 (force=false) is in flight, trigger force=true refresh -> awaits scan1 and re-runs!
    const forcedPromise = svc.refreshPastChatsCount({ force: true })
    releaseFirstRemote?.()

    const [firstList, forcedCount] = await Promise.all([
      scan1Promise,
      forcedPromise,
    ])
    expect(firstList).toHaveLength(1)
    expect(forcedCount).toBe(1)
    expect(remoteCallCount).toBe(2)
    expect((await svc.listArchivedChats())[0]?.title).toBe('Remote Session #2')

    // Fix 1: Remote disconnects within 30s TTL -> refreshSig changes, immediately drops remote session!
    machineConnected = false
    expect(await svc.listArchivedChats()).toHaveLength(0)

    // Fix 3: Mid-flight topology change (force: false) also triggers follow-up scan instead of returning stale results.
    machineConnected = true
    let releaseTopoScan1: (() => void) | null = null
    let topoScan1Entered: (() => void) | null = null
    const topoEntered = new Promise<void>((resolve) => {
      topoScan1Entered = resolve
    })
    let topoStage = 1
    let topoCalls = 0
    const svcTopo = new HerdrArchiveService({
      client: {
        getSnapshot: () =>
          makeSnapshot({
            machines: [
              {
                name: 'devbox',
                host: 'devbox.local',
                state: 'connected',
                error: null,
              },
            ],
            docs: {
              devbox: {
                machine: 'devbox',
                version: 1,
                spaces:
                  topoStage === 1
                    ? [{ id: 'sp-1', name: 'One', folder: '/srv/w1', tabs: [] }]
                    : [
                        {
                          id: 'sp-1',
                          name: 'One',
                          folder: '/srv/w1',
                          tabs: [],
                        },
                        {
                          id: 'sp-2',
                          name: 'Two',
                          folder: '/srv/w2',
                          tabs: [],
                        },
                      ],
              },
            },
          }),
        get: async () => makeTerminal('t1'),
        run: async () => makeTerminal('t1'),
        kill: async () => makeTerminal('t1'),
        rm: async () => {},
        label: async () => makeTerminal('t1'),
        fileRead: async () => ({ text: '', first: 1, last: 0, lines: 0 }),
        machineExec: async (opts) => {
          topoCalls++
          const spec = JSON.parse(String(opts.input ?? '{}')) as {
            workspaces: string[]
          }
          if (topoCalls === 1) {
            topoScan1Entered?.()
            await new Promise<void>((resolve) => {
              releaseTopoScan1 = resolve
            })
          }
          return {
            stdout: JSON.stringify({
              sessions: spec.workspaces.map((cwd, idx) => ({
                engine: 'claude',
                sessionId: `cccccccc-cccc-4ccc-8ccc-00000000000${idx + 1}`,
                title: `Chat for ${cwd}`,
                cwd,
                updatedAtMs: nowMs - 1_000 - idx,
              })),
            }),
            stderr: '',
            stdoutBytes: new Uint8Array(),
            stderrBytes: new Uint8Array(),
            stdoutBase64: '',
            stderrBase64: '',
            code: 0,
            signal: null,
            truncated: false,
            timed_out: false,
            ms: 1,
          }
        },
        setArchivedChats: () => {},
        setPastChatsCount: () => {},
      },
      userDataDir,
      homeDir: fakeHome,
      pastLocalTtlMs: 30_000,
      pastRemoteCooldownMs: 60_000,
      now: () => nowMs,
    })
    activeServices.push(svcTopo)

    const pTopo1 = svcTopo.listArchivedChats()
    await topoEntered
    topoStage = 2
    const pTopo2 = svcTopo.listArchivedChats()
    releaseTopoScan1?.()

    const [topoRes1, topoRes2] = await Promise.all([pTopo1, pTopo2])
    expect(topoCalls).toBe(2)
    expect(topoRes1.length).toBeGreaterThanOrEqual(1)
    expect(topoRes2.map((c) => c.cwd).sort()).toEqual(['/srv/w1', '/srv/w2'])
  })

  test('Fix 2 & Fix 3: remote scanner gates cross-workspace cooldown strictly on failed hosts and coalesces mismatched in-flight scans', async () => {
    const dir = makeTempDir('vela-past-fix23-')
    let nowMs = Date.UTC(2026, 11, 29, 4, 30, 0)
    const callsByHost = new Map<string, string[][]>()
    let releaseFirstGood: (() => void) | null = null
    let enteredFirstGood: (() => void) | null = null
    const firstGoodReady = new Promise<void>((resolve) => {
      enteredFirstGood = resolve
    })

    const scanner = new RemotePastSessionsScanner({
      homeDir: join(dir, 'home'),
      cooldownMs: 60_000,
      now: () => nowMs,
      machineExec: async (opts) => {
        const host = opts.on ?? ''
        const spec = JSON.parse(String(opts.input ?? '{}')) as {
          workspaces: string[]
        }
        const prev = callsByHost.get(host) ?? []
        prev.push(spec.workspaces)
        callsByHost.set(host, prev)

        if (host === 'failing-host') {
          throw new Error('ssh timeout')
        }
        if (host === 'good-host' && prev.length === 1) {
          enteredFirstGood?.()
          await new Promise<void>((resolve) => {
            releaseFirstGood = resolve
          })
          // Return successful empty scan for workspace A.
          return {
            stdout: JSON.stringify({ sessions: [] }),
            stderr: '',
            code: 0,
          }
        }
        return {
          stdout: JSON.stringify({
            sessions: spec.workspaces.includes('/srv/ws-b')
              ? [
                  {
                    engine: 'pi',
                    sessionId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
                    title: 'Workspace B Session',
                    cwd: '/srv/ws-b',
                    updatedAtMs: nowMs - 500,
                  },
                ]
              : [],
          }),
          stderr: '',
          code: 0,
        }
      },
    })

    const connected = new Set(['good-host', 'failing-host'])

    // Fix 3: Start scan for ws-a on good-host, then while in-flight start scan for [ws-a, ws-b].
    const p1 = scanner.discoverAll(
      new Map([
        ['good-host', [{ cwd: '/srv/ws-a', machine: 'good-host' }]],
        ['failing-host', [{ cwd: '/srv/ws-a', machine: 'failing-host' }]],
      ]),
      connected,
    )
    await firstGoodReady
    const p2 = scanner.discoverAll(
      new Map([
        [
          'good-host',
          [
            { cwd: '/srv/ws-a', machine: 'good-host' },
            { cwd: '/srv/ws-b', machine: 'good-host' },
          ],
        ],
        [
          'failing-host',
          [
            { cwd: '/srv/ws-a', machine: 'failing-host' },
            { cwd: '/srv/ws-b', machine: 'failing-host' },
          ],
        ],
      ]),
      connected,
    )
    releaseFirstGood?.()

    const [r1, r2] = await Promise.all([p1, p2])
    expect(r1.sessions).toHaveLength(0)
    // Fix 2 + Fix 3: good-host had failed:false on ws-a, so adding ws-b immediately probed [ws-a, ws-b]!
    expect(r2.sessions).toHaveLength(1)
    expect(r2.sessions[0]?.title).toBe('Workspace B Session')
    expect(callsByHost.get('good-host')).toEqual([
      ['/srv/ws-a'],
      ['/srv/ws-a', '/srv/ws-b'],
    ])
    // Fix 2: failing-host had failed:true, so adding ws-b within 60s cooldown did NOT hammer SSH again!
    expect(callsByHost.get('failing-host')).toEqual([['/srv/ws-a']])

    // Adding ws-c within 60s cooldown after non-empty/empty successful scan also probes good-host immediately.
    nowMs += 10_000
    await scanner.discoverAll(
      new Map([['good-host', [{ cwd: '/srv/ws-c', machine: 'good-host' }]]]),
      new Set(['good-host']),
    )
    expect(callsByHost.get('good-host')).toHaveLength(3)
  })

  test('Fix 4: collectKnownWorkspaces strips machine prefixes and blocks mirrored cross-host doc leaks', () => {
    const dir = makeTempDir('vela-past-fix4-')
    const snap = makeSnapshot({
      machines: [
        { name: 'hostA', host: 'a.local', state: 'connected', error: null },
        { name: 'hostB', host: 'b.local', state: 'connected', error: null },
      ],
      docs: {
        '': {
          machine: null,
          version: 1,
          spaces: [
            { id: 'sp-local', name: 'Local', folder: '/work/local', tabs: [] },
            // Mirrored remote space inside docs[''] must be attributed to hostA, NOT local!
            {
              id: 'hostA/sp-mirrored',
              name: 'Mirrored A',
              folder: '/srv/a-mirrored',
              tabs: [],
            },
          ],
        },
        hostA: {
          machine: 'hostA',
          version: 1,
          spaces: [
            { id: 'hostA/sp-1', name: 'A1', folder: '/srv/a1', tabs: [] },
            // Third-host mirrored space inside docs['hostA'] must NEVER leak to hostA or local!
            { id: 'hostB/sp-9', name: 'Leak B', folder: '/srv/b9', tabs: [] },
          ],
        },
      },
    })

    const collected = collectKnownWorkspaces({
      snapshot: snap,
      manualChats: [],
      homeDir: join(dir, 'home'),
    })
    expect(collected.local.map((w) => [w.cwd, w.spaceId])).toEqual([
      ['/work/local', 'sp-local'],
    ])
    expect(
      (collected.remoteByMachine.get('hostA') ?? []).map((w) => [
        w.cwd,
        w.spaceId,
      ]),
    ).toEqual([
      ['/srv/a1', 'sp-1'],
      ['/srv/a-mirrored', 'sp-mirrored'],
    ])
    expect(collected.remoteByMachine.get('hostB')).toBeUndefined()
  })

  test('Fix 5: corrupt local SQLite DB degrades per engine, logs error, and retries after short failure cooldown', async () => {
    const dir = makeTempDir('vela-past-fix5-')
    const fakeHome = join(dir, 'home')
    const userDataDir = join(dir, 'userData')
    mkdirSync(fakeHome, { recursive: true })
    mkdirSync(userDataDir, { recursive: true })

    const ws = '/workspaces/corrupt-check'
    let nowMs = Date.UTC(2026, 11, 29, 5, 0, 0)
    const seeded = seedFiveEngineHome(fakeHome, ws, nowMs)

    // Corrupt Codex state_5.sqlite while keeping Claude, Agy, Pi, Vela intact.
    const validCodexBytes = readFileSync(seeded.codexDbPath)
    writeFileSync(seeded.codexDbPath, 'NOT A VALID SQLITE DATABASE', 'utf8')

    const recordedErrors: LocalPastDiscoveryError[] = []
    const degraded = discoverLocalPastSessions({
      workspaces: [{ cwd: ws, machine: null }],
      homeDir: fakeHome,
      nowMs,
      onError: (err) => recordedErrors.push(err),
    })
    expect(degraded.hadErrors).toBe(true)
    expect(recordedErrors.some((e) => e.engine === 'codex')).toBe(true)
    // All 4 healthy engines still returned!
    expect(new Set(degraded.sessions.map((s) => s.engine))).toEqual(
      new Set(['claude', 'agy', 'pi', 'vela']),
    )

    // Wire HerdrArchiveService with 30s success TTL and 5s failure cooldown.
    const svcErrors: LocalPastDiscoveryError[] = []
    const snapshot = makeSnapshot({
      docs: {
        '': {
          machine: null,
          version: 1,
          spaces: [{ id: 'sp-c', name: 'C', folder: ws, tabs: [] }],
        },
      },
    })
    const svc = new HerdrArchiveService({
      client: {
        getSnapshot: () => snapshot,
        get: async () => makeTerminal('t1'),
        run: async () => makeTerminal('t1'),
        kill: async () => makeTerminal('t1'),
        rm: async () => {},
        label: async () => makeTerminal('t1'),
        fileRead: async () => ({ text: '', first: 1, last: 0, lines: 0 }),
        machineExec: async () => ({
          stdout: '{"sessions":[]}',
          stderr: '',
          stdoutBytes: new Uint8Array(),
          stderrBytes: new Uint8Array(),
          stdoutBase64: '',
          stderrBase64: '',
          code: 0,
          signal: null,
          truncated: false,
          timed_out: false,
          ms: 1,
        }),
        setArchivedChats: () => {},
        setPastChatsCount: () => {},
      },
      userDataDir,
      homeDir: fakeHome,
      velaAgentDir: seeded.velaDir,
      pastLocalTtlMs: 30_000,
      pastFailureCooldownMs: 5_000,
      onPastDiscoveryError: (err) => svcErrors.push(err),
      now: () => nowMs,
    })
    activeServices.push(svc)

    const initial = await svc.listArchivedChats()
    expect(svcErrors.some((e) => e.engine === 'codex')).toBe(true)
    expect(initial.some((c) => c.engine === 'codex')).toBe(false)

    // Repair DB and advance 2s (still inside 5s failure cooldown -> doesn't spin).
    writeFileSync(seeded.codexDbPath, validCodexBytes)
    nowMs += 2_000
    expect(
      (await svc.listArchivedChats()).some((c) => c.engine === 'codex'),
    ).toBe(false)

    // Advance past 5s failure cooldown (well under 30s success TTL!) -> recovers immediately!
    nowMs += 4_000
    expect(
      (await svc.listArchivedChats()).some(
        (c) => c.engine === 'codex' && c.sessionId === seeded.codexId,
      ),
    ).toBe(true)
  })

  test('Fix 7: Claude and Pi encoding collisions (/foo-bar vs /foo/bar) validate recorded cwd locally and over real python3 remote probe', async () => {
    const dir = makeTempDir('vela-past-fix7-')
    const fakeHome = join(dir, 'home')
    mkdirSync(fakeHome, { recursive: true })
    const wsDash = '/workspaces/foo-bar'
    const wsSlash = '/workspaces/foo/bar'
    const nowMs = Date.UTC(2026, 11, 29, 5, 30, 0)

    // Both paths encode to identical directory names for Claude and Pi!
    expect(encodeClaudeCwd(wsDash)).toBe(encodeClaudeCwd(wsSlash))
    expect(encodePiCwd(wsDash)).toBe(encodePiCwd(wsSlash))

    const claudeDir = join(
      fakeHome,
      '.claude',
      'projects',
      encodeClaudeCwd(wsDash),
    )
    mkdirSync(claudeDir, { recursive: true })
    const claudeSlashId = '77777777-7777-4777-8777-777777777771'
    const claudeDashId = '77777777-7777-4777-8777-777777777772'
    const fClaudeSlash = join(claudeDir, `${claudeSlashId}.jsonl`)
    const fClaudeDash = join(claudeDir, `${claudeDashId}.jsonl`)
    writeFileSync(
      fClaudeSlash,
      `${JSON.stringify({ type: 'user', cwd: wsSlash, message: { role: 'user', content: 'Claude Slash Repo' } })}\n`,
      'utf8',
    )
    writeFileSync(
      fClaudeDash,
      `${JSON.stringify({ type: 'user', cwd: wsDash, message: { role: 'user', content: 'Claude Dash Repo' } })}\n`,
      'utf8',
    )
    setMtime(fClaudeSlash, nowMs - 1_000)
    setMtime(fClaudeDash, nowMs - 2_000)

    const piDir = join(
      fakeHome,
      '.pi',
      'agent',
      'sessions',
      encodePiCwd(wsDash),
    )
    mkdirSync(piDir, { recursive: true })
    const piSlashId = '88888888-8888-4888-8888-888888888881'
    const piDashId = '88888888-8888-4888-8888-888888888882'
    const fPiSlash = join(piDir, `2026-12-28T01-00-00-000Z_${piSlashId}.jsonl`)
    const fPiDash = join(piDir, `2026-12-28T01-00-00-000Z_${piDashId}.jsonl`)
    writeFileSync(
      fPiSlash,
      `${JSON.stringify({ type: 'session', version: 3, id: piSlashId, cwd: wsSlash })}\n${JSON.stringify({ type: 'message', message: { role: 'user', content: 'Pi Slash Repo' } })}\n`,
      'utf8',
    )
    writeFileSync(
      fPiDash,
      `${JSON.stringify({ type: 'session', version: 3, id: piDashId, cwd: wsDash })}\n${JSON.stringify({ type: 'message', message: { role: 'user', content: 'Pi Dash Repo' } })}\n`,
      'utf8',
    )
    setMtime(fPiSlash, nowMs - 1_000)
    setMtime(fPiDash, nowMs - 2_000)

    // Local discovery for wsDash must ONLY return dash sessions (rejecting slash sessions)!
    const localDash = discoverLocalPastSessions({
      workspaces: [{ cwd: wsDash, machine: null }],
      homeDir: fakeHome,
      nowMs,
    }).sessions
    expect(localDash.map((s) => s.sessionId).sort()).toEqual(
      [claudeDashId, piDashId].sort(),
    )

    // Local discovery for wsSlash must ONLY return slash sessions!
    const localSlash = discoverLocalPastSessions({
      workspaces: [{ cwd: wsSlash, machine: null }],
      homeDir: fakeHome,
      nowMs,
    }).sessions
    expect(localSlash.map((s) => s.sessionId).sort()).toEqual(
      [claudeSlashId, piSlashId].sort(),
    )

    // Remote real python3 probe for wsDash must also strictly filter out wsSlash!
    const scanner = new RemotePastSessionsScanner({
      homeDir: join(dir, 'local-home'),
      now: () => nowMs,
      machineExec: async (opts) => {
        const proc = spawnSync(opts.argv![0]!, opts.argv!.slice(1), {
          input: typeof opts.input === 'string' ? opts.input : '',
          encoding: 'utf8',
          env: { ...process.env, HOME: fakeHome },
        })
        return {
          stdout: proc.stdout ?? '',
          stderr: proc.stderr ?? '',
          code: proc.status ?? 1,
        }
      },
    })
    const remoteDash = await scanner.discoverAll(
      new Map([['remote-box', [{ cwd: wsDash, machine: 'remote-box' }]]]),
      new Set(['remote-box']),
    )
    expect(remoteDash.hadErrors).toBe(false)
    expect(remoteDash.sessions.map((s) => s.sessionId).sort()).toEqual(
      [claudeDashId, piDashId].sort(),
    )
  })

  test('Fix 8 & Polish: custom CODEX_HOME rollout preview works, escapes fail, leading-dash IDs & persisted past: records are rejected, and remote .vela uses segment boundaries', async () => {
    const dir = makeTempDir('vela-past-fix8-')
    const fakeHome = join(dir, 'home')
    const userDataDir = join(dir, 'userData')
    const customCodexHome = join(dir, 'custom-codex-home')
    const customSessionsDir = join(
      customCodexHome,
      'sessions',
      '2026',
      '12',
      '29',
    )
    mkdirSync(fakeHome, { recursive: true })
    mkdirSync(userDataDir, { recursive: true })
    mkdirSync(customSessionsDir, { recursive: true })

    const ws = '/workspaces/codex-custom'
    const nowMs = Date.UTC(2026, 11, 29, 6, 0, 0)
    const validId = '66666666-6666-4666-8666-666666666661'
    const escapedId = '66666666-6666-4666-8666-666666666662'
    const validRollout = join(
      customSessionsDir,
      `rollout-2026-${validId}.jsonl`,
    )
    writeFileSync(
      validRollout,
      `${JSON.stringify({ type: 'session_meta', payload: { id: validId, cwd: ws } })}\n${JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'Custom CODEX_HOME prompt' } })}\n`,
      'utf8',
    )
    const outsideFile = join(dir, 'outside-codex.jsonl')
    writeFileSync(
      outsideFile,
      `${JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'Secret' } })}\n`,
      'utf8',
    )

    const cdb = new DatabaseSync(join(customCodexHome, 'state_3.sqlite'))
    cdb.exec(
      'CREATE TABLE threads (id TEXT, cwd TEXT, title TEXT, rollout_path TEXT, archived INTEGER, updated_at INTEGER)',
    )
    const ins = cdb.prepare('INSERT INTO threads VALUES (?, ?, ?, ?, 0, ?)')
    ins.run(
      validId,
      ws,
      'Custom Rollout Chat',
      validRollout,
      Math.floor(nowMs / 1000),
    )
    ins.run(
      escapedId,
      ws,
      'Outside Rollout Chat',
      outsideFile,
      Math.floor((nowMs - 1_000) / 1000),
    )
    // Leading-dash session ID must be rejected!
    ins.run(
      '-bad-flag-id',
      ws,
      'Flag Injection',
      validRollout,
      Math.floor(nowMs / 1000),
    )
    cdb.close()

    // Persisted manual JSON containing a `past:` ID must be dropped on load.
    const archiveFile = join(userDataDir, 'herdr-archived-chats.json')
    writeFileSync(
      archiveFile,
      JSON.stringify({
        version: 2,
        chats: [
          {
            id: makePastChatId(null, 'codex', validId),
            title: 'Poisoned Past Record',
            engine: 'codex',
            machine: null,
            cwd: ws,
            terminalAddress: 't-poison',
            archivedAt: nowMs,
            canReopen: true,
          },
        ],
        hidden: [],
      }),
      'utf8',
    )
    expect(loadArchiveStore(archiveFile).chats).toHaveLength(0)

    const snapshot = makeSnapshot({
      docs: {
        '': {
          machine: null,
          version: 1,
          spaces: [{ id: 'sp-cc', name: 'CC', folder: ws, tabs: [] }],
        },
      },
    })
    const svc = new HerdrArchiveService({
      client: {
        getSnapshot: () => snapshot,
        get: async () => makeTerminal('t1'),
        run: async () => makeTerminal('t1'),
        kill: async () => makeTerminal('t1'),
        rm: async () => {},
        label: async () => makeTerminal('t1'),
        fileRead: async ({ path }) => {
          const text = readFileSync(path, 'utf8')
          const lines = text.split('\n').filter(Boolean).length
          return { text, first: 1, last: lines, lines }
        },
        machineExec: async () => ({
          stdout: '{"sessions":[]}',
          stderr: '',
          stdoutBytes: new Uint8Array(),
          stderrBytes: new Uint8Array(),
          stdoutBase64: '',
          stderrBase64: '',
          code: 0,
          signal: null,
          truncated: false,
          timed_out: false,
          ms: 1,
        }),
        setArchivedChats: () => {},
        setPastChatsCount: () => {},
      },
      userDataDir,
      homeDir: fakeHome,
      env: { CODEX_HOME: customCodexHome },
      now: () => nowMs,
    })
    activeServices.push(svc)

    const listed = await svc.listArchivedChats()
    expect(listed.some((c) => c.sessionId === '-bad-flag-id')).toBe(false)
    const validChat = listed.find((c) => c.sessionId === validId)
    expect(validChat?.transcriptPath).toBe(validRollout)
    const escapedChat = listed.find((c) => c.sessionId === escapedId)
    expect(escapedChat?.transcriptPath).toBeUndefined()

    // Read-only transcript preview works seamlessly against custom CODEX_HOME!
    const transcript = await svc.getArchivedTranscript(validChat!.id)
    expect(transcript.binding.kind).toBe('file')
    expect(transcript.messages.length).toBeGreaterThanOrEqual(1)

    // Remote segment-boundary `.vela` exclusion:
    expect(
      isExcludedWorkspacePath('/srv/app/.vela/projects-backup', {
        isLocal: false,
        homeDir: fakeHome,
      }),
    ).toBe(false)
    expect(
      isExcludedWorkspacePath('/srv/app/.vela/projects/p1', {
        isLocal: false,
        homeDir: fakeHome,
      }),
    ).toBe(true)
    expect(
      isExcludedWorkspacePath('/srv/app/.vela/herdr-worktrees/w1', {
        isLocal: false,
        homeDir: fakeHome,
      }),
    ).toBe(true)
  })
})
