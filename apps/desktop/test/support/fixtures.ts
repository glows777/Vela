/**
 * Shared Desktop test fixtures for temporary directories, Herdr terminals/snapshots,
 * transcript IO/exec stubs, Projects records/threads/messages, git repos, and polling.
 */

import { execFileSync, spawn } from 'node:child_process'
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { RemoteCheckpointExecFn } from '../../src/main/herdr/checkpoints-remote.ts'
import type { TranscriptIO } from '../../src/main/herdr/parsers/types.ts'
import type { Message } from '../../src/shared/bridge.ts'
import type {
  HerdrExecOptions,
  HerdrExecResult,
  HerdrMachineExecResult,
  HerdrSnapshot,
  HerdrTerminal,
  HerdrTranscriptState,
} from '../../src/shared/herdr.ts'
import type {
  ProjectRecord,
  ProjectThreadRef,
} from '../../src/shared/projects.ts'

export interface MakeTempDirOptions {
  realpath?: boolean
  nativeRealpath?: boolean
  baseDir?: string
}

export interface TempDirTracker {
  makeTempDir(prefix?: string, opts?: MakeTempDirOptions): string
  makeShortTempDir(prefix?: string): string
  cleanup(): void
}

function resolveTempDir(raw: string, opts?: MakeTempDirOptions): string {
  if (opts?.nativeRealpath) return (realpathSync.native ?? realpathSync)(raw)
  if (opts?.realpath) return realpathSync(raw)
  return raw
}

/** Creates an isolated temporary directory tracker for `afterEach(() => dirs.cleanup())`. */
export function createTempDirTracker(): TempDirTracker {
  const dirs: string[] = []
  return {
    makeTempDir(prefix = 'vela-desktop-test-', opts?: MakeTempDirOptions) {
      const raw = mkdtempSync(join(opts?.baseDir ?? tmpdir(), prefix))
      const dir = resolveTempDir(raw, opts)
      dirs.push(dir)
      return dir
    },
    makeShortTempDir(prefix = 'vp-') {
      const dir = mkdtempSync(join('/tmp', prefix))
      dirs.push(dir)
      return dir
    },
    cleanup() {
      for (const dir of dirs.splice(0)) {
        rmSync(dir, { recursive: true, force: true })
      }
    },
  }
}

export function makeTrackedTempDir(
  dirs: string[],
  prefix = 'vela-desktop-test-',
  opts?: MakeTempDirOptions,
): string {
  const raw = mkdtempSync(join(opts?.baseDir ?? tmpdir(), prefix))
  const dir = resolveTempDir(raw, opts)
  dirs.push(dir)
  return dir
}

export function cleanupTrackedTempDirs(dirs: string[]): void {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
}

export interface CleanupStack {
  track(fn: () => Promise<void> | void): void
  flush(): Promise<void>
}

/** LIFO async/sync teardown stack for `afterEach(() => cleanups.flush())`. */
export function createCleanupStack(): CleanupStack {
  const fns: Array<() => Promise<void> | void> = []
  return {
    track(fn) {
      fns.push(fn)
    },
    async flush() {
      for (const fn of fns.splice(0).reverse()) {
        await fn()
      }
    },
  }
}

/**
 * Builds a canonical `HerdrTerminal` fixture. Accepts either `(overrides)` or
 * `(address, overrides)` and automatically infers `machine` from `<machine>/<id>`.
 */
export function makeTerminal(
  addressOrOverrides?: string | Partial<HerdrTerminal>,
  maybeOverrides: Partial<HerdrTerminal> = {},
): HerdrTerminal {
  const overrides: Partial<HerdrTerminal> =
    typeof addressOrOverrides === 'string'
      ? { address: addressOrOverrides, ...maybeOverrides }
      : (addressOrOverrides ?? {})
  const address = overrides.address ?? 't1'
  const slash = address.indexOf('/')
  const inferredMachine = slash > 0 ? address.slice(0, slash) : null
  const engine = overrides.engine !== undefined ? overrides.engine : 'claude'
  const cwd = overrides.cwd ?? '/fixture/vela-app'
  const argv = overrides.argv ?? (engine ? [engine] : ['claude'])
  return {
    address,
    machine:
      overrides.machine !== undefined ? overrides.machine : inferredMachine,
    engine,
    name: null,
    title: address,
    labels: {},
    argv,
    cwd,
    state: 'live',
    created_ms: 1_700_000_000_000,
    finished_ms: null,
    pid: 1001,
    parent: null,
    cols: 120,
    rows: 40,
    keep: true,
    reason: null,
    exit_code: null,
    signal: null,
    turn: 1,
    reported: true,
    status: {
      state: 'idle',
      app: engine === 'claude' ? 'claude-code' : engine,
    },
    status_ms: 1_700_000_010_000,
    records: {},
    foreground: null,
    first_message: null,
    template: null,
    identity: `id-${address}`,
    ...overrides,
  }
}

