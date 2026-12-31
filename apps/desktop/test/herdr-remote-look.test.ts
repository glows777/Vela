import { afterEach, describe, expect, test } from 'bun:test'
import { spawn, spawnSync } from 'node:child_process'
import {
  closeSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveSessionBinding } from '../src/main/herdr/binding.ts'
import {
  encodeClaudeCwd,
  encodePiCwd,
  readLocalFileNoFollow,
} from '../src/main/herdr/parsers/normalize.ts'
import type {
  BindingTerminal,
  TranscriptExecResult,
  TranscriptIO,
} from '../src/main/herdr/parsers/types.ts'
import {
  buildRemoteLookCommand,
  getRemoteMachineLook,
  invalidateRemoteMachineLook,
  parseRemoteLookOutput,
  REMOTE_LOOK_MAX_STDOUT_BYTES,
  REMOTE_LOOK_TTL_MS,
  shellQuote,
} from '../src/main/herdr/remote-look.ts'
import { HerdrTranscriptService } from '../src/main/herdr/transcript-service.ts'
import type { HerdrSnapshot, HerdrTerminal } from '../src/shared/herdr.ts'

const UUID_1 = '11111111-2222-4333-8444-555555555551'
const UUID_2 = '11111111-2222-4333-8444-555555555552'
const UUID_3 = '11111111-2222-4333-8444-555555555553'
const UUID_4 = '11111111-2222-4333-8444-555555555554'
const UUID_5 = '11111111-2222-4333-8444-555555555555'
const UUID_6 = '11111111-2222-4333-8444-555555555556'
const UUID_7 = '11111111-2222-4333-8444-555555555557'
const UUID_8 = '11111111-2222-4333-8444-555555555558'
const UUID_9 = '11111111-2222-4333-8444-555555555559'
const UUID_10 = '11111111-2222-4333-8444-55555555555a'

