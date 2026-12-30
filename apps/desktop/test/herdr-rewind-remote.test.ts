import { afterEach, describe, expect, test } from 'bun:test'
import { execFileSync, spawn } from 'node:child_process'
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { branchHerdrSession } from '../src/main/herdr/branch.ts'
import { HerdrCheckpointStore } from '../src/main/herdr/checkpoints.ts'
import type { RemoteCheckpointExecFn } from '../src/main/herdr/checkpoints-remote.ts'
import type { SessionBinding } from '../src/main/herdr/parsers/types.ts'
import {
  type HerdrRewindClient,
  HerdrRewindService,
} from '../src/main/herdr/rewind.ts'
import {
  createHerdrRuntime,
  type HerdrRuntime,
} from '../src/main/herdr/runtime.ts'
import {
  HERDR_SPACE_LABEL,
  type HerdrExecOptions,
  type HerdrExecResult,
  type HerdrRunInput,
  type HerdrSnapshot,
  type HerdrTerminal,
} from '../src/shared/herdr.ts'
import {
  FakeHerdrCore,
  makeTerminalRecord,
  waitFor,
} from './herdr-fake-core.ts'

const tempDirs: string[] = []
const activeCores: FakeHerdrCore[] = []
const activeRuntimes: HerdrRuntime[] = []

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  tempDirs.push(dir)
  return dir
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test User',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test User',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      GIT_TERMINAL_PROMPT: '0',
    },
  }).trim()
}

function createGitRepo(): string {
  const repo = makeTempDir('vela-remote-rw-repo-')
  git(repo, ['init', '-q', '-b', 'main'])
  writeFileSync(join(repo, 'app.ts'), 'export const version = 1\n', 'utf8')
  git(repo, ['add', '.'])
  git(repo, ['commit', '-q', '-m', 'init'])
  return repo
}

function createRealPythonMachineExec(remoteHome: string): {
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
      child.stdout.on('data', (chunk: Buffer) => stdoutChunks.push(chunk))
      child.stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk))
      child.on('error', reject)
      child.on('close', (code, signal) => {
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
          timed_out: false,
          ms: Date.now() - started,
        })
      })
      if (opts.input !== undefined) child.stdin.write(opts.input)
      child.stdin.end()
    })
  }
  return { machineExec, calls }
}

function writeClaudeFile(remoteHome: string, sid: string) {
  const dir = join(remoteHome, '.claude', 'projects', '-srv-repo')
  mkdirSync(dir, { recursive: true })
  const abs = join(dir, `${sid}.jsonl`)
  const rel = `.claude/projects/-srv-repo/${sid}.jsonl`
  const lines = [
    JSON.stringify({
      type: 'user',
      uuid: 'u-1',
      sessionId: sid,
      timestamp: '2026-12-20T10:00:00.000Z',
      message: { role: 'user', content: 'First prompt' },
    }),
    JSON.stringify({
      type: 'assistant',
      uuid: 'a-1',
      parentUuid: 'u-1',
      sessionId: sid,
      timestamp: '2026-12-20T10:00:10.000Z',
      message: {
        id: 'msg_1',
        role: 'assistant',
        content: [
          { type: 'text', text: 'First answer' },
          {
            type: 'tool_use',
            id: 'tu_1',
            name: 'Edit',
            input: { file_path: 'app.ts', old_string: '1', new_string: '2' },
          },
        ],
      },
    }),
    JSON.stringify({
      type: 'user',
      uuid: 'u-2',
      parentUuid: 'a-1',
      sessionId: sid,
      timestamp: '2026-12-20T10:01:00.000Z',
      message: { role: 'user', content: 'Second prompt' },
    }),
    JSON.stringify({
      type: 'assistant',
      uuid: 'a-2',
      parentUuid: 'u-2',
      sessionId: sid,
      timestamp: '2026-12-20T10:01:10.000Z',
      message: {
        id: 'msg_2',
        role: 'assistant',
        content: [{ type: 'text', text: 'Second answer' }],
      },
    }),
  ]
  writeFileSync(abs, `${lines.join('\n')}\n`, 'utf8')
  return { abs, rel }
}