/**
 * Builds a canonical connected `HerdrSnapshot` fixture. Accepts either
 * `(terminals, overrides)` or `(overrides)`.
 */
export function makeSnapshot(
  terminalsOrOverrides: HerdrTerminal[] | Partial<HerdrSnapshot> = [],
  overrides: Partial<HerdrSnapshot> = {},
): HerdrSnapshot {
  const baseOverrides: Partial<HerdrSnapshot> = Array.isArray(
    terminalsOrOverrides,
  )
    ? { terminals: terminalsOrOverrides, ...overrides }
    : terminalsOrOverrides
  return {
    connection: 'connected',
    socketPath: '/tmp/vela-test-hc.sock',
    version: '0.1.24',
    coreName: 'local',
    features: ['automatic_input'],
    terminals: [],
    machines: [],
    docs: {},
    templates: [],
    herdrAppAvailable: false,
    sessionTitles: {},
    ...baseOverrides,
  }
}

/** Builds a single-space `HerdrSnapshot['docs']` document mapping for renderer UI tests. */
export function makeLocalSpaceDocs(
  terminals: string[],
  opts: {
    spaceId?: string
    spaceName?: string
    folder?: string
    tabId?: string
    tabName?: string
  } = {},
): HerdrSnapshot['docs'] {
  return {
    '': {
      machine: null,
      version: 1,
      spaces: [
        {
          id: opts.spaceId ?? 'sp-vela',
          name: opts.spaceName ?? 'vela-app',
          folder: opts.folder ?? '/fixture/vela-app',
          tabs: [
            {
              id: opts.tabId ?? 'tab-1',
              name: opts.tabName ?? 'Main',
              terminals,
            },
          ],
        },
      ],
    },
  }
}

/** Builds a canonical `ProjectRecord` fixture. Accepts `(overrides)` or `(slug, name, overrides)`. */
export function makeProject(
  slugOrOverrides?: string | Partial<ProjectRecord>,
  name?: string,
  maybeOverrides: Partial<ProjectRecord> = {},
): ProjectRecord {
  const now = Date.UTC(2026, 11, 27, 8, 0, 0)
  const overrides: Partial<ProjectRecord> =
    typeof slugOrOverrides === 'string'
      ? {
          slug: slugOrOverrides,
          id: `proj_${slugOrOverrides}`,
          ...(name !== undefined ? { name } : {}),
          ...maybeOverrides,
        }
      : (slugOrOverrides ?? {})
  const slug = overrides.slug ?? 'vela-core'
  return {
    schemaVersion: 1,
    id: overrides.id ?? `proj_${slug}`,
    slug,
    name: overrides.name ?? 'Vela Core',
    goal: 'Ship Projects cleanly',
    repos: [
      {
        id: 'repo-1',
        path: '/Users/dev/codes/Vela',
        machine: null,
        defaultBranch: 'main',
      },
    ],
    engineDefaults: {
      coordinator: { engine: 'claude', model: 'sonnet-4' },
      defaultThread: { engine: 'codex', model: 'gpt-5.4' },
    },
    useAccountMemory: true,
    p2pEnabled: true,
    autoSleepIdleThreads: true,
    worktreeSetupScript: '',
    pinned: false,
    archived: false,
    mainTerminalAddress: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  }
}

/** Builds a canonical `ProjectThreadRef` fixture. Accepts `(overrides)` or `(id, overrides)`. */
export function makeThread(
  idOrOverrides?: string | Partial<ProjectThreadRef>,
  maybeOverrides: Partial<ProjectThreadRef> = {},
): ProjectThreadRef {
  const now = Date.UTC(2026, 11, 27, 8, 5, 0)
  const overrides: Partial<ProjectThreadRef> =
    typeof idOrOverrides === 'string'
      ? { id: idOrOverrides, ...maybeOverrides }
      : (idOrOverrides ?? {})
  const id = overrides.id ?? 'th-1'
  return {
    id,
    title: 'Implement core feature',
    terminalAddress: `t-${id}`,
    machine: null,
    engine: 'codex',
    status: 'working',
    pinned: false,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  }
}

