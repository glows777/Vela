import { afterEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { requireHerdrEngineAdapter } from '../src/main/herdr/adapters/registry.ts'
import {
  branchHerdrSession,
  createHerdrBranchService,
} from '../src/main/herdr/branch.ts'
import { HerdrCheckpointStore } from '../src/main/herdr/checkpoints.ts'
import type { HerdrClient } from '../src/main/herdr/client.ts'
import {
  dispatchHerdrRequest,
  HerdrAttachRegistry,
  type HerdrIpcSender,
} from '../src/main/herdr/ipc-dispatch.ts'
import { SeenTracker } from '../src/main/herdr/labels.ts'
import type { SessionBinding } from '../src/main/herdr/parsers/types.ts'
import {
  type HerdrRewindClient,
  HerdrRewindService,
} from '../src/main/herdr/rewind.ts'
import {
  agyRewindRowMatches,
  buildAgyRewindUpKeys,
  parseAgyRewindSelectedRow,
} from '../src/main/herdr/rewind-agy.ts'
import {
  discoverFileRewindPoints,
  resolveBranchCutTarget,
} from '../src/main/herdr/rewind-fork.ts'
import type { Message } from '../src/shared/bridge.ts'
import {
  HERDR_PINNED_LABEL,
  HERDR_SPACE_LABEL,
  HERDR_TITLE_LABEL,
  type HerdrRunInput,
  type HerdrSnapshot,
  type HerdrTerminal,
} from '../src/shared/herdr.ts'
import { defaultReadyScreenForEngine } from './herdr-fake-core.ts'
import { makeTerminal as makeBaseTerminal } from './support/fixtures.ts'

const tempDirs: string[] = []

const discoverBytePoints = (
  engine: 'claude' | 'codex' | 'pi' | 'agy',
  sessionId: string,
  filePath: string,
  homeDir: string,
) =>
  discoverFileRewindPoints({
    engine,
    sessionId,
    filePath,
    homeDir,
    idMode: 'byte',
  })

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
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
  const repo = makeTempDir('vela-herdr-rw-repo-')
  git(repo, ['init', '-q', '-b', 'main'])
  writeFileSync(join(repo, 'app.ts'), 'export const version = 1\n', 'utf8')
  git(repo, ['add', '.'])
  git(repo, ['commit', '-q', '-m', 'init'])
  return repo
}

function makeTerminal(
  address: string,
  engine: string,
  cwd: string,
  overrides: Partial<HerdrTerminal> = {},
): HerdrTerminal {
  const now = Date.UTC(2026, 11, 20, 12, 0, 0)
  return makeBaseTerminal({
    address,
    machine: null,
    engine,
    title: `${engine} session`,
    labels: { [HERDR_SPACE_LABEL]: 'sp-1' },
    argv: [engine],
    cwd,
    created_ms: now - 60_000,
    pid: 3100,
    turn: 2,
    status: { state: 'done', app: engine },
    status_ms: now - 1_000,
    identity: `id-${address}`,
    ...overrides,
  })
}

function createFakeClient(initialTerminals: HerdrTerminal[]) {
  let terminals = initialTerminals.map((t) => ({ ...t }))
  let seq = 1
  const runCalls: HerdrRunInput[] = []
  const killed: string[] = []
  const removed: string[] = []
  const interrupted: string[] = []
  const putCalls: Array<{
    terminal: string
    name: string
    dataBase64: string
  }> = []
  const sendCalls: Array<{ terminal: string; text: string }> = []
  const keyCalls: Array<{ terminal: string; keys: string[] }> = []
  const attachWrites: Array<{ terminal: string; data: string }> = []
  let failSendCount = 0
  let failSendError = 'not ready'
  let failRunOnce = false
  let keepWorkingOnInterrupt = false
  let readScreenHandler: NonNullable<HerdrRewindClient['readScreen']> = async (
    address,
  ) => ({
    text: defaultReadyScreenForEngine(
      terminals.find((t) => t.address === address)?.argv?.[0],
      '',
    ),
    complete: true,
    how: 'screen',
    why: null,
  })
  let onKeysHandler: ((a: string, k: string[]) => Promise<void> | void) | null =
    null

  const snapshot = (): HerdrSnapshot => ({
    connection: 'connected',
    socketPath: '/tmp/herdr-test.sock',
    version: '0.1.24',
    coreName: 'default',
    features: ['automatic_input'],
    herdrAppAvailable: false,
    sessionTitles: {},
    machines: [],
    templates: [],
    docs: {
      '': {
        machine: null,
        version: 1,
        spaces: [
          {
            id: 'sp-1',
            name: 'workspace',
            folder: initialTerminals[0]?.cwd ?? '/tmp',
            tabs: [
              {
                id: 'tab-1',
                name: 'main',
                terminals: terminals.map((t) => t.address),
              },
            ],
          },
        ],
      },
    },
    terminals,
  })

  const client: HerdrRewindClient & {
    setFailSend: (count: number, message?: string) => void
    setFailRunOnce: (value: boolean) => void
    setKeepWorkingOnInterrupt: (value: boolean) => void
    setTerminalStatus: (address: string, state: string) => void
    setReadScreen: (
      fn: (address: string) => Promise<{
        text: string
        complete: boolean
        how: string
        why: string | null
      }>,
    ) => void
    setOnKeys: (
      fn: ((address: string, keys: string[]) => Promise<void> | void) | null,
    ) => void
  } = {
    getSnapshot: snapshot,
    run: async (input) => {
      runCalls.push(input)
      if (failRunOnce) {
        failRunOnce = false
        throw new Error('simulated spawn failure')
      }
      const addr = `t-spawned-${seq++}`
      const engine = input.argv[0] ?? 'claude'
      const spawned = makeTerminal(addr, engine, input.cwd ?? '/tmp', {
        argv: [...input.argv],
        labels: { ...(input.labels ?? {}) },
      })
      terminals = [...terminals, spawned]
      return spawned
    },
    get: async (addr) => {
      const found = terminals.find((t) => t.address === addr)
      if (!found) throw new Error(`missing terminal ${addr}`)
      return found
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
      interrupted.push(addr)
      if (!keepWorkingOnInterrupt) {
        terminals = terminals.map((t) =>
          t.address === addr
            ? { ...t, status: { state: 'done', app: t.engine } }
            : t,
        )
      }
      return { outcome: 'sent', key: 'ctrl+c' }
    },
    put: async (terminal, name, dataBase64) => {
      putCalls.push({ terminal, name, dataBase64 })
      return { path: `/tmp/uploads/${name}`, bytes: dataBase64.length }
    },
    send: async (terminal, text) => {
      sendCalls.push({ terminal, text })
      if (failSendCount > 0) {
        failSendCount--
        throw new Error(failSendError)
      }
      return { turn: 3, started: true, status: 'working' }
    },
    keys: async (terminal, keys) => {
      keyCalls.push({ terminal, keys: [...keys] })
      await onKeysHandler?.(terminal, keys)
      return { turn: 3, status: 'idle' }
    },
    attach: async (opts) => {
      const found =
        terminals.find((t) => t.address === opts.terminal) ?? terminals[0]!
      return {
        terminal: found,
        automaticInput: true,
        resizeNotifications: false,
        write: (data) => {
          const text =
            typeof data === 'string' ? data : Buffer.from(data).toString('utf8')
          attachWrites.push({ terminal: opts.terminal, data: text })
        },
        resize: () => {},
        focus: () => {},
        ack: () => {},
        flush: () => {},
        close: async () => {},
      }
    },
    readScreen: async (address) => readScreenHandler(address),
    setFailSend: (count, message = 'not ready') => {
      failSendCount = count
      failSendError = message
    },
    setFailRunOnce: (value) => {
      failRunOnce = value
    },
    setKeepWorkingOnInterrupt: (value) => {
      keepWorkingOnInterrupt = value
    },
    setTerminalStatus: (address, state) => {
      terminals = terminals.map((t) =>
        t.address === address ? { ...t, status: { state, app: t.engine } } : t,
      )
    },
    setReadScreen: (fn) => {
      readScreenHandler = fn
    },
    setOnKeys: (fn) => {
      onKeysHandler = fn
    },
  }

  return {
    client,
    runCalls,
    killed,
    removed,
    interrupted,
    putCalls,
    sendCalls,
    keyCalls,
    attachWrites,
  }
}