function writeCodexFile(remoteHome: string, sid: string) {
  const dir = join(remoteHome, '.codex', 'sessions', '2026', '12', '20')
  mkdirSync(dir, { recursive: true })
  const name = `rollout-2026-12-20T10-00-00-${sid}.jsonl`
  const abs = join(dir, name)
  const rel = `.codex/sessions/2026/12/20/${name}`
  const lines = [
    JSON.stringify({
      type: 'session_meta',
      timestamp: '2026-12-20T10:00:00.000Z',
      payload: { id: sid, cwd: '/srv/repo' },
    }),
    JSON.stringify({
      type: 'event_msg',
      timestamp: '2026-12-20T10:00:02.000Z',
      payload: { type: 'user_message', message: 'Codex turn 1' },
    }),
    JSON.stringify({
      type: 'response_item',
      timestamp: '2026-12-20T10:00:05.000Z',
      payload: {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'Codex reply 1' }],
      },
    }),
    JSON.stringify({
      type: 'event_msg',
      timestamp: '2026-12-20T10:01:01.000Z',
      payload: { type: 'user_message', message: 'Codex turn 2' },
    }),
    JSON.stringify({
      type: 'response_item',
      timestamp: '2026-12-20T10:01:05.000Z',
      payload: {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'Codex reply 2' }],
      },
    }),
  ]
  writeFileSync(abs, `${lines.join('\n')}\n`, 'utf8')
  return { abs, rel }
}

function writePiFile(remoteHome: string, sid: string) {
  const dir = join(remoteHome, '.pi', 'agent', 'sessions', '--srv-repo--')
  mkdirSync(dir, { recursive: true })
  const name = `2026-12-20T10-00-00-000Z_${sid}.jsonl`
  const abs = join(dir, name)
  const rel = `.pi/agent/sessions/--srv-repo--/${name}`
  const lines = [
    JSON.stringify({
      type: 'session',
      version: 3,
      id: sid,
      timestamp: '2026-12-20T10:00:00.000Z',
      cwd: '/srv/repo',
    }),
    JSON.stringify({
      type: 'message',
      id: 'e1',
      parentId: null,
      timestamp: '2026-12-20T10:00:01.000Z',
      message: { role: 'user', content: 'Pi turn 1' },
    }),
    JSON.stringify({
      type: 'message',
      id: 'e2',
      parentId: 'e1',
      timestamp: '2026-12-20T10:00:05.000Z',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'Pi reply 1' }],
      },
    }),
    JSON.stringify({
      type: 'message',
      id: 'e3',
      parentId: 'e2',
      timestamp: '2026-12-20T10:01:00.000Z',
      message: { role: 'user', content: 'Pi turn 2' },
    }),
    JSON.stringify({
      type: 'message',
      id: 'e4',
      parentId: 'e3',
      timestamp: '2026-12-20T10:01:05.000Z',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'Pi reply 2' }],
      },
    }),
  ]
  writeFileSync(abs, `${lines.join('\n')}\n`, 'utf8')
  return { abs, rel }
}

function writeAgyFile(remoteHome: string, sid: string) {
  const dir = join(
    remoteHome,
    '.gemini',
    'antigravity-cli',
    'brain',
    sid,
    '.system_generated',
    'logs',
  )
  mkdirSync(dir, { recursive: true })
  const abs = join(dir, 'transcript.jsonl')
  const rel = `.gemini/antigravity-cli/brain/${sid}/.system_generated/logs/transcript.jsonl`
  const lines = [
    JSON.stringify({
      type: 'USER_INPUT',
      step_index: 1,
      status: 'DONE',
      created_at: '2026-12-20T10:00:00.000Z',
      content: '<USER_REQUEST>Agy remote turn 1</USER_REQUEST>',
    }),
    JSON.stringify({
      type: 'PLANNER_RESPONSE',
      step_index: 2,
      status: 'DONE',
      created_at: '2026-12-20T10:00:10.000Z',
      content: 'Agy remote reply 1',
    }),
    JSON.stringify({
      type: 'USER_INPUT',
      step_index: 3,
      status: 'DONE',
      created_at: '2026-12-20T10:01:00.000Z',
      content: '<USER_REQUEST>Agy remote turn 2</USER_REQUEST>',
    }),
    JSON.stringify({
      type: 'PLANNER_RESPONSE',
      step_index: 4,
      status: 'DONE',
      created_at: '2026-12-20T10:01:10.000Z',
      content: 'Agy remote reply 2',
    }),
  ]
  writeFileSync(abs, `${lines.join('\n')}\n`, 'utf8')
  return { abs, rel }
}

