import { afterEach, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { zstdCompressSync } from 'node:zlib'
import { requireHerdrEngineAdapter } from '../src/main/herdr/adapters/registry.ts'
import {
  type HerdrArchiveClient,
  HerdrArchiveService,
} from '../src/main/herdr/archive-service.ts'
import {
  makePastChatId,
  resolveArchivedBinding,
  writeArchiveStoreAtomic,
} from '../src/main/herdr/archive-store.ts'
import { encodePiCwd } from '../src/main/herdr/parsers/normalize.ts'
import type {
  FileSessionBinding,
  TranscriptIO,
} from '../src/main/herdr/parsers/types.ts'
import {
  clearPastHeadCacheForTest,
  discoverLocalPastSessions,
} from '../src/main/herdr/past-sessions.ts'
import { RemotePastSessionsScanner } from '../src/main/herdr/past-sessions-remote.ts'
import { parsePiPastHead } from '../src/main/herdr/past-sessions-scope.ts'
import {
  isZstdTranscriptPath,
  MAX_ZSTD_COMPRESSED_BYTES,
  MAX_ZSTD_DECOMPRESSED_BYTES,
  REMOTE_MAX_ZSTD_COMPRESSED_BYTES,
  REMOTE_READ_ZSTD_SCRIPT,
  readLocalZstdTranscriptLines,
  readRemoteZstdTranscriptLines,
} from '../src/main/herdr/transcript-store/zstd.ts'
import { createTranscriptTailReader } from '../src/main/herdr/transcript-tail.ts'
import type { HerdrArchivedChat, HerdrSnapshot } from '../src/shared/herdr.ts'

const {
  cleanUserPrompt: cleanPiUserPromptTitle,
  extractFromHead: extractPiTitleFromHead,
} = requireHerdrEngineAdapter('pi').title

const tempDirs: string[] = []
const activeServices: HerdrArchiveService[] = []

function makeTempDir(prefix = 'vela-zstd-'): string {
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

function buildCodexRolloutLines(
  sessionId: string,
  cwd: string,
  turnCount: number,
): string {
  const lines: string[] = [
    JSON.stringify({ type: 'session_meta', payload: { id: sessionId, cwd } }),
  ]
  for (let i = 1; i <= turnCount; i++) {
    lines.push(
      JSON.stringify({
        type: 'event_msg',
        payload: { type: 'user_message', message: `User turn ${i}` },
      }),
    )
    lines.push(
      JSON.stringify({
        type: 'event_msg',
        payload: { type: 'agent_message', message: `Assistant reply ${i}` },
      }),
    )
  }
  return `${lines.join('\n')}\n`
}

function createCodexStateDb(
  codexDir: string,
  rows: Array<{
    id: string
    cwd: string
    title: string
    rolloutPath: string
    updatedAtMs: number
  }>,
): string {
  mkdirSync(codexDir, { recursive: true })
  const dbPath = join(codexDir, 'state_5.sqlite')
  const db = new DatabaseSync(dbPath)
  db.exec(`
    CREATE TABLE threads (
      id TEXT, cwd TEXT, name TEXT, title TEXT, first_user_message TEXT,
      rollout_path TEXT, archived INTEGER, thread_source TEXT, source TEXT,
      updated_at INTEGER, updated_at_ms INTEGER
    )
  `)
  const insert = db.prepare(
    'INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, 0, NULL, ?, ?, ?)',
  )
  for (const row of rows) {
    insert.run(
      row.id,
      row.cwd,
      '',
      row.title,
      row.title,
      row.rolloutPath,
      'cli',
      Math.floor(row.updatedAtMs / 1000),
      row.updatedAtMs,
    )
  }
  db.close()
  return dbPath
}

function makeStubArchiveClient(snapshot: HerdrSnapshot): HerdrArchiveClient {
  return {
    getSnapshot: () => snapshot,
    get: async () => {
      throw new Error('unexpected get')
    },
    run: async () => {
      throw new Error('unexpected run')
    },
    kill: async () => {},
    rm: async () => {},
    label: async () => {},
    fileRead: async () => {
      throw new Error('unexpected fileRead for zstd transcript')
    },
    machineExec: async () => {
      throw new Error('unexpected machineExec')
    },
    setArchivedChats: () => {},
    setPastChatsCount: () => {},
  }
}

function makeRemotePythonIO(
  localHome: string,
  remoteHome: string,
  execCounter?: { count: number },
): TranscriptIO {
  return {
    homeDir: localHome,
    isLocal: (on) => on === null,
    readLines: async () => {
      throw new Error('unexpected readLines for zstd transcript')
    },
    readLocalFile: async () => null,
    exec: async ({ argv }) => {
      if (execCounter) execCounter.count += 1
      const proc = spawnSync(argv[0]!, argv.slice(1), {
        encoding: 'utf8',
        env: { ...process.env, HOME: remoteHome },
      })
      return {
        code: proc.status ?? 1,
        stdout: proc.stdout ?? '',
        stderr: proc.stderr ?? '',
        timedOut: false,
        truncated: false,
      }
    },
  }
}

describe('Codex .jsonl.zst discovery, preview, pagination, and security caps', () => {
  test('local Codex discovery resolves .jsonl -> .jsonl.zst, previews and paginates via HerdrArchiveService, and preserves escape rejection', async () => {
    const root = makeTempDir('vela-zstd-local-')
    const homeDir = join(root, 'home')
    const userDataDir = join(root, 'user-data')
    const wsAlpha = '/workspaces/zstd-alpha'
    const nowMs = Date.UTC(2026, 11, 29, 8, 0, 0)

    const sessionsDir = join(homeDir, '.codex', 'sessions', '2026', '12', '10')
    mkdirSync(sessionsDir, { recursive: true })

    const zstId = '33333333-3333-4333-8333-333333333301'
    const dbRolloutPath = join(sessionsDir, `rollout-2026-${zstId}.jsonl`)
    const zstRolloutPath = `${dbRolloutPath}.zst`
    // 115 user + 115 assistant + 1 session_meta = 231 JSONL lines (> default 200-line page).
    const rolloutContent = buildCodexRolloutLines(zstId, wsAlpha, 115)
    writeFileSync(zstRolloutPath, zstdCompressSync(Buffer.from(rolloutContent)))

    const escapeId = '33333333-3333-4333-8333-333333333302'
    const outsidePath = join(root, 'outside-rollout.jsonl')
    writeFileSync(
      `${outsidePath}.zst`,
      zstdCompressSync(
        Buffer.from(buildCodexRolloutLines(escapeId, wsAlpha, 1)),
      ),
    )

    const symlinkId = '33333333-3333-4333-8333-333333333303'
    const symlinkBase = join(sessionsDir, `rollout-2026-${symlinkId}.jsonl`)
    symlinkSync(`${outsidePath}.zst`, `${symlinkBase}.zst`)

    createCodexStateDb(join(homeDir, '.codex'), [
      {
        id: zstId,
        cwd: wsAlpha,
        title: 'Compressed Codex Archive',
        rolloutPath: dbRolloutPath,
        updatedAtMs: nowMs - 60_000,
      },
      {
        id: escapeId,
        cwd: wsAlpha,
        title: 'Escaped Compressed Codex',
        rolloutPath: outsidePath,
        updatedAtMs: nowMs - 90_000,
      },
      {
        id: symlinkId,
        cwd: wsAlpha,
        title: 'Symlink Compressed Codex',
        rolloutPath: symlinkBase,
        updatedAtMs: nowMs - 120_000,
      },
    ])

    const discovered = discoverLocalPastSessions({
      workspaces: [{ cwd: wsAlpha, machine: null, spaceName: 'alpha' }],
      homeDir,
      nowMs,
    })
    const byId = new Map(discovered.sessions.map((s) => [s.sessionId, s]))
    expect(byId.get(zstId)?.transcriptPath).toBe(zstRolloutPath)
    expect(byId.get(escapeId)?.transcriptPath).toBeUndefined()
    expect(byId.get(symlinkId)?.transcriptPath).toBeUndefined()

    const snapshot: HerdrSnapshot = {
      connection: 'connected',
      socketPath: '/tmp/hc.sock',
      version: '0.1.24',
      coreName: 'herdr-core',
      features: [],
      terminals: [],
      machines: [],
      docs: {
        '': {
          machine: null,
          version: 1,
          spaces: [{ id: 'sp-alpha', name: 'alpha', folder: wsAlpha }],
        },
      },
      templates: [],
      herdrAppAvailable: false,
      sessionTitles: {},
    }

    const svc = new HerdrArchiveService({
      client: makeStubArchiveClient(snapshot),
      homeDir,
      userDataDir,
      now: () => nowMs,
    })
    activeServices.push(svc)

    const chats = await svc.listArchivedChats()
    const pastId = makePastChatId(null, 'codex', zstId)
    const found = chats.find((c) => c.id === pastId)
    expect(found?.transcriptPath).toBe(zstRolloutPath)

    const initial = await svc.getArchivedTranscript(pastId)
    expect(initial.error).toBeUndefined()
    expect(initial.binding.kind).toBe('file')
    expect(initial.totalLines).toBe(231)
    expect(initial.hasEarlier).toBe(true)
    expect(initial.messages.some((m) => m.text.includes('User turn 115'))).toBe(
      true,
    )
    expect(initial.messages.some((m) => m.text === 'User turn 1')).toBe(false)

    const earlier = await svc.loadEarlierArchivedTranscript(pastId)
    expect(earlier.error).toBeUndefined()
    expect(earlier.totalLines).toBe(231)
    expect(earlier.hasEarlier).toBe(false)
    expect(earlier.messages.some((m) => m.text === 'User turn 1')).toBe(true)
    expect(earlier.messages.some((m) => m.text === 'User turn 115')).toBe(true)
    expect(earlier.messages.length).toBe(230)
  })

  test('manual archived Codex chat falls back from missing .jsonl to .jsonl.zst and previews cleanly', async () => {
    const root = makeTempDir('vela-zstd-manual-')
    const homeDir = join(root, 'home')
    const userDataDir = join(root, 'user-data')
    const wsAlpha = '/workspaces/zstd-manual'

    const sessionsDir = join(homeDir, '.codex', 'sessions', '2026', '12', '12')
    mkdirSync(sessionsDir, { recursive: true })
    const sessionId = '44444444-4444-4444-8444-444444444401'
    const originalJsonl = join(sessionsDir, `rollout-2026-${sessionId}.jsonl`)
    const compressedZst = `${originalJsonl}.zst`
    writeFileSync(
      compressedZst,
      zstdCompressSync(
        Buffer.from(buildCodexRolloutLines(sessionId, wsAlpha, 2)),
      ),
    )

    const manualChat: HerdrArchivedChat = {
      id: 'arch-manual-codex-zst',
      title: 'Previously Archived Codex Chat',
      engine: 'codex',
      machine: null,
      cwd: wsAlpha,
      sessionId,
      transcriptPath: originalJsonl,
      terminalAddress: 'codex-1',
      archivedAt: Date.UTC(2026, 11, 20),
      canReopen: true,
      source: 'archived',
    }
    const resolved = resolveArchivedBinding(manualChat, homeDir)
    expect(resolved.kind).toBe('file')
    if (resolved.kind === 'file') {
      expect(resolved.path).toBe(compressedZst)
    }

    writeArchiveStoreAtomic(join(userDataDir, 'herdr-archived-chats.json'), {
      chats: [manualChat],
      hidden: [],
    })
    const svc = new HerdrArchiveService({
      client: makeStubArchiveClient({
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
      }),
      homeDir,
      userDataDir,
    })
    activeServices.push(svc)

    const preview = await svc.getArchivedTranscript(manualChat.id)
    expect(preview.error).toBeUndefined()
    expect(preview.messages.map((m) => m.text)).toEqual([
      'User turn 1',
      'Assistant reply 1',
      'User turn 2',
      'Assistant reply 2',
    ])
  })

  test('local zstd tail reader keeps line ID mode, handles tail identity changes, and rejects hardlinks, symlinks, and decompression bombs', async () => {
    const root = makeTempDir('vela-zstd-caps-')
    const homeDir = join(root, 'home')
    const sessionsDir = join(homeDir, '.codex', 'sessions', '2026', '12', '14')
    mkdirSync(sessionsDir, { recursive: true })

    expect(isZstdTranscriptPath('/a/b/rollout.jsonl.zst')).toBe(true)
    expect(isZstdTranscriptPath('/a/b/rollout.JSONL.ZST')).toBe(true)
    expect(isZstdTranscriptPath('/a/b/rollout.jsonl')).toBe(false)

    const sessionId = '55555555-5555-4555-8555-555555555501'
    const zstPath = join(sessionsDir, `rollout-2026-${sessionId}.jsonl.zst`)
    writeFileSync(
      zstPath,
      zstdCompressSync(
        Buffer.from(
          buildCodexRolloutLines(sessionId, '/ws/app', 4).replaceAll(
            '\n',
            '\r\n',
          ),
        ),
      ),
    )

    const binding: FileSessionBinding = {
      kind: 'file',
      engine: 'codex',
      sessionId,
      path: zstPath,
      source: 'label',
    }
    const io: TranscriptIO = {
      homeDir,
      isLocal: (on) => on === null,
      readLines: async () => {
        throw new Error('must not call readLines for zstd')
      },
      readLocalFile: async () => null,
      exec: async () => {
        throw new Error('must not call exec for local zstd')
      },
    }

    const reader = createTranscriptTailReader({
      binding,
      on: null,
      io,
      pageSize: 4,
    })
    expect(reader.getIdMode()).toBe('line')

    const snap1 = await reader.open()
    expect(reader.getIdMode()).toBe('line')
    expect(snap1.totalLines).toBe(9)
    expect(snap1.firstLine).toBe(6)
    expect(snap1.hasEarlier).toBe(true)
    expect(snap1.messages.map((m) => m.text)).toEqual([
      'User turn 3',
      'Assistant reply 3',
      'User turn 4',
      'Assistant reply 4',
    ])

    // Unchanged local archive returns cached snapshot.
    const tailSame = await reader.tail()
    expect(tailSame).toBe(snap1)

    // Load earlier pages from cached lines down to line 1.
    const page2 = await reader.loadEarlier()
    expect(page2.firstLine).toBe(2)
    expect(page2.hasEarlier).toBe(true)
    const page3 = await reader.loadEarlier()
    expect(page3.firstLine).toBe(1)
    expect(page3.hasEarlier).toBe(false)
    expect(page3.messages.length).toBe(8)

    // Local archive replacement triggers reopen on tail().
    writeFileSync(
      zstPath,
      zstdCompressSync(
        Buffer.from(buildCodexRolloutLines(sessionId, '/ws', 1)),
      ),
    )
    const tailUpdated = await reader.tail()
    expect(tailUpdated.totalLines).toBe(3)
    expect(tailUpdated.messages.map((m) => m.text)).toEqual([
      'User turn 1',
      'Assistant reply 1',
    ])

    // Hardlinked file must be rejected.
    const hardlinkPath = join(sessionsDir, 'hardlinked.jsonl.zst')
    linkSync(zstPath, hardlinkPath)
    expect(() => readLocalZstdTranscriptLines(hardlinkPath)).toThrow(
      /multiple hard links/i,
    )
    rmSync(hardlinkPath)

    // Oversized compressed file (> 16 MiB) must be rejected before reading.
    const oversizePath = join(sessionsDir, 'oversize.jsonl.zst')
    writeFileSync(oversizePath, '')
    truncateSync(oversizePath, MAX_ZSTD_COMPRESSED_BYTES + 1)
    expect(() => readLocalZstdTranscriptLines(oversizePath)).toThrow(
      /maximum compressed size/i,
    )
    rmSync(oversizePath)

    // Symlink must be rejected by O_NOFOLLOW.
    const symPath = join(sessionsDir, 'symlinked.jsonl.zst')
    symlinkSync(zstPath, symPath)
    expect(() => readLocalZstdTranscriptLines(symPath)).toThrow()
    rmSync(symPath)

    // Decompression bomb (> 32 MiB decompressed from ~1 KiB compressed) must fail loudly.
    const bombPath = join(sessionsDir, 'bomb.jsonl.zst')
    const bombCompressed = zstdCompressSync(
      Buffer.alloc(MAX_ZSTD_DECOMPRESSED_BYTES + 64 * 1024, 0x61),
    )
    expect(bombCompressed.length).toBeLessThan(16 * 1024)
    writeFileSync(bombPath, bombCompressed)
    expect(() => readLocalZstdTranscriptLines(bombPath)).toThrow(
      /maximum decompressed size/i,
    )

    // Missing file returns null / empty snapshot on tail.
    rmSync(zstPath)
    expect(readLocalZstdTranscriptLines(zstPath)).toBeNull()
    const tailMissing = await reader.tail()
    expect(tailMissing.totalLines).toBe(0)
    expect(tailMissing.messages).toEqual([])
  })

  test('remote Codex .jsonl.zst discovery and reading/pagination work over real python3 with strict symlink/hardlink/size guards', async () => {
    const root = makeTempDir('vela-zstd-remote-')
    const localHome = join(root, 'local-home')
    const remoteHome = join(root, 'remote-home')
    mkdirSync(localHome, { recursive: true })
    mkdirSync(remoteHome, { recursive: true })
    const wsRemote = '/srv/repos/remote-zstd'
    const nowMs = Date.UTC(2026, 11, 29, 8, 0, 0)

    const remoteSessionsDir = join(
      remoteHome,
      '.codex',
      'sessions',
      '2026',
      '12',
      '05',
    )
    mkdirSync(remoteSessionsDir, { recursive: true })

    const remoteZstId = '66666666-6666-4666-8666-666666666601'
    const dbRollout = join(
      remoteSessionsDir,
      `rollout-2026-${remoteZstId}.jsonl`,
    )
    const remoteZstFile = `${dbRollout}.zst`
    writeFileSync(
      remoteZstFile,
      zstdCompressSync(
        Buffer.from(buildCodexRolloutLines(remoteZstId, wsRemote, 5)),
      ),
    )

    const remoteEscapeId = '66666666-6666-4666-8666-666666666602'
    const outsideFile = join(remoteHome, 'secret.jsonl')
    writeFileSync(
      `${outsideFile}.zst`,
      zstdCompressSync(
        Buffer.from(buildCodexRolloutLines(remoteEscapeId, wsRemote, 1)),
      ),
    )

    const remoteSymlinkId = '66666666-6666-4666-8666-666666666603'
    const remoteSymlinkBase = join(
      remoteSessionsDir,
      `rollout-2026-${remoteSymlinkId}.jsonl`,
    )
    symlinkSync(`${outsideFile}.zst`, `${remoteSymlinkBase}.zst`)

    createCodexStateDb(join(remoteHome, '.codex'), [
      {
        id: remoteZstId,
        cwd: wsRemote,
        title: 'Remote Compressed Codex',
        rolloutPath: dbRollout,
        updatedAtMs: nowMs - 60_000,
      },
      {
        id: remoteEscapeId,
        cwd: wsRemote,
        title: 'Remote Escaped Codex',
        rolloutPath: outsideFile,
        updatedAtMs: nowMs - 90_000,
      },
      {
        id: remoteSymlinkId,
        cwd: wsRemote,
        title: 'Remote Symlink Codex',
        rolloutPath: remoteSymlinkBase,
        updatedAtMs: nowMs - 120_000,
      },
    ])

    const scanner = new RemotePastSessionsScanner({
      homeDir: localHome,
      now: () => nowMs,
      machineExec: async (opts) => {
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

    const res = await scanner.discoverAll(
      new Map([['gpu-box', [{ cwd: wsRemote, machine: 'gpu-box' }]]]),
      new Set(['gpu-box']),
    )
    expect(res.hadErrors).toBe(false)
    const byId = new Map(res.sessions.map((s) => [s.sessionId, s]))
    const expectedRel = `.codex/sessions/2026/12/05/rollout-2026-${remoteZstId}.jsonl.zst`
    expect(byId.get(remoteZstId)?.transcriptPath).toBe(expectedRel)
    expect(byId.get(remoteEscapeId)?.transcriptPath).toBeUndefined()
    expect(byId.get(remoteSymlinkId)?.transcriptPath).toBeUndefined()

    // Read & paginate remote .jsonl.zst via real python3 REMOTE_READ_ZSTD_SCRIPT.
    const execCounter = { count: 0 }
    const io = makeRemotePythonIO(localHome, remoteHome, execCounter)
    const binding: FileSessionBinding = {
      kind: 'file',
      engine: 'codex',
      sessionId: remoteZstId,
      path: expectedRel,
      source: 'label',
    }
    const reader = createTranscriptTailReader({
      binding,
      on: 'gpu-box',
      io,
      pageSize: 4,
    })
    expect(reader.getIdMode()).toBe('line')

    const openSnap = await reader.open()
    expect(execCounter.count).toBe(1)
    expect(openSnap.totalLines).toBe(11)
    expect(openSnap.firstLine).toBe(8)
    expect(openSnap.hasEarlier).toBe(true)
    expect(openSnap.messages.map((m) => m.text)).toEqual([
      'User turn 4',
      'Assistant reply 4',
      'User turn 5',
      'Assistant reply 5',
    ])

    // Pagination and tail on remote archive require 0 extra SSH RTTs!
    const earlier1 = await reader.loadEarlier()
    const earlier2 = await reader.loadEarlier()
    const tailSnap = await reader.tail()
    expect(execCounter.count).toBe(1)
    expect(earlier1.firstLine).toBe(4)
    expect(earlier2.firstLine).toBe(1)
    expect(earlier2.hasEarlier).toBe(false)
    expect(earlier2.messages.length).toBe(10)
    expect(tailSnap).toBe(earlier2)

    // Missing remote file returns null via ENOENT sentinel.
    expect(
      await readRemoteZstdTranscriptLines({
        on: 'gpu-box',
        path: '.codex/sessions/2026/12/05/missing.jsonl.zst',
        io,
      }),
    ).toBeNull()

    // Remote symlink leaf, hardlink, path traversal, and size limit fail loudly.
    await expect(
      readRemoteZstdTranscriptLines({
        on: 'gpu-box',
        path: `.codex/sessions/2026/12/05/rollout-2026-${remoteSymlinkId}.jsonl.zst`,
        io,
      }),
    ).rejects.toThrow(/NOT_REGULAR_FILE/)

    const remoteHardlink = join(remoteSessionsDir, 'hardlinked.jsonl.zst')
    linkSync(remoteZstFile, remoteHardlink)
    await expect(
      readRemoteZstdTranscriptLines({
        on: 'gpu-box',
        path: '.codex/sessions/2026/12/05/hardlinked.jsonl.zst',
        io,
      }),
    ).rejects.toThrow(/HARDLINK_REJECTED/)
    rmSync(remoteHardlink)

    await expect(
      readRemoteZstdTranscriptLines({
        on: 'gpu-box',
        path: '.codex/sessions/../secret.jsonl.zst',
        io,
      }),
    ).rejects.toThrow(/Invalid remote compressed transcript path/)

    // Verify REMOTE_READ_ZSTD_SCRIPT enforces compressed size cap directly.
    const capCheck = spawnSync(
      'python3',
      ['-c', REMOTE_READ_ZSTD_SCRIPT, expectedRel, '8'],
      { encoding: 'utf8', env: { ...process.env, HOME: remoteHome } },
    )
    expect(capCheck.status).toBe(2)
    expect(capCheck.stderr.trim()).toMatch(/^TOO_LARGE:/)

    // Remote decompression bomb (>32 MiB) is rejected on host.
    const remoteBomb = join(remoteSessionsDir, 'bomb.jsonl.zst')
    writeFileSync(
      remoteBomb,
      zstdCompressSync(
        Buffer.alloc(MAX_ZSTD_DECOMPRESSED_BYTES + 64 * 1024, 0x62),
      ),
    )
    await expect(
      readRemoteZstdTranscriptLines({
        on: 'gpu-box',
        path: '.codex/sessions/2026/12/05/bomb.jsonl.zst',
        io,
      }),
    ).rejects.toThrow(/maximum decompressed size/i)
  })

  test('readRemoteZstdTranscriptLines passes ~6 MiB remote cap and rejects truncated, timed-out, and invalid base64 responses', async () => {
    const capturedArgvs: string[][] = []
    const makeMockIO = (res: {
      code: number | null
      stdout: string
      stderr: string
      timedOut?: boolean
      truncated?: boolean
    }): TranscriptIO => ({
      homeDir: '/local/home',
      isLocal: (on) => on === null,
      readLines: async () => {
        throw new Error('unexpected readLines')
      },
      readLocalFile: async () => null,
      exec: async ({ argv }) => {
        capturedArgvs.push(argv)
        return res
      },
    })

    const targetPath = '.codex/sessions/2026/12/05/rollout-test.jsonl.zst'
    await expect(
      readRemoteZstdTranscriptLines({
        on: 'gpu-box',
        path: targetPath,
        io: makeMockIO({
          code: 0,
          stdout: '',
          stderr: '',
          truncated: true,
        }),
      }),
    ).rejects.toThrow(/transfer output limit/i)

    expect(capturedArgvs[0]?.[3]).toBe(targetPath)
    expect(capturedArgvs[0]?.[4]).toBe(String(REMOTE_MAX_ZSTD_COMPRESSED_BYTES))
    expect(REMOTE_MAX_ZSTD_COMPRESSED_BYTES).toBe(6 * 1024 * 1024 - 4096)

    await expect(
      readRemoteZstdTranscriptLines({
        on: 'gpu-box',
        path: targetPath,
        io: makeMockIO({
          code: null,
          stdout: '',
          stderr: '',
          timedOut: true,
        }),
      }),
    ).rejects.toThrow(/timed out/i)

    await expect(
      readRemoteZstdTranscriptLines({
        on: 'gpu-box',
        path: targetPath,
        io: makeMockIO({
          code: 0,
          stdout: 'not!valid@base64\n',
          stderr: '',
        }),
      }),
    ).rejects.toThrow(/invalid base64/i)

    await expect(
      readRemoteZstdTranscriptLines({
        on: 'gpu-box',
        path: targetPath,
        io: makeMockIO({
          code: 2,
          stdout: '',
          stderr: 'TOO_LARGE:9000000\n',
        }),
      }),
    ).rejects.toThrow(/maximum remote compressed size/i)
  })
})

describe('Pi <skill ...>...</skill> title cleanup (local + real python3 remote)', () => {
  test('cleanPiUserPromptTitle, extractPiTitleFromHead, and parsePiPastHead strip leading skill XML and prefer real user turns', () => {
    const withTrailing =
      '<skill name="alma-computer-use" location="/Users/glows777/.pi/agent/skills/alma-computer-use/SKILL.md">\nUse AX tree.\n</skill>\n\nClick the Settings button'
    expect(cleanPiUserPromptTitle(withTrailing)).toEqual({
      prompt: 'Click the Settings button',
    })

    const multiLeading =
      '<skill name="one" location="/a">A</skill>\n<skill name="two" location="/b">B</skill>\nActual request'
    expect(cleanPiUserPromptTitle(multiLeading)).toEqual({
      prompt: 'Actual request',
    })

    const bareSkill =
      '<skill name="alma-computer-use" location="/Users/glows777/.pi/SKILL.md">\nOnly skill body\n</skill>'
    expect(cleanPiUserPromptTitle(bareSkill)).toEqual({
      skillFallback: '/skill:alma-computer-use',
    })

    const truncatedSkill =
      '<skill location="/Users/glows777/.pi/SKILL.md" name=\'huge-skill\'>\ntruncated before closing tag'
    expect(cleanPiUserPromptTitle(truncatedSkill)).toEqual({
      skillFallback: '/skill:huge-skill',
    })

    const proseMention =
      'Why did <skill name="alma-computer-use">foo</skill> appear in the title?'
    expect(cleanPiUserPromptTitle(proseMention)).toEqual({
      prompt: proseMention,
    })

    // 1. Trailing user prompt after <skill> block.
    const headTrailing = [
      JSON.stringify({ type: 'session', cwd: '/ws/pi' }),
      JSON.stringify({
        type: 'message',
        message: { role: 'user', content: withTrailing },
      }),
    ].join('\n')
    expect(extractPiTitleFromHead(headTrailing)).toBe(
      'Click the Settings button',
    )
    expect(parsePiPastHead(headTrailing)).toEqual({
      title: 'Click the Settings button',
      cwd: '/ws/pi',
    })

    // 2. Multi-turn: bare skill on turn 1, real user message on turn 2 -> prefers turn 2!
    const headMultiTurn = [
      JSON.stringify({ type: 'session', cwd: '/ws/pi' }),
      JSON.stringify({
        type: 'message',
        message: { role: 'user', content: bareSkill },
      }),
      JSON.stringify({
        type: 'message',
        message: { role: 'assistant', content: 'Skill loaded.' },
      }),
      JSON.stringify({
        type: 'message',
        message: { role: 'user', content: 'Fix the sidebar stacking bug' },
      }),
    ].join('\n')
    expect(extractPiTitleFromHead(headMultiTurn)).toBe(
      'Fix the sidebar stacking bug',
    )
    expect(parsePiPastHead(headMultiTurn)).toEqual({
      title: 'Fix the sidebar stacking bug',
      cwd: '/ws/pi',
    })

    // 3. Bare skill with no subsequent user turn -> falls back to /skill:<name>.
    const headBareOnly = [
      JSON.stringify({ type: 'session', cwd: '/ws/pi' }),
      JSON.stringify({
        type: 'message',
        message: { role: 'user', content: bareSkill },
      }),
    ].join('\n')
    expect(extractPiTitleFromHead(headBareOnly)).toBe(
      '/skill:alma-computer-use',
    )
    expect(parsePiPastHead(headBareOnly)).toEqual({
      title: '/skill:alma-computer-use',
      cwd: '/ws/pi',
    })
  })

  test('local and remote python3 Pi discovery produce identical cleaned titles for skill-wrapped sessions', async () => {
    const root = makeTempDir('vela-pi-skill-')
    const homeDir = join(root, 'home')
    const wsPath = '/srv/repos/pi-skill-check'
    const nowMs = Date.UTC(2026, 11, 29, 8, 0, 0)
    const piDir = join(homeDir, '.pi', 'agent', 'sessions', encodePiCwd(wsPath))
    mkdirSync(piDir, { recursive: true })

    const writePi = (id: string, lines: unknown[], offsetSec: number) => {
      const filePath = join(piDir, `2026-12-29T07-00-00_${id}.jsonl`)
      writeFileSync(
        filePath,
        `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`,
        'utf8',
      )
      const sec = (nowMs - offsetSec * 1000) / 1000
      utimesSync(filePath, sec, sec)
    }

    const idTrailing = '77777777-7777-4777-8777-777777777701'
    const idMultiTurn = '77777777-7777-4777-8777-777777777702'
    const idBareSkill = '77777777-7777-4777-8777-777777777703'

    writePi(
      idTrailing,
      [
        { type: 'session', id: idTrailing, cwd: wsPath },
        {
          type: 'message',
          message: {
            role: 'user',
            content:
              '<skill name="alma-computer-use" location="/Users/glows777/.pi/SKILL.md">\nSkill doc\n</skill>\n\nTake a desktop screenshot',
          },
        },
      ],
      10,
    )

    writePi(
      idMultiTurn,
      [
        { type: 'session', id: idMultiTurn, cwd: wsPath },
        {
          type: 'message',
          message: {
            role: 'user',
            content:
              '<skill name="alma-computer-use" location="/Users/glows777/.pi/SKILL.md">\nSkill doc\n</skill>',
          },
        },
        {
          type: 'message',
          message: { role: 'user', content: 'Audit memory leaks in Herdr' },
        },
      ],
      20,
    )

    writePi(
      idBareSkill,
      [
        { type: 'session', id: idBareSkill, cwd: wsPath },
        {
          type: 'message',
          message: {
            role: 'user',
            content:
              '<skill name="alma-computer-use" location="/Users/glows777/.pi/SKILL.md">\nSkill doc\n</skill>',
          },
        },
      ],
      30,
    )

    // Local discovery
    const localRes = discoverLocalPastSessions({
      workspaces: [{ cwd: wsPath, machine: null }],
      homeDir,
      nowMs,
    })
    const localTitles = Object.fromEntries(
      localRes.sessions.map((s) => [s.sessionId, s.title]),
    )
    expect(localTitles).toEqual({
      [idTrailing]: 'Take a desktop screenshot',
      [idMultiTurn]: 'Audit memory leaks in Herdr',
      [idBareSkill]: '/skill:alma-computer-use',
    })

    // Remote real python3 discovery
    const scanner = new RemotePastSessionsScanner({
      homeDir: join(root, 'local-home'),
      now: () => nowMs,
      machineExec: async (opts) => {
        const proc = spawnSync(opts.argv![0]!, opts.argv!.slice(1), {
          input: typeof opts.input === 'string' ? opts.input : '',
          encoding: 'utf8',
          env: { ...process.env, HOME: homeDir },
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
    const remoteRes = await scanner.discoverAll(
      new Map([['pi-box', [{ cwd: wsPath, machine: 'pi-box' }]]]),
      new Set(['pi-box']),
    )
    expect(remoteRes.hadErrors).toBe(false)
    const remoteTitles = Object.fromEntries(
      remoteRes.sessions.map((s) => [s.sessionId, s.title]),
    )
    expect(remoteTitles).toEqual(localTitles)
  })

  test('Pi <skill> parser stays linear O(N) on 64 KiB adversarial inputs and extracts /skill:<name> when truncated before >', async () => {
    const spacesOnly = `<skill${' '.repeat(64_000)}`
    const spacesAndBody = `<skill${' '.repeat(30_000)}>${'a'.repeat(30_000)}`
    const truncatedBeforeGt =
      '<skill name="foo" location="/Users/alice/.pi/agent/skills/foo/SKILL.md'

    const tsStart = performance.now()
    expect(cleanPiUserPromptTitle(spacesOnly)).toEqual({})
    expect(cleanPiUserPromptTitle(spacesAndBody)).toEqual({})
    expect(cleanPiUserPromptTitle(truncatedBeforeGt)).toEqual({
      skillFallback: '/skill:foo',
    })
    expect(performance.now() - tsStart).toBeLessThan(200)

    // Exercise the same adversarial payloads through real python3 REMOTE_PAST_SESSIONS_PYTHON_SCRIPT.
    const root = makeTempDir('vela-pi-redos-')
    const homeDir = join(root, 'home')
    const wsPath = '/srv/repos/pi-redos'
    const nowMs = Date.UTC(2026, 11, 29, 8, 0, 0)
    const piDir = join(homeDir, '.pi', 'agent', 'sessions', encodePiCwd(wsPath))
    mkdirSync(piDir, { recursive: true })

    const writePi = (id: string, lines: unknown[], offsetSec: number) => {
      const filePath = join(piDir, `2026-12-29T07-00-00_${id}.jsonl`)
      writeFileSync(
        filePath,
        `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`,
        'utf8',
      )
      const sec = (nowMs - offsetSec * 1000) / 1000
      utimesSync(filePath, sec, sec)
    }

    const idAdversarial1 = '88888888-8888-4888-8888-888888888801'
    const idAdversarial2 = '88888888-8888-4888-8888-888888888802'
    const idTruncatedGt = '88888888-8888-4888-8888-888888888803'

    // Keep JSON lines slightly below the 64 KiB head window so json.loads succeeds
    // and exercises clean_pi_user_prompt directly on ~60 KiB payloads.
    writePi(
      idAdversarial1,
      [
        { type: 'session', id: idAdversarial1, cwd: wsPath },
        {
          type: 'message',
          message: { role: 'user', content: `<skill${' '.repeat(60_000)}` },
        },
      ],
      10,
    )
    writePi(
      idAdversarial2,
      [
        { type: 'session', id: idAdversarial2, cwd: wsPath },
        {
          type: 'message',
          message: {
            role: 'user',
            content: `<skill${' '.repeat(30_000)}>${'a'.repeat(30_000)}`,
          },
        },
      ],
      20,
    )
    writePi(
      idTruncatedGt,
      [
        { type: 'session', id: idTruncatedGt, cwd: wsPath },
        {
          type: 'message',
          message: { role: 'user', content: truncatedBeforeGt },
        },
      ],
      30,
    )

    const localRes = discoverLocalPastSessions({
      workspaces: [{ cwd: wsPath, machine: null }],
      homeDir,
      nowMs,
    })
    expect(localRes.sessions.map((s) => [s.sessionId, s.title])).toEqual([
      [idTruncatedGt, '/skill:foo'],
    ])

    const scanner = new RemotePastSessionsScanner({
      homeDir: join(root, 'local-home'),
      now: () => nowMs,
      machineExec: async (opts) => {
        const proc = spawnSync(opts.argv![0]!, opts.argv!.slice(1), {
          input: typeof opts.input === 'string' ? opts.input : '',
          encoding: 'utf8',
          env: { ...process.env, HOME: homeDir },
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

    const pyStart = performance.now()
    const remoteRes = await scanner.discoverAll(
      new Map([['pi-redos-box', [{ cwd: wsPath, machine: 'pi-redos-box' }]]]),
      new Set(['pi-redos-box']),
    )
    expect(performance.now() - pyStart).toBeLessThan(2_000)
    expect(remoteRes.hadErrors).toBe(false)
    expect(remoteRes.sessions.map((s) => [s.sessionId, s.title])).toEqual([
      [idTruncatedGt, '/skill:foo'],
    ])
  })
})
