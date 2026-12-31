import { afterEach, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  getRemoteMachineLook,
  invalidateRemoteMachineLook,
} from '../src/main/herdr/remote-look.ts'
import {
  defineRemotePythonOp,
  RemoteOpError,
  rethrowDomainRemoteOpError,
  runRemoteOp,
} from '../src/main/herdr/remote-probe/runner.ts'
import { prepareRemoteManagedDirectoryTrust } from '../src/main/herdr/worktree-trust-remote.ts'

const cleanups: Array<() => void> = []

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

afterEach(() => {
  const errors: unknown[] = []
  for (const fn of cleanups.splice(0).reverse()) {
    try {
      fn()
    } catch (err) {
      errors.push(err)
    }
  }
  if (errors.length === 1) throw errors[0]
  if (errors.length > 1)
    throw new AggregateError(
      errors,
      `${errors.length} fixture cleanup callbacks failed`,
    )
})

function makeRealPythonExec(remoteHome: string) {
  const calls: Array<{
    argv: string[]
    input?: string
    wireBytes: number
    code: number | null
  }> = []
  const exec = async (opts: {
    on: string
    argv: string[]
    input?: string
    timeout?: number
  }) => {
    const res = spawnSync(opts.argv[0]!, opts.argv.slice(1), {
      input: opts.input,
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: remoteHome },
      encoding: 'utf8',
      timeout: (opts.timeout ?? 10) * 1000,
    })
    const wireBytes =
      Buffer.byteLength(opts.argv.join('\0'), 'utf8') +
      Buffer.byteLength(opts.input ?? '', 'utf8')
    calls.push({
      argv: opts.argv,
      input: opts.input,
      wireBytes,
      code: res.status,
    })
    return {
      stdout: res.stdout ?? '',
      stderr: res.stderr ?? '',
      code: res.status,
      timed_out: false,
      truncated: false,
    }
  }
  return { exec, calls }
}

const ECHO_OP = defineRemotePythonOp<
  { msg: string; nums: number[] },
  { ok: boolean; echo: string; sum: number; hasSafeDir: boolean }
>({
  name: 'test_echo',
  imports: 'import json,os,stat',
  libs: ['safe_dir'],
  body: `
def run(req):
  return {"ok":True,"echo":str(req.get("msg","")),"sum":sum(req.get("nums",[])),"hasSafeDir":callable(is_safe_chain)}
`.trim(),
})