function makeRemoteTerminal(
  address: string,
  engine: string,
  cwd: string,
  overrides: Partial<HerdrTerminal> = {},
): HerdrTerminal {
  const now = Date.UTC(2026, 11, 20, 12, 0, 0)
  return {
    address,
    machine: 'devbox',
    engine,
    name: null,
    title: `${engine} remote`,
    labels: { [HERDR_SPACE_LABEL]: 'sp-remote' },
    argv: [engine],
    cwd,
    state: 'live',
    created_ms: now - 60_000,
    finished_ms: null,
    pid: 4200,
    parent: null,
    cols: 120,
    rows: 40,
    keep: true,
    reason: null,
    exit_code: null,
    signal: null,
    turn: 2,
    reported: true,
    status: { state: 'done', app: engine },
    status_ms: now - 1_000,
    records: {},
    foreground: null,
    first_message: null,
    template: null,
    identity: `id-${address}`,
    ...overrides,
  }
}

function createRemoteFakeClient(
  initialTerminals: HerdrTerminal[],
  machineExec: RemoteCheckpointExecFn,
  machines: HerdrSnapshot['machines'] = [
    {
      name: 'devbox',
      state: 'connected',
      version: '0.1.24',
      error: null,
      host: 'devbox.internal',
    },
  ],
) {
  let terminals = initialTerminals.map((t) => ({ ...t }))
  let seq = 1
  const runCalls: HerdrRunInput[] = []
  const killed: string[] = []
  const removed: string[] = []
  const sendCalls: Array<{ terminal: string; text: string }> = []
  const keyCalls: Array<{ terminal: string; keys: string[] }> = []
  const putCalls: Array<{ terminal: string; name: string }> = []
  let failRunOnce = false
  let readScreenHandler: (address: string) => Promise<{
    text: string
    complete: boolean
    how: string
    why: string | null
  }> = async () => ({ text: '', complete: true, how: 'screen', why: null })
  let onKeysHandler:
    | ((address: string, keys: string[]) => Promise<void> | void)
    | null = null

  const client: HerdrRewindClient & {
    setFailRunOnce(v: boolean): void
    setReadScreen(fn: typeof readScreenHandler): void
    setOnKeys(fn: typeof onKeysHandler): void
  } = {
    getSnapshot: () => ({
      connection: 'connected',
      socketPath: '/tmp/herdr-remote-test.sock',
      docs: {},
      terminals,
      templates: [],
      herdrAppAvailable: false,
      machines,
    }),
    machineExec,
    run: async (input) => {
      runCalls.push(input)
      if (failRunOnce) {
        failRunOnce = false
        throw new Error('simulated remote spawn failure')
      }
      const addr = `${input.on ?? 'local'}/t-spawned-${seq++}`
      const spawned = makeRemoteTerminal(
        addr,
        input.argv?.[0] ?? 'claude',
        input.cwd ?? '/tmp',
        {
          machine: input.on ?? null,
          argv: [...(input.argv ?? [])],
          labels: { ...(input.labels ?? {}) },
        },
      )
      terminals = [...terminals, spawned]
      return spawned
    },
    get: async (addr) => {
      const found = terminals.find((t) => t.address === addr)
      if (!found) throw new Error(`missing terminal ${addr}`)
      return found
    },
    label: async (addr, labels) => {
      terminals = terminals.map((t) =>
        t.address === addr ? { ...t, labels: { ...t.labels, ...labels } } : t,
      )
      return terminals.find((t) => t.address === addr)!
    },
    kill: async (addr) => {
      killed.push(addr)
      terminals = terminals.map((t) =>
        t.address === addr ? { ...t, state: 'finished' } : t,
      )
      return terminals.find((t) => t.address === addr)!
    },
    rm: async (addr) => {
      removed.push(addr)
      terminals = terminals.filter((t) => t.address !== addr)
    },
    interrupt: async (addr) => {
      terminals = terminals.map((t) =>
        t.address === addr
          ? { ...t, status: { state: 'done', app: t.engine } }
          : t,
      )
      return { outcome: 'sent', key: 'ctrl+c' }
    },
    put: async (terminal, name, dataBase64) => {
      putCalls.push({ terminal, name })
      return { path: `/tmp/remote-uploads/${name}`, bytes: dataBase64.length }
    },
    send: async (terminal, text) => {
      sendCalls.push({ terminal, text })
      return { turn: 3, started: true, status: 'working' }
    },
    keys: async (terminal, keys) => {
      keyCalls.push({ terminal, keys: [...keys] })
      await onKeysHandler?.(terminal, keys)
      return { turn: 3, status: 'idle' }
    },
    attach: async (opts) => ({
      terminal:
        terminals.find((t) => t.address === opts.terminal) ?? terminals[0]!,
      automaticInput: true,
      resizeNotifications: false,
      write: () => {},
      resize: () => {},
      focus: () => {},
      ack: () => {},
      flush: () => {},
      close: async () => {},
    }),
    readScreen: (addr) => readScreenHandler(addr),
    setFailRunOnce: (v) => {
      failRunOnce = v
    },
    setReadScreen: (fn) => {
      readScreenHandler = fn
    },
    setOnKeys: (fn) => {
      onKeysHandler = fn
    },
  }

  return { client, runCalls, killed, removed, sendCalls, keyCalls, putCalls }
}