/** Builds a canonical `Message` fixture. Accepts `(overrides)` or `(id, overrides)`. */
export function makeMessage(
  idOrOverrides?: string | Partial<Message>,
  maybeOverrides: Partial<Message> = {},
): Message {
  const overrides: Partial<Message> =
    typeof idOrOverrides === 'string'
      ? { id: idOrOverrides, ...maybeOverrides }
      : (idOrOverrides ?? {})
  return {
    id: overrides.id ?? 'm-1',
    sessionId: 's-test',
    role: 'assistant',
    text: '',
    createdAt: '2026-12-20T10:00:00.000Z',
    ...overrides,
  }
}

/** Builds a local-only `TranscriptIO` stub for parser/transcript unit tests. */
export function makeLocalIO(homeDir: string): TranscriptIO {
  return {
    homeDir,
    isLocal: (on) => on === null || on === '',
    exec: async () => ({ code: 1, stdout: '', stderr: 'not remote' }),
    readLines: async () => ({
      text: '',
      lines: 0,
      first: 1,
      last: 0,
      eof: true,
    }),
  }
}

/** Builds a `HerdrMachineExecResult` fixture. */
export function makeExecResult(
  stdout = '',
  stderr = '',
  code = 0,
): HerdrMachineExecResult {
  return { code, stdout, stderr }
}

/** Builds a full `HerdrExecResult` fixture (with byte buffers and base64 fields). */
export function makeHerdrExecResult(
  overrides: Partial<HerdrExecResult> = {},
): HerdrExecResult {
  const stdout = overrides.stdout ?? ''
  const stderr = overrides.stderr ?? ''
  const stdoutBytes =
    overrides.stdoutBytes ?? new Uint8Array(Buffer.from(stdout, 'utf8'))
  const stderrBytes =
    overrides.stderrBytes ?? new Uint8Array(Buffer.from(stderr, 'utf8'))
  return {
    stdout,
    stderr,
    stdoutBytes,
    stderrBytes,
    stdoutBase64:
      overrides.stdoutBase64 ?? Buffer.from(stdoutBytes).toString('base64'),
    stderrBase64:
      overrides.stderrBase64 ?? Buffer.from(stderrBytes).toString('base64'),
    code: 0,
    signal: null,
    truncated: false,
    timed_out: false,
    ms: 1,
    ...overrides,
  }
}

/** Builds a canonical `HerdrTranscriptState<Message>` fixture. */
export function makeTranscriptState(
  terminal: string,
  overrides: Partial<HerdrTranscriptState<Message>> = {},
): HerdrTranscriptState<Message> {
  const messages = overrides.messages ?? []
  return {
    terminal,
    binding: { kind: 'pending', engine: 'claude' },
    messages,
    hasEarlier: false,
    totalLines: messages.length,
    ...overrides,
  }
}

/** Spawns real local python/shell commands with `HOME = remoteHome` to test remote Herdr exec paths. */
export function createRealPythonMachineExec(remoteHome: string): {
  machineExec: RemoteCheckpointExecFn
  calls: HerdrExecOptions[]
} {
  const calls: HerdrExecOptions[] = []
  const machineExec: RemoteCheckpointExecFn = (opts) => {
    calls.push(opts)
    return new Promise<HerdrExecResult>((resolvePromise, reject) => {
      const argv = opts.argv ?? []
      if (argv.length === 0) {
        reject(new Error('machineExec requires argv'))
        return
      }
      const started = Date.now()
      const child = spawn(argv[0]!, argv.slice(1), {
        cwd: opts.cwd,
        env: { ...process.env, ...(opts.env ?? {}), HOME: remoteHome },
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      const stdoutChunks: Buffer[] = []
      const stderrChunks: Buffer[] = []
      let timedOut = false
      const timer =
        opts.timeout && opts.timeout > 0
          ? setTimeout(() => {
              timedOut = true
              child.kill('SIGKILL')
            }, opts.timeout * 1000)
          : null
      child.stdout.on('data', (chunk: Buffer) => stdoutChunks.push(chunk))
      child.stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk))
      child.on('error', (err) => {
        if (timer) clearTimeout(timer)
        reject(err)
      })
      child.on('close', (code, signal) => {
        if (timer) clearTimeout(timer)
        const stdoutBytes = Buffer.concat(stdoutChunks)
        const stderrBytes = Buffer.concat(stderrChunks)
        resolvePromise({
          stdout: stdoutBytes.toString('utf8'),
          stderr: stderrBytes.toString('utf8'),
          stdoutBytes,
          stderrBytes,
          stdoutBase64: stdoutBytes.toString('base64'),
          stderrBase64: stderrBytes.toString('base64'),
          code,
          signal: signal ? 9 : null,
          truncated: false,
          timed_out: timedOut,
          ms: Date.now() - started,
        })
      })
      if (opts.input !== undefined) child.stdin.write(opts.input)
      child.stdin.end()
    })
  }
  return { machineExec, calls }
}