const tempDirs: string[] = []
const openFds: number[] = []
const childProcs: Array<ReturnType<typeof spawn>> = []

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const child of childProcs.splice(0)) {
    try {
      child.kill('SIGKILL')
    } catch {
      // Already exited.
    }
  }
  for (const fd of openFds.splice(0)) {
    try {
      closeSync(fd)
    } catch {
      // Already closed.
    }
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function makeRemoteTerminal(
  address: string,
  overrides: Partial<BindingTerminal> = {},
): BindingTerminal {
  const slash = address.indexOf('/')
  return {
    address,
    machine: slash > 0 ? address.slice(0, slash) : 'sshbox',
    cwd: '/srv/repo',
    argv: ['/bin/zsh', '-l'],
    state: 'live',
    foreground: null,
    labels: {},
    status: null,
    turn: 1,
    ...overrides,
  }
}

function makeHerdrTerminal(
  address: string,
  overrides: Partial<HerdrTerminal> = {},
): HerdrTerminal {
  const slash = address.indexOf('/')
  return {
    address,
    machine: slash > 0 ? address.slice(0, slash) : 'sshbox',
    engine: 'claude',
    name: null,
    title: '',
    labels: {},
    argv: ['claude'],
    cwd: '/srv/repo',
    state: 'live',
    created_ms: 1_700_000_000_000,
    finished_ms: null,
    pid: 1000,
    parent: null,
    cols: 120,
    rows: 40,
    keep: true,
    reason: null,
    exit_code: null,
    signal: null,
    turn: 1,
    reported: false,
    status: { state: 'idle', app: 'claude' },
    status_ms: null,
    records: {},
    foreground: null,
    first_message: null,
    template: null,
    identity: `id-${address}`,
    ...overrides,
  }
}

async function spawnPythonHolder(
  script: string,
  args: string[],
): Promise<{ pid: number; kill: () => void }> {
  const child = spawn('python3', ['-I', '-c', script, ...args], {
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  childProcs.push(child)
  await new Promise<void>((resolve, reject) => {
    let out = ''
    let err = ''
    const timer = setTimeout(
      () => reject(new Error(`Holder timed out: ${err}`)),
      4_000,
    )
    child.stdout!.on('data', (chunk) => {
      out += chunk.toString('utf8')
      if (out.includes('READY\n')) {
        clearTimeout(timer)
        resolve()
      }
    })
    child.stderr!.on('data', (chunk) => {
      err += chunk.toString('utf8')
    })
    child.on('exit', (code) => {
      clearTimeout(timer)
      if (!out.includes('READY\n')) {
        reject(new Error(`Holder exited (${code}): ${err}`))
      }
    })
  })
  return {
    pid: child.pid!,
    kill: () => {
      try {
        child.kill('SIGKILL')
      } catch {
        // Ignore.
      }
    },
  }
}

describe('1-RTT remote LookScript batch discovery (remote-look.ts)', () => {
  test('shellQuote escapes POSIX metacharacters safely and rejects NUL bytes', () => {
    expect(shellQuote('plain')).toBe("'plain'")
    expect(shellQuote("a'b $HOME `id` ; rm -rf /")).toBe(
      "'a'\\''b $HOME `id` ; rm -rf /'",
    )
    expect(shellQuote('line1\nline2')).toBe("'line1\nline2'")
    expect(() => shellQuote('bad\0arg')).toThrow(TypeError)
  })

  test('executes real POSIX LookScript via /bin/sh on live processes/files (Claude, Codex, Agy flock + DB fallback, pi) and rejects symlinks & unverified locks', async () => {
    const fakeRemoteHome = makeTempDir('vela-look-remote-home-')
    const localHome = makeTempDir('vela-look-local-home-')

    // 1. Claude session file + symlink decoy + oversize decoy.
    const claudeSessionsDir = join(fakeRemoteHome, '.claude', 'sessions')
    const claudeProjDir = join(
      fakeRemoteHome,
      '.claude',
      'projects',
      encodeClaudeCwd('/srv/repo'),
    )
    mkdirSync(claudeSessionsDir, { recursive: true })
    mkdirSync(claudeProjDir, { recursive: true })
    writeFileSync(
      join(claudeSessionsDir, '4101.json'),
      JSON.stringify({ pid: 4101, sessionId: UUID_1, cwd: '/srv/repo' }),
    )
    const outsideClaude = join(localHome, 'evil-claude.json')
    writeFileSync(
      outsideClaude,
      JSON.stringify({ pid: 4102, sessionId: UUID_2, cwd: '/srv/repo' }),
    )
    symlinkSync(outsideClaude, join(claudeSessionsDir, '4102.json'))
    writeFileSync(
      join(claudeSessionsDir, '4103.json'),
      JSON.stringify({
        pid: 4103,
        sessionId: UUID_3,
        cwd: '/srv/repo',
        pad: 'x'.repeat(70_000),
      }),
    )
    writeFileSync(join(claudeProjDir, `${UUID_1}.jsonl`), '{}\n')

    // 2. Codex writable rollout + multi-lock mtime disambiguation on a live child process.
    const codexDayDir = join(
      fakeRemoteHome,
      '.codex',
      'sessions',
      '2026',
      '12',
      '25',
    )
    const codexLockDir = join(fakeRemoteHome, '.codex', 'thread-writer-locks')
    mkdirSync(codexDayDir, { recursive: true })
    mkdirSync(codexLockDir, { recursive: true })
    const rolloutOld = join(
      codexDayDir,
      `rollout-2026-12-25T09-00-00-${UUID_2}.jsonl`,
    )
    const rolloutNew = join(
      codexDayDir,
      `rollout-2026-12-25T10-00-00-${UUID_3}.jsonl`,
    )
    const lockOld = join(codexLockDir, `${UUID_2}.lock`)
    const lockNew = join(codexLockDir, `${UUID_3}.lock`)
    writeFileSync(rolloutOld, '{}\n')
    writeFileSync(rolloutNew, '{}\n')
    writeFileSync(lockOld, '')
    writeFileSync(lockNew, '')
    utimesSync(lockOld, 1_700_000_100, 1_700_000_100)
    utimesSync(lockNew, 1_700_000_900, 1_700_000_900)
    // Open both locks + new rollout writable in a real child process!
    const codexHolder = await spawnPythonHolder(
      `
import os, sys, time
fds = [os.open(p, os.O_RDWR) for p in sys.argv[1:]]
print("READY", flush=True)
time.sleep(30)
`,
      [lockOld, lockNew, rolloutNew],
    )

    // 3. Agy exclusive flock presence lock (verified) + unlocked presence file (must reject!) + single-DB fallback.
    const agyPresenceDir = join(
      fakeRemoteHome,
      '.gemini',
      'antigravity-cli',
      'presence',
    )
    const agyConvDir = join(
      fakeRemoteHome,
      '.gemini',
      'antigravity-cli',
      'conversations',
    )
    mkdirSync(agyPresenceDir, { recursive: true })
    mkdirSync(agyConvDir, { recursive: true })
    const agyLockedFile = join(agyPresenceDir, `${UUID_4}.lock`)
    const agyUnlockedFile = join(agyPresenceDir, `${UUID_5}.lock`)
    const agyDbFile = join(agyConvDir, `${UUID_6}.db`)
    writeFileSync(agyLockedFile, '')
    writeFileSync(agyUnlockedFile, '')
    writeFileSync(agyDbFile, '')

    const agyLockedHolder = await spawnPythonHolder(
      `
import fcntl, os, sys, time
fd = os.open(sys.argv[1], os.O_RDWR)
fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
print("READY", flush=True)
time.sleep(30)
`,
      [agyLockedFile],
    )
    const agyUnlockedHolder = await spawnPythonHolder(
      `
import os, sys, time
fd = os.open(sys.argv[1], os.O_RDONLY)
print("READY", flush=True)
time.sleep(30)
`,
      [agyUnlockedFile],
    )
    const agyDbHolder = await spawnPythonHolder(
      `
import os, sys, time
fd = os.open(sys.argv[1], os.O_RDONLY)
print("READY", flush=True)
time.sleep(30)
`,
      [agyDbFile],
    )

    // 4. pi session file under encoded cwd.
    const piEncoded = encodePiCwd('/srv/repo')
    const piDir = join(fakeRemoteHome, '.pi', 'agent', 'sessions', piEncoded)
    mkdirSync(piDir, { recursive: true })
    const piFile = join(piDir, `2026-12-25T10-00-00_${UUID_7}.jsonl`)
    writeFileSync(piFile, '{"type":"session"}\n')
    // Extra unrelated pi file with newer mtime must NEVER be guessed without ID proof!
    const piUnrelated = join(piDir, `2026-12-25T11-00-00_${UUID_8}.jsonl`)
    writeFileSync(piUnrelated, '{"type":"session"}\n')

    // Execute the real POSIX-sh LookScript via /bin/sh against the live host + fake remote HOME!
    let execCount = 0
    let fileReadCount = 0
    const io: TranscriptIO = {
      homeDir: localHome,
      isLocal: (on) => on === null,
      readLocalFile: (p, maxBytes) =>
        Promise.resolve(readLocalFileNoFollow(p, maxBytes)),
      async readLines() {
        fileReadCount += 1
        return { text: '', first: 1, last: 0, lines: 0 }
      },
      async exec({ argv }) {
        execCount += 1
        const run = spawnSync(argv[0]!, argv.slice(1), {
          env: { PATH: process.env.PATH, HOME: fakeRemoteHome },
          encoding: 'utf8',
          timeout: 5_000,
        })
        return {
          code: run.status ?? 1,
          stdout: run.stdout ?? '',
          stderr: run.stderr ?? '',
        }
      },
    }

    const terminals: BindingTerminal[] = [
      makeRemoteTerminal('sshbox/t-claude-ok', {
        foreground: {
          pid: 4101,
          name: 'claude',
          argv: ['claude'],
          cwd: '/srv/repo',
        },
      }),
      makeRemoteTerminal('sshbox/t-claude-symlink', {
        foreground: {
          pid: 4102,
          name: 'claude',
          argv: ['claude'],
          cwd: '/srv/repo',
        },
      }),
      makeRemoteTerminal('sshbox/t-claude-oversize', {
        foreground: {
          pid: 4103,
          name: 'claude',
          argv: ['claude'],
          cwd: '/srv/repo',
        },
      }),
      makeRemoteTerminal('sshbox/t-codex-multilock', {
        foreground: {
          pid: codexHolder.pid,
          name: 'codex',
          argv: ['codex', '--no-daemon'],
          cwd: '/srv/repo',
        },
      }),
      makeRemoteTerminal('sshbox/t-agy-locked', {
        foreground: {
          pid: agyLockedHolder.pid,
          name: 'antigravity',
          argv: ['agy'],
          cwd: '/srv/repo',
        },
      }),
      makeRemoteTerminal('sshbox/t-agy-unlocked', {
        foreground: {
          pid: agyUnlockedHolder.pid,
          name: 'antigravity',
          argv: ['agy'],
          cwd: '/srv/repo',
        },
      }),
      makeRemoteTerminal('sshbox/t-agy-db', {
        foreground: {
          pid: agyDbHolder.pid,
          name: 'antigravity',
          argv: ['agy'],
          cwd: '/srv/repo',
        },
      }),
      makeRemoteTerminal('sshbox/t-pi-id', {
        labels: { 'vela.session': `pi:id:${UUID_7}` },
        foreground: { pid: 9001, name: 'pi', argv: ['pi'], cwd: '/srv/repo' },
      }),
      makeRemoteTerminal('sshbox/t-pi-unproven', {
        foreground: { pid: 9002, name: 'pi', argv: ['pi'], cwd: '/srv/repo' },
      }),
    ]

    // Concurrent refresh of all 9 remote terminals MUST issue strictly 1 machine.exec RPC!
    const results = await Promise.all(
      terminals.map((terminal) => resolveSessionBinding({ terminal, io })),
    )

    expect(execCount).toBe(1)
    expect(fileReadCount).toBe(0)

    // 1. Claude valid PID binds; symlink and >64KiB decoys fail closed!
    expect(results[0]).toEqual({
      kind: 'file',
      engine: 'claude',
      sessionId: UUID_1,
      path: `.claude/projects/${encodeClaudeCwd('/srv/repo')}/${UUID_1}.jsonl`,
      source: 'pid',
    })
    expect(results[1]).toEqual({
      kind: 'unbound',
      engine: 'claude',
      reason: 'no_session_proof',
    })
    expect(results[2]).toEqual({
      kind: 'unbound',
      engine: 'claude',
      reason: 'no_session_proof',
    })

    // 2. Codex multi-lock resolves newest mtime lock + matching writable rollout in 1 RTT!
    expect(results[3]).toEqual({
      kind: 'file',
      engine: 'codex',
      sessionId: UUID_3,
      path: `.codex/sessions/2026/12/25/rollout-2026-12-25T10-00-00-${UUID_3}.jsonl`,
      source: 'pid',
    })

    // 3. Agy exclusive flock binds; unlocked presence file fails closed; single-DB fallback binds!
    expect(results[4]).toEqual({
      kind: 'file',
      engine: 'agy',
      sessionId: UUID_4,
      path: `.gemini/antigravity-cli/brain/${UUID_4}/.system_generated/logs/transcript.jsonl`,
      fullPath: `.gemini/antigravity-cli/brain/${UUID_4}/.system_generated/logs/transcript_full.jsonl`,
      source: 'lock',
    })
    expect(results[5]).toEqual({
      kind: 'unbound',
      engine: 'agy',
      reason: 'no_session_proof',
    })
    expect(results[6]).toEqual({
      kind: 'file',
      engine: 'agy',
      sessionId: UUID_6,
      path: `.gemini/antigravity-cli/brain/${UUID_6}/.system_generated/logs/transcript.jsonl`,
      fullPath: `.gemini/antigravity-cli/brain/${UUID_6}/.system_generated/logs/transcript_full.jsonl`,
      source: 'lock',
    })

    // 4. pi exact ID resolves in 0 extra RPCs; unproven pi NEVER guesses by cwd+mtime!
    expect(results[7]).toEqual({
      kind: 'file',
      engine: 'pi',
      sessionId: UUID_7,
      path: `.pi/agent/sessions/${piEncoded}/2026-12-25T10-00-00_${UUID_7}.jsonl`,
      source: 'label',
    })
    expect(results[8]).toEqual({
      kind: 'unbound',
      engine: 'pi',
      reason: 'no_session_proof',
    })

    // Sequential re-check within 5s TTL reuses cache (still 1 RPC total!).
    const cachedAgain = await resolveSessionBinding({
      terminal: terminals[0]!,
      io,
    })
    expect(cachedAgain).toEqual(results[0])
    expect(execCount).toBe(1)

    // Explicit invalidation forces a fresh RPC.
    invalidateRemoteMachineLook(io, 'sshbox')
    await resolveSessionBinding({ terminal: terminals[0]!, io })
    expect(execCount).toBe(2)
  })

  test('batches 10 concurrent remote terminals across all 4 engines into 1 RPC', async () => {
    let execCount = 0
    const sampleLookStdout = [
      'V\t1',
      'OS\tLinux',
      'HOME\t/home/dev',
      'NOW\t1766620800',
      `C\t101\t${JSON.stringify({ pid: 101, sessionId: UUID_1, cwd: '/srv/a' })}`,
      `C\t102\t${JSON.stringify({ pid: 102, sessionId: UUID_2, cwd: '/srv/b' })}`,
      `C\t103\t${JSON.stringify({ pid: 103, sessionId: UUID_3, cwd: '/srv/c' })}`,
      'CL_SESS_COMPLETE\t1',
      'CX_DAEMON\tnone',
      'CX_LM_OK\t1',
      'CX_MODE\tproc',
      'CX_ALIVE\t201',
      'CX_ALIVE\t202',
      'CX_ALIVE\t203',
      'CX_CH\t201\t',
      'CX_CH\t202\t',
      'CX_CH\t203\t',
      `CX_FD\t201\t0100002\t/home/dev/.codex/sessions/2026/12/25/rollout-2026-12-25T10-00-00-${UUID_4}.jsonl`,
      `CX_FD\t202\t0100002\t/home/dev/.codex/sessions/2026/12/25/rollout-2026-12-25T10-00-00-${UUID_5}.jsonl`,
      `CX_FD\t203\t0100002\t/home/dev/.codex/sessions/2026/12/25/rollout-2026-12-25T10-00-00-${UUID_6}.jsonl`,
      `AGY_LOCK\t301\t.gemini/antigravity-cli/presence/${UUID_7}.lock`,
      `AGY_LOCK\t302\t.gemini/antigravity-cli/presence/${UUID_8}.lock`,
      `PI_FILE\t.pi/agent/sessions/${encodePiCwd('/srv/p1')}/2026-12-25_${UUID_9}.jsonl`,
      `PI_FILE\t.pi/agent/sessions/${encodePiCwd('/srv/p2')}/2026-12-25_${UUID_10}.jsonl`,
      'PI_COMPLETE\t1',
      'CL_COMPLETE\t1',
      'CX_COMPLETE\t1',
      'END\t1',
      '',
    ].join('\n')

    const io: TranscriptIO = {
      homeDir: '/Users/local',
      isLocal: (on) => on === null,
      readLocalFile: async () => null,
      readLines: async () => ({ text: '', first: 1, last: 0, lines: 0 }),
      async exec() {
        execCount += 1
        return { code: 0, stdout: sampleLookStdout, stderr: '' }
      },
    }

    const tenTerminals: BindingTerminal[] = [
      makeRemoteTerminal('box/c1', {
        foreground: {
          pid: 101,
          name: 'claude',
          argv: ['claude'],
          cwd: '/srv/a',
        },
      }),
      makeRemoteTerminal('box/c2', {
        foreground: {
          pid: 102,
          name: 'claude',
          argv: ['claude'],
          cwd: '/srv/b',
        },
      }),
      makeRemoteTerminal('box/c3', {
        foreground: {
          pid: 103,
          name: 'claude',
          argv: ['claude'],
          cwd: '/srv/c',
        },
      }),
      makeRemoteTerminal('box/x1', {
        foreground: {
          pid: 201,
          name: 'codex',
          argv: ['codex', '--no-daemon'],
          cwd: '/srv/x1',
        },
      }),
      makeRemoteTerminal('box/x2', {
        foreground: {
          pid: 202,
          name: 'codex',
          argv: ['codex', '--no-daemon'],
          cwd: '/srv/x2',
        },
      }),
      makeRemoteTerminal('box/x3', {
        foreground: {
          pid: 203,
          name: 'codex',
          argv: ['codex', '--no-daemon'],
          cwd: '/srv/x3',
        },
      }),
      makeRemoteTerminal('box/a1', {
        foreground: { pid: 301, name: 'agy', argv: ['agy'], cwd: '/srv/a1' },
      }),
      makeRemoteTerminal('box/a2', {
        foreground: { pid: 302, name: 'agy', argv: ['agy'], cwd: '/srv/a2' },
      }),
      makeRemoteTerminal('box/p1', {
        cwd: '/srv/p1',
        labels: { 'vela.session': `pi:id:${UUID_9}` },
        foreground: { pid: 401, name: 'pi', argv: ['pi'], cwd: '/srv/p1' },
      }),
      makeRemoteTerminal('box/p2', {
        cwd: '/srv/p2',
        labels: { 'vela.session': `pi:id:${UUID_10}` },
        foreground: { pid: 402, name: 'pi', argv: ['pi'], cwd: '/srv/p2' },
      }),
    ]

    const bound = await Promise.all(
      tenTerminals.map((terminal) => resolveSessionBinding({ terminal, io })),
    )
    expect(execCount).toBe(1)
    expect(
      bound.map((b) => (b.kind === 'file' ? b.sessionId : b.kind)),
    ).toEqual([
      UUID_1,
      UUID_2,
      UUID_3,
      UUID_4,
      UUID_5,
      UUID_6,
      UUID_7,
      UUID_8,
      UUID_9,
      UUID_10,
    ])
  })

  test('TTL expiry and stale in-flight invalidation guard work deterministically', async () => {
    let nowMs = 1_000
    let execCount = 0
    let releaseSecond: (() => void) | null = null
    const okOut = (sid: string) =>
      [
        'V\t1',
        'OS\tLinux',
        'HOME\t/home/dev',
        'NOW\t1766620800',
        `C\t101\t${JSON.stringify({ pid: 101, sessionId: sid, cwd: '/srv/a' })}`,
        'CL_SESS_COMPLETE\t1',
        'PI_COMPLETE\t1',
        'CL_COMPLETE\t1',
        'CX_COMPLETE\t1',
        'END\t1',
        '',
      ].join('\n')

    const io: Pick<
      TranscriptIO,
      'exec' | 'listRemoteTerminals' | 'remoteLookKey'
    > = {
      async exec(): Promise<TranscriptExecResult> {
        const call = ++execCount
        if (call === 2) {
          await new Promise<void>((resolve) => {
            releaseSecond = resolve
          })
          return { code: 0, stdout: okOut(UUID_2), stderr: '' }
        }
        return {
          code: 0,
          stdout: okOut(call === 1 ? UUID_1 : UUID_3),
          stderr: '',
        }
      },
    }

    // 1. Fresh fetch -> cached for 5s.
    const l1 = await getRemoteMachineLook(
      'box',
      io,
      { claudePids: [101] },
      { now: () => nowMs },
    )
    expect(l1?.claudeByPid.get(101)?.sessionId).toBe(UUID_1)
    expect(execCount).toBe(1)

    nowMs += REMOTE_LOOK_TTL_MS - 1
    const l1Cached = await getRemoteMachineLook(
      'box',
      io,
      { claudePids: [101] },
      { now: () => nowMs },
    )
    expect(l1Cached?.claudeByPid.get(101)?.sessionId).toBe(UUID_1)
    expect(execCount).toBe(1)

    // 2. Past 5s TTL -> triggers RPC #2 (held in-flight).
    nowMs += 2
    const inFlightP = getRemoteMachineLook(
      'box',
      io,
      { claudePids: [101] },
      { now: () => nowMs },
    )
    // Wait a tick for microtask batch to dispatch RPC #2.
    await Promise.resolve()
    await Promise.resolve()
    expect(execCount).toBe(2)

    // Invalidate while RPC #2 is in-flight!
    invalidateRemoteMachineLook(io, 'box')
    releaseSecond!()
    await inFlightP

    // Next call MUST NOT get the stale UUID_2 from RPC #2 — it MUST issue RPC #3 (UUID_3)!
    const l3 = await getRemoteMachineLook(
      'box',
      io,
      { claudePids: [101] },
      { now: () => nowMs },
    )
    expect(l3?.claudeByPid.get(101)?.sessionId).toBe(UUID_3)
    expect(execCount).toBe(3)
  })

  test('parseRemoteLookOutput fails closed on truncated, malformed, oversize, or missing-tool edge cases and falls back cleanly', async () => {
    const req = {
      claudePids: [101],
      codexPids: [201],
      agyPids: [301],
      piSessionIds: [],
    }
    expect(parseRemoteLookOutput('', req)).toBeNull()
    expect(
      parseRemoteLookOutput('V\t1\nOS\tLinux\nHOME\t/home/dev\n', req),
    ).toBeNull()
    expect(
      parseRemoteLookOutput('OS\tLinux\nHOME\t/home/dev\nEND\t1\n', req),
    ).toBeNull()
    expect(
      parseRemoteLookOutput(
        'V\t1\nOS\tLinux\nHOME\trelative/home\nEND\t1\n',
        req,
      ),
    ).toBeNull()
    expect(
      parseRemoteLookOutput(
        `V\t1\n${'x'.repeat(REMOTE_LOOK_MAX_STDOUT_BYTES + 16)}\nEND\t1\n`,
        req,
      ),
    ).toBeNull()

    // Execute real LookScript with missing optional tools (empty PATH, no python3 / lsof / pgrep):
    // must still exit 0 with valid V\t1..END\t1 framing and fail closed on Codex/Agy without crashing!
    const emptyHome = makeTempDir('vela-look-notools-')
    const { argv, requested } = buildRemoteLookCommand({
      claudePids: [999999],
      codexPids: [999998],
      agyPids: [999997],
      piSessionIds: [UUID_1],
    })
    const res = spawnSync(argv[0]!, argv.slice(1), {
      env: { PATH: '/usr/bin:/bin', HOME: emptyHome },
      encoding: 'utf8',
      timeout: 5_000,
    })
    expect(res.status).toBe(0)
    const parsed = parseRemoteLookOutput(res.stdout ?? '', requested)
    expect(parsed).not.toBeNull()
    expect(parsed?.remoteHome).toBe(emptyHome)
    expect(parsed?.claudeSessionsComplete).toBe(true)
    expect(parsed?.claudeByPid.size).toBe(0)

    // When remote LookScript returns malformed stdout, resolveSessionBinding falls back cleanly to per-probe Claude fileRead.
    const fallbackIo: TranscriptIO = {
      homeDir: '/Users/local',
      isLocal: (on) => on === null,
      readLocalFile: async () => null,
      async exec() {
        return { code: 0, stdout: 'GARBAGE_TRUNCATED', stderr: '' }
      },
      async readLines({ path }) {
        if (path === '.claude/sessions/5050.json') {
          return {
            text: `${JSON.stringify({ pid: 5050, sessionId: UUID_1, cwd: '/home/bob/app' })}\n`,
            first: 1,
            last: 1,
            lines: 1,
          }
        }
        return { text: '', first: 1, last: 0, lines: 0 }
      },
    }
    const bound = await resolveSessionBinding({
      terminal: makeRemoteTerminal('box/c-fallback', {
        foreground: {
          pid: 5050,
          name: 'claude',
          argv: ['claude'],
          cwd: '/home/bob/app',
        },
      }),
      io: fallbackIo,
    })
    expect(bound).toEqual({
      kind: 'file',
      engine: 'claude',
      sessionId: UUID_1,
      path: `.claude/projects/${encodeClaudeCwd('/home/bob/app')}/${UUID_1}.jsonl`,
      source: 'pid',
    })
  })

  test('HerdrTranscriptService invalidates remote look cache on terminal exit and manual bindTranscript', async () => {
    const home = makeTempDir('vela-look-svc-')
    let lookCalls = 0
    let currentSid = UUID_1
    let term = makeHerdrTerminal('box/t1', {
      foreground: {
        pid: 4242,
        name: 'claude',
        argv: ['claude'],
        cwd: '/srv/repo',
      },
    })
    const listeners = new Set<(snap: HerdrSnapshot) => void>()
    const makeSnap = (): HerdrSnapshot => ({
      connection: 'connected',
      socketPath: '/tmp/fake.sock',
      version: '0.1.23',
      coreName: 'herdr-core',
      features: [],
      terminals: [term],
      machines: [],
      docs: {},
      templates: [],
      herdrAppAvailable: false,
      sessionTitles: {},
    })

    const service = new HerdrTranscriptService({
      homeDir: home,
      client: {
        getSnapshot: makeSnap,
        subscribe(fn) {
          listeners.add(fn)
          return () => listeners.delete(fn)
        },
        async fileRead() {
          return {
            text: `${JSON.stringify({ type: 'user', uuid: 'u1', message: { role: 'user', content: 'hi' } })}\n`,
            first: 1,
            last: 1,
            lines: 1,
          }
        },
        async machineExec() {
          lookCalls += 1
          const out = [
            'V\t1',
            'OS\tLinux',
            'HOME\t/home/dev',
            'NOW\t1766620800',
            `C\t4242\t${JSON.stringify({ pid: 4242, sessionId: currentSid, cwd: '/srv/repo' })}`,
            'CL_SESS_COMPLETE\t1',
            'PI_COMPLETE\t1',
            'CL_COMPLETE\t1',
            'CX_COMPLETE\t1',
            'END\t1',
            '',
          ].join('\n')
          return {
            stdout: out,
            stderr: '',
            stdoutBytes: Buffer.from(out),
            stderrBytes: new Uint8Array(),
            stdoutBase64: '',
            stderrBase64: '',
            code: 0,
            signal: null,
            truncated: false,
            timed_out: false,
            ms: 2,
          }
        },
      },
    })

    try {
      const s1 = await service.getTranscript('box/t1', true)
      expect(s1.binding).toMatchObject({ kind: 'file', sessionId: UUID_1 })
      expect(lookCalls).toBe(1)

      // Terminal exits (`live` -> `finished`) -> invalidates remote look cache!
      currentSid = UUID_2
      term = { ...term, state: 'finished', foreground: null }
      for (const fn of listeners) fn(makeSnap())

      // A live terminal appears on the same machine -> MUST NOT hit pre-exit cached look!
      term = makeHerdrTerminal('box/t1', {
        foreground: {
          pid: 4242,
          name: 'claude',
          argv: ['claude'],
          cwd: '/srv/repo',
        },
      })
      const s2 = await service.getTranscript('box/t1', true, true)
      expect(s2.binding).toMatchObject({ kind: 'file', sessionId: UUID_2 })
      expect(lookCalls).toBe(2)

      // Manual rebind also invalidates the machine look cache cleanly.
      const manualPath = `.claude/projects/${encodeClaudeCwd('/srv/repo')}/${UUID_3}.jsonl`
      const s3 = await service.bindTranscript('box/t1', UUID_3, manualPath)
      expect(s3.binding).toMatchObject({
        kind: 'file',
        sessionId: UUID_3,
        source: 'manual',
      })
    } finally {
      service.dispose()
    }
  })

  test('remote 1-RTT LookScript indexes Codex .jsonl.zst rollouts and prefers uncompressed .jsonl when both exist', async () => {
    const fakeRemoteHome = makeTempDir('vela-look-zst-home-')
    const localHome = makeTempDir('vela-look-zst-local-')
    const dayDir = join(
      fakeRemoteHome,
      '.codex',
      'sessions',
      '2026',
      '12',
      '20',
    )
    mkdirSync(dayDir, { recursive: true })
    const zstOnly = join(
      dayDir,
      `rollout-2026-12-20T09-00-00-${UUID_1}.jsonl.zst`,
    )
    const bothPlain = join(
      dayDir,
      `rollout-2026-12-20T10-00-00-${UUID_2}.jsonl`,
    )
    const bothZst = join(
      dayDir,
      `rollout-2026-12-20T10-00-00-${UUID_2}.jsonl.zst`,
    )
    writeFileSync(zstOnly, 'zst-bytes', 'utf8')
    writeFileSync(bothPlain, '{"type":"session_meta"}\n', 'utf8')
    writeFileSync(bothZst, 'zst-bytes', 'utf8')

    const { argv, requested } = buildRemoteLookCommand({})
    const proc = spawnSync(argv[0]!, argv.slice(1), {
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: fakeRemoteHome },
      encoding: 'utf8',
    })
    expect(proc.status).toBe(0)
    const look = parseRemoteLookOutput(proc.stdout, requested)
    expect(look).not.toBeNull()
    expect(look!.files.codex.paths).toContain(
      `.codex/sessions/2026/12/20/rollout-2026-12-20T09-00-00-${UUID_1}.jsonl.zst`,
    )
    expect(look!.files.codex.paths).toContain(
      `.codex/sessions/2026/12/20/rollout-2026-12-20T10-00-00-${UUID_2}.jsonl`,
    )

    let execCalls = 0
    const io: TranscriptIO = {
      homeDir: localHome,
      isLocal: () => false,
      readLocalFile: async () => null,
      readLines: async () => ({ text: '', first: 1, last: 0, lines: 0 }),
      exec: async (req) => {
        execCalls++
        const r = spawnSync(req.argv[0]!, req.argv.slice(1), {
          cwd: fakeRemoteHome,
          env: {
            PATH: process.env.PATH ?? '/usr/bin:/bin',
            HOME: fakeRemoteHome,
          },
          encoding: 'utf8',
        })
        return { code: r.status, stdout: r.stdout, stderr: r.stderr }
      },
    }

    const boundZst = await resolveSessionBinding({
      terminal: makeRemoteTerminal('sshbox/t-zst', {
        argv: ['codex', 'resume', UUID_1],
        labels: { 'vela.session': `codex:id:${UUID_1}` },
      }),
      io,
    })
    expect(boundZst).toMatchObject({
      kind: 'file',
      engine: 'codex',
      sessionId: UUID_1,
      path: `.codex/sessions/2026/12/20/rollout-2026-12-20T09-00-00-${UUID_1}.jsonl.zst`,
    })

    const boundPlain = await resolveSessionBinding({
      terminal: makeRemoteTerminal('sshbox/t-both', {
        argv: ['codex', 'resume', UUID_2],
        labels: { 'vela.session': `codex:id:${UUID_2}` },
      }),
      io,
    })
    expect(boundPlain).toMatchObject({
      kind: 'file',
      engine: 'codex',
      sessionId: UUID_2,
      path: `.codex/sessions/2026/12/20/rollout-2026-12-20T10-00-00-${UUID_2}.jsonl`,
    })
    expect(execCalls).toBeLessThanOrEqual(2)
  })
})