function writeClaudeTranscript(homeDir: string, sessionId: string) {
  const dir = join(homeDir, '.claude', 'projects', '-tmp-repo')
  mkdirSync(dir, { recursive: true })
  const path = join(dir, `${sessionId}.jsonl`)
  const lines = [
    JSON.stringify({
      type: 'user',
      uuid: 'u-1',
      sessionId,
      timestamp: '2026-12-20T10:00:00.000Z',
      message: { role: 'user', content: 'First prompt' },
    }),
    JSON.stringify({
      type: 'assistant',
      uuid: 'a-1',
      sessionId,
      timestamp: '2026-12-20T10:00:10.000Z',
      message: {
        id: 'msg_1',
        role: 'assistant',
        content: [{ type: 'text', text: 'First answer' }],
      },
    }),
    JSON.stringify({
      type: 'file-history-snapshot',
      messageId: 'u-2',
      snapshot: { messageId: 'u-2', trackedFileBackups: {} },
    }),
    JSON.stringify({
      type: 'queue-operation',
      operation: 'enqueue',
    }),
    JSON.stringify({
      type: 'user',
      uuid: 'u-2',
      sessionId,
      timestamp: '2026-12-20T10:01:00.000Z',
      message: { role: 'user', content: 'Second prompt' },
    }),
    JSON.stringify({
      type: 'assistant',
      uuid: 'a-2',
      sessionId,
      timestamp: '2026-12-20T10:01:10.000Z',
      message: {
        id: 'msg_2',
        role: 'assistant',
        content: [{ type: 'text', text: 'Second answer' }],
      },
    }),
  ]
  writeFileSync(path, `${lines.join('\n')}\n`, 'utf8')
  return path
}

