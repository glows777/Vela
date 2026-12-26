import { afterAll, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import {
  closeSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  extractUuidV7TimestampMs,
  findCodexOpenSession,
  hasCodexResumeIntent,
  hasCodexSessionTitle,
  isStaleUncorroboratedCodexLaunch,
  parseCodexLsofFds,
  parseLinuxFdFlagsWritable,
  readLinuxProcFds,
  selectUniqueCodexSession,
} from '../src/main/herdr/adapters/codex/fallback-fd.ts'
import { parseCodexOsc7577ResumeCommand } from '../src/main/herdr/adapters/codex/index.ts'
import {
  findAgyPresenceLock,
  isConversationDbPath,
  isPresenceLockPath,
  parseDarwinLsofLocks,
  parseLinuxFdInfoLock,
  selectFallbackAgyConversationDb,
  selectSinglePresenceLock,
} from '../src/main/herdr/agy-lock.ts'
import {
  listCandidates,
  resolveSessionBinding,
} from '../src/main/herdr/binding.ts'
import {
  detectTerminalEngine,
  encodeClaudeCwd,
  encodePiCwd,
  readLocalFileNoFollow,
} from '../src/main/herdr/parsers/normalize.ts'
import type {
  BindingTerminal,
  TranscriptExecResult,
  TranscriptIO,
} from '../src/main/herdr/parsers/types.ts'
import { persistAutoSessionLabel } from '../src/main/herdr/transcript-load.ts'
import { HERDR_GUI_LAUNCH_LABEL } from '../src/shared/herdr.ts'

const UUID_A = '11111111-2222-3333-4444-555555555555'
const UUID_B = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'

function makeUuidV7(ms: number, tailHex = '000000000001'): string {
  const hex = ms.toString(16).padStart(12, '0')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-7abc-9def-${tailHex.padStart(12, '0')}`
}

const wFd = (path: string) => ({ path, writable: true })
const rFd = (path: string) => ({ path, writable: false })

const tempRoots: string[] = []
function makeTempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'vela-herdr-bind-'))
  tempRoots.push(dir)
  return dir
}

afterAll(() => {
  for (const dir of tempRoots) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function makeTerminal(
  overrides: Partial<BindingTerminal> = {},
): BindingTerminal {
  return {
    address: 't1',
    machine: null,
    cwd: '/workspace/app',
    argv: ['/bin/zsh', '-l'],
    foreground: null,
    labels: {},
    status: null,
    turn: 0,
    ...overrides,
  }
}

function makeIO(
  homeDir: string,
  options?: {
    onExec?: (argv: string[], on: string | null) => TranscriptExecResult
    remoteFiles?: Record<string, string>
    agyDataDir?: string
  },
): TranscriptIO {
  return {
    homeDir,
    agyDataDir: options?.agyDataDir,
    isLocal: (on) => on === null,
    async readLocalFile(filePath, maxBytes) {
      return readLocalFileNoFollow(filePath, maxBytes)
    },
    async exec({ argv, on }) {
      if (options?.onExec) return options.onExec(argv, on)
      return { code: 1, stdout: '', stderr: '' }
    },
    async readLines({ path: filePath, offset, limit }) {
      const content = options?.remoteFiles?.[filePath] ?? ''
      if (!content) return { text: '', first: 1, last: 0, lines: 0 }
      const rows = (
        content.endsWith('\n') ? content.slice(0, -1) : content
      ).split('\n')
      if (offset > rows.length) {
        return { text: '', first: offset, last: offset - 1, lines: rows.length }
      }
      const end = Math.min(rows.length, offset + limit - 1)
      return {
        text: `${rows.slice(offset - 1, end).join('\n')}\n`,
        first: offset,
        last: end,
        lines: rows.length,
      }
    },
  }
}

describe('agy lock pure helpers', () => {
  test('parses Darwin lsof records and rejects malformed or multi-PID output', () => {
    const lockPath = `/home/alice/.gemini/antigravity-cli/presence/${UUID_A}.lock`
    const valid = [
      'p4200',
      'fcwd',
      'n/home/alice',
      'f7',
      'D0x1000004',
      'i9988',
      `n${lockPath}`,
      'f8',
      'n/tmp/other.txt',
      '',
    ].join('\n')

    expect(isPresenceLockPath(lockPath)).toBe(true)
    expect(isPresenceLockPath('/home/alice/presence/not-a-uuid.lock')).toBe(
      false,
    )
    expect(parseDarwinLsofLocks(valid, 4200)).toEqual([
      {
        pid: 4200,
        fd: '7',
        device: '0x1000004',
        inode: '9988',
        name: lockPath,
      },
    ])
    expect(parseDarwinLsofLocks(valid, 9999)).toBeNull()
    expect(parseDarwinLsofLocks(valid.slice(0, -1), 4200)).toBeNull()
    expect(parseDarwinLsofLocks('p4200\nf7\nD0x1\n', 4200)).toBeNull()
  })

  test('verifies Linux fdinfo exclusive lock lines', () => {
    const info = [
      'pos:\t0',
      'flags:\t0100000',
      'lock:\t1: FLOCK  ADVISORY  WRITE 1234 08:01:556677 0 EOF',
    ].join('\n')
    expect(parseLinuxFdInfoLock(info, 1234, 556677n)).toBe(true)
    expect(parseLinuxFdInfoLock(info, 1235, 556677n)).toBe(false)
    expect(parseLinuxFdInfoLock(info, 1234, 556678n)).toBe(false)
    expect(
      parseLinuxFdInfoLock(
        'lock:\t1: POSIX  ADVISORY  READ 1234 08:01:556677 0 EOF\n',
        1234,
        556677n,
      ),
    ).toBe(false)
  })

  test('selects only when exactly one presence lock is held', () => {
    const a = `/data/presence/${UUID_A}.lock`
    const b = `/data/presence/${UUID_B}.lock`
    expect(selectSinglePresenceLock([])).toBeNull()
    expect(selectSinglePresenceLock([a])).toEqual({
      sessionId: UUID_A,
      lockPath: a,
      dataDir: '/data',
    })
    expect(selectSinglePresenceLock([a, a])).toEqual({
      sessionId: UUID_A,
      lockPath: a,
      dataDir: '/data',
    })
    expect(selectSinglePresenceLock([a, b])).toBeNull()
  })

  test('probes remote Linux and Darwin via argv without shell interpolation and requires home-relative path', async () => {
    const seenArgvs: string[][] = []
    const relLockPath = `.gemini/antigravity-cli/presence/${UUID_A}.lock`
    const lock = await findAgyPresenceLock({
      pid: 777,
      on: 'remote-box',
      io: {
        isLocal: () => false,
        async exec({ argv }) {
          seenArgvs.push(argv)
          if (argv[0] === 'uname')
            return { code: 0, stdout: 'Linux\n', stderr: '' }
          return { code: 0, stdout: `${relLockPath}\n`, stderr: '' }
        },
      },
    })
    expect(lock).toEqual({
      sessionId: UUID_A,
      lockPath: relLockPath,
      dataDir: '.gemini/antigravity-cli',
    })
    expect(seenArgvs[1]?.[0]).toBe('python3')
    expect(seenArgvs[1]?.[2]).toContain('os.path.expanduser("~")')
    expect(seenArgvs[1]?.[3]).toBe('777')

    // Reject unanchored absolute paths returned by a remote probe.
    const unanchored = await findAgyPresenceLock({
      pid: 777,
      on: 'remote-box',
      io: {
        isLocal: () => false,
        async exec({ argv }) {
          if (argv[0] === 'uname')
            return { code: 0, stdout: 'Linux\n', stderr: '' }
          return {
            code: 0,
            stdout: `/tmp/evil/.gemini/antigravity-cli/presence/${UUID_A}.lock\n`,
            stderr: '',
          }
        },
      },
    })
    expect(unanchored).toBeNull()

    expect(
      await findAgyPresenceLock({
        pid: -1,
        on: 'remote-box',
        io: {
          isLocal: () => false,
          async exec() {
            throw new Error('must not exec invalid pid')
          },
        },
      }),
    ).toBeNull()
  })
})

describe('strict session binding (2A)', () => {
  test('never guesses by cwd + mtime when multiple Claude files exist without proof', async () => {
    const home = makeTempHome()
    const projDir = join(
      home,
      '.claude',
      'projects',
      encodeClaudeCwd('/workspace/app'),
    )
    mkdirSync(projDir, { recursive: true })
    writeFileSync(join(projDir, `${UUID_A}.jsonl`), '{}\n')
    writeFileSync(join(projDir, `${UUID_B}.jsonl`), '{}\n')

    const terminal = makeTerminal({
      foreground: {
        pid: 55555,
        name: 'claude',
        argv: ['claude'],
        cwd: '/workspace/app',
      },
      status: { app: 'claude-code', state: 'idle' },
    })
    const bound = await resolveSessionBinding({ terminal, io: makeIO(home) })
    expect(bound).toEqual({
      kind: 'unbound',
      engine: 'claude',
      reason: 'no_session_proof',
    })
  })

  test('enforces canonical priority: P0 manual > P2 live pid > P3 label > P4 argv', async () => {
    const home = makeTempHome()
    mkdirSync(join(home, '.claude', 'sessions'), { recursive: true })
    writeFileSync(
      join(home, '.claude', 'sessions', '1234.json'),
      JSON.stringify({ pid: 1234, sessionId: UUID_A, cwd: '/workspace/app' }),
    )
    const io = makeIO(home)

    const baseTerminal = makeTerminal({
      foreground: {
        pid: 1234,
        name: 'claude',
        argv: ['claude', '--resume', UUID_B],
        cwd: '/workspace/app',
      },
    })

    // P2 live PID beats P4 argv.
    const byPid = await resolveSessionBinding({ terminal: baseTerminal, io })
    expect(byPid).toMatchObject({
      kind: 'file',
      sessionId: UUID_A,
      source: 'pid',
    })

    // P2 live PID beats stale P3 persisted label (so live in-TUI /resume never gets trapped).
    const livePidOverLabel = await resolveSessionBinding({
      terminal: {
        ...baseTerminal,
        labels: { 'vela.session': `claude:id:${UUID_B}` },
      },
      io,
    })
    expect(livePidOverLabel).toMatchObject({
      kind: 'file',
      sessionId: UUID_A,
      source: 'pid',
    })

    // P3 persisted label beats P4 argv when no live PID proof exists (e.g. finished terminal).
    const byLabel = await resolveSessionBinding({
      terminal: {
        ...baseTerminal,
        state: 'finished',
        foreground: null,
        argv: ['claude', '--resume', UUID_A],
        labels: { 'vela.session': `claude:id:${UUID_B}` },
      },
      io,
    })
    expect(byLabel).toMatchObject({
      kind: 'file',
      sessionId: UUID_B,
      source: 'label',
    })

    // P0 manual beats live P2 PID and P3 label.
    const byManual = await resolveSessionBinding({
      terminal: {
        ...baseTerminal,
        labels: { 'vela.session': `claude:id:${UUID_B}` },
      },
      manual: { engine: 'claude', sessionId: UUID_B },
      io,
    })
    expect(byManual).toMatchObject({
      kind: 'file',
      sessionId: UUID_B,
      source: 'manual',
    })

    // Invalid manual path traversal returns unbound (never leaks escaped path).
    const badManual = await resolveSessionBinding({
      terminal: baseTerminal,
      manual: { engine: 'claude', sessionId: UUID_A, path: '/etc/passwd' },
      io,
    })
    expect(badManual).toMatchObject({
      kind: 'unbound',
      reason: 'invalid_manual_binding',
    })

    // Without PID record, argv hint wins with source 'argv'.
    const byArgv = await resolveSessionBinding({
      terminal: makeTerminal({
        foreground: {
          pid: 99999,
          name: 'claude',
          argv: ['claude', '--resume', UUID_B],
          cwd: '/workspace/app',
        },
      }),
      io,
    })
    expect(byArgv).toMatchObject({
      kind: 'file',
      sessionId: UUID_B,
      source: 'argv',
    })
  })

  test('resolves pi alma.session, codex argv, vela local RPC vs remote, and rejects traversal IDs', async () => {
    const home = makeTempHome()
    const piDir = join(
      home,
      '.pi',
      'agent',
      'sessions',
      encodePiCwd('/workspace/app'),
    )
    mkdirSync(piDir, { recursive: true })
    const piFile = join(piDir, `2026-01-01T00-00-00_${UUID_A}.jsonl`)
    writeFileSync(piFile, '{}\n')

    const codexDir = join(home, '.codex', 'sessions', '2026', '01', '01')
    mkdirSync(codexDir, { recursive: true })
    const codexFile = join(
      codexDir,
      `rollout-2026-01-01T00-00-00-${UUID_B}.jsonl`,
    )
    writeFileSync(codexFile, '{}\n')

    const io = makeIO(home)

    const piBound = await resolveSessionBinding({
      terminal: makeTerminal({
        foreground: {
          pid: 10,
          name: 'pi',
          argv: ['pi'],
          cwd: '/workspace/app',
        },
        labels: { 'alma.session': UUID_A },
      }),
      io,
    })
    expect(piBound).toEqual({
      kind: 'file',
      engine: 'pi',
      sessionId: UUID_A,
      path: piFile,
      source: 'label',
    })

    const codexBound = await resolveSessionBinding({
      terminal: makeTerminal({
        foreground: {
          pid: 11,
          name: 'codex',
          argv: ['codex', 'resume', UUID_B],
          cwd: '/workspace/app',
        },
      }),
      io,
    })
    expect(codexBound).toEqual({
      kind: 'file',
      engine: 'codex',
      sessionId: UUID_B,
      path: codexFile,
      source: 'argv',
    })

    // `codex resume --last` is not a session ID.
    const codexLast = await resolveSessionBinding({
      terminal: makeTerminal({
        foreground: {
          pid: 11,
          name: 'codex',
          argv: ['codex', 'resume', '--last'],
          cwd: '/workspace/app',
        },
      }),
      io,
    })
    expect(codexLast.kind).toBe('unbound')

    // Both local and remote vela CLI bind as vela-rpc (label, --session argv, pending GUI launch, or manual).
    const velaLocal = await resolveSessionBinding({
      terminal: makeTerminal({
        labels: { 'vela.session': 'vela:id:sess-42' },
        foreground: {
          pid: 12,
          name: 'vela',
          argv: ['vela'],
          cwd: '/workspace/app',
        },
      }),
      io,
    })
    expect(velaLocal).toEqual({
      kind: 'vela-rpc',
      engine: 'vela',
      sessionId: 'sess-42',
      source: 'label',
    })
    const velaRemote = await resolveSessionBinding({
      terminal: makeTerminal({
        machine: 'box-2',
        labels: { 'vela.session': 'vela:id:sess-42' },
        foreground: {
          pid: 12,
          name: 'vela',
          argv: ['vela'],
          cwd: '/workspace/app',
        },
      }),
      io,
    })
    expect(velaRemote).toEqual({
      kind: 'vela-rpc',
      engine: 'vela',
      sessionId: 'sess-42',
      source: 'label',
    })
    const velaRemoteArgv = await resolveSessionBinding({
      terminal: makeTerminal({
        machine: 'box-2',
        argv: ['vela', '--session', 'sess-argv-9'],
        foreground: {
          pid: 12,
          name: 'vela',
          argv: ['vela', '--session', 'sess-argv-9'],
          cwd: '/workspace/app',
        },
      }),
      io,
    })
    expect(velaRemoteArgv).toEqual({
      kind: 'vela-rpc',
      engine: 'vela',
      sessionId: 'sess-argv-9',
      source: 'argv',
    })
    const velaLeadingUnderscore = await resolveSessionBinding({
      terminal: makeTerminal({
        machine: 'box-2',
        argv: ['vela', '--session', '_scratch'],
        foreground: {
          pid: 12,
          name: 'vela',
          argv: ['vela', '--session', '_scratch'],
          cwd: '/workspace/app',
        },
      }),
      io,
    })
    expect(velaLeadingUnderscore).toEqual({
      kind: 'vela-rpc',
      engine: 'vela',
      sessionId: '_scratch',
      source: 'argv',
    })
    const velaRemotePending = await resolveSessionBinding({
      terminal: makeTerminal({
        machine: 'box-2',
        state: 'live',
        labels: { [HERDR_GUI_LAUNCH_LABEL]: '1' },
        argv: ['vela'],
        foreground: {
          pid: 12,
          name: 'vela',
          argv: ['vela'],
          cwd: '/workspace/app',
        },
      }),
      io,
    })
    expect(velaRemotePending).toEqual({
      kind: 'pending',
      engine: 'vela',
      reason: 'awaiting_transcript',
    })
    const velaManual = await resolveSessionBinding({
      terminal: makeTerminal({
        machine: 'box-2',
        argv: ['vela'],
        foreground: {
          pid: 12,
          name: 'vela',
          argv: ['vela'],
          cwd: '/workspace/app',
        },
      }),
      io,
      manual: { engine: 'vela', sessionId: 'sess-manual-1' },
    })
    expect(velaManual).toEqual({
      kind: 'vela-rpc',
      engine: 'vela',
      sessionId: 'sess-manual-1',
      source: 'manual',
    })

    // Malicious session ID is rejected.
    const badLabel = await resolveSessionBinding({
      terminal: makeTerminal({
        foreground: {
          pid: 13,
          name: 'claude',
          argv: ['claude'],
          cwd: '/workspace/app',
        },
        labels: { 'vela.session': 'claude:id:../../etc/passwd' },
      }),
      io,
    })
    expect(badLabel.kind).toBe('unbound')
  })

  test('resolves remote Claude PID metadata and remote agy lock when local and remote $HOME differ', async () => {
    const localHome = '/Users/alice'
    const remoteHome = '/home/bob'
    const io = makeIO(localHome, {
      remoteFiles: {
        '.claude/sessions/31894.json': `${JSON.stringify({
          pid: 31894,
          sessionId: UUID_A,
          cwd: `${remoteHome}/proj`,
        })}\n`,
      },
      onExec(argv) {
        if (argv[0] === 'uname')
          return { code: 0, stdout: 'Linux\n', stderr: '' }
        return {
          code: 0,
          stdout: `.gemini/antigravity-cli/presence/${UUID_B}.lock\n`,
          stderr: '',
        }
      },
    })

    const claude = await resolveSessionBinding({
      terminal: makeTerminal({
        machine: 'box-2',
        foreground: {
          pid: 31894,
          name: 'claude',
          argv: ['claude'],
          cwd: '/home/bob/proj',
        },
      }),
      io,
    })
    expect(claude).toEqual({
      kind: 'file',
      engine: 'claude',
      sessionId: UUID_A,
      path: `.claude/projects/-home-bob-proj/${UUID_A}.jsonl`,
      source: 'pid',
    })

    const agy = await resolveSessionBinding({
      terminal: makeTerminal({
        machine: 'box-2',
        foreground: {
          pid: 444,
          name: 'antigravity',
          argv: ['agy'],
          cwd: '/home/bob/proj',
        },
      }),
      io,
    })
    expect(agy).toEqual({
      kind: 'file',
      engine: 'agy',
      sessionId: UUID_B,
      path: `.gemini/antigravity-cli/brain/${UUID_B}/.system_generated/logs/transcript.jsonl`,
      fullPath: `.gemini/antigravity-cli/brain/${UUID_B}/.system_generated/logs/transcript_full.jsonl`,
      source: 'lock',
    })

    // Remote agy lock outside remote $HOME (or unanchored absolute path) stays unbound.
    const evilIo = makeIO(localHome, {
      onExec(argv) {
        if (argv[0] === 'uname')
          return { code: 0, stdout: 'Linux\n', stderr: '' }
        return {
          code: 0,
          stdout: `/tmp/outside/presence/${UUID_B}.lock\n`,
          stderr: '',
        }
      },
    })
    expect(
      await resolveSessionBinding({
        terminal: makeTerminal({
          machine: 'box-2',
          foreground: {
            pid: 445,
            name: 'antigravity',
            argv: ['agy'],
            cwd: '/home/bob/proj',
          },
        }),
        io: evilIo,
      }),
    ).toEqual({ kind: 'unbound', engine: 'agy', reason: 'no_session_proof' })
  })

  test('detects dynamic zsh <-> claude foreground switching', () => {
    expect(
      detectTerminalEngine(
        makeTerminal({
          foreground: { pid: 1, name: 'zsh', argv: ['-zsh'], cwd: '/repo' },
          status: { app: 'claude-code', state: 'idle' },
        }),
      ),
    ).toBe('shell')
    expect(
      detectTerminalEngine(
        makeTerminal({
          foreground: {
            pid: 2,
            name: 'node',
            argv: ['node', 'claude'],
            cwd: '/repo',
          },
          status: { app: 'claude-code', state: 'working' },
        }),
      ),
    ).toBe('claude')
  })

  test('lists recent local candidates sorted by mtime with best-effort titles', async () => {
    const home = makeTempHome()
    const projDir = join(home, '.claude', 'projects', '-repo')
    mkdirSync(projDir, { recursive: true })
    const older = join(projDir, `${UUID_A}.jsonl`)
    const newer = join(projDir, `${UUID_B}.jsonl`)
    writeFileSync(
      older,
      `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'Older task' } })}\n`,
    )
    writeFileSync(
      newer,
      `${JSON.stringify({ type: 'summary', summary: 'Newer summary' })}\n`,
    )
    utimesSync(older, 1_700_000_000, 1_700_000_000)
    utimesSync(newer, 1_700_000_500, 1_700_000_500)

    const candidates = await listCandidates(
      makeTerminal({
        foreground: { pid: 9, name: 'claude', argv: ['claude'], cwd: '/repo' },
      }),
      makeIO(home),
    )
    expect(
      candidates.map((c) => ({ id: c.sessionId, title: c.title })),
    ).toEqual([
      { id: UUID_B, title: 'Newer summary' },
      { id: UUID_A, title: 'Older task' },
    ])
  })

  test('resolves remote pi sessions via fast ls -1 on encoded cwd before falling back to find', async () => {
    const home = makeTempHome()
    const encoded = encodePiCwd('/srv/repo')
    const seenFast: string[][] = []
    const fastIo = makeIO(home, {
      onExec(argv) {
        seenFast.push(argv)
        if (
          argv[0] === 'ls' &&
          argv[1] === '-1' &&
          argv[2] === '--' &&
          argv[3] === `.pi/agent/sessions/${encoded}`
        ) {
          return {
            code: 0,
            stdout: `2026-01-01T00-00-00_${UUID_A}.jsonl\n`,
            stderr: '',
          }
        }
        return { code: 1, stdout: '', stderr: 'unexpected' }
      },
    })
    const remotePi = makeTerminal({
      address: 'box/t9',
      machine: 'box',
      cwd: '/srv/repo',
      labels: { 'alma.session': UUID_A },
      foreground: { pid: 10, name: 'pi', argv: ['pi'], cwd: '/srv/repo' },
      status: { app: 'pi', state: 'idle' },
    })

    const boundFast = await resolveSessionBinding({
      terminal: remotePi,
      io: fastIo,
    })
    expect(boundFast).toEqual({
      kind: 'file',
      engine: 'pi',
      sessionId: UUID_A,
      path: `.pi/agent/sessions/${encoded}/2026-01-01T00-00-00_${UUID_A}.jsonl`,
      source: 'label',
    })
    expect(seenFast[0]?.[0]).toBe('/bin/sh')
    expect(seenFast.slice(1)).toEqual([
      ['ls', '-1', '--', `.pi/agent/sessions/${encoded}`],
    ])

    // Falls back to recursive find when encoded cwd directory does not contain the session.
    const seenFallback: string[][] = []
    const fallbackIo = makeIO(home, {
      onExec(argv) {
        seenFallback.push(argv)
        if (argv[0] === 'ls') {
          return { code: 1, stdout: '', stderr: 'not found' }
        }
        if (argv[0] === 'find') {
          return {
            code: 0,
            stdout: `.pi/agent/sessions/--other--/2026-01-01T00-00-00_${UUID_A}.jsonl\n`,
            stderr: '',
          }
        }
        return { code: 1, stdout: '', stderr: '' }
      },
    })
    const boundFallback = await resolveSessionBinding({
      terminal: remotePi,
      io: fallbackIo,
    })
    expect(boundFallback).toEqual({
      kind: 'file',
      engine: 'pi',
      sessionId: UUID_A,
      path: `.pi/agent/sessions/--other--/2026-01-01T00-00-00_${UUID_A}.jsonl`,
      source: 'label',
    })
    expect(seenFallback.map((a) => a[0])).toEqual(['/bin/sh', 'ls', 'find'])
  })

  test('codex-fd parses local darwin lsof (incl. child wrapper), linux /proc/fd, remote exec, and rejects ambiguity or escapes', async () => {
    const home = makeTempHome()
    const codexDir = join(home, '.codex', 'sessions', '2026', '12', '17')
    const lockDir = join(home, '.codex', 'thread-writer-locks')
    mkdirSync(codexDir, { recursive: true })
    mkdirSync(lockDir, { recursive: true })
    const rolloutA = join(
      codexDir,
      `rollout-2026-12-17T10-00-00-${UUID_A}.jsonl`,
    )
    const rolloutB = join(
      codexDir,
      `rollout-2026-12-17T10-05-00-${UUID_B}.jsonl`,
    )
    const lockA = join(lockDir, `${UUID_A}.lock`)
    const lockB = join(lockDir, `${UUID_B}.lock`)
    writeFileSync(rolloutA, '{}\n')
    writeFileSync(rolloutB, '{}\n')
    writeFileSync(lockA, '')
    writeFileSync(lockB, '')

    // lsof -Ffan parser filters access modes, handles order-independent a/n, ignores cwd/txt/(deleted), and rejects bad PIDs/truncation.
    const lsofOut = [
      'p500',
      'fcwd',
      'a ',
      `n${home}`,
      'ftxt',
      'a ',
      'n/usr/local/bin/codex',
      'f9',
      'aw',
      `n${rolloutA}`,
      'f10',
      `n${rolloutB} (deleted)`,
      'au',
      'f11',
      `n${lockA}`,
      'au',
      'f12',
      'ar',
      `n${rolloutB}`,
      'f13',
      `n${lockB}`,
      'f14',
      'a ',
      `n${rolloutA}`,
      '',
    ].join('\n')
    expect(parseCodexLsofFds(lsofOut, new Set([500]))).toEqual([
      wFd(rolloutA),
      wFd(lockA),
      rFd(rolloutB),
      rFd(lockB),
      rFd(rolloutA),
    ])
    expect(parseCodexLsofFds(lsofOut, new Set([999]))).toBeNull()
    expect(parseCodexLsofFds(lsofOut.slice(0, -1), new Set([500]))).toBeNull()

    // Strict uniqueness, writable-only filtering, lock precedence, and path containment.
    expect(
      selectUniqueCodexSession([wFd(rolloutA)], { local: true, homeDir: home }),
    ).toEqual({
      kind: 'rollout',
      path: rolloutA,
      sessionId: UUID_A,
      lockVerified: false,
    })
    expect(
      selectUniqueCodexSession([rFd(rolloutA)], { local: true, homeDir: home }),
    ).toBeNull()
    expect(
      selectUniqueCodexSession([rFd(lockA)], { local: true, homeDir: home }),
    ).toBeNull()
    expect(
      selectUniqueCodexSession([wFd(rolloutA), wFd(rolloutB)], {
        local: true,
        homeDir: home,
      }),
    ).toBeNull()
    // Authoritative lock narrows multiple rollouts to the matching writable rollout.
    expect(
      selectUniqueCodexSession([wFd(rolloutA), wFd(rolloutB), wFd(lockA)], {
        local: true,
        homeDir: home,
      }),
    ).toEqual({
      kind: 'rollout',
      path: rolloutA,
      sessionId: UUID_A,
      lockVerified: true,
    })
    // Authoritative lock NEVER binds to a conflicting writable rollout UUID.
    expect(
      selectUniqueCodexSession([wFd(rolloutB), wFd(lockA)], {
        local: true,
        homeDir: home,
      }),
    ).toEqual({ kind: 'lock', sessionId: UUID_A })
    // Authoritative lock rejects >1 matching writable rollout paths for the same UUID.
    const dupCodexDir = join(home, '.codex', 'sessions', '2026', '12', '18')
    mkdirSync(dupCodexDir, { recursive: true })
    const rolloutADup = join(
      dupCodexDir,
      `rollout-2026-12-18T10-00-00-${UUID_A}.jsonl`,
    )
    writeFileSync(rolloutADup, '{}\n')
    expect(
      selectUniqueCodexSession([wFd(rolloutA), wFd(rolloutADup), wFd(lockA)], {
        local: true,
        homeDir: home,
      }),
    ).toBeNull()
    expect(
      selectUniqueCodexSession([wFd(lockA)], { local: true, homeDir: home }),
    ).toEqual({ kind: 'lock', sessionId: UUID_A })
    expect(
      selectUniqueCodexSession(
        [
          { ...wFd(lockA), mtimeMs: 1000 },
          { ...wFd(lockB), mtimeMs: 1000 },
        ],
        {
          local: true,
          homeDir: home,
        },
      ),
    ).toBeNull()
    expect(
      selectUniqueCodexSession(
        [
          wFd(
            `/tmp/outside/.codex/sessions/2026/12/17/rollout-2026-${UUID_A}.jsonl`,
          ),
        ],
        { local: true, homeDir: home },
      ),
    ).toBeNull()
    expect(
      selectUniqueCodexSession(
        [wFd(`/tmp/outside/rollout-2026-${UUID_A}.jsonl`)],
        {
          local: false,
          homeDir: home,
          remoteHome: '/home/bob',
        },
      ),
    ).toBeNull()
    // Remote containment strictly rejects paths outside remote $HOME even if they include `.codex/...`.
    expect(
      selectUniqueCodexSession(
        [
          wFd(
            `/tmp/evil/.codex/sessions/2026/12/17/rollout-2026-12-17T10-00-00-${UUID_A}.jsonl`,
          ),
        ],
        { local: false, homeDir: home, remoteHome: '/home/bob' },
      ),
    ).toBeNull()
    expect(
      selectUniqueCodexSession(
        [
          wFd(
            `/home/bobby/.codex/sessions/2026/12/17/rollout-2026-12-17T10-00-00-${UUID_A}.jsonl`,
          ),
        ],
        { local: false, homeDir: home, remoteHome: '/home/bob' },
      ),
    ).toBeNull()
    expect(
      selectUniqueCodexSession(
        [wFd(`/srv/repo/.codex/thread-writer-locks/${UUID_A}.lock`)],
        { local: false, homeDir: home, remoteHome: '/home/bob' },
      ),
    ).toBeNull()
    expect(
      selectUniqueCodexSession(
        [wFd(`/home/bob/.codex/thread-writer-locks/${UUID_A}.lock`)],
        { local: false, homeDir: home, remoteHome: '/home/bob' },
      ),
    ).toEqual({ kind: 'lock', sessionId: UUID_A })

    // Local darwin uses -Ffan and follows direct child PID when wrapper holds only read-only rollout FDs.
    const seenDarwinArgs: string[][] = []
    const darwinWrapper = await findCodexOpenSession({
      pid: 500,
      on: null,
      io: makeIO(home),
      platform: 'darwin',
      async runLocalExec(file, args) {
        seenDarwinArgs.push([file, ...args])
        if (file === '/usr/sbin/lsof' && args.includes('500')) {
          return `p500\nf0\nau\nn/dev/ttys001\nf9\nar\nn${rolloutB}\n`
        }
        if (file === '/usr/bin/pgrep' && args.includes('500')) {
          return '501\n'
        }
        if (file === '/usr/sbin/lsof' && args.includes('501')) {
          return `p501\nf12\nau\nn${rolloutA}\n`
        }
        return null
      },
    })
    expect(darwinWrapper).toEqual({
      kind: 'rollout',
      path: rolloutA,
      sessionId: UUID_A,
      lockVerified: false,
    })
    expect(
      seenDarwinArgs
        .filter((cmd) => cmd[0] === '/usr/sbin/lsof')
        .every((cmd) => cmd.includes('-Ffan')),
    ).toBe(true)

    // Local linux reads /proc/<pid>/fd + /proc/<pid>/fdinfo and rejects O_RDONLY while accepting O_WRONLY / O_RDWR.
    expect(parseLinuxFdFlagsWritable('0100000')).toBe(false)
    expect(parseLinuxFdFlagsWritable('0100001')).toBe(true)
    expect(parseLinuxFdFlagsWritable('0100002')).toBe(true)
    expect(parseLinuxFdFlagsWritable('0100003')).toBe(false)
    expect(parseLinuxFdFlagsWritable('0100008')).toBe(false)
    expect(parseLinuxFdFlagsWritable('')).toBe(false)
    expect(parseLinuxFdFlagsWritable('pos:\t0\nflags:\t0100000\n')).toBe(false)
    expect(parseLinuxFdFlagsWritable('pos:\t0\nflags:\t0100001\n')).toBe(true)
    expect(parseLinuxFdFlagsWritable('pos:\t0\nflags:\t0100002\n')).toBe(true)
    expect(parseLinuxFdFlagsWritable('pos:\t0\nmnt_id:\t42\n')).toBe(false)

    const fakeProc = makeTempHome()
    mkdirSync(join(fakeProc, '600', 'fd'), { recursive: true })
    mkdirSync(join(fakeProc, '600', 'fdinfo'), { recursive: true })
    symlinkSync(rolloutB, join(fakeProc, '600', 'fd', '7'))
    writeFileSync(
      join(fakeProc, '600', 'fdinfo', '7'),
      'pos:\t0\nflags:\t0100000\n',
    )
    symlinkSync(rolloutA, join(fakeProc, '600', 'fd', '8'))
    writeFileSync(
      join(fakeProc, '600', 'fdinfo', '8'),
      'pos:\t0\nflags:\t0100001\n',
    )
    symlinkSync(lockA, join(fakeProc, '600', 'fd', '9'))
    writeFileSync(
      join(fakeProc, '600', 'fdinfo', '9'),
      'pos:\t0\nflags:\t0100002\n',
    )
    symlinkSync(lockB, join(fakeProc, '600', 'fd', '10'))
    // fd 10 intentionally lacks fdinfo -> must fail closed (writable: false).
    const linuxFound = await findCodexOpenSession({
      pid: 600,
      on: null,
      io: makeIO(home),
      platform: 'linux',
      readLocalProcFds: (pid) => readLinuxProcFds(pid, fakeProc),
    })
    expect(linuxFound).toEqual({
      kind: 'rollout',
      path: rolloutA,
      sessionId: UUID_A,
      lockVerified: true,
    })

    // Remote Linux uses printenv HOME + POSIX sh -c /proc probe with positional PIDs only.
    const remoteRel = `.codex/sessions/2026/12/17/rollout-2026-12-17T10-00-00-${UUID_A}.jsonl`
    const remoteRelOld = `.codex/sessions/2026/12/17/rollout-2026-12-17T10-05-00-${UUID_B}.jsonl`
    const seenRemoteProcArgvs: string[][] = []
    const remoteLinuxIo = makeIO('/Users/alice', {
      onExec(argv) {
        if (argv[0] === 'printenv' && argv[1] === 'HOME') {
          return { code: 0, stdout: '/home/bob\n', stderr: '' }
        }
        if (argv[0] === 'sh' && argv[1] === '-c' && argv[3] === '_') {
          seenRemoteProcArgvs.push(argv)
          if (argv[4] === '701') {
            return {
              code: 0,
              stdout: `0100000\t/home/bob/${remoteRelOld}\n0100002\t/home/bob/${remoteRel}\n`,
              stderr: '',
            }
          }
        }
        return { code: 1, stdout: '', stderr: '' }
      },
    })
    const remoteCodex = await resolveSessionBinding({
      terminal: makeTerminal({
        machine: 'box-2',
        foreground: {
          pid: 701,
          name: 'codex',
          argv: ['codex', '--no-daemon'],
          cwd: '/home/bob/repo',
        },
      }),
      io: remoteLinuxIo,
    })
    expect(remoteCodex).toEqual({
      kind: 'file',
      engine: 'codex',
      sessionId: UUID_A,
      path: remoteRel,
      source: 'pid',
    })
    expect(seenRemoteProcArgvs).toHaveLength(1)
    const remoteProcScript = seenRemoteProcArgvs[0]![2]!
    expect(remoteProcScript).toContain('[ -d /proc/$$/fd ] || exit 42')
    expect(remoteProcScript).toContain('*"$nl"*) continue ;;')
    expect(remoteProcScript).not.toContain('701')
    expect(remoteProcScript).not.toContain('awk')
    expect(seenRemoteProcArgvs[0]?.slice(3)).toEqual(['_', '701'])

    // Execute the actual remote POSIX sh script under real /bin/sh:
    // 1) Missing procfs exits 42; 2) vanished $1 in multi-child probe skips to live $2;
    // 3) read-only symlink with embedded newline cannot forge a writable lock/rollout line.
    const fakeRemoteProc = makeTempHome()
    const missingProcProbe = spawnSync(
      '/bin/sh',
      [
        '-c',
        remoteProcScript.replace('/proc/$$/fd', `${fakeRemoteProc}/missing/fd`),
        '_',
        '711',
      ],
      { encoding: 'utf8' },
    )
    expect(missingProcProbe.status).toBe(42)

    mkdirSync(join(fakeRemoteProc, 'self', 'fd'), { recursive: true })
    mkdirSync(join(fakeRemoteProc, '710', 'fd'), { recursive: true })
    mkdirSync(join(fakeRemoteProc, '710', 'fdinfo'), { recursive: true })
    symlinkSync(
      `/home/bob/${remoteRelOld}`,
      join(fakeRemoteProc, '710', 'fd', '7'),
    )
    writeFileSync(
      join(fakeRemoteProc, '710', 'fdinfo', '7'),
      'pos:\t0\nflags:\t0100000\n',
    )
    // Child 711 intentionally has no directory (vanished between children read and probe); child 712 is live.
    mkdirSync(join(fakeRemoteProc, '712', 'fd'), { recursive: true })
    mkdirSync(join(fakeRemoteProc, '712', 'fdinfo'), { recursive: true })
    symlinkSync(
      `/home/bob/repo/.codex/x\n0100002\t/home/bob/.codex/thread-writer-locks/${UUID_B}.lock`,
      join(fakeRemoteProc, '712', 'fd', '7'),
    )
    writeFileSync(
      join(fakeRemoteProc, '712', 'fdinfo', '7'),
      'pos:\t0\nflags:\t0100000\n',
    )
    symlinkSync(
      `/home/bob/${remoteRelOld}`,
      join(fakeRemoteProc, '712', 'fd', '8'),
    )
    writeFileSync(
      join(fakeRemoteProc, '712', 'fdinfo', '8'),
      'pos:\t0\nflags:\t0100000\n',
    )
    symlinkSync(
      `/home/bob/${remoteRel}`,
      join(fakeRemoteProc, '712', 'fd', '9'),
    )
    writeFileSync(
      join(fakeRemoteProc, '712', 'fdinfo', '9'),
      'pos:\t0\nflags:\t0100002\n',
    )

    const realShMultiChildIo = makeIO('/Users/alice', {
      onExec(argv) {
        if (argv[0] === 'printenv' && argv[1] === 'HOME') {
          return { code: 0, stdout: '/home/bob\n', stderr: '' }
        }
        if (argv[0] === 'python3' && argv[1] === '-I') {
          return { code: 0, stdout: '', stderr: '' } // No daemon PID file.
        }
        if (argv[0] === 'sh' && argv[1] === '-c' && argv[3] === '710') {
          return { code: 0, stdout: '711 712\n', stderr: '' }
        }
        if (argv[0] === 'sh' && argv[1] === '-c' && argv[3] === '_') {
          const adapted = argv[2]!
            .replace('/proc/$$/fd', `${fakeRemoteProc}/self/fd`)
            .replaceAll('/proc/$', `${fakeRemoteProc}/$`)
          const run = spawnSync('/bin/sh', ['-c', adapted, ...argv.slice(3)], {
            encoding: 'utf8',
          })
          return {
            code: run.status ?? 1,
            stdout: run.stdout ?? '',
            stderr: run.stderr ?? '',
          }
        }
        return { code: 1, stdout: '', stderr: '' }
      },
    })
    expect(
      await findCodexOpenSession({
        pid: 710,
        on: 'box-2',
        io: realShMultiChildIo,
      }),
    ).toEqual({
      kind: 'rollout',
      path: remoteRel,
      sessionId: UUID_A,
      lockVerified: false,
    })

    // Remote Linux rejects unanchored /tmp/evil/.codex/sessions/... and /srv/repo/.codex/thread-writer-locks/...
    const remoteEvilIo = makeIO('/Users/alice', {
      onExec(argv) {
        if (argv[0] === 'printenv' && argv[1] === 'HOME') {
          return { code: 0, stdout: '/home/bob\n', stderr: '' }
        }
        if (argv[0] === 'sh' && argv[1] === '-c' && argv[4] === '703') {
          return {
            code: 0,
            stdout: `0100002\t/tmp/evil/${remoteRel}\n0100002\t/srv/repo/.codex/thread-writer-locks/${UUID_B}.lock\n`,
            stderr: '',
          }
        }
        return { code: 1, stdout: '', stderr: '' }
      },
    })
    expect(
      await findCodexOpenSession({
        pid: 703,
        on: 'box-2',
        io: remoteEvilIo,
      }),
    ).toBeNull()

    // Remote Linux inspects direct child PIDs when a wrapper binary holds only read-only/no codex FDs.
    const remoteLinuxWrapperIo = makeIO('/Users/alice', {
      onExec(argv) {
        if (argv[0] === 'printenv' && argv[1] === 'HOME') {
          return { code: 0, stdout: '/home/bob\n', stderr: '' }
        }
        if (argv[0] === 'sh' && argv[1] === '-c' && argv[4] === '710') {
          return {
            code: 0,
            stdout: `0100000\t/home/bob/${remoteRelOld}\n`,
            stderr: '',
          }
        }
        if (argv[0] === 'python3' && argv[1] === '-I') {
          return { code: 0, stdout: '', stderr: '' } // No daemon PID file.
        }
        if (argv[0] === 'sh' && argv[1] === '-c' && argv[3] === '710') {
          return { code: 0, stdout: '711\n', stderr: '' }
        }
        if (argv[0] === 'sh' && argv[1] === '-c' && argv[4] === '711') {
          return {
            code: 0,
            stdout: `0100002\t/home/bob/${remoteRel}\n`,
            stderr: '',
          }
        }
        return { code: 1, stdout: '', stderr: '' }
      },
    })
    expect(
      await findCodexOpenSession({
        pid: 710,
        on: 'box-2',
        io: remoteLinuxWrapperIo,
      }),
    ).toEqual({
      kind: 'rollout',
      path: remoteRel,
      sessionId: UUID_A,
      lockVerified: false,
    })

    // Remote macOS exits 42 from /proc probe and falls back to /usr/sbin/lsof -Ffan (plus pgrep children).
    const seenRemoteMacLsof: string[][] = []
    const remoteMacIo = makeIO('/Users/alice', {
      onExec(argv) {
        if (argv[0] === 'printenv' && argv[1] === 'HOME') {
          return { code: 0, stdout: '/Users/bob\n', stderr: '' }
        }
        if (argv[0] === 'sh' && argv[1] === '-c') {
          return { code: 42, stdout: '', stderr: '' }
        }
        if (argv[0] === '/usr/sbin/lsof' && argv.includes('702')) {
          seenRemoteMacLsof.push(argv)
          return {
            code: 0,
            stdout: 'p702\nf0\nau\nn/dev/ttys001\n',
            stderr: '',
          }
        }
        if (argv[0] === 'python3' && argv[1] === '-I') {
          return { code: 0, stdout: '', stderr: '' } // No daemon PID file.
        }
        if (argv[0] === 'pgrep' && argv.includes('702')) {
          return { code: 0, stdout: '705\n', stderr: '' }
        }
        if (argv[0] === '/usr/sbin/lsof' && argv.includes('705')) {
          seenRemoteMacLsof.push(argv)
          return {
            code: 0,
            stdout: `p705\nf8\nau\nn/Users/bob/${remoteRel}\n`,
            stderr: '',
          }
        }
        return { code: 1, stdout: '', stderr: '' }
      },
    })
    expect(
      await findCodexOpenSession({
        pid: 702,
        on: 'mac-mini',
        io: remoteMacIo,
      }),
    ).toEqual({
      kind: 'rollout',
      path: remoteRel,
      sessionId: UUID_A,
      lockVerified: false,
    })
    expect(seenRemoteMacLsof).toHaveLength(2)
    expect(seenRemoteMacLsof.every((cmd) => cmd.includes('-Ffan'))).toBe(true)
  })

  test('prevents fresh Codex launches from binding to read-only or conflicting background rollouts', async () => {
    const home = makeTempHome()
    const oldId = makeUuidV7(Date.UTC(2026, 11, 18, 12, 0, 0), '000000000001')
    const newId = makeUuidV7(Date.UTC(2026, 11, 19, 7, 0, 0), '000000000002')
    const oldRel = `.codex/sessions/2026/12/18/rollout-2026-12-18T12-00-00-${oldId}.jsonl`
    const newRel = `.codex/sessions/2026/12/19/rollout-2026-12-19T07-00-00-${newId}.jsonl`
    const newLock = `/Users/bob/.codex/thread-writer-locks/${newId}.lock`
    const opts = {
      local: false as const,
      homeDir: home,
      remoteHome: '/Users/bob',
    }

    // 1. Exact repro: fresh Codex holds writable newId.lock (au) + read-only old rollout (ar).
    const reproLsof = [
      'p801',
      'f11',
      'au',
      `n${newLock}`,
      'f12',
      'ar',
      `n/Users/bob/${oldRel}`,
      '',
    ].join('\n')
    const reproFds = parseCodexLsofFds(reproLsof, new Set([801]))
    expect(selectUniqueCodexSession(reproFds!, opts)).toEqual({
      kind: 'lock',
      sessionId: newId,
    })

    // End-to-end resolveSessionBinding stays pending for newId and NEVER binds or persists oldId.
    const reproIo = makeIO(home, {
      onExec(argv) {
        if (argv[0] === 'printenv' && argv[1] === 'HOME') {
          return { code: 0, stdout: '/Users/bob\n', stderr: '' }
        }
        if (argv[0] === 'sh' && argv[1] === '-c') {
          return { code: 42, stdout: '', stderr: '' }
        }
        if (argv[0] === '/usr/sbin/lsof' && argv.includes('801')) {
          return { code: 0, stdout: reproLsof, stderr: '' }
        }
        // resolveById('codex', newId) finds no rollout file on disk yet.
        if (argv[0] === 'find') {
          return { code: 0, stdout: '', stderr: '' }
        }
        return { code: 1, stdout: '', stderr: '' }
      },
    })
    const launchCreatedMs = Date.UTC(2026, 11, 19, 7, 0, 0)
    const freshCodexTerminal = makeTerminal({
      address: 'mac-mini/t-fresh',
      machine: 'mac-mini',
      state: 'live',
      created_ms: launchCreatedMs,
      labels: { [HERDR_GUI_LAUNCH_LABEL]: '1' },
      argv: ['codex', '--no-daemon'],
      foreground: {
        pid: 801,
        name: 'codex',
        argv: ['codex', '--no-daemon'],
        cwd: '/Users/bob/repo',
      },
    })
    const reproBound = await resolveSessionBinding({
      terminal: freshCodexTerminal,
      io: reproIo,
    })
    expect(reproBound).toEqual({
      kind: 'pending',
      engine: 'codex',
      sessionId: newId,
      reason: 'awaiting_transcript',
    })
    const persistedLabels: Array<[string, Record<string, string>]> = []
    persistAutoSessionLabel({
      terminal: {
        ...freshCodexTerminal,
        engine: 'codex',
        name: null,
        title: 'codex',
        created_ms: launchCreatedMs,
        finished_ms: null,
        pid: 801,
        parent: null,
        cols: 80,
        rows: 24,
        keep: false,
        reason: null,
        exit_code: null,
        signal: null,
        reported: false,
        status_ms: null,
        records: {},
        first_message: null,
        template: null,
        identity: 'id-fresh',
      },
      binding: reproBound,
      labelFn: async (addr, labels) => {
        persistedLabels.push([addr, labels])
      },
      persisted: new Set(),
    })
    expect(persistedLabels).toEqual([])

    // 2. Background memory_stage1 scan: locks={newId(au)} + rollouts={newId(au), oldId(ar)} -> newId lockVerified:true.
    const memStageLsof = [
      'p802',
      'f11',
      'au',
      `n${newLock}`,
      'f12',
      'au',
      `n/Users/bob/${newRel}`,
      'f13',
      'ar',
      `n/Users/bob/${oldRel}`,
      '',
    ].join('\n')
    expect(
      selectUniqueCodexSession(
        parseCodexLsofFds(memStageLsof, new Set([802]))!,
        opts,
      ),
    ).toEqual({
      kind: 'rollout',
      path: newRel,
      sessionId: newId,
      lockVerified: true,
    })

    // 3. Conflicting writable rollout alongside unique lock: locks={newId(au)} + rollouts={oldId(au)} -> lock newId.
    const conflictLsof = [
      'p803',
      'f11',
      'au',
      `n${newLock}`,
      'f12',
      'au',
      `n/Users/bob/${oldRel}`,
      '',
    ].join('\n')
    expect(
      selectUniqueCodexSession(
        parseCodexLsofFds(conflictLsof, new Set([803]))!,
        opts,
      ),
    ).toEqual({
      kind: 'lock',
      sessionId: newId,
    })
  })

  test('freshness guard rejects stale uncorroborated GUI Codex rollouts while allowing fresh, lock-verified, resumed, and non-GUI sessions', async () => {
    const launchMs = Date.UTC(2026, 11, 19, 10, 0, 0)
    const old19hMs = launchMs - 19 * 60 * 60_000
    const freshMs = launchMs - 5_000
    const oldId = makeUuidV7(old19hMs, '000000000010')
    const freshId = makeUuidV7(freshMs, '000000000011')
    const oldRel = `.codex/sessions/2026/12/18/rollout-2026-12-18T15-00-00-${oldId}.jsonl`
    const freshRel = `.codex/sessions/2026/12/19/rollout-2026-12-19T09-59-55-${freshId}.jsonl`
    const oldLock = `/home/bob/.codex/thread-writer-locks/${oldId}.lock`

    // Pure helpers: UUIDv7 timestamp extraction and resume intent detection.
    expect(extractUuidV7TimestampMs(oldId)).toBe(old19hMs)
    expect(extractUuidV7TimestampMs(UUID_A)).toBeNull()
    expect(
      extractUuidV7TimestampMs('01a28c1b-f2ec-7973-c476-60030721ca74'),
    ).toBeNull()
    expect(hasCodexResumeIntent(['codex', 'resume'])).toBe(true)
    expect(
      hasCodexResumeIntent(['codex', '--no-daemon', 'resume', oldId]),
    ).toBe(true)
    expect(hasCodexResumeIntent(['codex', '--resume', oldId])).toBe(true)
    expect(hasCodexResumeIntent(['codex', `--resume=${oldId}`])).toBe(true)
    expect(hasCodexResumeIntent(['codex', '-r', oldId])).toBe(true)
    expect(hasCodexResumeIntent(['codex', '--no-daemon', '--', 'resume'])).toBe(
      false,
    )
    expect(
      hasCodexResumeIntent(['codex', '--no-daemon', '--', '--resume', oldId]),
    ).toBe(false)
    expect(hasCodexResumeIntent(['codex', '--no-daemon'])).toBe(false)

    // Non-UUIDv7 local rollout falls back to local filename timestamp; remote non-UUIDv7 fails open.
    const oldLocalDate = new Date(launchMs - 2 * 60 * 60_000)
    const pad = (n: number) => String(n).padStart(2, '0')
    const localTs = `${oldLocalDate.getFullYear()}-${pad(oldLocalDate.getMonth() + 1)}-${pad(oldLocalDate.getDate())}T${pad(oldLocalDate.getHours())}-${pad(oldLocalDate.getMinutes())}-${pad(oldLocalDate.getSeconds())}`
    const legacyRollout = {
      kind: 'rollout' as const,
      path: `/Users/alice/.codex/sessions/rollout-${localTs}-${UUID_A}.jsonl`,
      sessionId: UUID_A,
      lockVerified: false,
    }
    expect(
      isStaleUncorroboratedCodexLaunch({
        open: legacyRollout,
        isGuiLaunch: true,
        createdMs: launchMs,
        argv: ['codex', '--no-daemon'],
        local: true,
      }),
    ).toBe(true)
    expect(
      isStaleUncorroboratedCodexLaunch({
        open: legacyRollout,
        isGuiLaunch: true,
        createdMs: launchMs,
        argv: ['codex', '--no-daemon'],
        local: false,
      }),
    ).toBe(false)

    const makeRemoteProcIo = (stdout: string) =>
      makeIO('/Users/alice', {
        onExec(argv) {
          if (argv[0] === 'printenv' && argv[1] === 'HOME') {
            return { code: 0, stdout: '/home/bob\n', stderr: '' }
          }
          if (argv[0] === 'sh' && argv[1] === '-c') {
            return { code: 0, stdout, stderr: '' }
          }
          return { code: 1, stdout: '', stderr: '' }
        },
      })

    const baseGuiCodex = makeTerminal({
      machine: 'box-2',
      state: 'live',
      created_ms: launchMs,
      labels: { [HERDR_GUI_LAUNCH_LABEL]: '1' },
      argv: ['codex', '--no-daemon'],
      foreground: {
        pid: 810,
        name: 'codex',
        argv: ['codex', '--no-daemon'],
        cwd: '/home/bob/repo',
      },
    })

    // 1. Stale uncorroborated (lockVerified: false) 19h-old UUIDv7 rollout on GUI launch -> rejected, stays pending.
    const staleRejected = await resolveSessionBinding({
      terminal: baseGuiCodex,
      io: makeRemoteProcIo(`0100002\t/home/bob/${oldRel}\n`),
    })
    expect(staleRejected).toEqual({
      kind: 'pending',
      engine: 'codex',
      reason: 'awaiting_transcript',
    })

    // 2. Fresh uncorroborated UUIDv7 rollout (within 60s skew window) -> accepted.
    const freshAccepted = await resolveSessionBinding({
      terminal: baseGuiCodex,
      io: makeRemoteProcIo(`0100002\t/home/bob/${freshRel}\n`),
    })
    expect(freshAccepted).toEqual({
      kind: 'file',
      engine: 'codex',
      sessionId: freshId,
      path: freshRel,
      source: 'pid',
    })

    // 3. Stale lockVerified: true rollout (in-terminal /resume) -> accepted.
    const lockVerifiedResumed = await resolveSessionBinding({
      terminal: baseGuiCodex,
      io: makeRemoteProcIo(
        `0100002\t${oldLock}\n0100002\t/home/bob/${oldRel}\n`,
      ),
    })
    expect(lockVerifiedResumed).toEqual({
      kind: 'file',
      engine: 'codex',
      sessionId: oldId,
      path: oldRel,
      source: 'pid',
    })

    // 4. Stale uncorroborated rollout with explicit `resume` / `--resume` in argv -> accepted.
    const argvResumed = await resolveSessionBinding({
      terminal: {
        ...baseGuiCodex,
        argv: ['codex', 'resume', '--last'],
        foreground: {
          pid: 810,
          name: 'codex',
          argv: ['codex', 'resume', '--last'],
          cwd: '/home/bob/repo',
        },
      },
      io: makeRemoteProcIo(`0100002\t/home/bob/${oldRel}\n`),
    })
    expect(argvResumed).toEqual({
      kind: 'file',
      engine: 'codex',
      sessionId: oldId,
      path: oldRel,
      source: 'pid',
    })

    // `resume` after `--` is prompt text, NOT resume intent -> still rejected.
    const promptResume = await resolveSessionBinding({
      terminal: {
        ...baseGuiCodex,
        argv: ['codex', '--no-daemon', '--', 'resume'],
        foreground: {
          pid: 810,
          name: 'codex',
          argv: ['codex', '--no-daemon', '--', 'resume'],
          cwd: '/home/bob/repo',
        },
      },
      io: makeRemoteProcIo(`0100002\t/home/bob/${oldRel}\n`),
    })
    expect(promptResume).toEqual({
      kind: 'pending',
      engine: 'codex',
      reason: 'awaiting_transcript',
    })

    // 5. Stale uncorroborated rollout on non-GUI launch (no vela.gui=1) -> accepted.
    const nonGuiAccepted = await resolveSessionBinding({
      terminal: {
        ...baseGuiCodex,
        labels: {},
      },
      io: makeRemoteProcIo(`0100002\t/home/bob/${oldRel}\n`),
    })
    expect(nonGuiAccepted).toEqual({
      kind: 'file',
      engine: 'codex',
      sessionId: oldId,
      path: oldRel,
      source: 'pid',
    })
  })

  test('returns pending binding for fresh pi --session-id / vela.session and live vela.gui=1 AI terminals', async () => {
    const home = makeTempHome()
    const io = makeIO(home)

    // pi with explicit vela.session before JSONL exists -> pending with sessionId.
    const piPendingLabel = await resolveSessionBinding({
      terminal: makeTerminal({
        state: 'live',
        labels: {
          'vela.session': `pi:id:${UUID_A}`,
          [HERDR_GUI_LAUNCH_LABEL]: '1',
        },
        argv: ['pi', '--session-id', UUID_A],
        foreground: {
          pid: 101,
          name: 'pi',
          argv: ['pi', '--session-id', UUID_A],
          cwd: '/workspace/app',
        },
      }),
      io,
    })
    expect(piPendingLabel).toEqual({
      kind: 'pending',
      engine: 'pi',
      sessionId: UUID_A,
      reason: 'awaiting_transcript',
    })

    // pi with --session-id argv hint (no label) before file exists -> pending.
    const piPendingArgv = await resolveSessionBinding({
      terminal: makeTerminal({
        state: 'live',
        argv: ['pi', '--session-id', UUID_B],
        foreground: {
          pid: 102,
          name: 'pi',
          argv: ['pi', '--session-id', UUID_B],
          cwd: '/workspace/app',
        },
      }),
      io,
    })
    expect(piPendingArgv).toEqual({
      kind: 'pending',
      engine: 'pi',
      sessionId: UUID_B,
      reason: 'awaiting_transcript',
    })

    // Once the pi JSONL materializes, --session-id resolves directly to file.
    const piDir = join(
      home,
      '.pi',
      'agent',
      'sessions',
      encodePiCwd('/workspace/app'),
    )
    mkdirSync(piDir, { recursive: true })
    const piFile = join(piDir, `2026-12-17T00-00-00_${UUID_B}.jsonl`)
    writeFileSync(piFile, '{}\n')
    const piBoundArgv = await resolveSessionBinding({
      terminal: makeTerminal({
        state: 'live',
        argv: ['pi', '--session-id', UUID_B],
        foreground: {
          pid: 102,
          name: 'pi',
          argv: ['pi', '--session-id', UUID_B],
          cwd: '/workspace/app',
        },
      }),
      io,
    })
    expect(piBoundArgv).toEqual({
      kind: 'file',
      engine: 'pi',
      sessionId: UUID_B,
      path: piFile,
      source: 'argv',
    })

    // vela.gui=1 live agy/codex returns pending until lock/FD appears.
    const agyPending = await resolveSessionBinding({
      terminal: makeTerminal({
        state: 'live',
        labels: { [HERDR_GUI_LAUNCH_LABEL]: '1' },
        argv: ['agy'],
        foreground: { pid: 999999, name: 'agy', argv: ['agy'], cwd: '/repo' },
      }),
      io,
    })
    expect(agyPending).toEqual({
      kind: 'pending',
      engine: 'agy',
      reason: 'awaiting_transcript',
    })

    // Finished vela.gui=1 terminal or shell foreground leaves pending cleanly.
    const finishedAgy = await resolveSessionBinding({
      terminal: makeTerminal({
        state: 'finished',
        labels: { [HERDR_GUI_LAUNCH_LABEL]: '1' },
        argv: ['agy'],
      }),
      io,
    })
    expect(finishedAgy).toEqual({
      kind: 'unbound',
      engine: 'agy',
      reason: 'no_session_proof',
    })
    const exitedToShell = await resolveSessionBinding({
      terminal: makeTerminal({
        state: 'live',
        labels: {
          'vela.session': `claude:id:${UUID_A}`,
          [HERDR_GUI_LAUNCH_LABEL]: '1',
        },
        argv: ['claude', '--session-id', UUID_A],
        foreground: { pid: 10, name: 'zsh', argv: ['-zsh'], cwd: '/repo' },
      }),
      io,
    })
    expect(exitedToShell).toEqual({
      kind: 'unbound',
      engine: 'shell',
      reason: 'shell_terminal',
    })

    // Flags occurring after `--` prompt separator are never parsed as argv session hints.
    const promptAfterDoubleDash = await resolveSessionBinding({
      terminal: makeTerminal({
        state: 'live',
        argv: ['claude', '--', '--resume', UUID_A],
        foreground: {
          pid: 999999,
          name: 'claude',
          argv: ['claude', '--', '--resume', UUID_A],
          cwd: '/workspace/app',
        },
      }),
      io,
    })
    expect(promptAfterDoubleDash).toEqual({
      kind: 'unbound',
      engine: 'claude',
      reason: 'no_session_proof',
    })
  })

  test('caches remote printenv HOME and uname -s per io/machine without caching failures', async () => {
    const remoteRel = `.codex/sessions/2026/12/18/rollout-2026-12-18-${UUID_A}.jsonl`
    let homeExecs = 0
    let failFirstHome = true
    const codexIo = makeIO('/Users/alice', {
      onExec(argv) {
        if (argv[0] === 'printenv' && argv[1] === 'HOME') {
          homeExecs += 1
          if (failFirstHome) {
            failFirstHome = false
            return { code: 1, stdout: '', stderr: 'transient' }
          }
          return { code: 0, stdout: '/home/bob\n', stderr: '' }
        }
        if (argv[0] === 'sh' && argv[1] === '-c') {
          return {
            code: 0,
            stdout: `0100002\t/home/bob/${remoteRel}\n`,
            stderr: '',
          }
        }
        return { code: 1, stdout: '', stderr: '' }
      },
    })
    // Transient failure is NOT cached; subsequent calls succeed and share cached HOME.
    expect(
      await findCodexOpenSession({ pid: 901, on: 'devbox', io: codexIo }),
    ).toBeNull()
    expect(
      await findCodexOpenSession({ pid: 901, on: 'devbox', io: codexIo }),
    ).toEqual({
      kind: 'rollout',
      path: remoteRel,
      sessionId: UUID_A,
      lockVerified: false,
    })
    expect(
      await findCodexOpenSession({ pid: 902, on: 'devbox', io: codexIo }),
    ).toEqual({
      kind: 'rollout',
      path: remoteRel,
      sessionId: UUID_A,
      lockVerified: false,
    })
    expect(homeExecs).toBe(2)

    let unameExecs = 0
    let failFirstUname = true
    const agyIo = makeIO('/Users/alice', {
      onExec(argv) {
        if (argv[0] === 'uname' && argv[1] === '-s') {
          unameExecs += 1
          if (failFirstUname) {
            failFirstUname = false
            return { code: 1, stdout: '', stderr: 'transient' }
          }
          return { code: 0, stdout: 'Linux\n', stderr: '' }
        }
        if (argv[0] === 'python3') {
          return {
            code: 0,
            stdout: `.gemini/antigravity-cli/presence/${UUID_A}.lock\n`,
            stderr: '',
          }
        }
        return { code: 1, stdout: '', stderr: '' }
      },
    })
    expect(
      await findAgyPresenceLock({ pid: 901, on: 'devbox', io: agyIo }),
    ).toBeNull()
    expect(
      await findAgyPresenceLock({ pid: 901, on: 'devbox', io: agyIo }),
    ).toMatchObject({ sessionId: UUID_A })
    expect(
      await findAgyPresenceLock({ pid: 902, on: 'devbox', io: agyIo }),
    ).toMatchObject({ sessionId: UUID_A })
    expect(unameExecs).toBe(2)
  })

  test('P3-S1: parses OSC 7577 terminal.keep resume commands in codex adapter BEFORE codex-fd.ts fallback', async () => {
    expect(parseCodexOsc7577ResumeCommand(`codex resume ${UUID_A}`)).toBe(
      UUID_A,
    )
    expect(
      parseCodexOsc7577ResumeCommand(
        `\x1b]7577;codex resume ${UUID_A}:pid=42:time=1000:mac=deadbeef\x07`,
      ),
    ).toBe(UUID_A)
    expect(
      parseCodexOsc7577ResumeCommand(
        `sh -lc "codex --no-daemon resume ${UUID_B}"`,
      ),
    ).toBe(UUID_B)
    expect(
      parseCodexOsc7577ResumeCommand(
        `\x1b]7577;codex resume ${UUID_A}\x07\x1b]7577;clear\x07`,
      ),
    ).toBeNull()
    expect(parseCodexOsc7577ResumeCommand('codex resume --last')).toBeNull()
    expect(
      parseCodexOsc7577ResumeCommand(`codex -- resume ${UUID_A}`),
    ).toBeNull()

    const home = makeTempHome()
    const codexDir = join(home, '.codex', 'sessions', '2026', '12', '21')
    mkdirSync(codexDir, { recursive: true })
    const rolloutPath = join(
      codexDir,
      `rollout-2026-12-21T10-00-00-${UUID_A}.jsonl`,
    )
    writeFileSync(rolloutPath, '{}\n')

    let fdProbeInvoked = false
    const remoteIo = makeIO(home, {
      remoteFiles: {
        [`.codex/sessions/2026/12/21/rollout-2026-12-21T10-00-00-${UUID_A}.jsonl`]:
          '{}\n',
      },
      onExec(argv) {
        if (argv[0] === 'find') {
          return {
            code: 0,
            stdout: `.codex/sessions/2026/12/21/rollout-2026-12-21T10-00-00-${UUID_A}.jsonl\n`,
            stderr: '',
          }
        }
        if (argv[0] === '/bin/sh') {
          return { code: 1, stdout: '', stderr: 'batch look unavailable' }
        }
        // Any printenv/lsof/proc FD probe would indicate codex-fd fallback ran!
        fdProbeInvoked = true
        return { code: 1, stdout: '', stderr: 'should not probe fd' }
      },
    })

    // 1. Remote keep-recovered terminal with OSC 7577 resume command label binds WITHOUT invoking codex-fd.ts.
    const boundFromKeepLabel = await resolveSessionBinding({
      terminal: makeTerminal({
        machine: 'devbox',
        argv: ['codex'],
        labels: {
          'herdr.resume': `\x1b]7577;codex resume ${UUID_A}:mac=abc\x07`,
        },
        foreground: {
          pid: 555,
          name: 'codex',
          argv: ['codex'],
          cwd: '/home/dev/repo',
        },
      }),
      io: remoteIo,
    })
    expect(fdProbeInvoked).toBe(false)
    expect(boundFromKeepLabel).toEqual({
      kind: 'file',
      engine: 'codex',
      sessionId: UUID_A,
      path: `.codex/sessions/2026/12/21/rollout-2026-12-21T10-00-00-${UUID_A}.jsonl`,
      source: 'argv',
    })

    // 2. Shell-wrapped terminal.argv resume command (P4) resolves cleanly without probing FD on finished terminals,
    // and falls back cleanly after P2 live FD miss on live terminals so in-TUI `/resume` is never masked by launch argv.
    const boundFinishedFromArgv = await resolveSessionBinding({
      terminal: makeTerminal({
        machine: 'devbox',
        state: 'finished',
        argv: ['sh', '-lc', `codex resume ${UUID_A}`],
        foreground: null,
      }),
      io: remoteIo,
    })
    expect(fdProbeInvoked).toBe(false)
    expect(boundFinishedFromArgv).toEqual({
      kind: 'file',
      engine: 'codex',
      sessionId: UUID_A,
      path: `.codex/sessions/2026/12/21/rollout-2026-12-21T10-00-00-${UUID_A}.jsonl`,
      source: 'argv',
    })

    const boundFromTerminalArgv = await resolveSessionBinding({
      terminal: makeTerminal({
        machine: 'devbox',
        argv: ['sh', '-lc', `codex resume ${UUID_A}`],
        foreground: {
          pid: 556,
          name: 'codex',
          argv: ['codex'],
          cwd: '/home/dev/repo',
        },
      }),
      io: remoteIo,
    })
    expect(fdProbeInvoked).toBe(true)
    expect(boundFromTerminalArgv).toEqual({
      kind: 'file',
      engine: 'codex',
      sessionId: UUID_A,
      path: `.codex/sessions/2026/12/21/rollout-2026-12-21T10-00-00-${UUID_A}.jsonl`,
      source: 'argv',
    })
  })

  test('Issue #1174: live codex/agy runtime proof beats stale persisted vela.session, syncs label on /resume, and allows title-corroborated Codex resume + Claude cross-cwd/PID fallback', async () => {
    const launchMs = Date.UTC(2026, 11, 23, 10, 6, 44)
    const oldMs = launchMs - 8 * 60 * 60_000
    const staleEmptyId = makeUuidV7(launchMs - 60_000, '000000001174')
    const resumedId = makeUuidV7(oldMs, '000000001175')
    const resumedRel = `.codex/sessions/2026/12/23/rollout-2026-12-23T10-02-01-${resumedId}.jsonl`
    const resumedLock = `/home/bob/.codex/thread-writer-locks/${resumedId}.lock`

    // 1. Live Codex terminal with stale persisted vela.session (repro of t1g5):
    // live FD+lock for resumedId overrides stale vela.session, while finished terminal falls back to vela.session.
    const codexRemoteIo: TranscriptIO = {
      homeDir: '/Users/local',
      isLocal: () => false,
      async readLines() {
        throw new Error('unused')
      },
      async readLocalFile() {
        return null
      },
      async exec({ argv }) {
        if (argv[0] === 'printenv' && argv[1] === 'HOME') {
          return {
            code: 0,
            stdout: '/home/bob\n',
            stderr: '',
            timedOut: false,
            truncated: false,
          }
        }
        if (argv[0] === 'sh' && argv[1] === '-c') {
          return {
            code: 0,
            stdout: `0100002\t${resumedLock}\n0100002\t/home/bob/${resumedRel}\n`,
            stderr: '',
            timedOut: false,
            truncated: false,
          }
        }
        if (argv[0] === 'find') {
          return {
            code: 0,
            stdout: argv.some((a) => a.includes(resumedId))
              ? `${resumedRel}\n`
              : '',
            stderr: '',
            timedOut: false,
            truncated: false,
          }
        }
        return {
          code: 1,
          stdout: '',
          stderr: '',
          timedOut: false,
          truncated: false,
        }
      },
    }

    const codexTerminal = makeTerminal({
      machine: 'devbox',
      cwd: '/home/bob',
      created_ms: launchMs,
      title: 'Year-end letter | bob',
      argv: ['codex', '--no-daemon'],
      foreground: {
        pid: 1983,
        name: 'codex',
        argv: ['codex', '--no-daemon'],
        cwd: '/home/bob',
      },
      labels: {
        [HERDR_GUI_LAUNCH_LABEL]: '1',
        'vela.session': `codex:id:${staleEmptyId}`,
      },
    })
    const liveCodex = await resolveSessionBinding({
      terminal: codexTerminal,
      io: codexRemoteIo,
    })
    expect(liveCodex).toEqual({
      kind: 'file',
      engine: 'codex',
      sessionId: resumedId,
      path: resumedRel,
      source: 'pid',
    })

    // persistAutoSessionLabel overwrites stale vela.session and supports A -> B -> A round-trip.
    const persisted = new Set<string>()
    const labelCalls: Array<[string, Record<string, string>]> = []
    const fullTerm = {
      ...codexTerminal,
      engine: 'codex',
      name: null,
      title: 'Year-end letter | bob',
      created_ms: launchMs,
      finished_ms: null,
      pid: 1983,
      parent: null,
      cols: 80,
      rows: 24,
      keep: false,
      reason: null,
      exit_code: null,
      signal: null,
      reported: false,
      status_ms: null,
      records: {},
      first_message: null,
      template: null,
      identity: 'id-codex-1174',
    }
    persistAutoSessionLabel({
      terminal: fullTerm,
      binding: liveCodex,
      labelFn: async (addr, labels) => {
        labelCalls.push([addr, labels])
      },
      persisted,
    })
    expect(labelCalls).toEqual([
      [codexTerminal.address, { 'vela.session': `codex:id:${resumedId}` }],
    ])
    // Switching back to staleEmptyId later is allowed (not blocked by earlier set entry).
    persistAutoSessionLabel({
      terminal: {
        ...fullTerm,
        labels: {
          ...fullTerm.labels,
          'vela.session': `codex:id:${resumedId}`,
        },
      },
      binding: {
        kind: 'file',
        engine: 'codex',
        sessionId: staleEmptyId,
        path: resumedRel,
        source: 'pid',
      },
      labelFn: async (addr, labels) => {
        labelCalls.push([addr, labels])
      },
      persisted,
    })
    expect(labelCalls).toHaveLength(2)
    expect(labelCalls[1]?.[1]).toEqual({
      'vela.session': `codex:id:${staleEmptyId}`,
    })

    // Finished Codex terminal (no live PID) still falls back to vela.session.
    const finishedCodex = await resolveSessionBinding({
      terminal: {
        ...codexTerminal,
        state: 'finished',
        foreground: null,
        labels: { 'vela.session': `codex:id:${resumedId}` },
      },
      io: codexRemoteIo,
    })
    expect(finishedCodex).toEqual({
      kind: 'file',
      engine: 'codex',
      sessionId: resumedId,
      path: resumedRel,
      source: 'label',
    })

    // 2. Codex freshness guard (repro of t1g4): rejects generic idle titles ('', 'codex', bare cwd basename),
    // but accepts uncorroborated historical rollout once Codex sets a thread-specific terminal title.
    expect(hasCodexSessionTitle('', '/Users/glows777')).toBe(false)
    expect(hasCodexSessionTitle('codex', '/Users/glows777')).toBe(false)
    expect(hasCodexSessionTitle('glows777', '/Users/glows777')).toBe(false)
    expect(hasCodexSessionTitle('⠋ codex', '/Users/glows777')).toBe(false)
    expect(hasCodexSessionTitle('zsh', '/Users/glows777')).toBe(false)
    expect(hasCodexSessionTitle('/Users/glows777', '/Users/glows777')).toBe(
      false,
    )
    expect(hasCodexSessionTitle('~/repo', '/Users/glows777/repo')).toBe(false)
    expect(
      hasCodexSessionTitle(
        '写一封年末给我的信（第一版 · 10:12） | glows777',
        '/Users/glows777',
      ),
    ).toBe(true)
    const uncorroboratedOld = {
      kind: 'rollout' as const,
      path: `/Users/glows777/${resumedRel}`,
      sessionId: resumedId,
      lockVerified: false,
    }
    expect(
      isStaleUncorroboratedCodexLaunch({
        open: uncorroboratedOld,
        isGuiLaunch: true,
        createdMs: launchMs,
        argv: ['codex', '--no-daemon'],
        local: true,
        title: 'glows777',
        cwd: '/Users/glows777',
      }),
    ).toBe(true)
    expect(
      isStaleUncorroboratedCodexLaunch({
        open: uncorroboratedOld,
        isGuiLaunch: true,
        createdMs: launchMs,
        argv: ['codex', '--no-daemon'],
        local: true,
        title: '写一封年末给我的信（第一版 · 10:12） | glows777',
        cwd: '/Users/glows777',
      }),
    ).toBe(false)

    // 3. Live Agy presence lock overrides stale persisted vela.session.
    const agyRemoteIo: TranscriptIO = {
      homeDir: '/Users/local',
      isLocal: () => false,
      async readLines() {
        throw new Error('unused')
      },
      async readLocalFile() {
        return null
      },
      async exec({ argv }) {
        if (argv[0] === 'uname' && argv[1] === '-s') {
          return {
            code: 0,
            stdout: 'Linux\n',
            stderr: '',
            timedOut: false,
            truncated: false,
          }
        }
        if (argv[0] === 'python3') {
          return {
            code: 0,
            stdout: `.gemini/antigravity-cli/presence/${UUID_B}.lock\n`,
            stderr: '',
            timedOut: false,
            truncated: false,
          }
        }
        return {
          code: 1,
          stdout: '',
          stderr: '',
          timedOut: false,
          truncated: false,
        }
      },
    }
    const liveAgy = await resolveSessionBinding({
      terminal: makeTerminal({
        machine: 'devbox',
        cwd: '/home/bob/repo',
        argv: ['agy'],
        foreground: {
          pid: 2222,
          name: 'agy',
          argv: ['agy'],
          cwd: '/home/bob/repo',
        },
        labels: {
          [HERDR_GUI_LAUNCH_LABEL]: '1',
          'vela.session': `agy:id:${UUID_A}`,
        },
      }),
      io: agyRemoteIo,
    })
    expect(liveAgy).toMatchObject({
      kind: 'file',
      engine: 'agy',
      sessionId: UUID_B,
      source: 'lock',
    })

    // 3b. Transient lock/FD probe miss must NEVER let launch argv override persisted vela.session (Codex P2).
    const agyMissIo: TranscriptIO = {
      ...agyRemoteIo,
      async exec({ argv }) {
        if (argv[0] === 'uname' && argv[1] === '-s') {
          return {
            code: 0,
            stdout: 'Linux\n',
            stderr: '',
            timedOut: false,
            truncated: false,
          }
        }
        return {
          code: 0,
          stdout: '',
          stderr: '',
          timedOut: false,
          truncated: false,
        }
      },
    }
    const agyTransientMiss = await resolveSessionBinding({
      terminal: makeTerminal({
        machine: 'devbox',
        cwd: '/home/bob/repo',
        argv: ['agy', '--resume', UUID_A],
        foreground: {
          pid: 2222,
          name: 'agy',
          argv: ['agy', '--resume', UUID_A],
          cwd: '/home/bob/repo',
        },
        labels: {
          [HERDR_GUI_LAUNCH_LABEL]: '1',
          'vela.session': `agy:id:${UUID_B}`,
        },
      }),
      io: agyMissIo,
    })
    expect(agyTransientMiss).toMatchObject({
      kind: 'file',
      engine: 'agy',
      sessionId: UUID_B,
      source: 'label',
    })

    // Codex launched with `codex resume <old>` whose vela.session synced to `resumedId` must keep `resumedId` on FD miss.
    const codexMissIo = makeIO(makeTempHome(), {
      onExec(argv) {
        if (argv[0] === 'find') {
          const pattern = argv[argv.indexOf('-name') + 1] ?? ''
          if (pattern.includes(resumedId)) {
            return { code: 0, stdout: `${resumedRel}\n`, stderr: '' }
          }
          if (pattern.includes(staleEmptyId)) {
            return {
              code: 0,
              stdout: `.codex/sessions/2026/12/23/rollout-2026-12-23T17-00-00-${staleEmptyId}.jsonl\n`,
              stderr: '',
            }
          }
        }
        return { code: 1, stdout: '', stderr: '' }
      },
    })
    const codexTransientMiss = await resolveSessionBinding({
      terminal: makeTerminal({
        machine: 'devbox',
        cwd: '/home/bob/repo',
        argv: ['codex', 'resume', staleEmptyId],
        foreground: {
          pid: 2223,
          name: 'codex',
          argv: ['codex', 'resume', staleEmptyId],
          cwd: '/home/bob/repo',
        },
        labels: {
          [HERDR_GUI_LAUNCH_LABEL]: '1',
          'vela.session': `codex:id:${resumedId}`,
        },
      }),
      io: codexMissIo,
    })
    expect(codexTransientMiss).toMatchObject({
      kind: 'file',
      engine: 'codex',
      sessionId: resumedId,
      source: 'label',
    })

    // Static argv binding must NOT overwrite vela.session, and A -> B -> A -> B with stale snapshot re-syncs B.
    const syncWrites: Array<Record<string, string>> = []
    const syncPersisted = new Set<string>()
    const stubTerm = {
      address: 't-sync',
      machine: null,
      engine: 'codex' as const,
      name: null,
      title: '',
      labels: {
        [HERDR_GUI_LAUNCH_LABEL]: '1',
        'vela.session': `codex:id:${staleEmptyId}`,
      },
      argv: ['codex'],
      cwd: '/workspace/app',
      state: 'live' as const,
      created_ms: launchMs,
      finished_ms: null,
      pid: 1,
      parent: null,
      cols: 80,
      rows: 24,
      keep: false,
      reason: null,
      exit_code: null,
      signal: null,
      turn: 1,
      reported: true,
      status: null,
      status_ms: null,
      records: {},
      foreground: null,
      first_message: null,
      template: null,
      identity: '',
    }
    const stubLabelFn = async (
      _addr: string,
      labels: Record<string, string>,
    ) => {
      syncWrites.push(labels)
    }
    persistAutoSessionLabel({
      terminal: stubTerm,
      binding: {
        kind: 'file',
        engine: 'codex',
        sessionId: resumedId,
        path: resumedRel,
        source: 'argv',
      },
      labelFn: stubLabelFn,
      persisted: syncPersisted,
    })
    expect(syncWrites).toEqual([])
    persistAutoSessionLabel({
      terminal: stubTerm,
      binding: {
        kind: 'file',
        engine: 'codex',
        sessionId: resumedId,
        path: resumedRel,
        source: 'pid',
      },
      labelFn: stubLabelFn,
      persisted: syncPersisted,
    })
    // Returning to A while terminal.labels still shows A clears B's dedupe key so A -> B writes B again.
    persistAutoSessionLabel({
      terminal: stubTerm,
      binding: {
        kind: 'file',
        engine: 'codex',
        sessionId: staleEmptyId,
        path: resumedRel,
        source: 'pid',
      },
      labelFn: stubLabelFn,
      persisted: syncPersisted,
    })
    persistAutoSessionLabel({
      terminal: stubTerm,
      binding: {
        kind: 'file',
        engine: 'codex',
        sessionId: resumedId,
        path: resumedRel,
        source: 'pid',
      },
      labelFn: stubLabelFn,
      persisted: syncPersisted,
    })
    expect(syncWrites).toEqual([
      { 'vela.session': `codex:id:${resumedId}` },
      { 'vela.session': `codex:id:${resumedId}` },
    ])

    // 4. Claude cross-cwd resolveById & live PID fallback when stale vela.session file does not exist.
    const claudeHome = makeTempHome()
    mkdirSync(join(claudeHome, '.claude', 'sessions'), { recursive: true })
    const otherProjDir = join(
      claudeHome,
      '.claude',
      'projects',
      encodeClaudeCwd('/workspace/other-worktree'),
    )
    mkdirSync(otherProjDir, { recursive: true })
    const resumedClaudePath = join(otherProjDir, `${UUID_B}.jsonl`)
    writeFileSync(
      resumedClaudePath,
      `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'old worktree msg' } })}\n`,
    )
    writeFileSync(
      join(claudeHome, '.claude', 'sessions', '4321.json'),
      JSON.stringify({
        pid: 4321,
        sessionId: UUID_B,
        cwd: '/workspace/other-worktree',
      }),
    )
    const claudeIo = makeIO(claudeHome)
    // Cross-cwd label lookup finds UUID_B in /workspace/other-worktree even when terminal cwd is /workspace/app.
    const crossDirBound = await resolveSessionBinding({
      terminal: makeTerminal({
        cwd: '/workspace/app',
        foreground: {
          pid: 9999,
          name: 'claude',
          argv: ['claude'],
          cwd: '/workspace/app',
        },
        labels: { 'vela.session': `claude:id:${UUID_B}` },
      }),
      io: claudeIo,
    })
    expect(crossDirBound).toEqual({
      kind: 'file',
      engine: 'claude',
      sessionId: UUID_B,
      path: resumedClaudePath,
      source: 'label',
    })
    // Stale non-existent vela.session (UUID_A) falls back to live existing PID file (UUID_B).
    const claudeLiveFallback = await resolveSessionBinding({
      terminal: makeTerminal({
        cwd: '/workspace/app',
        foreground: {
          pid: 4321,
          name: 'claude',
          argv: ['claude', '--session-id', UUID_A],
          cwd: '/workspace/app',
        },
        labels: {
          [HERDR_GUI_LAUNCH_LABEL]: '1',
          'vela.session': `claude:id:${UUID_A}`,
        },
      }),
      io: claudeIo,
    })
    expect(claudeLiveFallback).toEqual({
      kind: 'file',
      engine: 'claude',
      sessionId: UUID_B,
      path: resumedClaudePath,
      source: 'pid',
    })
  })

  test('Issue #1176: Codex multi-lock /resume (B->C->B), forked rollouts, remote mtime enrichment, and Agy conversations/*.db fallback', async () => {
    const home = makeTempHome()
    const lockDir = join(home, '.codex', 'thread-writer-locks')
    const sessionsDir = join(home, '.codex', 'sessions', '2026', '12', '23')
    mkdirSync(lockDir, { recursive: true })
    mkdirSync(sessionsDir, { recursive: true })

    const launchId = '11111111-1111-7111-8111-111111111111'
    const idB = '22222222-2222-7222-8222-222222222222'
    const idC = '33333333-3333-7333-8333-333333333333'
    const forkId = '44444444-4444-7444-8444-444444444444'
    const lockLaunch = join(lockDir, `${launchId}.lock`)
    const lockB = join(lockDir, `${idB}.lock`)
    const lockC = join(lockDir, `${idC}.lock`)
    const rolloutB = join(
      sessionsDir,
      `rollout-2026-12-23T10-00-00-${idB}.jsonl`,
    )
    const rolloutCFork = join(
      sessionsDir,
      `rollout-2026-12-23T10-05-00-${idC}_${forkId}.jsonl`,
    )
    for (const file of [lockLaunch, lockB, lockC]) writeFileSync(file, '')
    writeFileSync(rolloutB, '{}\n')
    writeFileSync(rolloutCFork, '{}\n')

    const fd = (path: string, mtimeMs?: number) => ({
      path,
      writable: true,
      ...(mtimeMs !== undefined ? { mtimeMs } : {}),
    })

    // 1. Codex COLD -> B: keeps empty launch lock + opens newer B lock & B rollout.
    expect(
      selectUniqueCodexSession(
        [fd(lockLaunch, 1000), fd(lockB, 2000), fd(rolloutB)],
        { local: true, homeDir: home },
      ),
    ).toEqual({
      kind: 'rollout',
      path: rolloutB,
      sessionId: idB,
      lockVerified: true,
    })

    // 2. Codex B -> C (forked rollout `<idC>_<forkId>.jsonl`): C lock is newest, matches forked rollout.
    expect(
      selectUniqueCodexSession(
        [
          fd(lockLaunch, 1000),
          fd(lockB, 2000),
          fd(rolloutB),
          fd(lockC, 3000),
          fd(rolloutCFork),
        ],
        { local: true, homeDir: home },
      ),
    ).toEqual({
      kind: 'rollout',
      path: rolloutCFork,
      sessionId: idC,
      lockVerified: true,
    })

    // 3. Codex C -> back to B: re-touched B lock beats C lock even with both rollouts open.
    expect(
      selectUniqueCodexSession(
        [
          fd(lockLaunch, 1000),
          fd(lockB, 4000),
          fd(rolloutB),
          fd(lockC, 3000),
          fd(rolloutCFork),
        ],
        { local: true, homeDir: home },
      ),
    ).toEqual({
      kind: 'rollout',
      path: rolloutB,
      sessionId: idB,
      lockVerified: true,
    })

    // 4. Tied / missing mtimeMs falls back ONLY to the unique rollout-backed lock;
    // partial mtime data (e.g. one lock unstat'd while another has a higher mtime) MUST fail closed.
    expect(
      selectUniqueCodexSession(
        [fd(lockLaunch, 1000), fd(lockB, 1000), fd(rolloutB)],
        { local: true, homeDir: home },
      ),
    ).toEqual({
      kind: 'rollout',
      path: rolloutB,
      sessionId: idB,
      lockVerified: true,
    })
    expect(
      selectUniqueCodexSession(
        [
          fd(lockLaunch, 1000),
          fd(lockB, 1000),
          fd(lockC, 1000),
          fd(rolloutB),
          fd(rolloutCFork),
        ],
        { local: true, homeDir: home },
      ),
    ).toBeNull()
    expect(
      selectUniqueCodexSession(
        [
          fd(`/home/bob/.codex/thread-writer-locks/${launchId}.lock`),
          fd(`/home/bob/.codex/thread-writer-locks/${idB}.lock`, 2000),
          fd(`/home/bob/.codex/thread-writer-locks/${idC}.lock`, 3000),
          fd(
            `/home/bob/.codex/sessions/2026/12/23/rollout-2026-12-23T10-00-00-${idB}.jsonl`,
          ),
        ],
        { local: false, homeDir: home, remoteHome: '/home/bob' },
      ),
    ).toBeNull()

    // Local hardlink (nlink > 1) and symlink locks are strictly rejected.
    const hardlinkId = '55555555-5555-7555-8555-555555555555'
    const hardlinkLock = join(lockDir, `${hardlinkId}.lock`)
    const outsideTarget = join(home, 'outside-lock-target')
    writeFileSync(outsideTarget, '')
    linkSync(outsideTarget, hardlinkLock)
    expect(
      selectUniqueCodexSession([fd(hardlinkLock, 9999)], {
        local: true,
        homeDir: home,
      }),
    ).toBeNull()
    const symlinkId = '66666666-6666-7666-8666-666666666666'
    const symlinkLock = join(lockDir, `${symlinkId}.lock`)
    symlinkSync(outsideTarget, symlinkLock)
    expect(
      selectUniqueCodexSession([fd(symlinkLock, 9999)], {
        local: true,
        homeDir: home,
      }),
    ).toBeNull()

    // 5. Codex label resolution (`resolveById`) finds local & remote forked `<threadId>_<forkId>.jsonl`
    // and ignores non-UUID `<threadId>_backup.jsonl` decoys.
    const decoyBackup = join(
      sessionsDir,
      `rollout-2026-12-23T10-06-00-${idC}_backup.jsonl`,
    )
    writeFileSync(decoyBackup, '{}\n')
    const localForkBound = await resolveSessionBinding({
      terminal: makeTerminal({
        state: 'finished',
        argv: ['codex'],
        labels: { 'vela.session': `codex:id:${idC}` },
      }),
      io: makeIO(home),
    })
    expect(localForkBound).toEqual({
      kind: 'file',
      engine: 'codex',
      sessionId: idC,
      path: rolloutCFork,
      source: 'label',
    })

    const remoteForkRel = `.codex/sessions/2026/12/23/rollout-2026-12-23T10-05-00-${idC}_${forkId}.jsonl`
    const remoteBackupRel = `.codex/sessions/2026/12/23/rollout-2026-12-23T10-06-00-${idC}_backup.jsonl`
    const remoteForkIo = makeIO(home, {
      onExec(argv) {
        if (argv[0] === 'find' && argv.includes(`rollout-*-${idC}.jsonl`)) {
          return { code: 0, stdout: '', stderr: '' }
        }
        if (argv[0] === 'find' && argv.includes(`rollout-*-${idC}_*.jsonl`)) {
          return {
            code: 0,
            stdout: `${remoteForkRel}\n${remoteBackupRel}\n`,
            stderr: '',
          }
        }
        return { code: 1, stdout: '', stderr: '' }
      },
    })
    const remoteForkBound = await resolveSessionBinding({
      terminal: makeTerminal({
        machine: 'box-fork',
        state: 'finished',
        argv: ['codex'],
        labels: { 'vela.session': `codex:id:${idC}` },
      }),
      io: remoteForkIo,
    })
    expect(remoteForkBound).toEqual({
      kind: 'file',
      engine: 'codex',
      sessionId: idC,
      path: remoteForkRel,
      source: 'label',
    })

    // 6. Remote Codex enriches multi-lock mtimes via python3 and picks the newest resumed thread.
    const remoteMtimeCalls: string[][] = []
    const remoteMultiLockIo = makeIO(home, {
      onExec(argv) {
        if (argv[0] === 'printenv' && argv[1] === 'HOME') {
          return { code: 0, stdout: '/home/bob\n', stderr: '' }
        }
        if (argv[0] === 'sh' && argv[1] === '-c') {
          return {
            code: 0,
            stdout: `${[
              `0100002\t/home/bob/.codex/thread-writer-locks/${launchId}.lock`,
              `0100002\t/home/bob/.codex/thread-writer-locks/${idB}.lock`,
              `0100002\t/home/bob/.codex/thread-writer-locks/${idC}.lock`,
              `0100002\t/home/bob/.codex/sessions/2026/12/23/rollout-2026-12-23T10-00-00-${idB}.jsonl`,
              `0100002\t/home/bob/${remoteForkRel}`,
            ].join('\n')}\n`,
            stderr: '',
          }
        }
        if (argv[0] === 'python3' && argv[1] === '-c') {
          remoteMtimeCalls.push(argv)
          return {
            code: 0,
            stdout: [
              `1000.000\t/home/bob/.codex/thread-writer-locks/${launchId}.lock`,
              `2000.000\t/home/bob/.codex/thread-writer-locks/${idB}.lock`,
              `3500.000\t/home/bob/.codex/thread-writer-locks/${idC}.lock`,
            ].join('\n'),
            stderr: '',
          }
        }
        return { code: 1, stdout: '', stderr: '' }
      },
    })
    const remoteResumed = await findCodexOpenSession({
      pid: 777,
      on: 'box-remote-codex',
      io: remoteMultiLockIo,
    })
    expect(remoteMtimeCalls.length).toBe(1)
    expect(remoteResumed).toEqual({
      kind: 'rollout',
      path: remoteForkRel,
      sessionId: idC,
      lockVerified: true,
    })

    // Remote Codex fails closed when python3 lock-integrity script rejects (exit 43),
    // while still allowing unique rollout-backed lock fallback if python3 is unavailable (exit 127).
    const makeRemoteMultiLockIo = (pyCode: number) =>
      makeIO(home, {
        onExec(argv) {
          if (argv[0] === 'printenv' && argv[1] === 'HOME') {
            return { code: 0, stdout: '/home/bob\n', stderr: '' }
          }
          if (argv[0] === 'sh' && argv[1] === '-c') {
            return {
              code: 0,
              stdout: `${[
                `0100002\t/home/bob/.codex/thread-writer-locks/${launchId}.lock`,
                `0100002\t/home/bob/.codex/thread-writer-locks/${idB}.lock`,
                `0100002\t/home/bob/.codex/sessions/2026/12/23/rollout-2026-12-23T10-00-00-${idB}.jsonl`,
              ].join('\n')}\n`,
              stderr: '',
            }
          }
          if (argv[0] === 'python3' && argv[1] === '-c') {
            return { code: pyCode, stdout: '', stderr: '' }
          }
          return { code: 1, stdout: '', stderr: '' }
        },
      })
    expect(
      await findCodexOpenSession({
        pid: 778,
        on: 'box-remote-codex-bad',
        io: makeRemoteMultiLockIo(43),
      }),
    ).toBeNull()
    expect(
      await findCodexOpenSession({
        pid: 779,
        on: 'box-remote-codex-nopy',
        io: makeRemoteMultiLockIo(127),
      }),
    ).toEqual({
      kind: 'rollout',
      path: `.codex/sessions/2026/12/23/rollout-2026-12-23T10-00-00-${idB}.jsonl`,
      sessionId: idB,
      lockVerified: true,
    })

    // 7. Agy conversations/<uuid>.db fallback pure helpers (strictly single-DB only; fails closed on multi-DB).
    const dbA = `/Users/alice/.gemini/antigravity-cli/conversations/${UUID_A}.db`
    const dbAWal = `${dbA}-wal`
    const dbAShm = `${dbA}-shm`
    const dbB = `/Users/alice/.gemini/antigravity-cli/conversations/${UUID_B}.db`
    expect(isConversationDbPath(dbA)).toBe(true)
    expect(isConversationDbPath(dbAWal)).toBe(true)
    expect(isConversationDbPath(dbAShm)).toBe(true)
    expect(
      isConversationDbPath(
        `/Users/alice/.gemini/antigravity-cli/presence/${UUID_A}.db`,
      ),
    ).toBe(false)
    expect(
      isConversationDbPath(
        '/Users/alice/.gemini/antigravity-cli/conversations/not-a-uuid.db',
      ),
    ).toBe(false)

    // Single conversation DB (even with -wal/-shm sidecars) binds cleanly.
    expect(selectFallbackAgyConversationDb([dbA, dbAWal, dbAShm])).toEqual({
      sessionId: UUID_A,
      lockPath: dbA,
      dataDir: '/Users/alice/.gemini/antigravity-cli',
    })

    // Multiple open DBs ALWAYS fail closed (`null`) so cross-process writes cannot hijack bindings.
    expect(selectFallbackAgyConversationDb([dbA, dbB, dbAWal])).toBeNull()

    // 8. Local Agy DB fallback enforces agyDataDir containment (unrelated `/tmp/.../conversations/<uuid>.db` cannot shadow).
    if (process.platform === 'darwin' || process.platform === 'linux') {
      const agyDataRoot = join(home, '.gemini', 'antigravity-cli')
      const agyConvDir = join(agyDataRoot, 'conversations')
      const decoyConvDir = join(home, 'other-app', 'conversations')
      mkdirSync(agyConvDir, { recursive: true })
      mkdirSync(decoyConvDir, { recursive: true })
      const realDb = join(agyConvDir, `${UUID_A}.db`)
      const decoyDb = join(decoyConvDir, `${UUID_B}.db`)
      writeFileSync(realDb, '')
      writeFileSync(decoyDb, '')
      const fdReal = openSync(realDb, 'r')
      const fdDecoy = openSync(decoyDb, 'r')
      try {
        const localFound = await findAgyPresenceLock({
          pid: process.pid,
          on: null,
          io: makeIO(home),
        })
        expect(localFound).toEqual({
          sessionId: UUID_A,
          lockPath: realpathSync(realDb),
          dataDir: realpathSync(agyDataRoot),
        })
      } finally {
        closeSync(fdReal)
        closeSync(fdDecoy)
      }
    }

    // 9. Remote Linux & Darwin Agy fallback when 0 presence locks held; single DB binds, multi-DB & unanchored fail closed.
    const remoteLinuxDbIo = makeIO(home, {
      onExec(argv) {
        if (argv[0] === 'uname')
          return { code: 0, stdout: 'Linux\n', stderr: '' }
        if (argv[0] === 'python3' && argv[1] === '-c') {
          return {
            code: 0,
            stdout: [
              `.gemini/antigravity-cli/conversations/${UUID_B}.db`,
              `.gemini/antigravity-cli/conversations/${UUID_B}.db-wal`,
            ].join('\n'),
            stderr: '',
          }
        }
        return { code: 1, stdout: '', stderr: '' }
      },
    })
    expect(
      await findAgyPresenceLock({
        pid: 888,
        on: 'linux-agy',
        io: remoteLinuxDbIo,
      }),
    ).toEqual({
      sessionId: UUID_B,
      lockPath: `.gemini/antigravity-cli/conversations/${UUID_B}.db`,
      dataDir: '.gemini/antigravity-cli',
    })

    // Multiple remote open DBs fail closed (`null`).
    const remoteLinuxMultiDbIo = makeIO(home, {
      onExec(argv) {
        if (argv[0] === 'uname')
          return { code: 0, stdout: 'Linux\n', stderr: '' }
        if (argv[0] === 'python3' && argv[1] === '-c') {
          return {
            code: 0,
            stdout: [
              `.gemini/antigravity-cli/conversations/${UUID_A}.db`,
              `.gemini/antigravity-cli/conversations/${UUID_B}.db-wal`,
            ].join('\n'),
            stderr: '',
          }
        }
        return { code: 1, stdout: '', stderr: '' }
      },
    })
    expect(
      await findAgyPresenceLock({
        pid: 888,
        on: 'linux-agy-multi',
        io: remoteLinuxMultiDbIo,
      }),
    ).toBeNull()

    // Unanchored remote DB path outside `.gemini/antigravity-cli` is strictly rejected.
    const remoteUnanchoredDbIo = makeIO(home, {
      onExec(argv) {
        if (argv[0] === 'uname')
          return { code: 0, stdout: 'Linux\n', stderr: '' }
        if (argv[0] === 'python3' && argv[1] === '-c') {
          return {
            code: 0,
            stdout: `/tmp/evil/conversations/${UUID_B}.db\n`,
            stderr: '',
          }
        }
        return { code: 1, stdout: '', stderr: '' }
      },
    })
    expect(
      await findAgyPresenceLock({
        pid: 889,
        on: 'linux-agy-evil',
        io: remoteUnanchoredDbIo,
      }),
    ).toBeNull()

    // Remote Darwin fallback probes open conversations/*.db via python3 when 0 presence locks exist.
    const remoteDarwinDbIo = makeIO(home, {
      onExec(argv) {
        if (argv[0] === 'uname')
          return { code: 0, stdout: 'Darwin\n', stderr: '' }
        if (argv[0] === '/usr/sbin/lsof') {
          return {
            code: 0,
            stdout: [
              'p912',
              'f20',
              'D0x100',
              'i101',
              `n/Users/bob/.gemini/antigravity-cli/conversations/${UUID_B}.db`,
              'f21',
              'D0x100',
              'i102',
              `n/Users/bob/.gemini/antigravity-cli/conversations/${UUID_B}.db-wal`,
              '',
            ].join('\n'),
            stderr: '',
          }
        }
        if (argv[0] === 'python3' && argv[1] === '-c') {
          return {
            code: 0,
            stdout: [
              `.gemini/antigravity-cli/conversations/${UUID_B}.db`,
              `.gemini/antigravity-cli/conversations/${UUID_B}.db-wal`,
            ].join('\n'),
            stderr: '',
          }
        }
        return { code: 1, stdout: '', stderr: '' }
      },
    })
    expect(
      await findAgyPresenceLock({
        pid: 912,
        on: 'darwin-agy-db',
        io: remoteDarwinDbIo,
      }),
    ).toEqual({
      sessionId: UUID_B,
      lockPath: `.gemini/antigravity-cli/conversations/${UUID_B}.db`,
      dataDir: '.gemini/antigravity-cli',
    })
  })
})