afterEach(async () => {
  for (const rt of activeRuntimes.splice(0)) rt.dispose()
  for (const core of activeCores.splice(0)) await core.close()
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('End-to-end remote SSH Rewind, Resend, Branch & Runtime turn-edge checkpoints', () => {
  test('supports remote claude, codex, pi, agy; degrades non-git claude; refuses remote vela', async () => {
    const remoteHome = makeTempDir('vela-remote-e2e-home-')
    const localShadow = makeTempDir('vela-remote-e2e-localshadow-')
    const repo = createGitRepo()
    const nonGitDir = makeTempDir('vela-remote-e2e-nongit-')

    const claudeSid = '1111aaaa-1111-4111-8111-111111111111'
    const codexSid = '2222bbbb-2222-4222-8222-222222222222'
    const piSid = '3333cccc-3333-4333-8333-333333333333'
    const agySid = '4444dddd-4444-4444-8444-444444444444'

    const claude = writeClaudeFile(remoteHome, claudeSid)
    const codex = writeCodexFile(remoteHome, codexSid)
    const pi = writePiFile(remoteHome, piSid)
    const agy = writeAgyFile(remoteHome, agySid)

    let clock = Date.parse('2026-12-20T10:00:30.000Z')
    const { machineExec } = createRealPythonMachineExec(remoteHome)
    const checkpoints = new HerdrCheckpointStore({
      baseDir: localShadow,
      machineExec,
      now: () => clock,
    })

    await checkpoints.snapshot(repo, { force: true, machine: 'devbox' })
    writeFileSync(join(repo, 'app.ts'), 'export const version = 2\n', 'utf8')

    const agyFreshGit = createGitRepo()

    const terminals = [
      makeRemoteTerminal('devbox/t-claude', 'claude', repo),
      makeRemoteTerminal('devbox/t-claude-nongit', 'claude', nonGitDir),
      makeRemoteTerminal('devbox/t-codex', 'codex', repo),
      makeRemoteTerminal('devbox/t-pi', 'pi', repo),
      makeRemoteTerminal('devbox/t-agy-git', 'agy', agyFreshGit),
      makeRemoteTerminal('devbox/t-agy-nongit', 'agy', nonGitDir),
      makeRemoteTerminal('devbox/t-vela', 'vela', repo),
      makeRemoteTerminal('devbox/t-vela-pending', 'vela', repo),
      makeRemoteTerminal('devbox/t-vela-unbound', 'vela', repo),
    ]
    const fake = createRemoteFakeClient(terminals, machineExec)

    const bindings = new Map<string, SessionBinding>([
      [
        'devbox/t-claude',
        {
          kind: 'file',
          engine: 'claude',
          sessionId: claudeSid,
          path: claude.rel,
          source: 'pid',
        },
      ],
      [
        'devbox/t-claude-nongit',
        {
          kind: 'file',
          engine: 'claude',
          sessionId: claudeSid,
          path: claude.rel,
          source: 'pid',
        },
      ],
      [
        'devbox/t-codex',
        {
          kind: 'file',
          engine: 'codex',
          sessionId: codexSid,
          path: codex.rel,
          source: 'pid',
        },
      ],
      [
        'devbox/t-pi',
        {
          kind: 'file',
          engine: 'pi',
          sessionId: piSid,
          path: pi.rel,
          source: 'pid',
        },
      ],
      [
        'devbox/t-agy-git',
        {
          kind: 'file',
          engine: 'agy',
          sessionId: agySid,
          path: agy.rel,
          source: 'pid',
        },
      ],
      [
        'devbox/t-agy-nongit',
        {
          kind: 'file',
          engine: 'agy',
          sessionId: agySid,
          path: agy.rel,
          source: 'pid',
        },
      ],
      [
        'devbox/t-vela',
        {
          kind: 'vela-rpc',
          engine: 'vela',
          sessionId: 'vela-remote-1',
          source: 'label',
        },
      ],
      [
        'devbox/t-vela-pending',
        {
          kind: 'pending',
          engine: 'vela',
          reason: 'awaiting_transcript',
        },
      ],
      [
        'devbox/t-vela-unbound',
        {
          kind: 'unbound',
          engine: 'vela',
          reason: 'not_found',
        },
      ],
    ])

    const transcriptService = {
      resolveActiveBinding: async (address: string) => {
        const binding = bindings.get(address)
        return binding ? { binding, idMode: 'line' as const } : null
      },
      getTranscript: async () => {
        throw new Error('unused')
      },
      notifySent: () => {},
    }

    const service = new HerdrRewindService({
      client: fake.client,
      checkpoints,
      transcriptService,
      homeDir: remoteHome,
      sleep: (ms) =>
        new Promise((r) => {
          const timer = setTimeout(r, ms >= 800 ? 5_000 : Math.min(ms, 200))
          timer.unref?.()
        }),
      agyTiming: {
        sendEnterDelayMs: 0,
        openPollMs: 1,
        openTimeoutMs: 10,
        selectSettleMs: 0,
        confirmSettleMs: 0,
      },
      resendInitialSettleMs: 0,
    })

    // 1. Remote non-git Claude honestly degrades to `conversation` only.
    const nonGitClaude = await service.listRewindPoints(
      'devbox/t-claude-nongit',
    )
    expect(nonGitClaude.supported).toBe(true)
    expect(nonGitClaude.canRestoreCode).toBe(false)
    expect(nonGitClaude.points[1]!.modes).toEqual(['conversation'])

    // 2. Remote git Claude: list, preview, code restore, launch-failure orphan cleanup, and both with `on: 'devbox'`.
    const claudeInfo = await service.listRewindPoints('devbox/t-claude')
    expect(claudeInfo.supported).toBe(true)
    expect(claudeInfo.points[1]!.checkpointSource).toBe('git-shadow')
    const turn2Id = claudeInfo.points[1]!.id

    const preview = await service.previewRewind('devbox/t-claude', turn2Id)
    expect(preview.available).toBe(true)
    expect(preview.source).toBe('git-shadow')
    expect(preview.filesChanged).toBe(1)

    clock = Date.parse('2026-12-20T10:05:00.000Z')
    const codeOnly = await service.executeRewind({
      terminal: 'devbox/t-claude',
      messageId: turn2Id,
      mode: 'code',
    })
    expect(codeOnly.ok).toBe(true)
    expect(readFileSync(join(repo, 'app.ts'), 'utf8')).toBe(
      'export const version = 1\n',
    )

    const claudeProjDir = join(remoteHome, '.claude', 'projects', '-srv-repo')
    const filesBeforeFail = new Set(readdirSync(claudeProjDir))
    fake.client.setFailRunOnce(true)
    const failedLaunch = await service.executeRewind({
      terminal: 'devbox/t-claude',
      messageId: turn2Id,
      mode: 'conversation',
    })
    expect(failedLaunch.ok).toBe(false)
    expect(new Set(readdirSync(claudeProjDir))).toEqual(filesBeforeFail)

    writeFileSync(join(repo, 'app.ts'), 'export const version = 9\n', 'utf8')
    clock += 5_000
    const bothClaude = await service.executeRewind({
      terminal: 'devbox/t-claude',
      messageId: turn2Id,
      mode: 'both',
    })
    expect(bothClaude.ok).toBe(true)
    expect(fake.runCalls.at(-1)?.on).toBe('devbox')
    expect(readFileSync(join(repo, 'app.ts'), 'utf8')).toBe(
      'export const version = 1\n',
    )

    // 3. Remote Codex & Pi: rewindForResend + branchHerdrSession (`before`, `after`, `on: 'devbox'`).
    const codexInfo = await service.listRewindPoints('devbox/t-codex')
    const codexResend = await service.rewindForResend({
      terminal: 'devbox/t-codex',
      messageId: codexInfo.points[1]!.id,
      text: 'Retried remote codex',
      attachments: [
        {
          name: 'note.txt',
          mimeType: 'text/plain',
          dataBase64: Buffer.from('hi').toString('base64'),
          isImage: false,
        },
      ],
    })
    expect(codexResend.ok).toBe(true)
    expect(fake.runCalls.at(-1)?.on).toBe('devbox')
    expect(fake.putCalls.length).toBe(1)
    expect(fake.sendCalls.at(-1)?.text).toContain('Retried remote codex')

    const piInfo = await service.listRewindPoints('devbox/t-pi')
    const piBranchBefore = await branchHerdrSession(
      { client: fake.client, transcriptService, homeDir: remoteHome },
      {
        terminal: 'devbox/t-pi',
        messageId: piInfo.points[1]!.id,
        mode: 'before',
      },
    )
    expect(piBranchBefore.ok).toBe(true)
    if (piBranchBefore.ok) expect(piBranchBefore.text).toBe('Pi turn 2')
    expect(fake.runCalls.at(-1)?.on).toBe('devbox')

    const piBranchAfterAsst = await branchHerdrSession(
      { client: fake.client, transcriptService, homeDir: remoteHome },
      {
        terminal: 'devbox/t-pi',
        messageId: `pi:${piSid}:e2`,
        mode: 'after',
      },
    )
    expect(piBranchAfterAsst.ok).toBe(true)
    expect(fake.runCalls.at(-1)?.on).toBe('devbox')

    // 4. Remote Agy: both git and non-git offer ['both', 'conversation']; chat-only double-Esc works on non-git and git fallback preserves edits via remote shadow git; branch -> unsupported_agent.
    const agyGitInfo = await service.listRewindPoints('devbox/t-agy-git')
    expect(agyGitInfo.points[1]!.modes).toEqual(['both', 'conversation'])
    const agyNonGitInfo = await service.listRewindPoints('devbox/t-agy-nongit')
    expect(agyNonGitInfo.points[1]!.modes).toEqual(['both', 'conversation'])

    let pickerMode: 'none' | 'full' | 'chat-only' = 'none'
    let pickerCursor = 2
    let escArmed = false
    const rows = ['Agy remote turn 1', 'Agy remote turn 2', '(current)']
    fake.client.setOnKeys((addr, keys) => {
      if (keys.length === 1 && keys[0] === 'esc') {
        if (pickerMode !== 'none') {
          pickerMode = 'none'
          escArmed = false
        } else if (addr === 'devbox/t-agy-nongit' && escArmed) {
          pickerMode = 'chat-only'
          pickerCursor = 2
          escArmed = false
        } else {
          escArmed = true
        }
      } else if (keys.length === 1 && keys[0] === 'enter') {
        escArmed = false
        if (pickerMode === 'none') {
          pickerMode = 'full'
          pickerCursor = 2
        } else {
          const prev = pickerMode
          pickerMode = 'none'
          if (prev === 'full' && addr === 'devbox/t-agy-git') {
            writeFileSync(
              join(agyFreshGit, 'app.ts'),
              'export const version = 1\n',
              'utf8',
            )
          }
        }
      } else if (keys.every((k) => k === 'up') && pickerMode !== 'none') {
        pickerCursor = Math.max(0, pickerCursor - keys.length)
      } else {
        escArmed = false
      }
    })
    fake.client.setReadScreen(async () => ({
      text:
        pickerMode !== 'none'
          ? `${pickerMode === 'chat-only' ? 'Rewind Conversation (chat only)\nWorkspace and artifact files are left untouched.' : 'Rewind Conversation'}\n${rows.map((r, i) => (i === pickerCursor ? `❯ ${r}` : `  ${r}`)).join('\n')}`
          : 'agy > ',
      complete: true,
      how: 'screen',
      why: null,
    }))

    writeFileSync(
      join(agyFreshGit, 'app.ts'),
      'export const version = 42 // keep on remote\n',
      'utf8',
    )
    const agyConv = await service.executeRewind({
      terminal: 'devbox/t-agy-git',
      messageId: agyGitInfo.points[1]!.id,
      mode: 'conversation',
    })
    expect(agyConv.ok).toBe(true)
    expect(readFileSync(join(agyFreshGit, 'app.ts'), 'utf8')).toBe(
      'export const version = 42 // keep on remote\n',
    )

    const agyResend = await service.rewindForResend({
      terminal: 'devbox/t-agy-git',
      messageId: agyGitInfo.points[1]!.id,
      text: 'Retry remote agy',
    })
    expect(agyResend.ok).toBe(true)
    expect(readFileSync(join(agyFreshGit, 'app.ts'), 'utf8')).toBe(
      'export const version = 42 // keep on remote\n',
    )

    const agyNonGitConv = await service.executeRewind({
      terminal: 'devbox/t-agy-nongit',
      messageId: agyNonGitInfo.points[1]!.id,
      mode: 'conversation',
    })
    expect(agyNonGitConv.ok).toBe(true)
    if (agyNonGitConv.ok) expect(agyNonGitConv.mode).toBe('conversation')

    const agyNonGitBoth = await service.executeRewind({
      terminal: 'devbox/t-agy-nongit',
      messageId: agyNonGitInfo.points[1]!.id,
      mode: 'both',
    })
    expect(agyNonGitBoth.ok).toBe(true)
    if (agyNonGitBoth.ok) expect(agyNonGitBoth.mode).toBe('both')

    // snapshotBeforeSend snapshots connected remote terminal within bounded budget.
    const snapBefore = await checkpoints.list(agyFreshGit, {
      machine: 'devbox',
    })
    clock += 5_000
    await service.snapshotBeforeSend('devbox/t-agy-git')
    const snapAfter = await checkpoints.list(agyFreshGit, {
      machine: 'devbox',
    })
    expect(snapAfter.length).toBeGreaterThan(snapBefore.length)

    const agyBranch = await branchHerdrSession(
      { client: fake.client, transcriptService, homeDir: remoteHome },
      {
        terminal: 'devbox/t-agy-git',
        messageId: agyGitInfo.points[1]!.id,
        mode: 'after',
      },
    )
    expect(agyBranch.ok).toBe(false)
    if (!agyBranch.ok) expect(agyBranch.code).toBe('unsupported_agent')

    // 5. Remote Vela (vela-rpc, pending, and unbound) always returns remote_unsupported with canRestoreConversation: false.
    for (const addr of [
      'devbox/t-vela',
      'devbox/t-vela-pending',
      'devbox/t-vela-unbound',
    ]) {
      const velaList = await service.listRewindPoints(addr)
      expect(velaList.supported).toBe(false)
      expect(velaList.reason).toBe('remote')
      expect(velaList.canRestoreConversation).toBe(false)
      const velaExec = await service.executeRewind({
        terminal: addr,
        messageId: 'v1',
        mode: 'conversation',
      })
      expect(velaExec.ok).toBe(false)
      if (!velaExec.ok) expect(velaExec.code).toBe('remote_unsupported')
      const velaResend = await service.rewindForResend({
        terminal: addr,
        messageId: 'v1',
        text: 'Retry',
      })
      expect(velaResend.ok).toBe(false)
      if (!velaResend.ok) expect(velaResend.code).toBe('remote_unsupported')
      const velaBranch = await branchHerdrSession(
        { client: fake.client, transcriptService, homeDir: remoteHome },
        { terminal: addr, messageId: 'v1', mode: 'after' },
      )
      expect(velaBranch.ok).toBe(false)
      if (!velaBranch.ok) expect(velaBranch.code).toBe('remote_unsupported')
    }

    // 6. Remote >256 KiB user prompt recovers FULL uncompacted prefill text on executeRewind & branchSession(mode: 'before').
    const longSid = '6666ffff-6666-4666-8666-666666666666'
    const longPrompt = `LongPromptHead ${'L'.repeat(300 * 1024)} LongPromptTail`
    const longDir = join(remoteHome, '.claude', 'projects', '-srv-repo')
    const longRel = `.claude/projects/-srv-repo/${longSid}.jsonl`
    writeFileSync(
      join(longDir, `${longSid}.jsonl`),
      `${[
        JSON.stringify({
          type: 'user',
          uuid: 'lu-1',
          sessionId: longSid,
          timestamp: '2026-12-20T10:00:00.000Z',
          message: { role: 'user', content: 'Short turn 1' },
        }),
        JSON.stringify({
          type: 'assistant',
          uuid: 'la-1',
          parentUuid: 'lu-1',
          sessionId: longSid,
          timestamp: '2026-12-20T10:00:10.000Z',
          message: {
            id: 'lm_1',
            role: 'assistant',
            content: [{ type: 'text', text: 'Reply 1' }],
          },
        }),
        JSON.stringify({
          type: 'user',
          uuid: 'lu-2',
          parentUuid: 'la-1',
          sessionId: longSid,
          timestamp: '2026-12-20T10:01:00.000Z',
          message: { role: 'user', content: longPrompt },
        }),
      ].join('\n')}\n`,
      'utf8',
    )
    const longFake = createRemoteFakeClient(
      [makeRemoteTerminal('devbox/t-long', 'claude', repo)],
      machineExec,
    )
    const longTranscriptSvc = {
      resolveActiveBinding: async () => ({
        binding: {
          kind: 'file' as const,
          engine: 'claude' as const,
          sessionId: longSid,
          path: longRel,
          source: 'pid' as const,
        },
        idMode: 'line' as const,
      }),
      getTranscript: async () => {
        throw new Error('unused')
      },
      notifySent: () => {},
    }
    const longService = new HerdrRewindService({
      client: longFake.client,
      checkpoints,
      transcriptService: longTranscriptSvc,
      homeDir: remoteHome,
      sleep: async () => {},
      resendInitialSettleMs: 0,
    })
    const longInfo = await longService.listRewindPoints('devbox/t-long')
    const longTurn2Id = longInfo.points[1]!.id
    expect(longInfo.points[1]!.text.length).toBeLessThan(longPrompt.length)

    const longBranch = await branchHerdrSession(
      {
        client: longFake.client,
        transcriptService: longTranscriptSvc,
        homeDir: remoteHome,
      },
      { terminal: 'devbox/t-long', messageId: longTurn2Id, mode: 'before' },
    )
    expect(longBranch.ok).toBe(true)
    if (longBranch.ok) expect(longBranch.text).toBe(longPrompt)

    const longRewind = await longService.executeRewind({
      terminal: 'devbox/t-long',
      messageId: longTurn2Id,
      mode: 'conversation',
    })
    expect(longRewind.ok).toBe(true)
    if (longRewind.ok) expect(longRewind.text).toBe(longPrompt)
  }, 30_000)

  test('HerdrRuntime turn-edge checkpoint capture snapshots connected remote terminals and skips disconnected machines', async () => {
    const homeDir = makeTempDir('vela-rt-remote-cp-home-')
    const userDataDir = makeTempDir('vela-rt-remote-cp-data-')
    const connectedRepo = createGitRepo()
    const offlineRepo = createGitRepo()
    const checkpointSnapshotMachines: string[] = []

    const core = new FakeHerdrCore({
      onRpc: (call) => {
        if (call.method !== 'machine.exec') return undefined
        const machine = String(call.params.on ?? '')
        const rawInputB64 =
          typeof call.params.input === 'string' ? call.params.input : ''
        if (rawInputB64) {
          try {
            const spec = JSON.parse(
              Buffer.from(rawInputB64, 'base64').toString('utf8'),
            ) as { action?: string; cwd?: string }
            if (spec.action === 'snapshot') {
              checkpointSnapshotMachines.push(machine)
              return {
                stdout: Buffer.from(
                  JSON.stringify({
                    ok: true,
                    isGitRepo: true,
                    checkpoint: { at: Date.now(), tree: 'a'.repeat(40) },
                  }),
                ).toString('base64'),
                stderr: '',
                code: 0,
                signal: null,
                truncated: false,
                timed_out: false,
                ms: 5,
              }
            }
          } catch {
            // Non-JSON stdin from unrelated background services.
          }
        }
        return {
          stdout: '',
          stderr: '',
          code: 1,
          signal: null,
          truncated: false,
          timed_out: false,
          ms: 1,
        }
      },
    })
    activeCores.push(core)

    core.machines = [
      {
        name: 'devbox',
        target: 'devbox.local',
        id: 'id-devbox',
        host: 'devbox.local',
        version: '0.1.24',
        state: 'connected',
      },
      {
        name: 'offline-box',
        target: 'offline.local',
        id: 'id-offline-box',
        host: 'offline.local',
        version: '0.1.24',
        state: 'disconnected',
      },
    ]
    core.terminals.set(
      'devbox/t-live',
      makeTerminalRecord('devbox/t-live', {
        cwd: connectedRepo,
        status: { state: 'idle', app: 'claude-code' },
        status_ms: 100,
      }),
    )
    core.terminals.set(
      'offline-box/t-off',
      makeTerminalRecord('offline-box/t-off', {
        cwd: offlineRepo,
        status: { state: 'idle', app: 'claude-code' },
        status_ms: 100,
      }),
    )
    await core.listen()

    const runtime = createHerdrRuntime(
      { socketPath: core.socketPath, home: homeDir },
      { userDataDir },
    )
    activeRuntimes.push(runtime)
    await waitFor(
      () => runtime.client.getSnapshot().connection === 'connected',
      3000,
      'runtime connected',
    )

    const conn = core.latestConnection()
    conn.sendEvent({
      jsonrpc: '2.0',
      method: 'event',
      params: {
        seq: ++core.seq,
        type: 'status',
        terminal: 'offline-box/t-off',
        data: {
          status: { state: 'working', app: 'claude-code' },
          status_ms: 200,
        },
      },
    })
    conn.sendEvent({
      jsonrpc: '2.0',
      method: 'event',
      params: {
        seq: ++core.seq,
        type: 'status',
        terminal: 'devbox/t-live',
        data: {
          status: { state: 'working', app: 'claude-code' },
          status_ms: 201,
        },
      },
    })

    await waitFor(
      () => checkpointSnapshotMachines.includes('devbox'),
      3000,
      'connected remote terminal triggered checkpoint snapshot',
    )
    await new Promise((r) => setTimeout(r, 40))
    expect(checkpointSnapshotMachines).toEqual(['devbox'])
  })
})