describe('Remote Python micro-runner (remote-probe/runner.ts)', () => {
  test('cold installs 0600 script under ~/.cache/vela-remote (never touching ~/.vela), warm hits shrink wire payload, and argv/stdin transports match', async () => {
    const home = makeTempDir('vela-runner-warm-')
    const { exec, calls } = makeRealPythonExec(home)
    const cacheKey = {}

    const r1 = await runRemoteOp({
      op: ECHO_OP,
      machine: 'box-a',
      req: { msg: 'hello', nums: [1, 2, 3] },
      exec,
      cacheKey,
      timeoutSec: 10,
    })
    expect(r1).toEqual({ ok: true, echo: 'hello', sum: 6, hasSafeDir: true })
    expect('__rc' in (r1 as Record<string, unknown>)).toBe(false)
    expect(existsSync(join(home, '.vela'))).toBe(false)

    const cacheDir = join(home, '.cache', 'vela-remote')
    const cachedFile = join(cacheDir, `r-${ECHO_OP.hash}.py`)
    expect(existsSync(cachedFile)).toBe(true)
    expect(statSync(cacheDir).mode & 0o777).toBe(0o700)
    expect(statSync(cachedFile).mode & 0o777).toBe(0o600)

    const r2 = await runRemoteOp({
      op: ECHO_OP,
      machine: 'box-a',
      req: { msg: 'warm-stdin', nums: [10, 20] },
      exec,
      cacheKey,
      timeoutSec: 10,
    })
    expect(r2).toEqual({
      ok: true,
      echo: 'warm-stdin',
      sum: 30,
      hasSafeDir: true,
    })
    expect(calls).toHaveLength(2)
    expect(calls[1]!.wireBytes).toBeLessThan(calls[0]!.wireBytes / 4)

    const r3 = await runRemoteOp({
      op: ECHO_OP,
      machine: 'box-a',
      req: { msg: 'warm-argv', nums: [7] },
      exec,
      cacheKey,
      transport: 'argv',
      timeoutSec: 10,
    })
    expect(r3).toEqual({
      ok: true,
      echo: 'warm-argv',
      sum: 7,
      hasSafeDir: true,
    })
    expect(calls).toHaveLength(3)
    expect(calls[2]!.input).toBeUndefined()
    expect(calls[2]!.wireBytes).toBeLessThan(calls[0]!.wireBytes / 4)
  })

  test('falls back inline in 1 RTT on read-only ~/.cache and sets inline-only cooldown', async () => {
    const home = makeTempDir('vela-runner-ro-')
    const cacheBase = join(home, '.cache')
    mkdirSync(cacheBase, { mode: 0o700 })
    chmodSync(cacheBase, 0o500)
    cleanups.push(() => chmodSync(cacheBase, 0o700))

    const { exec, calls } = makeRealPythonExec(home)
    const cacheKey = {}
    let nowMs = 1_000

    const r1 = await runRemoteOp({
      op: ECHO_OP,
      machine: 'ro-box',
      req: { msg: 'readonly-1', nums: [4, 5] },
      exec,
      cacheKey,
      timeoutSec: 10,
      now: () => nowMs,
    })
    expect(r1).toEqual({
      ok: true,
      echo: 'readonly-1',
      sum: 9,
      hasSafeDir: true,
    })
    expect(calls).toHaveLength(1)
    expect(existsSync(join(home, '.vela'))).toBe(false)

    // Subsequent call within inline-only cooldown sends __no_cache=1 directly in 1 RTT.
    nowMs += 10_000
    const r2 = await runRemoteOp({
      op: ECHO_OP,
      machine: 'ro-box',
      req: { msg: 'readonly-2', nums: [2] },
      exec,
      cacheKey,
      timeoutSec: 10,
      now: () => nowMs,
    })
    expect(r2).toEqual({
      ok: true,
      echo: 'readonly-2',
      sum: 2,
      hasSafeDir: true,
    })
    expect(calls).toHaveLength(2)
    expect(JSON.parse(calls[1]!.input!).__no_cache).toBe(1)
  })

  test('self-heals via exit 92 on cache eviction, content tamper, unsafe perms, and refuses symlinked cache targets', async () => {
    const home = makeTempDir('vela-runner-heal-')
    const { exec, calls } = makeRealPythonExec(home)
    const cacheKey = {}
    const cacheDir = join(home, '.cache', 'vela-remote')
    const cachedFile = join(cacheDir, `r-${ECHO_OP.hash}.py`)

    // Cold install.
    await runRemoteOp({
      op: ECHO_OP,
      machine: 'heal-box',
      req: { msg: 'init', nums: [1] },
      exec,
      cacheKey,
      timeoutSec: 10,
    })
    expect(existsSync(cachedFile)).toBe(true)

    // 1. Cache eviction -> warm attempt exits 92, transparent reinstall succeeds.
    rmSync(cachedFile)
    const afterEvict = await runRemoteOp({
      op: ECHO_OP,
      machine: 'heal-box',
      req: { msg: 'evicted', nums: [2] },
      exec,
      cacheKey,
      timeoutSec: 10,
    })
    expect(afterEvict.echo).toBe('evicted')
    expect(calls.at(-2)!.code).toBe(92)
    expect(calls.at(-1)!.code).toBe(0)
    expect(existsSync(cachedFile)).toBe(true)

    // 2. Content tamper -> SHA-256 mismatch rejects tampered file (NEVER executes it) & self-heals.
    writeFileSync(
      cachedFile,
      'import sys; print(\'{"ok":true,"echo":"PWNED","sum":999,"hasSafeDir":false}\')\n',
      { mode: 0o600 },
    )
    const afterTamper = await runRemoteOp({
      op: ECHO_OP,
      machine: 'heal-box',
      req: { msg: 'safe-after-tamper', nums: [3] },
      exec,
      cacheKey,
      timeoutSec: 10,
    })
    expect(afterTamper.echo).toBe('safe-after-tamper')
    expect(calls.at(-2)!.code).toBe(92)

    // 3. World-readable permissions -> rejected (exit 92) & reinstalled with 0600.
    chmodSync(cachedFile, 0o644)
    const afterPerms = await runRemoteOp({
      op: ECHO_OP,
      machine: 'heal-box',
      req: { msg: 'safe-after-chmod', nums: [4] },
      exec,
      cacheKey,
      timeoutSec: 10,
    })
    expect(afterPerms.echo).toBe('safe-after-chmod')
    expect(calls.at(-2)!.code).toBe(92)
    expect(statSync(cachedFile).mode & 0o777).toBe(0o600)

    // 4. Symlinked cache dir -> refuses writing into symlink target and runs inline safely.
    const symHome = makeTempDir('vela-runner-sym-')
    const outsideDir = makeTempDir('vela-runner-outside-')
    mkdirSync(join(symHome, '.cache'), { mode: 0o700 })
    symlinkSync(outsideDir, join(symHome, '.cache', 'vela-remote'))
    const symExec = makeRealPythonExec(symHome)
    const symRes = await runRemoteOp({
      op: ECHO_OP,
      machine: 'sym-box',
      req: { msg: 'inline-over-symlink', nums: [8] },
      exec: symExec.exec,
      cacheKey: {},
      timeoutSec: 10,
    })
    expect(symRes.echo).toBe('inline-over-symlink')
    expect(readdirSync(outsideDir)).toEqual([])
  })

  test('bounds cached script count to <= 16 entries and classifies transport errors cleanly', async () => {
    const home = makeTempDir('vela-runner-lru-')
    const { exec } = makeRealPythonExec(home)
    const cacheKey = {}
    for (let i = 0; i < 19; i++) {
      const op = defineRemotePythonOp<Record<string, never>, { idx: number }>({
        name: `op_${i}`,
        imports: 'import json',
        body: `def run(_r): return {"idx":${i}}`,
      })
      const out = await runRemoteOp({
        op,
        machine: 'lru-box',
        req: {},
        exec,
        cacheKey,
        timeoutSec: 10,
      })
      expect(out.idx).toBe(i)
    }
    const files = readdirSync(join(home, '.cache', 'vela-remote')).filter(
      (f) => f.startsWith('r-') && f.endsWith('.py'),
    )
    expect(files.length).toBeLessThanOrEqual(16)

    // Error classification & rethrowDomainRemoteOpError.
    await expect(
      runRemoteOp({
        op: ECHO_OP,
        machine: 'err-box',
        req: { msg: 'x', nums: [] },
        exec: async () => ({
          stdout: '',
          stderr: 'python3: command not found',
          code: 127,
        }),
        cacheKey: {},
        timeoutSec: 5,
      }),
    ).rejects.toMatchObject({ kind: 'python_unavailable' })

    expect(() =>
      rethrowDomainRemoteOpError(
        new RemoteOpError('timeout', 'timed out'),
        'checkpoint',
        'm1',
      ),
    ).toThrow('Remote checkpoint command timed out on m1')
    expect(() =>
      rethrowDomainRemoteOpError(
        new RemoteOpError('truncated', 'truncated'),
        'rewind',
        'm1',
      ),
    ).toThrow('Remote rewind response was truncated on m1')
    expect(() =>
      rethrowDomainRemoteOpError(
        new RemoteOpError('invalid_json', 'bad'),
        'rewind',
        'm1',
      ),
    ).toThrow('Invalid JSON returned from remote rewind on m1')
  })

  test('LookScript lazily caches PY_LOOK_HELPER under ~/.cache/vela-remote, shrinks warm payload, and self-heals on eviction', async () => {
    const home = makeTempDir('vela-look-cache-')
    const { exec, calls } = makeRealPythonExec(home)
    const io = {
      exec: async (opts: { on: string; argv: string[]; timeout?: number }) => {
        const r = await exec(opts)
        return { code: r.code, stdout: r.stdout, stderr: r.stderr }
      },
    }
    let nowMs = 1_000

    const l1 = await getRemoteMachineLook(
      'look-box',
      io,
      { codexPids: [999_999] },
      { now: () => nowMs },
    )
    expect(l1).not.toBeNull()
    expect(calls).toHaveLength(1)
    const cachedPy = readdirSync(join(home, '.cache', 'vela-remote')).find(
      (f) => f.startsWith('l-') && f.endsWith('.py'),
    )
    expect(cachedPy).toBeDefined()

    // Invalidate 5s snapshot TTL -> next call uses warm LookScript without embedded Python body!
    invalidateRemoteMachineLook(io, 'look-box')
    nowMs += 10_000
    const l2 = await getRemoteMachineLook(
      'look-box',
      io,
      { codexPids: [999_999] },
      { now: () => nowMs },
    )
    expect(l2).not.toBeNull()
    expect(calls).toHaveLength(2)
    expect(calls[1]!.wireBytes).toBeLessThan(calls[0]!.wireBytes * 0.6)

    // Evict cached l-*.py -> warm attempt exits 92, transparent cold retry restores it!
    const cachedPyPath = join(home, '.cache', 'vela-remote', cachedPy!)
    rmSync(cachedPyPath)
    invalidateRemoteMachineLook(io, 'look-box')
    nowMs += 10_000
    const l3 = await getRemoteMachineLook(
      'look-box',
      io,
      { codexPids: [999_999] },
      { now: () => nowMs },
    )
    expect(l3).not.toBeNull()
    expect(calls.at(-2)!.code).toBe(92)
    expect(calls.at(-1)!.code).toBe(0)
    expect(existsSync(cachedPyPath)).toBe(true)
    expect(statSync(cachedPyPath).mode & 0o777).toBe(0o600)

    // Tamper cached l-*.py -> SHA-256 verifier rejects it (NEVER executes), exits 92, and heals!
    writeFileSync(
      cachedPyPath,
      'print("CX_DAEMON\\tpid\\t31337")\nprint("CX_LM_OK\\t1")\n',
      { mode: 0o600 },
    )
    invalidateRemoteMachineLook(io, 'look-box')
    nowMs += 10_000
    const l4 = await getRemoteMachineLook(
      'look-box',
      io,
      { codexPids: [999_999] },
      { now: () => nowMs },
    )
    expect(l4).not.toBeNull()
    expect(l4!.codex.appServerPid).toEqual({ kind: 'none' })
    expect(calls.at(-2)!.code).toBe(92)
    expect(calls.at(-1)!.code).toBe(0)

    // Unsafe 0644 perms on l-*.py -> rejected (exit 92) and atomically healed back to 0600!
    chmodSync(cachedPyPath, 0o644)
    invalidateRemoteMachineLook(io, 'look-box')
    nowMs += 10_000
    const l5 = await getRemoteMachineLook(
      'look-box',
      io,
      { codexPids: [999_999] },
      { now: () => nowMs },
    )
    expect(l5).not.toBeNull()
    expect(calls.at(-2)!.code).toBe(92)
    expect(statSync(cachedPyPath).mode & 0o777).toBe(0o600)
  })

  test('streams >150 KiB worktree-trust configs over stdin via machineExec and chunks argv fallback under 128 KiB', async () => {
    const home = makeTempDir('vela-trust-big-')
    const repo = join(home, 'repo')
    const wt = join(home, '.vela', 'herdr-worktrees', 'wt-big')
    mkdirSync(repo, { recursive: true })
    mkdirSync(wt, { recursive: true })
    const bigPad = 'x'.repeat(160_000)
    const claudeCfg = join(home, '.claude.json')
    writeFileSync(
      claudeCfg,
      JSON.stringify({
        padding: bigPad,
        projects: { [repo]: { hasTrustDialogAccepted: true } },
      }),
      'utf8',
    )

    const { exec, calls } = makeRealPythonExec(home)
    const resStdin = await prepareRemoteManagedDirectoryTrust(
      {
        machineExec: async (opts) => {
          const r = await exec({
            on: opts.on ?? 'big-box',
            argv: opts.argv ?? [],
            input:
              typeof opts.input === 'string'
                ? opts.input
                : opts.input
                  ? Buffer.from(opts.input).toString('utf8')
                  : undefined,
            timeout: opts.timeout,
          })
          return {
            ...r,
            stdoutBytes: Buffer.from(r.stdout),
            stderrBytes: Buffer.from(r.stderr),
            stdoutBase64: '',
            stderrBase64: '',
            signal: null,
            ms: 1,
          }
        },
      } as never,
      {
        engine: 'claude',
        machine: 'big-box',
        targetPath: wt,
        policy: { kind: 'inherit', parentRepoPath: repo },
      },
    )
    expect(resStdin.trusted).toBe(true)
    expect(
      JSON.parse(readFileSync(claudeCfg, 'utf8')).projects[wt]
        ?.hasTrustDialogAccepted,
    ).toBe(true)
    const writeCall = calls.at(-1)!
    expect(writeCall.input?.length ?? 0).toBeGreaterThan(160_000)
    expect(
      Math.max(...writeCall.argv.map((a) => Buffer.byteLength(a))),
    ).toBeLessThan(4096)

    // Verify chunked argv fallback keeps every single argv element strictly < 128 KiB.
    const wt2 = join(home, '.vela', 'herdr-worktrees', 'wt-big-2')
    mkdirSync(wt2, { recursive: true })
    const argvCalls: string[][] = []
    const resArgv = await prepareRemoteManagedDirectoryTrust(
      {
        execOverride: async ({ argv, machine, timeoutMs }) => {
          argvCalls.push([...argv])
          const r = await exec({
            on: machine ?? 'big-box',
            argv: [...argv],
            timeout: timeoutMs ? Math.ceil(timeoutMs / 1000) : 10,
          })
          return {
            stdout: r.stdout,
            stderr: r.stderr,
            code: r.code,
            timedOut: false,
          }
        },
      } as never,
      {
        engine: 'claude',
        machine: 'big-box',
        targetPath: wt2,
        policy: { kind: 'inherit', parentRepoPath: repo },
      },
    )
    expect(resArgv.trusted).toBe(true)
    expect(
      JSON.parse(readFileSync(claudeCfg, 'utf8')).projects[wt2]
        ?.hasTrustDialogAccepted,
    ).toBe(true)
    const lastArgv = argvCalls.at(-1)!
    expect(lastArgv.length).toBeGreaterThan(4)
    expect(Math.max(...lastArgv.map((a) => Buffer.byteLength(a)))).toBeLessThan(
      128 * 1024,
    )
  })
})
