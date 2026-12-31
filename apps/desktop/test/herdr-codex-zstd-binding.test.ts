import { afterEach, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { findDaemonSession } from '../src/main/herdr/adapters/codex/fallback-daemon.ts'
import {
  matchRolloutPath,
  selectUniqueCodexSession,
} from '../src/main/herdr/adapters/codex/fallback-select.ts'
import { codexAdapter } from '../src/main/herdr/adapters/codex/index.ts'
import { findUniqueEngineFile } from '../src/main/herdr/adapters/shared.ts'
import { readLocalFileNoFollow } from '../src/main/herdr/parsers/normalize.ts'
import type { TranscriptIO } from '../src/main/herdr/parsers/types.ts'
import { createTempDirTracker } from './support/fixtures.ts'

const UUID_A = '019d9444-1111-7222-8333-444455556601'
const UUID_B = '019d9444-1111-7222-8333-444455556602'
const UUID_C = '019d9444-1111-7222-8333-444455556603'
const UUID_FORK = '019d9444-1111-7222-8333-444455556604'

const dirs = createTempDirTracker()
afterEach(() => dirs.cleanup())

const makeTempDir = (prefix: string) =>
  dirs.makeTempDir(prefix, { realpath: true })

const makeLocalIo = (homeDir: string): TranscriptIO => ({
  homeDir,
  isLocal: (on) => on === null,
  readLocalFile: async (path, maxBytes) =>
    readLocalFileNoFollow(path, maxBytes),
  exec: async () => ({ code: 1, stdout: '', stderr: '' }),
  readLines: async () => ({ text: '', first: 1, last: 0, lines: 0 }),
})

describe('Codex .jsonl.zst active binding, candidates, and fallback matching (P1-8)', () => {
  test('resolveById and findUniqueEngineFile bind .jsonl.zst, prefer uncompressed .jsonl when both exist, and fail closed on ambiguity', async () => {
    const home = makeTempDir('vela-codex-zst-')
    const dayDir = join(home, '.codex', 'sessions', '2026', '12', '10')
    mkdirSync(dayDir, { recursive: true })
    const io = makeLocalIo(home)

    const zstOnly = join(
      dayDir,
      `rollout-2026-12-10T08-00-00-${UUID_A}.jsonl.zst`,
    )
    writeFileSync(zstOnly, 'compressed-placeholder', 'utf8')

    const bothPlain = join(
      dayDir,
      `rollout-2026-12-10T09-00-00-${UUID_B}.jsonl`,
    )
    const bothZst = join(
      dayDir,
      `rollout-2026-12-10T09-00-00-${UUID_B}.jsonl.zst`,
    )
    writeFileSync(
      bothPlain,
      '{"type":"session_meta","payload":{"cwd":"/repo"}}\n',
      'utf8',
    )
    writeFileSync(bothZst, 'compressed-placeholder', 'utf8')

    const forkZst = join(
      dayDir,
      `rollout-2026-12-10T10-00-00-${UUID_C}_${UUID_FORK}.jsonl.zst`,
    )
    writeFileSync(forkZst, 'compressed-fork', 'utf8')

    const boundZst = await codexAdapter.resolveById!(
      UUID_A,
      '/repo',
      'argv',
      null,
      io,
    )
    expect(boundZst).toMatchObject({
      kind: 'file',
      engine: 'codex',
      sessionId: UUID_A,
      path: zstOnly,
    })

    const boundPrefPlain = await codexAdapter.resolveById!(
      UUID_B,
      '/repo',
      'argv',
      null,
      io,
    )
    expect(boundPrefPlain).toMatchObject({
      kind: 'file',
      engine: 'codex',
      sessionId: UUID_B,
      path: bothPlain,
    })

    const boundForkZst = await codexAdapter.resolveById!(
      UUID_C,
      '/repo',
      'argv',
      null,
      io,
    )
    expect(boundForkZst).toMatchObject({
      kind: 'file',
      engine: 'codex',
      sessionId: UUID_C,
      path: forkZst,
    })

    // Two distinct .jsonl.zst files for the same sessionId MUST still fail closed (null).
    const dupDayDir = join(home, '.codex', 'sessions', '2026', '12', '11')
    mkdirSync(dupDayDir, { recursive: true })
    writeFileSync(
      join(dupDayDir, `rollout-2026-12-11T08-00-00-${UUID_A}.jsonl.zst`),
      'dup-zst',
      'utf8',
    )
    expect(
      await findUniqueEngineFile('codex', `-${UUID_A}.jsonl`, 4, null, io),
    ).toBeNull()
  })

  test('listCandidates discovers .jsonl.zst locally and remotely while preferring uncompressed .jsonl on duplicates', async () => {
    const home = makeTempDir('vela-codex-cand-')
    const dayDir = join(home, '.codex', 'sessions', '2026', '12', '15')
    mkdirSync(dayDir, { recursive: true })
    const zstOnly = join(
      dayDir,
      `rollout-2026-12-15T08-00-00-${UUID_A}.jsonl.zst`,
    )
    const bothPlain = join(
      dayDir,
      `rollout-2026-12-15T09-00-00-${UUID_B}.jsonl`,
    )
    const bothZst = join(
      dayDir,
      `rollout-2026-12-15T09-00-00-${UUID_B}.jsonl.zst`,
    )
    writeFileSync(zstOnly, 'zst-data', 'utf8')
    writeFileSync(
      bothPlain,
      `${JSON.stringify({ type: 'session_meta', payload: { cwd: '/repo' } })}\n${JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'Check cache' } })}\n`,
      'utf8',
    )
    writeFileSync(bothZst, 'zst-data', 'utf8')

    const localCandidates = await codexAdapter.listCandidates!({
      on: null,
      io: makeLocalIo(home),
      limit: 20,
    })
    expect(localCandidates.map((c) => c.sessionId).sort()).toEqual(
      [UUID_A, UUID_B].sort(),
    )
    expect(localCandidates.find((c) => c.sessionId === UUID_A)?.path).toBe(
      zstOnly,
    )
    expect(localCandidates.find((c) => c.sessionId === UUID_B)?.path).toBe(
      bothPlain,
    )

    // Remote candidate discovery via real POSIX find also matches both .jsonl and .jsonl.zst.
    const remoteIo: TranscriptIO = {
      homeDir: makeTempDir('vela-codex-local-'),
      isLocal: () => false,
      readLocalFile: async () => null,
      readLines: async () => ({ text: '', first: 1, last: 0, lines: 0 }),
      exec: async (req) => {
        const res = spawnSync(req.argv[0]!, req.argv.slice(1), {
          cwd: home,
          env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home },
          encoding: 'utf8',
        })
        return { code: res.status, stdout: res.stdout, stderr: res.stderr }
      },
    }
    const remoteCandidates = await codexAdapter.listCandidates!({
      on: 'devbox',
      io: remoteIo,
      limit: 20,
    })
    expect(remoteCandidates.map((c) => c.sessionId).sort()).toEqual(
      [UUID_A, UUID_B].sort(),
    )
    expect(remoteCandidates.find((c) => c.sessionId === UUID_A)?.path).toBe(
      `.codex/sessions/2026/12/15/rollout-2026-12-15T08-00-00-${UUID_A}.jsonl.zst`,
    )
    expect(remoteCandidates.find((c) => c.sessionId === UUID_B)?.path).toBe(
      `.codex/sessions/2026/12/15/rollout-2026-12-15T09-00-00-${UUID_B}.jsonl`,
    )
  })

  test('matchRolloutPath, selectUniqueCodexSession, and remote findDaemonSession accept .jsonl.zst rollouts', async () => {
    const home = makeTempDir('vela-codex-fd-zst-')
    const dayDir = join(home, '.codex', 'sessions', '2026', '12', '16')
    const lockDir = join(home, '.codex', 'thread-writer-locks')
    mkdirSync(dayDir, { recursive: true })
    mkdirSync(lockDir, { recursive: true })

    const zstPath = join(
      dayDir,
      `rollout-2026-12-16T08-00-00-${UUID_A}.jsonl.zst`,
    )
    const lockPath = join(lockDir, `${UUID_A}.lock`)
    writeFileSync(zstPath, 'zst-data', 'utf8')
    writeFileSync(lockPath, '', 'utf8')
    writeFileSync(
      join(home, '.codex', 'session_index.jsonl'),
      `${JSON.stringify({ id: UUID_A, thread_name: 'Compressed thread' })}\n`,
      'utf8',
    )

    expect(matchRolloutPath(zstPath, { local: true, homeDir: home })).toEqual({
      path: zstPath,
      sessionId: UUID_A,
    })

    const selected = selectUniqueCodexSession(
      [{ path: zstPath, writable: true }],
      { local: true, homeDir: home },
    )
    expect(selected).toEqual({
      kind: 'rollout',
      path: zstPath,
      sessionId: UUID_A,
      lockVerified: false,
    })

    // Remote Python daemon probe accepts .jsonl.zst without exiting 43.
    const daemonSession = await findDaemonSession(
      [
        { path: lockPath, writable: true },
        { path: zstPath, writable: true },
      ],
      {
        local: false,
        homeDir: makeTempDir('vela-codex-daemon-local-'),
        remoteHome: home,
        on: 'devbox',
        io: {
          exec: async (req) => {
            const res = spawnSync(req.argv[0]!, req.argv.slice(1), {
              env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home },
              encoding: 'utf8',
            })
            return { code: res.status, stdout: res.stdout, stderr: res.stderr }
          },
        },
      },
      { title: 'Compressed thread | vela', cwd: '/repo' },
    )
    expect(daemonSession).toEqual({
      kind: 'rollout',
      sessionId: UUID_A,
      path: `.codex/sessions/2026/12/16/rollout-2026-12-16T08-00-00-${UUID_A}.jsonl.zst`,
      lockVerified: true,
    })
  })
})