function writeCodexTranscript(homeDir: string, sessionId: string) {
  const dir = join(homeDir, '.codex', 'sessions', '2026', '12', '20')
  mkdirSync(dir, { recursive: true })
  const path = join(dir, `rollout-2026-12-20T10-00-00-${sessionId}.jsonl`)
  const lines = [
    JSON.stringify({
      type: 'session_meta',
      timestamp: '2026-12-20T10:00:00.000Z',
      payload: { id: sessionId, cwd: '/tmp/repo' },
    }),
    JSON.stringify({
      type: 'event_msg',
      timestamp: '2026-12-20T10:00:01.000Z',
      payload: { type: 'task_started' },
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
      timestamp: '2026-12-20T10:01:00.000Z',
      payload: { type: 'task_started' },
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
  writeFileSync(path, `${lines.join('\n')}\n`, 'utf8')
  return path
}

function writePiTranscript(homeDir: string, sessionId: string) {
  const dir = join(homeDir, '.pi', 'agent', 'sessions', '--tmp-repo--')
  mkdirSync(dir, { recursive: true })
  const path = join(dir, `2026-12-20T10-00-00-000Z_${sessionId}.jsonl`)
  const lines = [
    JSON.stringify({
      type: 'session',
      version: 3,
      id: sessionId,
      timestamp: '2026-12-20T10:00:00.000Z',
      cwd: '/tmp/repo',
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
    // Abandoned sibling branch off e1 must NOT leak into forked ancestor chain of e3.
    JSON.stringify({
      type: 'message',
      id: 'e-sibling',
      parentId: 'e1',
      timestamp: '2026-12-20T10:00:06.000Z',
      message: { role: 'user', content: 'Abandoned branch' },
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
  writeFileSync(path, `${lines.join('\n')}\n`, 'utf8')
  return path
}

function writeAgyTranscript(
  homeDir: string,
  sessionId: string,
  options?: { withAbandonedBranch?: boolean },
) {
  const dir = join(
    homeDir,
    '.gemini',
    'antigravity-cli',
    'brain',
    sessionId,
    '.system_generated',
    'logs',
  )
  mkdirSync(dir, { recursive: true })
  const path = join(dir, 'transcript.jsonl')
  const lines = [
    JSON.stringify({
      type: 'USER_INPUT',
      step_index: 1,
      status: 'DONE',
      created_at: '2026-12-20T10:00:00.000Z',
      content: '<USER_REQUEST>Agy turn 1</USER_REQUEST>',
    }),
    JSON.stringify({
      type: 'PLANNER_RESPONSE',
      step_index: 2,
      status: 'DONE',
      created_at: '2026-12-20T10:00:10.000Z',
      content: 'Agy reply 1',
    }),
    ...(options?.withAbandonedBranch
      ? [
          JSON.stringify({
            type: 'USER_INPUT',
            step_index: 3,
            status: 'DONE',
            created_at: '2026-12-20T10:00:20.000Z',
            content: '<USER_REQUEST>Abandoned branch prompt</USER_REQUEST>',
          }),
          JSON.stringify({
            type: 'PLANNER_RESPONSE',
            step_index: 4,
            status: 'DONE',
            created_at: '2026-12-20T10:00:25.000Z',
            content: 'Abandoned reply',
          }),
        ]
      : []),
    JSON.stringify({
      type: 'USER_INPUT',
      step_index: 3,
      status: 'DONE',
      created_at: '2026-12-20T10:01:00.000Z',
      content:
        '<USER_REQUEST>Agy turn 2 edit app.ts</USER_REQUEST>\n<ADDITIONAL_METADATA>ignored</ADDITIONAL_METADATA>',
    }),
    JSON.stringify({
      type: 'PLANNER_RESPONSE',
      step_index: 4,
      status: 'DONE',
      created_at: '2026-12-20T10:01:10.000Z',
      content: 'Agy reply 2',
    }),
  ]
  writeFileSync(path, `${lines.join('\n')}\n`, 'utf8')
  return path
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('rewind-fork JSONL discovery & forking', () => {
  test('Claude: discovers points, strips pre-prompt metadata, rewrites sessionId, leaves source intact', () => {
    const homeDir = makeTempDir('vela-herdr-home-claude-')
    const sid = '11111111-1111-4111-8111-111111111111'
    const src = writeClaudeTranscript(homeDir, sid)
    const originalContent = readFileSync(src, 'utf8')

    const discovered = discoverFileRewindPoints({
      engine: 'claude',
      sessionId: sid,
      filePath: src,
      homeDir,
    })
    expect(discovered.points.map((p) => p.text)).toEqual([
      'First prompt',
      'Second prompt',
    ])
    expect(discovered.points[1]!.entryId).toBe('u-2')

    const forked = requireHerdrEngineAdapter('claude').rewind.forkLocalFile!({
      sourcePath: src,
      cutByteOffset: discovered.points[1]!.byteOffset,
      homeDir,
      newSessionId: '22222222-2222-4222-8222-222222222222',
    })
    const forkedText = readFileSync(forked.file, 'utf8')
    expect(forkedText).toContain('First prompt')
    expect(forkedText).toContain('First answer')
    expect(forkedText).not.toContain('Second prompt')
    expect(forkedText).not.toContain('file-history-snapshot')
    expect(forkedText).not.toContain('queue-operation')
    expect(forkedText).toContain(
      '"sessionId":"22222222-2222-4222-8222-222222222222"',
    )
    expect(readFileSync(src, 'utf8')).toBe(originalContent)

    // Nested `toolUseResult.sessionId` inside kept JSONL records must NEVER be mutated.
    const nestedSid = '99999999-9999-4999-8999-999999999999'
    const srcWithNested = join(
      homeDir,
      '.claude',
      'projects',
      '-tmp-repo',
      'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.jsonl',
    )
    writeFileSync(
      srcWithNested,
      `${[
        JSON.stringify({
          type: 'user',
          uuid: 'u-1',
          sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          timestamp: '2026-12-20T10:00:00.000Z',
          message: { role: 'user', content: 'Run subagent' },
          toolUseResult: { sessionId: nestedSid, output: 'ok' },
        }),
        JSON.stringify({
          type: 'user',
          uuid: 'u-2',
          sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          timestamp: '2026-12-20T10:01:00.000Z',
          message: { role: 'user', content: 'Second turn' },
        }),
      ].join('\n')}\n`,
      'utf8',
    )
    const nestedPts = discoverFileRewindPoints({
      engine: 'claude',
      sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      filePath: srcWithNested,
      homeDir,
    })
    const forkedNested = requireHerdrEngineAdapter('claude').rewind
      .forkLocalFile!({
      sourcePath: srcWithNested,
      cutByteOffset: nestedPts.points[1]!.byteOffset,
      homeDir,
      newSessionId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    })
    const keptRec = JSON.parse(
      readFileSync(forkedNested.file, 'utf8').trim(),
    ) as { sessionId: string; toolUseResult: { sessionId: string } }
    expect(keptRec.sessionId).toBe('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb')
    expect(keptRec.toolUseResult.sessionId).toBe(nestedSid)
  })

  test('Codex: cuts cleanly before task_started and rewrites session_meta.payload.id', () => {
    const homeDir = makeTempDir('vela-herdr-home-codex-')
    const sid = '33333333-3333-4333-8333-333333333333'
    const src = writeCodexTranscript(homeDir, sid)

    const discovered = discoverFileRewindPoints({
      engine: 'codex',
      sessionId: sid,
      filePath: src,
      homeDir,
    })
    expect(discovered.points.map((p) => p.text)).toEqual([
      'Codex turn 1',
      'Codex turn 2',
    ])

    const forked = requireHerdrEngineAdapter('codex').rewind.forkLocalFile!({
      sourcePath: src,
      cutByteOffset: discovered.points[1]!.byteOffset,
      homeDir,
      newSessionId: '44444444-4444-4444-8444-444444444444',
      now: new Date(2026, 11, 20, 14, 30, 0),
    })
    const forkedLines = readFileSync(forked.file, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l))
    expect(forkedLines[0].payload.id).toBe(
      '44444444-4444-4444-8444-444444444444',
    )
    expect(forkedLines.length).toBe(4) // meta, task_started, user 1, assistant 1 (NOT 2nd task_started!)
    expect(JSON.stringify(forkedLines)).not.toContain('Codex turn 2')
  })

  test('pi: walks parentId ancestor chain excluding abandoned siblings and supports before/after', () => {
    const homeDir = makeTempDir('vela-herdr-home-pi-')
    const sid = '55555555-5555-4555-8555-555555555555'
    const src = writePiTranscript(homeDir, sid)

    const discovered = discoverFileRewindPoints({
      engine: 'pi',
      sessionId: sid,
      filePath: src,
      homeDir,
    })
    expect(discovered.points.map((p) => p.entryId)).toEqual(['e1', 'e3'])

    // Rewind before e3 keeps header + e1 + e2 and excludes e-sibling & e3.
    const forkedBefore = requireHerdrEngineAdapter('pi').rewind.forkLocalFile!({
      sourcePath: src,
      targetEntryId: 'e3',
      includeTarget: false,
      homeDir,
      newSessionId: '66666666-6666-4666-8666-666666666666',
      now: new Date('2026-12-20T14:35:00.000Z'),
    })
    const beforeText = readFileSync(forkedBefore.file, 'utf8')
    expect(beforeText).toContain('"parentSession":')
    expect(beforeText).toContain('Pi turn 1')
    expect(beforeText).toContain('Pi reply 1')
    expect(beforeText).not.toContain('Abandoned branch')
    expect(beforeText).not.toContain('Pi turn 2')

    // Branch target resolution: before first user -> fresh; after assistant -> through that turn.
    const beforeFirst = resolveBranchCutTarget({
      discovered,
      messageId: discovered.points[0]!.id,
      mode: 'before',
    })
    expect(beforeFirst.ok && beforeFirst.fresh).toBe(true)
    expect(beforeFirst.ok && beforeFirst.prefillText).toBe('Pi turn 1')

    const afterAsst1 = resolveBranchCutTarget({
      discovered,
      messageId: `pi:${sid}:e2`,
      mode: 'after',
    })
    expect(afterAsst1.ok && !afterAsst1.fresh).toBe(true)
  })
})

describe('HerdrRewindService & branchHerdrSession', () => {
  test('listRewindPoints, previewRewind, and executeRewind (both / conversation / code / busy / vela)', async () => {
    const repo = createGitRepo()
    const homeDir = makeTempDir('vela-herdr-svc-home-')
    const shadowDir = makeTempDir('vela-herdr-svc-shadow-')
    const sid = '77777777-7777-4777-8777-777777777777'
    const claudePath = writeClaudeTranscript(homeDir, sid)
    const agySid = 'aaaaaaaa-1111-4111-8111-111111111111'
    const agyPath = writeAgyTranscript(homeDir, agySid, {
      withAbandonedBranch: true,
    })

    let clock = Date.parse('2026-12-20T10:00:30.000Z')
    const checkpoints = new HerdrCheckpointStore({
      baseDir: shadowDir,
      now: () => clock,
    })

    // Snapshot between turn 1 (10:00:10) and turn 2 (10:01:10) so turn 2 has a git-shadow checkpoint!
    await checkpoints.snapshot(repo, { force: true })
    // Simulate agent modifying app.ts during turn 2.
    writeFileSync(join(repo, 'app.ts'), 'export const version = 2\n', 'utf8')

    const claudeTerm = makeTerminal('t-claude', 'claude', repo, {
      labels: {
        [HERDR_SPACE_LABEL]: 'sp-1',
        [HERDR_TITLE_LABEL]: 'Feature Work',
        [HERDR_PINNED_LABEL]: '1',
      },
    })
    const agyTerm = makeTerminal('t-agy', 'agy', repo)
    const remoteTerm = makeTerminal('box:t-remote', 'claude', repo, {
      machine: 'box',
    })
    const velaTerm = makeTerminal('t-vela', 'vela', repo)

    const fake = createFakeClient([claudeTerm, agyTerm, remoteTerm, velaTerm])

    const bindings = new Map<string, SessionBinding>([
      [
        't-claude',
        {
          kind: 'file',
          engine: 'claude',
          sessionId: sid,
          path: claudePath,
          source: 'pid',
        },
      ],
      [
        't-agy',
        {
          kind: 'file',
          engine: 'agy',
          sessionId: agySid,
          path: agyPath,
          source: 'pid',
        },
      ],
      [
        't-vela',
        {
          kind: 'vela-rpc',
          engine: 'vela',
          sessionId: 'vela-sess-1',
          source: 'daemon',
        },
      ],
    ])

    const velaForkCalls: Array<{
      sessionId: string
      entryId?: string
      position: 'before' | 'at'
    }> = []

    const transcriptService = {
      resolveActiveBinding: async (address: string) => {
        const binding = bindings.get(address)
        return binding ? { binding } : null
      },
      notifySent: () => {},
    }

    const service = new HerdrRewindService({
      client: fake.client,
      checkpoints,
      transcriptService,
      fetchVelaMessages: async () => ({
        messages: [
          {
            id: 'vu1',
            sessionId: 'vela-sess-1',
            role: 'user',
            text: 'Vela turn 1',
            createdAt: '2026-12-20T10:00:00.000Z',
          },
          {
            id: 'va1',
            sessionId: 'vela-sess-1',
            role: 'assistant',
            text: 'Vela reply 1',
            createdAt: '2026-12-20T10:00:10.000Z',
          },
          {
            id: 'vu2',
            sessionId: 'vela-sess-1',
            role: 'user',
            text: 'Vela turn 2',
            createdAt: '2026-12-20T10:01:00.000Z',
          },
          {
            id: 'va2',
            sessionId: 'vela-sess-1',
            role: 'assistant',
            text: 'Vela reply 2',
            createdAt: '2026-12-20T10:01:10.000Z',
          },
        ] satisfies Message[],
      }),
      forkLocalVelaSession: async (input) => {
        velaForkCalls.push(input)
        return { cancelled: false, sessionId: 'vela-forked-2' }
      },
      homeDir,
      sleep: async () => {},
      resendInitialSettleMs: 0,
    })

    // 1. Local agy discovers active-branch rewind points (pruning abandoned step_index) and remote terminal is refused.
    const agyInfo = await service.listRewindPoints('t-agy')
    expect(agyInfo.supported).toBe(true)
    expect(agyInfo.agent).toBe('agy')
    expect(agyInfo.canRestoreConversation).toBe(true)
    expect(agyInfo.points.map((p) => p.text)).toEqual([
      'Agy turn 1',
      'Agy turn 2 edit app.ts',
    ])
    expect(agyInfo.points[0]!.modes).toEqual(['both', 'conversation'])
    expect(agyInfo.points[1]!.modes).toEqual(['both', 'conversation', 'code'])
    const remoteInfo = await service.listRewindPoints('box:t-remote')
    expect(remoteInfo.supported).toBe(false)
    expect(remoteInfo.reason).toBe('remote')

    // 2. Claude rewind points & live diff preview.
    const info = await service.listRewindPoints('t-claude')
    expect(info.supported).toBe(true)
    expect(info.points.length).toBe(2)
    expect(info.points[1]!.canRestoreCode).toBe(true)
    expect(info.points[1]!.checkpointSource).toBe('git-shadow')

    const turn2Id = info.points[1]!.id
    const preview = await service.previewRewind('t-claude', turn2Id)
    expect(preview.available).toBe(true)
    expect(preview.filesChanged).toBe(1)
    expect(preview.files[0]!.path).toBe('app.ts')
    expect(preview.files[0]!.rows.some((r) => r.op === 'add')).toBe(true)

    // 3. Busy terminal rejected cleanly.
    fake.client.setTerminalStatus('t-claude', 'working')
    const busyRes = await service.executeRewind({
      terminal: 't-claude',
      messageId: turn2Id,
      mode: 'both',
    })
    expect(busyRes.ok).toBe(false)
    if (!busyRes.ok) expect(busyRes.code).toBe('agent_busy')
    fake.client.setTerminalStatus('t-claude', 'done')

    // 4. Mode `code` restores disk without killing or replacing terminal.
    clock = Date.parse('2026-12-20T10:05:00.000Z')
    const codeOnly = await service.executeRewind({
      terminal: 't-claude',
      messageId: turn2Id,
      mode: 'code',
    })
    expect(codeOnly.ok).toBe(true)
    if (codeOnly.ok) {
      expect(codeOnly.filesChanged).toBe(1)
      expect(codeOnly.terminal.address).toBe('t-claude')
    }
    expect(readFileSync(join(repo, 'app.ts'), 'utf8')).toBe(
      'export const version = 1\n',
    )
    expect(fake.killed.length).toBe(0)

    // 5. Mode `conversation` leaves modified disk UNTOUCHED and kills+relaunches+removes old direct agent.
    writeFileSync(join(repo, 'app.ts'), 'export const version = 3\n', 'utf8')
    clock += 5_000
    const convOnly = await service.executeRewind({
      terminal: 't-claude',
      messageId: turn2Id,
      mode: 'conversation',
    })
    expect(convOnly.ok).toBe(true)
    if (convOnly.ok) {
      expect(convOnly.filesChanged).toBe(0)
      expect(convOnly.text).toBe('Second prompt')
      expect(convOnly.replacedTerminal).toBe('t-claude')
      expect(convOnly.terminal.labels[HERDR_TITLE_LABEL]).toBe('Feature Work')
      expect(convOnly.terminal.labels[HERDR_PINNED_LABEL]).toBe('1')
      expect(convOnly.terminal.labels['vela.session']).toMatch(/^claude:id:/)
    }
    expect(readFileSync(join(repo, 'app.ts'), 'utf8')).toBe(
      'export const version = 3\n',
    )
    expect(fake.killed).toEqual(['t-claude'])
    expect(fake.removed).toEqual(['t-claude'])

    // 6. Single-core Desktop (no forkLocalVelaSession): Vela advertises code-only rewind,
    //    executes code-only restore cleanly, and returns unsupported_agent with Terminal guidance
    //    for conversation rewind, rewindForResend, and branchHerdrSession.
    writeFileSync(join(repo, 'app.ts'), 'export const version = 4\n', 'utf8')
    const singleCoreService = new HerdrRewindService({
      client: fake.client,
      checkpoints,
      transcriptService,
      fetchVelaMessages: async () => ({
        messages: [
          {
            id: 'vu1',
            sessionId: 'vela-sess-1',
            role: 'user',
            text: 'Vela turn 1',
            createdAt: '2026-12-20T10:00:00.000Z',
          },
          {
            id: 'va1',
            sessionId: 'vela-sess-1',
            role: 'assistant',
            text: 'Done 1',
            createdAt: '2026-12-20T10:00:05.000Z',
          },
          {
            id: 'vu2',
            sessionId: 'vela-sess-1',
            role: 'user',
            text: 'Vela turn 2',
            createdAt: '2026-12-20T10:01:00.000Z',
          },
          {
            id: 'va2',
            sessionId: 'vela-sess-1',
            role: 'assistant',
            text: 'Done 2',
            createdAt: '2026-12-20T10:01:05.000Z',
          },
        ],
      }),
      homeDir,
      sleep: async () => {},
      resendInitialSettleMs: 0,
    })

    const singleCoreVelaInfo =
      await singleCoreService.listRewindPoints('t-vela')
    expect(singleCoreVelaInfo.supported).toBe(true)
    expect(singleCoreVelaInfo.canRestoreConversation).toBe(false)
    expect(singleCoreVelaInfo.canRestoreCode).toBe(true)
    expect(singleCoreVelaInfo.points[1]!.modes).toEqual(['code'])

    const singleCoreCodeOnly = await singleCoreService.executeRewind({
      terminal: 't-vela',
      messageId: 'vu2',
      mode: 'code',
    })
    expect(singleCoreCodeOnly.ok).toBe(true)
    expect(readFileSync(join(repo, 'app.ts'), 'utf8')).toBe(
      'export const version = 1\n',
    )

    const singleCoreConv = await singleCoreService.executeRewind({
      terminal: 't-vela',
      messageId: 'vu2',
      mode: 'conversation',
    })
    expect(singleCoreConv.ok).toBe(false)
    if (!singleCoreConv.ok) {
      expect(singleCoreConv.code).toBe('unsupported_agent')
      expect(singleCoreConv.message).toContain('/fork')
      expect(singleCoreConv.message.toLowerCase()).not.toContain('daemon')
    }

    const singleCoreResend = await singleCoreService.rewindForResend({
      terminal: 't-vela',
      messageId: 'vu2',
      text: 'Retry Vela turn 2',
    })
    expect(singleCoreResend.ok).toBe(false)
    if (!singleCoreResend.ok) {
      expect(singleCoreResend.code).toBe('unsupported_agent')
      expect(singleCoreResend.rewound).toBe(false)
      expect(singleCoreResend.message).toContain('/fork')
      expect(singleCoreResend.message.toLowerCase()).not.toContain('daemon')
    }

    const singleCoreBranch = await branchHerdrSession(
      {
        client: fake.client,
        transcriptService: {
          ...transcriptService,
          getTranscript: async () => {
            throw new Error('unused')
          },
        },
        fetchVelaMessages: async () => ({ messages: [] }),
        homeDir,
      },
      { terminal: 't-vela', messageId: 'va1', mode: 'after' },
    )
    expect(singleCoreBranch.ok).toBe(false)
    if (!singleCoreBranch.ok) {
      expect(singleCoreBranch.code).toBe('unsupported_agent')
      expect(singleCoreBranch.message).toContain('/fork')
      expect(singleCoreBranch.message.toLowerCase()).not.toContain('daemon')
    }

    // 7. Mode `both` on Vela delegates fork when an explicit forkLocalVelaSession is supplied and restores code.
    writeFileSync(join(repo, 'app.ts'), 'export const version = 5\n', 'utf8')
    clock += 5_000
    const velaRewind = await service.executeRewind({
      terminal: 't-vela',
      messageId: 'vu2',
      mode: 'both',
    })
    expect(velaRewind.ok).toBe(true)
    expect(velaForkCalls).toEqual([
      { sessionId: 'vela-sess-1', entryId: 'vu2', position: 'before' },
    ])
    expect(readFileSync(join(repo, 'app.ts'), 'utf8')).toBe(
      'export const version = 1\n',
    )
  })

  test('executeRewind(mode: both) leaves live terminal unharmed when code restore or spawn fails', async () => {
    const outer = makeTempDir('vela-herdr-fail-safe-')
    const repo = join(outer, 'repo')
    mkdirSync(repo, { recursive: true })
    const secret = join(outer, 'secret.txt')
    writeFileSync(secret, 'SECRET', 'utf8')
    git(repo, ['init', '-q', '-b', 'main'])
    writeFileSync(join(repo, 'app.ts'), 'export const v = 1\n', 'utf8')
    git(repo, ['add', '.'])
    git(repo, ['commit', '-q', '-m', 'init'])

    const homeDir = makeTempDir('vela-herdr-fail-home-')
    const shadowDir = makeTempDir('vela-herdr-fail-shadow-')
    const sid = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
    const claudePath = writeClaudeTranscript(homeDir, sid)

    // Snapshot with a symlink (triggers unsafe_path during restore) and also test spawn failure.
    let clock = Date.parse('2026-12-20T10:00:30.000Z')
    const checkpoints = new HerdrCheckpointStore({
      baseDir: shadowDir,
      now: () => clock,
    })
    const linkPath = join(repo, 'escape-link')
    execFileSync('ln', ['-s', secret, linkPath])
    await checkpoints.snapshot(repo, { force: true })
    rmSync(linkPath)

    const liveTerm = makeTerminal('t-live', 'claude', repo)
    const fake = createFakeClient([liveTerm])
    const service = new HerdrRewindService({
      client: fake.client,
      checkpoints,
      transcriptService: {
        resolveActiveBinding: async () => ({
          binding: {
            kind: 'file',
            engine: 'claude',
            sessionId: sid,
            path: claudePath,
            source: 'pid',
          },
        }),
        notifySent: () => {},
      },
      homeDir,
    })

    const discovered = discoverBytePoints('claude', sid, claudePath, homeDir)
    clock = Date.parse('2026-12-20T10:05:00.000Z')
    const failedRestore = await service.executeRewind({
      terminal: 't-live',
      messageId: discovered.points[1]!.id,
      mode: 'both',
    })
    expect(failedRestore.ok).toBe(false)
    if (!failedRestore.ok) expect(failedRestore.code).toBe('unsafe_path')
    expect(fake.killed).toEqual([])
    expect(fake.removed).toEqual([])
    expect(
      fake.client.getSnapshot().terminals.find((t) => t.address === 't-live')
        ?.state,
    ).toBe('live')

    // Spawn failure on conversation rewind also leaves live terminal unharmed.
    fake.client.setFailRunOnce(true)
    const failedSpawn = await service.executeRewind({
      terminal: 't-live',
      messageId: discovered.points[1]!.id,
      mode: 'conversation',
    })
    expect(failedSpawn.ok).toBe(false)
    expect(fake.killed).toEqual([])
    expect(fake.removed).toEqual([])
    expect(
      fake.client.getSnapshot().terminals.find((t) => t.address === 't-live')
        ?.state,
    ).toBe('live')
  })

  test('rewindForResend stops working agent, leaves code untouched, uploads attachments, retries delivery, and falls back when non-git agy lacks chat-only picker', async () => {
    const repo = createGitRepo()
    const nonGitDir = makeTempDir('vela-herdr-resend-nongit-')
    const homeDir = makeTempDir('vela-herdr-resend-home-')
    const shadowDir = makeTempDir('vela-herdr-resend-shadow-')
    const sid = '88888888-8888-4888-8888-888888888888'
    const agySid = 'bbbbbbbb-2222-4222-8222-222222222222'
    const claudePath = writeClaudeTranscript(homeDir, sid)
    const agyPath = writeAgyTranscript(homeDir, agySid)

    writeFileSync(join(repo, 'app.ts'), 'export const dirty = true\n', 'utf8')
    const claudeTerm = makeTerminal('t-claude', 'claude', repo, {
      status: { state: 'working', app: 'claude' },
    })
    const agyTerm = makeTerminal('t-agy', 'agy', nonGitDir)
    const fake = createFakeClient([claudeTerm, agyTerm])

    const checkpoints = new HerdrCheckpointStore({ baseDir: shadowDir })
    const service = new HerdrRewindService({
      client: fake.client,
      checkpoints,
      transcriptService: {
        resolveActiveBinding: async (address) =>
          address === 't-claude'
            ? {
                binding: {
                  kind: 'file',
                  engine: 'claude',
                  sessionId: sid,
                  path: claudePath,
                  source: 'pid',
                },
              }
            : {
                binding: {
                  kind: 'file',
                  engine: 'agy',
                  sessionId: agySid,
                  path: agyPath,
                  source: 'pid',
                },
              },
        notifySent: () => {},
      },
      homeDir,
      sleep: async () => {},
      agyTiming: {
        sendEnterDelayMs: 0,
        doubleEscDelayMs: 0,
        openPollMs: 1,
        openTimeoutMs: 10,
        selectSettleMs: 0,
        confirmSettleMs: 0,
      },
      resendInitialSettleMs: 0,
      resendReadyTimeoutMs: 500,
      stopWaitTimeoutMs: 500,
    })

    // Non-git agy when older CLI does not open chat-only picker refuses fallback cleanly without invoking /rewind.
    const agyDiscovered = discoverBytePoints('agy', agySid, agyPath, homeDir)
    const agyResend = await service.rewindForResend({
      terminal: 't-agy',
      messageId: agyDiscovered.points[1]!.id,
      text: 'Retry agy',
    })
    expect(agyResend.ok).toBe(false)
    if (!agyResend.ok) {
      expect(agyResend.rewound).toBe(false)
      expect(agyResend.code).toBe('unsupported_agent')
      expect(agyResend.message).toContain('Git repository')
    }
    expect(fake.attachWrites.length).toBe(0)
    expect(fake.sendCalls.length).toBe(0)

    // Simulate one transient 'not ready' error before succeeding on retry.
    fake.client.setFailSend(1, 'terminal not ready yet')
    const discovered = discoverBytePoints('claude', sid, claudePath, homeDir)
    const res = await service.rewindForResend({
      terminal: 't-claude',
      messageId: discovered.points[1]!.id,
      text: 'Edited second prompt',
      stopIfWorking: true,
      attachments: [
        {
          name: 'shot.png',
          mimeType: 'image/png',
          dataBase64: Buffer.from('pngbytes').toString('base64'),
          isImage: true,
        },
      ],
    })
    expect(res.ok).toBe(true)
    expect(fake.interrupted).toEqual(['t-claude'])
    expect(fake.putCalls.length).toBe(1)
    expect(fake.sendCalls.length).toBe(2) // 1 transient retry + 1 success
    expect(fake.sendCalls[1]!.text).toContain('Edited second prompt')
    expect(fake.sendCalls[1]!.text).toContain('/tmp/uploads/shot.png')
    // Dirty code file was NEVER reverted during rewind-for-resend.
    expect(readFileSync(join(repo, 'app.ts'), 'utf8')).toBe(
      'export const dirty = true\n',
    )

    // If send fails permanently after rewind, service reports rewound: true + new terminal so UI restores draft there.
    const claudeTerm2 = makeTerminal('t-claude-2', 'claude', repo)
    const fake2 = createFakeClient([claudeTerm2])
    fake2.client.setFailSend(5, 'permission denied on socket')
    const service2 = new HerdrRewindService({
      client: fake2.client,
      checkpoints,
      transcriptService: {
        resolveActiveBinding: async () => ({
          binding: {
            kind: 'file',
            engine: 'claude',
            sessionId: sid,
            path: claudePath,
            source: 'pid',
          },
        }),
        notifySent: () => {},
      },
      homeDir,
      sleep: async () => {},
      resendInitialSettleMs: 0,
      resendReadyTimeoutMs: 50,
    })
    const failedSend = await service2.rewindForResend({
      terminal: 't-claude-2',
      messageId: discovered.points[1]!.id,
      text: 'Preserve me on failure',
    })
    expect(failedSend.ok).toBe(false)
    if (!failedSend.ok) {
      expect(failedSend.rewound).toBe(true)
      expect(failedSend.code).toBe('send_failed')
      expect(failedSend.terminal?.address).toBeTruthy()
      expect(failedSend.terminal?.address).not.toBe('t-claude-2')
    }
  })

  test('branchHerdrSession creates a new tab (after / before / fresh), keeps original untouched, and cleans up on launch error', async () => {
    const repo = createGitRepo()
    const homeDir = makeTempDir('vela-herdr-branch-home-')
    const sid = '99999999-9999-4999-8999-999999999999'
    const claudePath = writeClaudeTranscript(homeDir, sid)
    const claudeTerm = makeTerminal('t-claude', 'claude', repo)
    const fake = createFakeClient([claudeTerm])

    const transcriptService = {
      resolveActiveBinding: async (address: string) =>
        address === 't-claude'
          ? {
              binding: {
                kind: 'file' as const,
                engine: 'claude' as const,
                sessionId: sid,
                path: claudePath,
                source: 'pid' as const,
              },
            }
          : null,
      getTranscript: async () => {
        throw new Error('unused')
      },
    }

    const discovered = discoverBytePoints('claude', sid, claudePath, homeDir)

    // 1. Branch `before` turn 2 returns prefill text and launches a new tab.
    const branchBefore = await branchHerdrSession(
      { client: fake.client, transcriptService, homeDir },
      {
        terminal: 't-claude',
        messageId: discovered.points[1]!.id,
        mode: 'before',
      },
    )
    expect(branchBefore.ok).toBe(true)
    if (branchBefore.ok) {
      expect(branchBefore.text).toBe('Second prompt')
      expect(branchBefore.sessionId).toBeTruthy()
      expect(branchBefore.terminal.address).not.toBe('t-claude')
    }
    expect(fake.killed.length).toBe(0)
    expect(fake.removed.length).toBe(0)

    // 2. Branch `after` assistant message 1 keeps turn 1 without prefill text.
    const branchAfter = await branchHerdrSession(
      { client: fake.client, transcriptService, homeDir },
      {
        terminal: 't-claude',
        messageId: discovered.messages[1]!.id,
        mode: 'after',
      },
    )
    expect(branchAfter.ok).toBe(true)
    if (branchAfter.ok) {
      expect(branchAfter.text).toBeUndefined()
      expect(branchAfter.sessionId).toBeTruthy()
    }

    // 3. Branch `before` first turn launches fresh session with prefill text.
    const branchFresh = await branchHerdrSession(
      { client: fake.client, transcriptService, homeDir },
      {
        terminal: 't-claude',
        messageId: discovered.points[0]!.id,
        mode: 'before',
      },
    )
    expect(branchFresh.ok).toBe(true)
    if (branchFresh.ok) {
      expect(branchFresh.text).toBe('First prompt')
      expect(branchFresh.sessionId).toBeUndefined()
    }

    // 4. Launch failure cleans up forked JSONL file cleanly.
    const beforeFiles = new Set(
      execFileSync('ls', [join(homeDir, '.claude', 'projects', '-tmp-repo')], {
        encoding: 'utf8',
      })
        .trim()
        .split('\n'),
    )
    fake.client.setFailRunOnce(true)
    const failed = await branchHerdrSession(
      { client: fake.client, transcriptService, homeDir },
      {
        terminal: 't-claude',
        messageId: discovered.points[1]!.id,
        mode: 'before',
      },
    )
    expect(failed.ok).toBe(false)
    const afterFiles = new Set(
      execFileSync('ls', [join(homeDir, '.claude', 'projects', '-tmp-repo')], {
        encoding: 'utf8',
      })
        .trim()
        .split('\n'),
    )
    expect(afterFiles).toEqual(beforeFiles)
  })

  test('agy native /rewind: parser guardrails, git conversation/both/code, non-git gating, mismatch Esc abort, and branch unsupported', async () => {
    // 1. Pure parser & matching helpers.
    expect(buildAgyRewindUpKeys(0)).toEqual(['up'])
    expect(buildAgyRewindUpKeys(3)).toEqual(['up', 'up', 'up'])
    expect(
      parseAgyRewindSelectedRow(
        '  Rewind Conversation\n  1. First prompt\n❯ Second prompt…\n  (current)',
      ),
    ).toBe('Second prompt…')
    expect(parseAgyRewindSelectedRow('No header here\n❯ Something')).toBeNull()
    expect(
      agyRewindRowMatches(
        'Fix   the   parser…',
        'Fix\nthe\nparser in rewind-agy.ts',
      ),
    ).toBe(true)
    expect(
      agyRewindRowMatches(
        'Fix the parser...',
        'Fix the parser with extra detail beyond 40 characters',
      ),
    ).toBe(true)
    expect(agyRewindRowMatches('(current)', 'Fix the parser')).toBe(false)
    expect(agyRewindRowMatches('Wrong prompt', 'Fix the parser')).toBe(false)

    const repo = createGitRepo()
    const nonGitDir = makeTempDir('vela-herdr-agy-nongit-')
    const homeDir = makeTempDir('vela-herdr-agy-home-')
    const shadowDir = makeTempDir('vela-herdr-agy-shadow-')
    const agySid = 'dddddddd-4444-4444-8444-444444444444'
    const agyPath = writeAgyTranscript(homeDir, agySid, {
      withAbandonedBranch: true,
    })

    let clock = Date.parse('2026-12-20T10:00:30.000Z')
    const checkpoints = new HerdrCheckpointStore({
      baseDir: shadowDir,
      now: () => clock,
    })

    // Git repo with NO shadow snapshots yet: agy still offers ['both', 'conversation'] (not 'code').
    const agyGitTerm = makeTerminal('t-agy-git', 'agy', repo)
    const agyNonGitTerm = makeTerminal('t-agy-nongit', 'agy', nonGitDir)
    const fake = createFakeClient([agyGitTerm, agyNonGitTerm])

    const bindings = new Map<string, SessionBinding>([
      [
        't-agy-git',
        {
          kind: 'file',
          engine: 'agy',
          sessionId: agySid,
          path: agyPath,
          source: 'pid',
        },
      ],
      [
        't-agy-nongit',
        {
          kind: 'file',
          engine: 'agy',
          sessionId: agySid,
          path: agyPath,
          source: 'pid',
        },
      ],
    ])
    const transcriptService = {
      resolveActiveBinding: async (address: string) => {
        const binding = bindings.get(address)
        return binding ? { binding } : null
      },
      notifySent: () => {},
    }

    const service = new HerdrRewindService({
      client: fake.client,
      checkpoints,
      transcriptService,
      homeDir,
      sleep: async () => {},
      agyTiming: {
        sendEnterDelayMs: 0,
        doubleEscDelayMs: 0,
        openPollMs: 1,
        openTimeoutMs: 10,
        selectSettleMs: 0,
        confirmSettleMs: 0,
      },
      resendInitialSettleMs: 0,
      stopWaitTimeoutMs: 20,
    })

    const gitNoCpInfo = await service.listRewindPoints('t-agy-git')
    expect(gitNoCpInfo.supported).toBe(true)
    expect(gitNoCpInfo.points.map((p) => p.text)).toEqual([
      'Agy turn 1',
      'Agy turn 2 edit app.ts',
    ])
    expect(gitNoCpInfo.points[1]!.modes).toEqual(['both', 'conversation'])
    expect(gitNoCpInfo.points[1]!.canRestoreCode).toBe(false)

    // Non-git dir also offers ['both', 'conversation'] via agy native double-Esc chat-only rewind.
    const nonGitInfo = await service.listRewindPoints('t-agy-nongit')
    expect(nonGitInfo.supported).toBe(true)
    expect(nonGitInfo.points[1]!.modes).toEqual(['both', 'conversation'])
    expect(nonGitInfo.points[1]!.canRestoreCode).toBe(false)

    // 2. Non-git `conversation` falls back cleanly without `/rewind` when double-Esc picker does not open.
    const nonGitConv = await service.executeRewind({
      terminal: 't-agy-nongit',
      messageId: nonGitInfo.points[1]!.id,
      mode: 'conversation',
    })
    expect(nonGitConv.ok).toBe(false)
    if (!nonGitConv.ok) expect(nonGitConv.code).toBe('unsupported_agent')
    expect(fake.attachWrites.length).toBe(0)
    fake.keyCalls.length = 0

    // 3. Simulate agy TUI picker state machine for live keystroke tests.
    let pickerOpen = false
    let pickerCursor = 2 // 0 = turn 1, 1 = turn 2, 2 = (current)
    let forceMismatch = false
    let agyRevertsDiskOnConfirm = true
    const pickerRows = ['Agy turn 1', 'Agy turn 2 edit app.ts', '(current)']

    fake.client.setOnKeys((_addr, keys) => {
      if (keys.length === 1 && keys[0] === 'enter') {
        if (!pickerOpen) {
          pickerOpen = true
          pickerCursor = 2
        } else {
          pickerOpen = false
          if (agyRevertsDiskOnConfirm) {
            writeFileSync(join(repo, 'app.ts'), 'export const version = 1\n')
          }
        }
      } else if (keys.every((k) => k === 'up') && pickerOpen) {
        pickerCursor = Math.max(0, pickerCursor - keys.length)
      } else if (keys.length === 1 && keys[0] === 'esc') {
        pickerOpen = false
      }
    })
    fake.client.setReadScreen(async () => {
      if (!pickerOpen) {
        return { text: 'agy > ', complete: true, how: 'screen', why: null }
      }
      const rendered = pickerRows
        .map((row, idx) => {
          const text =
            forceMismatch && idx === pickerCursor && idx < pickerRows.length - 1
              ? 'UNRELATED PROMPT'
              : row
          return idx === pickerCursor ? `❯ ${text}` : `  ${text}`
        })
        .join('\n')
      return {
        text: `Rewind Conversation\n${rendered}`,
        complete: true,
        how: 'screen',
        why: null,
      }
    })

    // 4. Git `conversation`-only: takes a fresh non-coalesced snapshot even within 1500ms
    //    of an earlier turn-edge snapshot, so recent edits survive agy's disk revert!
    await checkpoints.snapshot(repo)
    writeFileSync(
      join(repo, 'app.ts'),
      'export const version = 2 // keep me\n',
      'utf8',
    )
    clock += 100 // Strictly inside CHECKPOINT_COALESCE_MS (1500ms)
    const convRes = await service.executeRewind({
      terminal: 't-agy-git',
      messageId: gitNoCpInfo.points[1]!.id,
      mode: 'conversation',
    })
    expect(convRes.ok).toBe(true)
    if (convRes.ok) {
      expect(convRes.mode).toBe('conversation')
      expect(convRes.terminal.address).toBe('t-agy-git')
      expect(convRes.filesChanged).toBe(0)
    }
    expect(readFileSync(join(repo, 'app.ts'), 'utf8')).toBe(
      'export const version = 2 // keep me\n',
    )
    expect(fake.attachWrites.at(-1)?.data).toBe('/rewind')
    expect(fake.keyCalls.map((k) => k.keys)).toEqual([
      ['ctrl+u'],
      ['esc'],
      ['esc'],
      ['ctrl+u'],
      ['enter'],
      ['up'],
      ['enter'],
      ['ctrl+u'],
    ])

    // 4b. Trailing `ctrl+u` failure after confirming Enter still restores `keep.tree`!
    writeFileSync(
      join(repo, 'app.ts'),
      'export const version = 2.5 // keep after trailing ctrl+u error\n',
      'utf8',
    )
    clock += 100
    let confirmedEnterSeen = false
    const prevOnKeys = (_addr: string, keys: string[]) => {
      if (keys.length === 1 && keys[0] === 'enter') {
        if (!pickerOpen) {
          pickerOpen = true
          pickerCursor = 2
        } else {
          pickerOpen = false
          confirmedEnterSeen = true
          if (agyRevertsDiskOnConfirm) {
            writeFileSync(join(repo, 'app.ts'), 'export const version = 1\n')
          }
        }
      } else if (keys.every((k) => k === 'up') && pickerOpen) {
        pickerCursor = Math.max(0, pickerCursor - keys.length)
      } else if (keys.length === 1 && keys[0] === 'esc') {
        pickerOpen = false
      } else if (
        confirmedEnterSeen &&
        keys.length === 1 &&
        keys[0] === 'ctrl+u'
      ) {
        throw new Error('simulated transient ctrl+u failure')
      }
    }
    fake.client.setOnKeys(prevOnKeys)
    const trailingErrRes = await service.executeRewind({
      terminal: 't-agy-git',
      messageId: gitNoCpInfo.points[1]!.id,
      mode: 'conversation',
    })
    expect(trailingErrRes.ok).toBe(true)
    expect(readFileSync(join(repo, 'app.ts'), 'utf8')).toBe(
      'export const version = 2.5 // keep after trailing ctrl+u error\n',
    )
    confirmedEnterSeen = false
    // Restore clean handler for remaining assertions.
    fake.client.setOnKeys((_addr, keys) => {
      if (keys.length === 1 && keys[0] === 'enter') {
        if (!pickerOpen) {
          pickerOpen = true
          pickerCursor = 2
        } else {
          pickerOpen = false
          if (agyRevertsDiskOnConfirm) {
            writeFileSync(join(repo, 'app.ts'), 'export const version = 1\n')
          }
        }
      } else if (keys.every((k) => k === 'up') && pickerOpen) {
        pickerCursor = Math.max(0, pickerCursor - keys.length)
      } else if (keys.length === 1 && keys[0] === 'esc') {
        pickerOpen = false
      }
    })
    writeFileSync(
      join(repo, 'app.ts'),
      'export const version = 2 // keep me\n',
      'utf8',
    )
    clock = Date.parse('2026-12-20T10:05:00.000Z')

    // 5. Mandatory mismatch guardrail: sends `esc`, NEVER sends confirming `enter`, leaves files untouched!
    fake.keyCalls.length = 0
    forceMismatch = true
    const mismatchRes = await service.executeRewind({
      terminal: 't-agy-git',
      messageId: gitNoCpInfo.points[0]!.id,
      mode: 'both',
    })
    expect(mismatchRes.ok).toBe(false)
    if (!mismatchRes.ok) expect(mismatchRes.code).toBe('rewind_failed')
    expect(fake.keyCalls.map((k) => k.keys)).toEqual([
      ['ctrl+u'],
      ['enter'],
      ['up', 'up'],
      ['esc'],
    ])
    expect(readFileSync(join(repo, 'app.ts'), 'utf8')).toBe(
      'export const version = 2 // keep me\n',
    )
    forceMismatch = false

    // 6. Git `both` with shadow checkpoint also restores external edits missed by agy.
    writeFileSync(join(repo, 'external.txt'), 'outside agy\n', 'utf8')
    agyRevertsDiskOnConfirm = false
    clock += 5_000
    const bothRes = await service.executeRewind({
      terminal: 't-agy-git',
      messageId: gitNoCpInfo.points[1]!.id,
      mode: 'both',
    })
    expect(bothRes.ok).toBe(true)
    expect(readFileSync(join(repo, 'app.ts'), 'utf8')).toBe(
      'export const version = 1\n',
    )

    // 7. Non-git `both` succeeds cleanly even without any Git shadow checkpoint!
    fake.keyCalls.length = 0
    const nonGitBoth = await service.executeRewind({
      terminal: 't-agy-nongit',
      messageId: nonGitInfo.points[1]!.id,
      mode: 'both',
    })
    expect(nonGitBoth.ok).toBe(true)
    if (nonGitBoth.ok) {
      expect(nonGitBoth.mode).toBe('both')
      expect(nonGitBoth.filesChanged).toBe(0)
    }

    // 8. `rewindForResend` on git `agy` preserves workspace edits and delivers retried prompt in place.
    writeFileSync(
      join(repo, 'app.ts'),
      'export const version = 9 // resend\n',
      'utf8',
    )
    agyRevertsDiskOnConfirm = true
    clock += 5_000
    const agyResendOk = await service.rewindForResend({
      terminal: 't-agy-git',
      messageId: gitNoCpInfo.points[1]!.id,
      text: 'Edited Agy prompt',
    })
    expect(agyResendOk.ok).toBe(true)
    expect(readFileSync(join(repo, 'app.ts'), 'utf8')).toBe(
      'export const version = 9 // resend\n',
    )
    expect(fake.sendCalls.at(-1)).toEqual({
      terminal: 't-agy-git',
      text: 'Edited Agy prompt',
    })

    // 8b. `rewindForResend({ stopIfWorking: true })` on agy refuses with `agent_busy` and 0 `/rewind` keystrokes
    //     when stopping a working terminal times out.
    fake.keyCalls.length = 0
    fake.attachWrites.length = 0
    fake.client.setTerminalStatus('t-agy-git', 'working')
    fake.client.setKeepWorkingOnInterrupt(true)
    const busyTimeoutResend = await service.rewindForResend({
      terminal: 't-agy-git',
      messageId: gitNoCpInfo.points[1]!.id,
      text: 'Should not run while working',
      stopIfWorking: true,
    })
    fake.client.setKeepWorkingOnInterrupt(false)
    fake.client.setTerminalStatus('t-agy-git', 'done')
    expect(busyTimeoutResend.ok).toBe(false)
    if (!busyTimeoutResend.ok) {
      expect(busyTimeoutResend.code).toBe('agent_busy')
      expect(busyTimeoutResend.rewound).toBe(false)
    }
    expect(fake.keyCalls.length).toBe(0)
    expect(fake.attachWrites.length).toBe(0)

    // 9. Branching remains honestly unsupported for agy.
    const agyBranch = await branchHerdrSession(
      {
        client: fake.client,
        transcriptService: {
          ...transcriptService,
          getTranscript: async () => {
            throw new Error('unused')
          },
        },
        homeDir,
      },
      {
        terminal: 't-agy-git',
        messageId: gitNoCpInfo.points[1]!.id,
        mode: 'after',
      },
    )
    expect(agyBranch.ok).toBe(false)
    if (!agyBranch.ok) expect(agyBranch.code).toBe('unsupported_agent')
  })
})

describe('dispatchHerdrRequest IPC contract for rewind & branch', () => {
  test('validates Zod payloads and routes all 5 new methods', async () => {
    const repo = createGitRepo()
    const term = makeTerminal('t-claude', 'claude', repo)
    const fake = createFakeClient([term])
    const sender: HerdrIpcSender = {
      id: 1,
      isDestroyed: () => false,
      send: () => {},
      once: () => {},
    }
    const registry = new HerdrAttachRegistry()
    const seenTracker = new SeenTracker<HerdrTerminal>({
      setLabels: async () => term,
    })

    const calls: string[] = []
    const rewindService = {
      listRewindPoints: async (terminal: string) => {
        calls.push(`list:${terminal}`)
        return {
          supported: true,
          canRestoreConversation: true,
          canRestoreCode: true,
          points: [],
        }
      },
      previewRewind: async (terminal: string, messageId: string) => {
        calls.push(`preview:${terminal}:${messageId}`)
        return {
          available: true,
          source: 'git-shadow' as const,
          filesChanged: 0,
          insertions: 0,
          deletions: 0,
          files: [],
        }
      },
      executeRewind: async (input: {
        terminal: string
        messageId: string
        mode: string
      }) => {
        calls.push(`exec:${input.terminal}:${input.messageId}:${input.mode}`)
        return {
          ok: true as const,
          mode: 'both' as const,
          terminal: term,
          text: 'Prompt',
          filesChanged: 0,
        }
      },
      rewindForResend: async (input: {
        terminal: string
        messageId: string
        text: string
      }) => {
        calls.push(`resend:${input.terminal}:${input.messageId}:${input.text}`)
        return {
          ok: true as const,
          terminal: term,
          send: { turn: 2, started: true, status: 'working' },
        }
      },
    }
    const branchService = createHerdrBranchService({ client: fake.client })

    const extras = {
      rewindService,
      branchService: {
        branchSession: async (input: {
          terminal: string
          messageId?: string
          mode: 'after' | 'before'
        }) => {
          calls.push(`branch:${input.terminal}:${input.mode}`)
          return { ok: true as const, terminal: term }
        },
      },
    }
    void branchService

    await dispatchHerdrRequest(
      fake.client as unknown as HerdrClient,
      seenTracker,
      registry,
      sender,
      { method: 'listRewindPoints', terminal: 't-claude' },
      undefined,
      extras,
    )
    await dispatchHerdrRequest(
      fake.client as unknown as HerdrClient,
      seenTracker,
      registry,
      sender,
      { method: 'previewRewind', terminal: 't-claude', messageId: 'm1' },
      undefined,
      extras,
    )
    await dispatchHerdrRequest(
      fake.client as unknown as HerdrClient,
      seenTracker,
      registry,
      sender,
      {
        method: 'executeRewind',
        input: { terminal: 't-claude', messageId: 'm1', mode: 'both' },
      },
      undefined,
      extras,
    )
    await dispatchHerdrRequest(
      fake.client as unknown as HerdrClient,
      seenTracker,
      registry,
      sender,
      {
        method: 'rewindForResend',
        input: { terminal: 't-claude', messageId: 'm1', text: 'Retry' },
      },
      undefined,
      extras,
    )
    await dispatchHerdrRequest(
      fake.client as unknown as HerdrClient,
      seenTracker,
      registry,
      sender,
      {
        method: 'branchSession',
        input: { terminal: 't-claude', messageId: 'm1', mode: 'before' },
      },
      undefined,
      extras,
    )

    expect(calls).toEqual([
      'list:t-claude',
      'preview:t-claude:m1',
      'exec:t-claude:m1:both',
      'resend:t-claude:m1:Retry',
      'branch:t-claude:before',
    ])

    // Invalid rewind mode is rejected by Zod schema at the IPC boundary.
    await expect(
      dispatchHerdrRequest(
        fake.client as unknown as HerdrClient,
        seenTracker,
        registry,
        sender,
        {
          method: 'executeRewind',
          input: { terminal: 't-claude', messageId: 'm1', mode: 'invalid' },
        },
        undefined,
        extras,
      ),
    ).rejects.toThrow()
  })
})