/** Builds a local Herdr `WorkspaceResolverDeps` backed by one synthetic local terminal at `cwd`. */
export function makeLocalWorkspaceResolverDeps(
  cwd: string,
  address = 'local-1',
) {
  const terminal = makeTerminal({ address, machine: null, cwd })
  const client = {
    getSnapshot: () => makeSnapshot([terminal]),
    get: async (requested: string) => {
      if (requested !== address) {
        throw new Error(`Unknown terminal: ${requested}`)
      }
      return terminal
    },
    machineExec: async () => {
      throw new Error('Unexpected remote machineExec for local workspace')
    },
  }
  return {
    getHerdrClient: () => client,
  }
}

/** Initializes a minimal local git repository with an initial commit on `branch`. */
export function initGitRepo(
  dir: string,
  opts: {
    branch?: string
    readmeContent?: string
    commitMessage?: string
  } = {},
): string {
  const branch = opts.branch ?? 'main'
  mkdirSync(dir, { recursive: true })
  execFileSync('git', ['init', '-q', '-b', branch], {
    cwd: dir,
    stdio: 'pipe',
  })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], {
    cwd: dir,
    stdio: 'pipe',
  })
  execFileSync('git', ['config', 'user.name', 'Test User'], {
    cwd: dir,
    stdio: 'pipe',
  })
  writeFileSync(
    join(dir, 'README.md'),
    opts.readmeContent ?? '# test repo\n',
    'utf8',
  )
  execFileSync('git', ['add', 'README.md'], { cwd: dir, stdio: 'pipe' })
  execFileSync('git', ['commit', '-q', '-m', opts.commitMessage ?? 'init'], {
    cwd: dir,
    stdio: 'pipe',
  })
  return realpathSync(dir)
}

/** Creates a tracked temp directory and initializes a local git repository in it. */
export function initTempGitRepo(
  tracker: TempDirTracker,
  prefix = 'vela-git-repo-',
  opts?: Parameters<typeof initGitRepo>[1],
): string {
  return initGitRepo(tracker.makeTempDir(prefix), opts)
}

/** Polls `predicate` until truthy or fails loudly after `timeoutMs`. */
export async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  labelOrTimeout: string | number = 'condition',
  timeoutMs = 8_000,
  intervalMs = 25,
): Promise<void> {
  const effectiveTimeout =
    typeof labelOrTimeout === 'number' ? labelOrTimeout : timeoutMs
  const label =
    typeof labelOrTimeout === 'string' ? labelOrTimeout : 'condition'
  const deadline = Date.now() + effectiveTimeout
  while (Date.now() < deadline) {
    if (await predicate()) return
    await Bun.sleep(intervalMs)
  }
  if (await predicate()) return
  throw new Error(
    `Timed out waiting for: ${label} (after ${effectiveTimeout}ms)`,
  )
}

/** Polls `predicate` until it returns a truthy value (not `false`/`null`/`undefined`). */
export async function waitForValue<T>(
  predicate: () =>
    | T
    | false
    | null
    | undefined
    | Promise<T | false | null | undefined>,
  labelOrTimeout: string | number = 'value',
  timeoutMs = 8_000,
  intervalMs = 25,
): Promise<T> {
  const effectiveTimeout =
    typeof labelOrTimeout === 'number' ? labelOrTimeout : timeoutMs
  const label = typeof labelOrTimeout === 'string' ? labelOrTimeout : 'value'
  const deadline = Date.now() + effectiveTimeout
  while (Date.now() < deadline) {
    const value = await predicate()
    if (value !== false && value !== null && value !== undefined) return value
    await Bun.sleep(intervalMs)
  }
  const finalValue = await predicate()
  if (finalValue !== false && finalValue !== null && finalValue !== undefined) {
    return finalValue
  }
  throw new Error(
    `Timed out waiting for: ${label} (after ${effectiveTimeout}ms)`,
  )
}
