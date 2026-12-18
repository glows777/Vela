import { afterAll, describe, expect, test } from 'bun:test'
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  findAgyPresenceLock,
  isPresenceLockPath,
  parseDarwinLsofLocks,
  parseLinuxFdInfoLock,
  selectSinglePresenceLock,
} from '../src/main/herdr/agy-lock.ts'
import {
  listCandidates,
  resolveSessionBinding,
} from '../src/main/herdr/binding.ts'
import {
  findCodexOpenSession,
  parseCodexLsofPaths,
  selectUniqueCodexSession,
} from '../src/main/herdr/codex-fd.ts'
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
import { HERDR_GUI_LAUNCH_LABEL } from '../src/shared/herdr.ts'

const UUID_A = '11111111-2222-3333-4444-555555555555'
const UUID_B = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'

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

  test('enforces priority: manual > label > pid/lock > argv', async () => {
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

    // PID beats argv.
    const byPid = await resolveSessionBinding({ terminal: baseTerminal, io })
    expect(byPid).toMatchObject({
      kind: 'file',
      sessionId: UUID_A,
      source: 'pid',
    })

    // Label beats PID.
    const byLabel = await resolveSessionBinding({
      terminal: {
        ...baseTerminal,
        labels: { 'vela.session': `claude:id:${UUID_B}` },
      },
      io,
    })
    expect(byLabel).toMatchObject({
      kind: 'file',
      sessionId: UUID_B,
      source: 'label',
    })

    // Manual beats label.
    const byManual = await resolveSessionBinding({
      terminal: {
        ...baseTerminal,
        labels: { 'vela.session': `claude:id:${UUID_B}` },
      },
      manual: { engine: 'claude', sessionId: UUID_A },
      io,
    })
    expect(byManual).toMatchObject({
      kind: 'file',
      sessionId: UUID_A,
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
    expect(seenFast).toEqual([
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
    expect(seenFallback.map((a) => a[0])).toEqual(['ls', 'find'])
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

    // lsof parser ignores cwd/txt/(deleted), checks expected PIDs, and rejects truncated output.
    const lsofOut = [
      'p500',
      'fcwd',
      `n${home}`,
      'f9',
      `n${rolloutA}`,
      'f10',
      `n${rolloutB} (deleted)`,
      '',
    ].join('\n')
    expect(parseCodexLsofPaths(lsofOut, new Set([500]))).toEqual([rolloutA])
    expect(parseCodexLsofPaths(lsofOut, new Set([999]))).toBeNull()
    expect(parseCodexLsofPaths(lsofOut.slice(0, -1), new Set([500]))).toBeNull()

    // Strict uniqueness & path containment.
    expect(
      selectUniqueCodexSession([rolloutA], { local: true, homeDir: home }),
    ).toEqual({ kind: 'rollout', path: rolloutA, sessionId: UUID_A })
    expect(
      selectUniqueCodexSession([rolloutA, rolloutB], {
        local: true,
        homeDir: home,
      }),
    ).toBeNull()
    expect(
      selectUniqueCodexSession([rolloutA, rolloutB, lockA], {
        local: true,
        homeDir: home,
      }),
    ).toBeNull()
    expect(
      selectUniqueCodexSession([lockA], { local: true, homeDir: home }),
    ).toEqual({ kind: 'lock', sessionId: UUID_A })
    expect(
      selectUniqueCodexSession([lockA, lockB], { local: true, homeDir: home }),
    ).toBeNull()
    expect(
      selectUniqueCodexSession(
        [
          `/tmp/outside/.codex/sessions/2026/12/17/rollout-2026-${UUID_A}.jsonl`,
        ],
        { local: true, homeDir: home },
      ),
    ).toBeNull()
    expect(
      selectUniqueCodexSession([`/tmp/outside/rollout-2026-${UUID_A}.jsonl`], {
        local: false,
        homeDir: home,
        remoteHome: '/home/bob',
      }),
    ).toBeNull()
    // Remote containment strictly rejects paths outside remote $HOME even if they include `.codex/...`.
    expect(
      selectUniqueCodexSession(
        [
          `/tmp/evil/.codex/sessions/2026/12/17/rollout-2026-12-17T10-00-00-${UUID_A}.jsonl`,
        ],
        { local: false, homeDir: home, remoteHome: '/home/bob' },
      ),
    ).toBeNull()
    expect(
      selectUniqueCodexSession(
        [
          `/home/bobby/.codex/sessions/2026/12/17/rollout-2026-12-17T10-00-00-${UUID_A}.jsonl`,
        ],
        { local: false, homeDir: home, remoteHome: '/home/bob' },
      ),
    ).toBeNull()
    expect(
      selectUniqueCodexSession(
        [`/srv/repo/.codex/thread-writer-locks/${UUID_A}.lock`],
        { local: false, homeDir: home, remoteHome: '/home/bob' },
      ),
    ).toBeNull()
    expect(
      selectUniqueCodexSession(
        [`/home/bob/.codex/thread-writer-locks/${UUID_A}.lock`],
        { local: false, homeDir: home, remoteHome: '/home/bob' },
      ),
    ).toEqual({ kind: 'lock', sessionId: UUID_A })

    // Local darwin follows direct child PID when wrapper has no codex FDs.
    const darwinWrapper = await findCodexOpenSession({
      pid: 500,
      on: null,
      io: makeIO(home),
      platform: 'darwin',
      async runLocalExec(file, args) {
        if (file === '/usr/sbin/lsof' && args.includes('500')) {
          return 'p500\nf0\n/dev/ttys001\n'
        }
        if (file === '/usr/bin/pgrep' && args.includes('500')) {
          return '501\n'
        }
        if (file === '/usr/sbin/lsof' && args.includes('501')) {
          return `p501\nf12\nn${rolloutA}\n`
        }
        return null
      },
    })
    expect(darwinWrapper).toEqual({
      kind: 'rollout',
      path: rolloutA,
      sessionId: UUID_A,
    })

    // Local linux reads /proc/<pid>/fd targets.
    const linuxFound = await findCodexOpenSession({
      pid: 600,
      on: null,
      io: makeIO(home),
      platform: 'linux',
      async readLocalProcFds() {
        return ['/dev/pts/1', lockA]
      },
    })
    expect(linuxFound).toEqual({ kind: 'lock', sessionId: UUID_A })

    // Remote Linux uses printenv HOME + find /proc/<pid>/fd and resolves via resolveSessionBinding.
    const remoteRel = `.codex/sessions/2026/12/17/rollout-2026-12-17T10-00-00-${UUID_A}.jsonl`
    const remoteLinuxIo = makeIO('/Users/alice', {
      onExec(argv) {
        if (argv[0] === 'printenv' && argv[1] === 'HOME') {
          return { code: 0, stdout: '/home/bob\n', stderr: '' }
        }
        if (argv[0] === 'find' && argv[1] === '/proc/701/fd') {
          return {
            code: 0,
            stdout: `/dev/pts/0\n/home/bob/${remoteRel}\n`,
            stderr: '',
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

    // Remote Linux rejects unanchored /tmp/evil/.codex/sessions/... and /srv/repo/.codex/thread-writer-locks/...
    const remoteEvilIo = makeIO('/Users/alice', {
      onExec(argv) {
        if (argv[0] === 'printenv' && argv[1] === 'HOME') {
          return { code: 0, stdout: '/home/bob\n', stderr: '' }
        }
        if (argv[0] === 'find' && argv[1] === '/proc/703/fd') {
          return {
            code: 0,
            stdout: `/tmp/evil/${remoteRel}\n/srv/repo/.codex/thread-writer-locks/${UUID_B}.lock\n`,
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

    // Remote Linux inspects direct child PIDs when a wrapper binary spawns native codex.
    const remoteLinuxWrapperIo = makeIO('/Users/alice', {
      onExec(argv) {
        if (argv[0] === 'printenv' && argv[1] === 'HOME') {
          return { code: 0, stdout: '/home/bob\n', stderr: '' }
        }
        if (argv[0] === 'find' && argv[1] === '/proc/710/fd') {
          return { code: 0, stdout: '/dev/pts/0\n', stderr: '' }
        }
        if (argv[0] === 'cat' && argv[1] === '/proc/710/task/710/children') {
          return { code: 0, stdout: '711\n', stderr: '' }
        }
        if (argv[0] === 'find' && argv[1] === '/proc/711/fd') {
          return { code: 0, stdout: `/home/bob/${remoteRel}\n`, stderr: '' }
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
    ).toEqual({ kind: 'rollout', path: remoteRel, sessionId: UUID_A })

    // Remote macOS falls back to /usr/sbin/lsof (and follows direct child PIDs via pgrep).
    const remoteMacIo = makeIO('/Users/alice', {
      onExec(argv) {
        if (argv[0] === 'printenv' && argv[1] === 'HOME') {
          return { code: 0, stdout: '/Users/bob\n', stderr: '' }
        }
        if (argv[0] === 'find')
          return { code: 1, stdout: '', stderr: 'no proc' }
        if (argv[0] === '/usr/sbin/lsof' && argv.includes('702')) {
          return { code: 0, stdout: 'p702\nf0\nn/dev/ttys001\n', stderr: '' }
        }
        if (argv[0] === 'pgrep' && argv.includes('702')) {
          return { code: 0, stdout: '705\n', stderr: '' }
        }
        if (argv[0] === '/usr/sbin/lsof' && argv.includes('705')) {
          return {
            code: 0,
            stdout: `p705\nf8\nn/Users/bob/${remoteRel}\n`,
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
    ).toEqual({ kind: 'rollout', path: remoteRel, sessionId: UUID_A })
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
        if (argv[0] === 'find') {
          return { code: 0, stdout: `/home/bob/${remoteRel}\n`, stderr: '' }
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
    ).toEqual({ kind: 'rollout', path: remoteRel, sessionId: UUID_A })
    expect(
      await findCodexOpenSession({ pid: 902, on: 'devbox', io: codexIo }),
    ).toEqual({ kind: 'rollout', path: remoteRel, sessionId: UUID_A })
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
})
