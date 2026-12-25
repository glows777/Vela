import { afterAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { HerdrClient } from '../src/main/herdr/client.ts'
import {
  dispatchHerdrRequest,
  HerdrAttachRegistry,
  type HerdrIpcSender,
} from '../src/main/herdr/ipc-dispatch.ts'
import { SeenTracker } from '../src/main/herdr/labels.ts'
import {
  encodeClaudeCwd,
  encodePiCwd,
} from '../src/main/herdr/parsers/normalize.ts'
import { HerdrTranscriptService } from '../src/main/herdr/transcript-service.ts'
import { terminalBindingSignature } from '../src/main/herdr/transcript-watch.ts'
import type { Message } from '../src/shared/bridge.ts'
import {
  HERDR_GUI_LAUNCH_LABEL,
  type HerdrSnapshot,
  type HerdrTerminal,
  type HerdrTranscriptState,
} from '../src/shared/herdr.ts'

const UUID_A = '11111111-2222-3333-4444-555555555555'
const tempDirs: string[] = []
function makeHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'vela-herdr-tsvc-'))
  tempDirs.push(dir)
  return dir
}

afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
})

async function waitUntil(
  check: () => boolean,
  label: string,
  timeoutMs = 2_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (check()) return
    await Bun.sleep(5)
  }
  if (check()) return
  throw new Error(`Timed out waiting for: ${label}`)
}

function makeTerminal(overrides: Partial<HerdrTerminal> = {}): HerdrTerminal {
  return {
    address: 't1',
    machine: null,
    engine: 'claude',
    name: null,
    title: 'Claude',
    labels: {},
    argv: ['/bin/zsh', '-l'],
    cwd: '/workspace/app',
    state: 'live',
    created_ms: 1,
    finished_ms: null,
    pid: 100,
    parent: null,
    cols: 80,
    rows: 24,
    keep: false,
    reason: null,
    exit_code: null,
    signal: null,
    turn: 1,
    reported: true,
    status: { state: 'idle', app: 'claude-code' },
    status_ms: 1,
    records: {},
    foreground: {
      pid: 200,
      name: 'claude',
      argv: ['claude'],
      cwd: '/workspace/app',
    },
    first_message: null,
    template: null,
    identity: '',
    ...overrides,
  }
}

function makeFakeClient(
  initial: HerdrTerminal[],
  files: Record<string, string>,
) {
  let snapshot: HerdrSnapshot = {
    connection: 'connected',
    socketPath: '/tmp/fake.sock',
    version: '0.1.23',
    coreName: 'local',
    features: [],
    terminals: initial,
    machines: [],
    docs: {},
    templates: [],
    herdrAppAvailable: false,
    sessionTitles: {},
  }
  const listeners = new Set<(snap: HerdrSnapshot) => void>()
  const readCalls: string[] = []

  const client = {
    getSnapshot: () => snapshot,
    subscribe(listener: (snap: HerdrSnapshot) => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    async fileRead({
      path: filePath,
      offset = 1,
      limit = 200,
    }: {
      path: string
      offset?: number
      limit?: number
    }) {
      readCalls.push(filePath)
      const content = files[filePath] ?? ''
      if (!content) return { text: '', first: 1, last: 0, lines: 0 }
      const rows = (
        content.endsWith('\n') ? content.slice(0, -1) : content
      ).split('\n')
      if (offset > rows.length) {
        throw new Error(`offset ${offset}: the file has ${rows.length} lines`)
      }
      const end = Math.min(rows.length, offset + limit - 1)
      return {
        text: `${rows.slice(offset - 1, end).join('\n')}\n`,
        first: offset,
        last: end,
        lines: rows.length,
      }
    },
    async machineExec() {
      return {
        stdout: '',
        stderr: '',
        stdoutBytes: new Uint8Array(),
        stderrBytes: new Uint8Array(),
        stdoutBase64: '',
        stderrBase64: '',
        code: 1,
        signal: null,
        truncated: false,
        timed_out: false,
        ms: 1,
      }
    },
  }

  const pushTerminals = (terminals: HerdrTerminal[]) => {
    snapshot = { ...snapshot, terminals }
    for (const listener of listeners) listener(snapshot)
  }

  return { client, readCalls, pushTerminals }
}

describe('HerdrTranscriptService & IPC wiring', () => {
  test('zero background/idle reads and dynamic zsh <-> claude switching on watched terminal', async () => {
    const home = makeHome()
    const relPath = `.claude/projects/${encodeClaudeCwd('/home/bob/app')}/${UUID_A}.jsonl`
    const files: Record<string, string> = {
      [relPath]: `${JSON.stringify({
        type: 'user',
        message: { role: 'user', content: 'Hello remote' },
      })}\n`,
    }

    const remote = makeTerminal({
      address: 'box/t1',
      machine: 'box',
      cwd: '/home/bob/app',
      labels: { 'vela.session': `claude:id:${UUID_A}` },
      foreground: {
        pid: 300,
        name: 'claude',
        argv: ['claude'],
        cwd: '/home/bob/app',
      },
    })
    const background = makeTerminal({
      address: 'box/t2',
      machine: 'box',
      cwd: '/home/bob/app',
      labels: { 'vela.session': `claude:id:${UUID_A}` },
    })

    const { client, readCalls, pushTerminals } = makeFakeClient(
      [remote, background],
      files,
    )
    const service = new HerdrTranscriptService({ client, homeDir: home })
    const updates: HerdrTranscriptState<Message>[] = []
    service.onUpdate((state) => updates.push(state))

    // Unwatched snapshot updates trigger ZERO fileRead calls.
    pushTerminals([
      { ...remote, turn: 2 },
      { ...background, turn: 5 },
    ])
    await Bun.sleep(10)
    expect(readCalls).toEqual([])

    // Opening with watch=true loads transcript.
    const initial = await service.getTranscript('box/t1', true)
    expect(initial.binding).toMatchObject({
      kind: 'file',
      engine: 'claude',
      sessionId: UUID_A,
    })
    expect(initial.messages.map((m) => m.text)).toEqual(['Hello remote'])

    // Background terminal turn change still causes zero reads.
    const countBeforeBg = readCalls.length
    pushTerminals([
      { ...remote, turn: 2 },
      { ...background, turn: 6 },
    ])
    await Bun.sleep(10)
    expect(readCalls.length).toBe(countBeforeBg)

    // Watched terminal switches foreground from claude -> zsh (clears label too).
    pushTerminals([
      {
        ...remote,
        labels: {},
        status: null,
        foreground: {
          pid: 100,
          name: 'zsh',
          argv: ['-zsh'],
          cwd: '/home/bob/app',
        },
      },
      background,
    ])
    await waitUntil(
      () => updates.at(-1)?.binding.kind === 'unbound',
      'foreground switch to shell',
    )
    expect(updates.at(-1)?.binding).toEqual({
      kind: 'unbound',
      engine: 'shell',
      reason: 'shell_terminal',
    })

    service.dispose()
  })

  test('serves local vela CLI via daemon RPC and supports loadEarlier', async () => {
    const home = makeHome()
    const terminal = makeTerminal({
      address: 't5',
      machine: null,
      engine: 'vela',
      labels: { 'vela.session': 'vela:id:sess-vela-1' },
      foreground: { pid: 50, name: 'vela', argv: ['vela'], cwd: '/repo' },
      status: { state: 'idle', app: 'vela' },
    })
    const { client } = makeFakeClient([terminal], {})
    const rpcCalls: { sessionId: string; before?: string; recent?: boolean }[] =
      []
    const mkMsg = (id: string, text: string): Message => ({
      id,
      sessionId: 'sess-vela-1',
      role: 'user',
      text,
      createdAt: '2026-01-01T00:00:00Z',
    })

    const service = new HerdrTranscriptService({
      client,
      homeDir: home,
      async fetchVelaMessages(input) {
        rpcCalls.push(input)
        if (input.before === 'cursor-1') {
          return { messages: [mkMsg('m1', 'Earlier')], prevCursor: undefined }
        }
        return { messages: [mkMsg('m2', 'Latest')], prevCursor: 'cursor-1' }
      },
    })

    const state = await service.getTranscript('t5', false)
    expect(state.binding).toEqual({
      kind: 'vela-rpc',
      engine: 'vela',
      sessionId: 'sess-vela-1',
      source: 'label',
    })
    expect(state.hasEarlier).toBe(true)
    expect(state.messages.map((m) => m.text)).toEqual(['Latest'])

    const earlier = await service.loadEarlier('t5')
    expect(earlier.hasEarlier).toBe(false)
    expect(earlier.messages.map((m) => m.text)).toEqual(['Earlier', 'Latest'])
    expect(rpcCalls).toHaveLength(2)
    service.dispose()
  })

  test('IPC dispatch validates transcript methods and enforces allowlist on bindTranscript', async () => {
    const home = makeHome()
    const projDir = join(
      home,
      '.claude',
      'projects',
      encodeClaudeCwd('/workspace/app'),
    )
    mkdirSync(projDir, { recursive: true })
    const validPath = join(projDir, `${UUID_A}.jsonl`)
    const line = `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'Bound msg' } })}\n`
    writeFileSync(validPath, line)

    const terminal = makeTerminal({ address: 't1', machine: null })
    const { client } = makeFakeClient([terminal], { [validPath]: line })
    const service = new HerdrTranscriptService({ client, homeDir: home })
    const seen = new SeenTracker<HerdrTerminal>(async () => terminal)
    const registry = new HerdrAttachRegistry()
    const sender: HerdrIpcSender = {
      id: 1,
      isDestroyed: () => false,
      sendEvent: () => {},
    }

    const candidates = (await dispatchHerdrRequest(
      client as unknown as HerdrClient,
      seen,
      registry,
      sender,
      { method: 'listTranscriptCandidates', terminal: 't1' },
      service,
    )) as { sessionId: string; path: string }[]
    expect(candidates).toHaveLength(1)
    expect(candidates[0]!.sessionId).toBe(UUID_A)

    // Path traversal is rejected loudly.
    await expect(
      dispatchHerdrRequest(
        client as unknown as HerdrClient,
        seen,
        registry,
        sender,
        {
          method: 'bindTranscript',
          terminal: 't1',
          sessionId: UUID_A,
          path: '/etc/passwd',
        },
        service,
      ),
    ).rejects.toThrow(/escapes/i)

    // Valid candidate binds cleanly.
    const bound = (await dispatchHerdrRequest(
      client as unknown as HerdrClient,
      seen,
      registry,
      sender,
      {
        method: 'bindTranscript',
        terminal: 't1',
        sessionId: UUID_A,
        path: validPath,
      },
      service,
    )) as HerdrTranscriptState<Message>
    expect(bound.binding).toEqual({
      kind: 'file',
      engine: 'claude',
      sessionId: UUID_A,
      source: 'manual',
    })
    expect(bound.messages.map((m) => m.text)).toEqual(['Bound msg'])

    service.dispose()
  })

  test('suspends watches while hidden and resumes live updates on reopen', async () => {
    const home = makeHome()
    const relPath = `.claude/projects/${encodeClaudeCwd('/home/bob/app')}/${UUID_A}.jsonl`
    const files: Record<string, string> = {
      [relPath]: `${JSON.stringify({
        type: 'user',
        message: { role: 'user', content: 'Turn 1' },
      })}\n`,
    }
    const remote = makeTerminal({
      address: 'box/t9',
      machine: 'box',
      cwd: '/home/bob/app',
      foreground: {
        pid: 200,
        name: 'claude',
        argv: ['claude'],
        cwd: '/home/bob/app',
      },
      labels: { 'vela.session': `claude:id:${UUID_A}` },
      turn: 1,
    })
    const { client, readCalls, pushTerminals } = makeFakeClient([remote], files)
    const service = new HerdrTranscriptService({ client, homeDir: home })
    const updates: HerdrTranscriptState<Message>[] = []
    service.onUpdate((state) => updates.push(state))

    await service.getTranscript('box/t9', true)
    service.setPaused(true)

    // While hidden, turn changes cause zero reads.
    const readsWhilePaused = readCalls.length
    files[relPath] += `${JSON.stringify({
      type: 'user',
      message: { role: 'user', content: 'Turn 2' },
    })}\n`
    pushTerminals([{ ...remote, turn: 2 }])
    await Bun.sleep(15)
    expect(readCalls.length).toBe(readsWhilePaused)

    // Reopening resumes watching and emits the missed turn.
    service.setPaused(false)
    await waitUntil(
      () => (updates.at(-1)?.messages.length ?? 0) >= 2,
      'missed turn after resume',
    )
    expect(updates.at(-1)?.messages.map((m) => m.text)).toEqual([
      'Turn 1',
      'Turn 2',
    ])

    // Subsequent turns continue streaming live after reopen.
    files[relPath] += `${JSON.stringify({
      type: 'user',
      message: { role: 'user', content: 'Turn 3' },
    })}\n`
    pushTerminals([{ ...remote, turn: 3 }])
    await waitUntil(
      () => (updates.at(-1)?.messages.length ?? 0) >= 3,
      'turn 3 after reopen',
    )
    expect(updates.at(-1)?.messages.map((m) => m.text)).toEqual([
      'Turn 1',
      'Turn 2',
      'Turn 3',
    ])

    service.dispose()
  })

  test('tails cleanly at EOF without offset errors, handles truncation, and serves cached reopens immediately', async () => {
    const home = makeHome()
    const relPath = `.claude/projects/${encodeClaudeCwd('/home/bob/app')}/${UUID_A}.jsonl`
    const mkLine = (text: string) =>
      `${JSON.stringify({
        type: 'user',
        message: { role: 'user', content: text },
      })}\n`
    const files: Record<string, string> = {
      [relPath]: mkLine('First') + mkLine('Second'),
    }
    const remote = makeTerminal({
      address: 'box/t10',
      machine: 'box',
      cwd: '/home/bob/app',
      foreground: {
        pid: 201,
        name: 'claude',
        argv: ['claude'],
        cwd: '/home/bob/app',
      },
      labels: { 'vela.session': `claude:id:${UUID_A}` },
      turn: 1,
    })
    const { client, pushTerminals } = makeFakeClient([remote], files)
    const service = new HerdrTranscriptService({ client, homeDir: home })
    const updates: HerdrTranscriptState<Message>[] = []
    service.onUpdate((state) => updates.push(state))

    const initial = await service.getTranscript('box/t10', true)
    expect(initial.error).toBeUndefined()
    expect(initial.messages.map((m) => m.text)).toEqual(['First', 'Second'])

    // Trigger watch refresh at EOF with zero new lines (strict fileRead rejects offset > lines).
    pushTerminals([{ ...remote, turn: 2 }])
    await Bun.sleep(20)
    expect(updates).toEqual([])

    // Append a new line, unwatch, then reopen: cached state returns immediately while background tail emits the new line.
    service.unwatch('box/t10')
    files[relPath] += mkLine('Third')
    const reopened = await service.getTranscript('box/t10', true)
    expect(reopened.error).toBeUndefined()
    expect(reopened.messages.map((m) => m.text)).toEqual(['First', 'Second'])
    await waitUntil(
      () => (updates.at(-1)?.messages.length ?? 0) >= 3,
      'background tail after reopen',
    )
    expect(updates.at(-1)?.error).toBeUndefined()
    expect(updates.at(-1)?.messages.map((m) => m.text)).toEqual([
      'First',
      'Second',
      'Third',
    ])

    // File truncation recovers cleanly on next refresh without surfacing an offset error.
    files[relPath] = mkLine('Reset')
    pushTerminals([{ ...remote, turn: 3 }])
    await waitUntil(
      () =>
        updates
          .at(-1)
          ?.messages.map((m) => m.text)
          .join(',') === 'Reset',
      'truncation reset update',
    )
    expect(updates.at(-1)?.error).toBeUndefined()
    expect(updates.at(-1)?.messages.map((m) => m.text)).toEqual(['Reset'])

    service.dispose()
  })

  test('overlap tail preserves hydrated agy transcript_full content on the final line', async () => {
    const home = makeHome()
    const compact = `.gemini/antigravity-cli/brain/${UUID_A}/.system_generated/logs/transcript.jsonl`
    const full = `.gemini/antigravity-cli/brain/${UUID_A}/.system_generated/logs/transcript_full.jsonl`
    const files: Record<string, string> = {
      [compact]: `${[
        JSON.stringify({
          type: 'USER_INPUT',
          step_index: 1,
          status: 'DONE',
          content: '<USER_REQUEST>Ask</USER_REQUEST>',
        }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          step_index: 2,
          status: 'DONE',
          content: 'truncated stub...',
          truncated_fields: ['content'],
        }),
      ].join('\n')}\n`,
      [full]: `${[
        JSON.stringify({
          type: 'USER_INPUT',
          step_index: 1,
          status: 'DONE',
          content: '<USER_REQUEST>Ask</USER_REQUEST>',
        }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          step_index: 2,
          status: 'DONE',
          content: 'Full hydrated assistant reply preserved across EOF tail.',
        }),
      ].join('\n')}\n`,
    }
    const agyTerm = makeTerminal({
      address: 'box/t12',
      machine: 'box',
      engine: 'agy',
      cwd: '/home/bob/app',
      foreground: {
        pid: 202,
        name: 'agy',
        argv: ['agy'],
        cwd: '/home/bob/app',
      },
      status: { state: 'idle', app: 'agy' },
      labels: { 'vela.session': `agy:id:${UUID_A}` },
      turn: 1,
    })
    const { client, pushTerminals } = makeFakeClient([agyTerm], files)
    const service = new HerdrTranscriptService({ client, homeDir: home })
    const updates: HerdrTranscriptState<Message>[] = []
    service.onUpdate((state) => updates.push(state))

    const opened = await service.getTranscript('box/t12', true)
    expect(opened.messages.map((m) => m.text)).toEqual([
      'Ask',
      'Full hydrated assistant reply preserved across EOF tail.',
    ])

    // Trigger overlap tail at EOF with no new lines appended.
    pushTerminals([{ ...agyTerm, turn: 2 }])
    await Bun.sleep(20)
    expect(updates).toEqual([])

    // Reopen cached and verify background overlap tail still preserves hydrated final line.
    service.unwatch('box/t12')
    const reopened = await service.getTranscript('box/t12', true)
    await Bun.sleep(20)
    expect(reopened.messages.at(-1)?.text).toBe(
      'Full hydrated assistant reply preserved across EOF tail.',
    )
    expect(updates).toEqual([])

    service.dispose()
  })

  test('treats missing newly bound claude/vela transcripts as empty without red error, and polls watched pending terminals until bound', async () => {
    const home = makeHome()
    const claudeRel = `.claude/projects/${encodeClaudeCwd('/workspace/new-repo')}/${UUID_A}.jsonl`
    const claudeAbs = join(home, claudeRel)
    const files: Record<string, string> = {}
    const labelWrites: Array<[string, Record<string, string>]> = []
    let readCount = 0

    const claudeTerm = makeTerminal({
      address: 't-claude',
      machine: null,
      cwd: '/workspace/new-repo',
      argv: ['claude', '--session-id', UUID_A],
      labels: {
        'vela.session': `claude:id:${UUID_A}`,
        [HERDR_GUI_LAUNCH_LABEL]: '1',
      },
      foreground: {
        pid: 301,
        name: 'claude',
        argv: ['claude', '--session-id', UUID_A],
        cwd: '/workspace/new-repo',
      },
    })
    const piTerm = makeTerminal({
      address: 't-pi',
      machine: null,
      engine: 'pi',
      cwd: '/workspace/new-repo',
      argv: ['pi', '--session-id', UUID_A],
      labels: {
        'vela.session': `pi:id:${UUID_A}`,
        [HERDR_GUI_LAUNCH_LABEL]: '1',
      },
      status: { state: 'working', app: 'pi' },
      foreground: {
        pid: 302,
        name: 'pi',
        argv: ['pi', '--session-id', UUID_A],
        cwd: '/workspace/new-repo',
      },
    })
    const codexRemote = makeTerminal({
      address: 'box/t-codex',
      machine: 'box',
      engine: 'codex',
      cwd: '/srv/app',
      argv: ['codex', '--no-daemon'],
      labels: { [HERDR_GUI_LAUNCH_LABEL]: '1' },
      status: { state: 'working', app: 'codex' },
      foreground: {
        pid: 888,
        name: 'codex',
        argv: ['codex', '--no-daemon'],
        cwd: '/srv/app',
      },
    })
    const velaTerm = makeTerminal({
      address: 't-vela',
      machine: null,
      engine: 'vela',
      cwd: '/workspace/new-repo',
      argv: ['vela', '--session', 'sess-fresh'],
      labels: {
        'vela.session': 'vela:id:sess-fresh',
        [HERDR_GUI_LAUNCH_LABEL]: '1',
      },
      status: { state: 'idle', app: 'vela' },
      foreground: {
        pid: 303,
        name: 'vela',
        argv: ['vela', '--session', 'sess-fresh'],
        cwd: '/workspace/new-repo',
      },
    })

    let codexReady = false
    const codexRel = `.codex/sessions/2026/12/17/rollout-2026-12-17T00-00-00-${UUID_A}.jsonl`
    let velaReady = false
    const snapshot: HerdrSnapshot = {
      connection: 'connected',
      socketPath: '/tmp/fake.sock',
      version: '0.1.23',
      coreName: 'local',
      features: [],
      terminals: [claudeTerm, piTerm, codexRemote, velaTerm],
      machines: [],
      docs: {},
      templates: [],
      herdrAppAvailable: false,
      sessionTitles: {},
    }
    const client = {
      getSnapshot: () => snapshot,
      subscribe: () => () => {},
      async label(terminal: string, labels: Record<string, string>) {
        labelWrites.push([terminal, labels])
        return codexRemote
      },
      async fileRead({
        path: filePath,
        offset = 1,
        limit = 200,
      }: {
        path: string
        offset?: number
        limit?: number
      }) {
        readCount++
        if (!(filePath in files)) {
          const err = new Error(
            `ENOENT: no such file or directory, open '${filePath}'`,
          ) as NodeJS.ErrnoException
          err.code = 'ENOENT'
          throw err
        }
        const content = files[filePath]!
        const rows = (
          content.endsWith('\n') ? content.slice(0, -1) : content
        ).split('\n')
        if (offset > rows.length) {
          throw new Error(`offset ${offset}: the file has ${rows.length} lines`)
        }
        const end = Math.min(rows.length, offset + limit - 1)
        return {
          text: `${rows.slice(offset - 1, end).join('\n')}\n`,
          first: offset,
          last: end,
          lines: rows.length,
        }
      },
      async machineExec({ argv }: { argv?: string[] }) {
        if (argv?.[0] === 'printenv' && argv[1] === 'HOME') {
          return {
            stdout: '/home/bob\n',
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
        }
        if (
          codexReady &&
          argv?.[0] === 'sh' &&
          argv[1] === '-c' &&
          argv[3] === '_' &&
          argv[4] === '888'
        ) {
          return {
            stdout: `0100002\t/home/bob/${codexRel}\n`,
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
        }
        return {
          stdout: '',
          stderr: '',
          stdoutBytes: new Uint8Array(),
          stderrBytes: new Uint8Array(),
          stdoutBase64: '',
          stderrBase64: '',
          code: 1,
          signal: null,
          truncated: false,
          timed_out: false,
          ms: 1,
        }
      },
    }

    const service = new HerdrTranscriptService({
      client,
      homeDir: home,
      pendingPollMs: 25,
      async fetchVelaMessages() {
        if (!velaReady) {
          throw new Error('Session not found: sess-fresh')
        }
        return {
          messages: [
            {
              id: 'vm-1',
              sessionId: 'sess-fresh',
              role: 'user',
              text: 'Hello Vela',
              createdAt: '2026-12-17T00:00:00Z',
            },
          ],
        }
      },
    })
    const updates: HerdrTranscriptState<Message>[] = []
    service.onUpdate((state) => updates.push(state))

    // 1. Newly launched Claude file does not exist yet (not even parent dir) -> zero error, empty messages.
    const claudeInit = await service.getTranscript('t-claude', true)
    expect(claudeInit.binding).toEqual({
      kind: 'file',
      engine: 'claude',
      sessionId: UUID_A,
      source: 'label',
    })
    expect(claudeInit.error).toBeUndefined()
    expect(claudeInit.messages).toEqual([])

    // Once directory + file materialize, watched poll picks up messages with zero error and stops polling.
    mkdirSync(
      join(home, '.claude', 'projects', encodeClaudeCwd('/workspace/new-repo')),
      {
        recursive: true,
      },
    )
    const claudeLine = `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'First Claude msg' } })}\n`
    writeFileSync(claudeAbs, claudeLine)
    files[claudeAbs] = claudeLine
    await waitUntil(
      () =>
        (updates.filter((u) => u.terminal === 't-claude').at(-1)?.messages
          .length ?? 0) > 0,
      't-claude transcript materialize',
    )
    expect(
      updates
        .filter((u) => u.terminal === 't-claude')
        .at(-1)
        ?.messages.map((m) => m.text),
    ).toEqual(['First Claude msg'])
    service.unwatch('t-claude')

    // 2. Newly launched Vela session before DB row exists -> zero error, promotes once row exists.
    const velaInit = await service.getTranscript('t-vela', true)
    expect(velaInit.binding.kind).toBe('vela-rpc')
    expect(velaInit.error).toBeUndefined()
    expect(velaInit.messages).toEqual([])
    velaReady = true
    await waitUntil(
      () =>
        (updates.filter((u) => u.terminal === 't-vela').at(-1)?.messages
          .length ?? 0) > 0,
      't-vela session materialize',
    )
    expect(
      updates
        .filter((u) => u.terminal === 't-vela')
        .at(-1)
        ?.messages.map((m) => m.text),
    ).toEqual(['Hello Vela'])
    service.unwatch('t-vela')

    // 3. Watched pending pi terminal promotes from pending -> file when JSONL is created.
    const piInit = await service.getTranscript('t-pi', true)
    expect(piInit.binding).toEqual({
      kind: 'pending',
      engine: 'pi',
      sessionId: UUID_A,
      reason: 'awaiting_transcript',
    })
    expect(piInit.error).toBeUndefined()
    const piDir = join(
      home,
      '.pi',
      'agent',
      'sessions',
      encodePiCwd('/workspace/new-repo'),
    )
    mkdirSync(piDir, { recursive: true })
    const piFile = join(piDir, `2026-12-17T00-00-00_${UUID_A}.jsonl`)
    const piLine = `${JSON.stringify({ type: 'message', id: 'p1', message: { role: 'user', content: 'Hello pi' } })}\n`
    writeFileSync(piFile, piLine)
    files[piFile] = piLine
    await waitUntil(
      () =>
        updates.filter((u) => u.terminal === 't-pi').at(-1)?.binding.kind ===
        'file',
      't-pi pending promotion',
    )
    const piLast = updates.filter((u) => u.terminal === 't-pi').at(-1)
    expect(piLast?.binding).toEqual({
      kind: 'file',
      engine: 'pi',
      sessionId: UUID_A,
      source: 'label',
    })
    expect(piLast?.messages.map((m) => m.text)).toEqual(['Hello pi'])
    service.unwatch('t-pi')

    // 4. Remote vela.gui=1 codex promotes pending -> file via FD and persists vela.session label.
    const codexInit = await service.getTranscript('box/t-codex', true)
    expect(codexInit.binding).toEqual({
      kind: 'pending',
      engine: 'codex',
      reason: 'awaiting_transcript',
    })
    codexReady = true
    files[codexRel] =
      `${JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'Audit codex' } })}\n`
    await waitUntil(
      () =>
        updates.filter((u) => u.terminal === 'box/t-codex').at(-1)?.binding
          .kind === 'file' && labelWrites.length > 0,
      'codex pending promotion and label persist',
    )
    const codexLast = updates.filter((u) => u.terminal === 'box/t-codex').at(-1)
    expect(codexLast?.binding).toEqual({
      kind: 'file',
      engine: 'codex',
      sessionId: UUID_A,
      source: 'pid',
    })
    expect(codexLast?.messages.map((m) => m.text)).toEqual(['Audit codex'])
    expect(labelWrites).toEqual([
      ['box/t-codex', { 'vela.session': `codex:id:${UUID_A}` }],
    ])

    // 5. Pausing stops pending polling immediately (zero reads while paused).
    service.unwatch('box/t-codex')
    codexReady = false
    await service.getTranscript('box/t-codex', true)
    service.setPaused(true)
    const readsAfterPause = readCount
    await Bun.sleep(70)
    expect(readCount).toBe(readsAfterPause)

    service.dispose()
  })

  test('unwatch/setPaused during in-flight getTranscript(addr, true) leaks zero watchers/polls, and persistent errors do not spin startup polls', async () => {
    const home = makeHome()
    const eaccesRel = `.claude/projects/${encodeClaudeCwd('/workspace/locked')}/${UUID_A}.jsonl`
    const raceTerm = makeTerminal({
      address: 'box/t-race',
      machine: 'box',
      engine: 'codex',
      cwd: '/srv/app',
      argv: ['codex', '--no-daemon'],
      labels: { [HERDR_GUI_LAUNCH_LABEL]: '1' },
      status: { state: 'working', app: 'codex' },
      foreground: {
        pid: 991,
        name: 'codex',
        argv: ['codex', '--no-daemon'],
        cwd: '/srv/app',
      },
    })
    const lockedTerm = makeTerminal({
      address: 'box/t-eacces',
      machine: 'box',
      engine: 'claude',
      cwd: '/workspace/locked',
      labels: {
        'vela.session': `claude:id:${UUID_A}`,
        [HERDR_GUI_LAUNCH_LABEL]: '1',
      },
      status: { state: 'idle', app: 'claude' },
      foreground: {
        pid: 992,
        name: 'claude',
        argv: ['claude'],
        cwd: '/workspace/locked',
      },
    })

    let releaseRaceExec!: () => void
    const raceExecGate = new Promise<void>((resolve) => {
      releaseRaceExec = resolve
    })
    let raceExecCalls = 0
    let eaccesReadCalls = 0
    const snapshot: HerdrSnapshot = {
      connection: 'connected',
      socketPath: '/tmp/fake.sock',
      version: '0.1.23',
      coreName: 'local',
      features: [],
      terminals: [raceTerm, lockedTerm],
      machines: [],
      docs: {},
      templates: [],
      herdrAppAvailable: false,
      sessionTitles: {},
    }
    const client = {
      getSnapshot: () => snapshot,
      subscribe: () => () => {},
      async fileRead({ path: filePath }: { path: string }) {
        if (filePath === eaccesRel) {
          eaccesReadCalls++
          const err = new Error(
            'EACCES: permission denied',
          ) as NodeJS.ErrnoException
          err.code = 'EACCES'
          throw err
        }
        return { text: '', first: 1, last: 0, lines: 0 }
      },
      async machineExec() {
        raceExecCalls++
        if (raceExecCalls === 1) {
          await raceExecGate
        }
        return {
          stdout: '',
          stderr: '',
          stdoutBytes: new Uint8Array(),
          stderrBytes: new Uint8Array(),
          stdoutBase64: '',
          stderrBase64: '',
          code: 1,
          signal: null,
          truncated: false,
          timed_out: false,
          ms: 1,
        }
      },
    }

    const service = new HerdrTranscriptService({
      client,
      homeDir: home,
      pendingPollMs: 20,
    })

    // Start getTranscript(addr, true), then unwatch while resolveSessionBinding is awaiting.
    const inFlight = service.getTranscript('box/t-race', true)
    await waitUntil(
      () => raceExecCalls === 1,
      'in-flight resolveSessionBinding exec',
    )
    expect(raceExecCalls).toBe(1)
    service.unwatch('box/t-race')
    releaseRaceExec()
    await inFlight

    // Wait > 3 poll intervals + pause/resume cycle: zero extra probes must run after the in-flight fallback settles.
    const probesAfterUnwatch = raceExecCalls
    await Bun.sleep(80)
    service.setPaused(true)
    service.setPaused(false)
    await Bun.sleep(80)
    expect(raceExecCalls).toBe(probesAfterUnwatch)

    // Persistent EACCES error must surface error and NOT spin the 800ms startup poll timer.
    const locked = await service.getTranscript('box/t-eacces', true)
    expect(locked.error).toContain('EACCES')
    const readsAfterError = eaccesReadCalls
    await Bun.sleep(80)
    expect(eaccesReadCalls).toBe(readsAfterError)

    service.dispose()
  })

  test('notifySent nudges actively watched terminals quickly and skips follow-up once echoed', async () => {
    const home = makeHome()
    const rel = `.claude/projects/${encodeClaudeCwd('/workspace/app')}/${UUID_A}.jsonl`
    const term = makeTerminal({
      address: 'box/t-send',
      machine: 'box',
      labels: { 'vela.session': `claude:id:${UUID_A}` },
    })
    const files: Record<string, string> = {
      [rel]: `${JSON.stringify({ type: 'user', uuid: 'u1', timestamp: '2026-12-17T00:00:00Z', message: { role: 'user', content: 'First' } })}\n`,
    }
    const fake = makeFakeClient([term], files)
    const updates: number[] = []
    const service = new HerdrTranscriptService({
      client: fake.client,
      homeDir: home,
      sendNudgeDelaysMs: [25, 120],
    })
    service.onUpdate((state) => updates.push(state.messages.length))

    const initial = await service.getTranscript('box/t-send', true)
    expect(initial.messages).toHaveLength(1)
    const readsBefore = fake.readCalls.length

    // Unwatched terminal is a no-op.
    service.notifySent('box/t-unwatched')
    await Bun.sleep(40)
    expect(fake.readCalls.length).toBe(readsBefore)

    // Append new user message before the fast nudge fires; fast nudge catches it and suppresses follow-up.
    files[rel] +=
      `${JSON.stringify({ type: 'user', uuid: 'u2', parentUuid: 'u1', timestamp: '2026-12-17T00:00:02Z', message: { role: 'user', content: 'Second' } })}\n`
    service.notifySent('box/t-send')
    await waitUntil(() => updates.length >= 1, 'fast send nudge update')
    expect(updates).toEqual([2])
    const readsAfterFast = fake.readCalls.length
    await Bun.sleep(130)
    expect(fake.readCalls.length).toBe(readsAfterFast)

    // When fast nudge sees no new user message yet, follow-up nudge fires at delay[1].
    service.notifySent('box/t-send')
    await waitUntil(
      () => fake.readCalls.length > readsAfterFast,
      'fast nudge read',
    )
    const readsMid = fake.readCalls.length
    expect(readsMid).toBeGreaterThan(readsAfterFast)
    files[rel] +=
      `${JSON.stringify({ type: 'user', uuid: 'u3', parentUuid: 'u2', timestamp: '2026-12-17T00:00:04Z', message: { role: 'user', content: 'Third' } })}\n`
    await waitUntil(() => updates.length >= 2, 'follow-up nudge update')
    expect(fake.readCalls.length).toBeGreaterThan(readsMid)
    expect(updates).toEqual([2, 3])

    service.dispose()
  })

  test('silently prefetches strictly 1 earlier page after open and loadEarlier with zero extra reads on cache hit or hasEarlier=false', async () => {
    const home = makeHome()
    const rel = `.claude/projects/${encodeClaudeCwd('/workspace/app')}/${UUID_A}.jsonl`
    const mkUser = (n: number) =>
      `${JSON.stringify({
        type: 'user',
        uuid: `u${n}`,
        timestamp: `2026-12-17T00:00:0${n}Z`,
        message: { role: 'user', content: `m${n}` },
      })}\n`
    const files: Record<string, string> = {
      [rel]: [1, 2, 3, 4, 5, 6].map(mkUser).join(''),
    }
    const term = makeTerminal({
      address: 'box/t-pre',
      machine: 'box',
      labels: { 'vela.session': `claude:id:${UUID_A}` },
      turn: 1,
    })

    const readOps: Array<{ offset: number; limit: number }> = []
    let snapshot: HerdrSnapshot = {
      connection: 'connected',
      socketPath: '/tmp/fake.sock',
      version: '0.1.23',
      coreName: 'local',
      features: [],
      terminals: [term],
      machines: [],
      docs: {},
      templates: [],
      herdrAppAvailable: false,
      sessionTitles: {},
    }
    const listeners = new Set<(snap: HerdrSnapshot) => void>()
    const client = {
      getSnapshot: () => snapshot,
      subscribe(listener: (snap: HerdrSnapshot) => void) {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
      async fileRead({
        path: filePath,
        offset = 1,
        limit = 200,
      }: {
        path: string
        offset?: number
        limit?: number
      }) {
        readOps.push({ offset, limit })
        const content = files[filePath] ?? ''
        const rows = content.trimEnd().split('\n')
        if (offset > rows.length) {
          throw new Error(`offset ${offset}: the file has ${rows.length} lines`)
        }
        const end = Math.min(rows.length, offset + limit - 1)
        return {
          text: `${rows.slice(offset - 1, end).join('\n')}\n`,
          first: offset,
          last: end,
          lines: rows.length,
        }
      },
      async machineExec() {
        return {
          stdout: '',
          stderr: '',
          stdoutBytes: new Uint8Array(),
          stderrBytes: new Uint8Array(),
          stdoutBase64: '',
          stderrBase64: '',
          code: 1,
          signal: null,
          truncated: false,
          timed_out: false,
          ms: 1,
        }
      },
    }

    const service = new HerdrTranscriptService({
      client,
      homeDir: home,
      pageSize: 2,
      prefetchDelayMs: 5,
    })

    const opened = await service.getTranscript('box/t-pre', true)
    expect(opened.messages.map((m) => m.text)).toEqual(['m5', 'm6'])
    expect(opened.hasEarlier).toBe(true)

    // Background prefetch fetches lines 3..4 once and stops (never fetches lines 1..2).
    await waitUntil(
      () => readOps.some((op) => op.offset === 3 && op.limit === 2),
      'background prefetch of lines 3..4',
    )
    await Bun.sleep(20)
    const earlierReadsAfterOpen = readOps.filter(
      (op) => op.offset === 3 && op.limit === 2,
    )
    const twoPagesBackReads = readOps.filter(
      (op) => op.offset === 1 && op.limit === 2,
    )
    expect(earlierReadsAfterOpen).toHaveLength(1)
    expect(twoPagesBackReads).toHaveLength(0)

    // Subsequent EOF tail refresh neither leaks prefetched lines nor re-prefetches 3..4.
    const readsBeforeTurn2 = readOps.length
    snapshot = { ...snapshot, terminals: [{ ...term, turn: 2 }] }
    for (const listener of listeners) listener(snapshot)
    await waitUntil(
      () => readOps.length > readsBeforeTurn2,
      'EOF tail refresh on turn 2',
    )
    await Bun.sleep(15)
    expect(
      readOps.filter((op) => op.offset === 3 && op.limit === 2),
    ).toHaveLength(1)

    // loadEarlier consumes the cached 3..4 page with zero extra read for 3..4, then prefetches 1..2.
    const page2 = await service.loadEarlier('box/t-pre')
    expect(page2.messages.map((m) => m.text)).toEqual(['m3', 'm4', 'm5', 'm6'])
    expect(page2.hasEarlier).toBe(true)
    expect(
      readOps.filter((op) => op.offset === 3 && op.limit === 2),
    ).toHaveLength(1)

    await waitUntil(
      () => readOps.some((op) => op.offset === 1 && op.limit === 2),
      'background prefetch of lines 1..2',
    )
    expect(
      readOps.filter((op) => op.offset === 1 && op.limit === 2),
    ).toHaveLength(1)

    // Second loadEarlier consumes cached 1..2 page immediately with zero extra read.
    const readsBeforeFinal = readOps.length
    const page1 = await service.loadEarlier('box/t-pre')
    expect(page1.hasEarlier).toBe(false)
    expect(page1.messages.map((m) => m.text)).toEqual([
      'm1',
      'm2',
      'm3',
      'm4',
      'm5',
      'm6',
    ])
    await Bun.sleep(25)
    expect(readOps.length).toBe(readsBeforeFinal)

    service.dispose()
  })

  test('single-flight deduplicates in-flight prefetch with concurrent loadEarlier and invalidates on unwatch, pause, reset, and dispose', async () => {
    const home = makeHome()
    const rel = `.claude/projects/${encodeClaudeCwd('/workspace/app')}/${UUID_A}.jsonl`
    const mkUser = (n: number) =>
      `${JSON.stringify({
        type: 'user',
        uuid: `u${n}`,
        timestamp: `2026-12-17T00:00:0${n}Z`,
        message: { role: 'user', content: `m${n}` },
      })}\n`
    const files: Record<string, string> = {
      [rel]: [1, 2, 3, 4, 5, 6].map(mkUser).join(''),
    }
    const term = makeTerminal({
      address: 'box/t-sf',
      machine: 'box',
      labels: { 'vela.session': `claude:id:${UUID_A}` },
      turn: 1,
    })

    let releasePrefetchGate: (() => void) | null = null
    let gateOffset3 = true
    let failOffset1 = false
    const readOps: Array<{ offset: number; limit: number }> = []
    let snapshot: HerdrSnapshot = {
      connection: 'connected',
      socketPath: '/tmp/fake.sock',
      version: '0.1.23',
      coreName: 'local',
      features: [],
      terminals: [term],
      machines: [],
      docs: {},
      templates: [],
      herdrAppAvailable: false,
      sessionTitles: {},
    }
    const listeners = new Set<(snap: HerdrSnapshot) => void>()
    const client = {
      getSnapshot: () => snapshot,
      subscribe(listener: (snap: HerdrSnapshot) => void) {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
      async fileRead({
        path: filePath,
        offset = 1,
        limit = 200,
      }: {
        path: string
        offset?: number
        limit?: number
      }) {
        readOps.push({ offset, limit })
        if (offset === 3 && limit === 2 && gateOffset3) {
          gateOffset3 = false
          await new Promise<void>((resolve) => {
            releasePrefetchGate = resolve
          })
        }
        if (offset === 1 && limit === 2 && failOffset1) {
          throw new Error('SSH read failed')
        }
        const content = files[filePath] ?? ''
        const rows = content.trimEnd().split('\n')
        if (offset > rows.length) {
          throw new Error(`offset ${offset}: the file has ${rows.length} lines`)
        }
        const end = Math.min(rows.length, offset + limit - 1)
        return {
          text: `${rows.slice(offset - 1, end).join('\n')}\n`,
          first: offset,
          last: end,
          lines: rows.length,
        }
      },
      async machineExec() {
        return {
          stdout: '',
          stderr: '',
          stdoutBytes: new Uint8Array(),
          stderrBytes: new Uint8Array(),
          stdoutBase64: '',
          stderrBase64: '',
          code: 1,
          signal: null,
          truncated: false,
          timed_out: false,
          ms: 1,
        }
      },
    }

    const updates: HerdrTranscriptState<Message>[] = []
    const service = new HerdrTranscriptService({
      client,
      homeDir: home,
      pageSize: 2,
      prefetchDelayMs: 5,
    })
    service.onUpdate((s) => updates.push(s))

    await service.getTranscript('box/t-sf', true)
    await waitUntil(
      () => releasePrefetchGate !== null,
      'in-flight prefetch gate for lines 3..4',
    )
    expect(releasePrefetchGate).not.toBeNull()
    expect(
      readOps.filter((op) => op.offset === 3 && op.limit === 2),
    ).toHaveLength(1)

    // Two concurrent loadEarlier calls while prefetch is in-flight share the exact same single read.
    failOffset1 = true
    const p1 = service.loadEarlier('box/t-sf')
    const p2 = service.loadEarlier('box/t-sf')
    expect(
      readOps.filter((op) => op.offset === 3 && op.limit === 2),
    ).toHaveLength(1)
    releasePrefetchGate!()
    const [r1, r2] = await Promise.all([p1, p2])
    expect(r1.messages.map((m) => m.text)).toEqual(['m3', 'm4', 'm5', 'm6'])
    expect(r2.messages.map((m) => m.text)).toEqual(['m3', 'm4', 'm5', 'm6'])
    expect(
      readOps.filter((op) => op.offset === 3 && op.limit === 2),
    ).toHaveLength(1)

    // Failed silent background prefetch of 1..2 must NOT emit an error update
    // AND must NOT retry on subsequent watched refreshes (zero SSH retry storm),
    // while explicit loadEarlier still retries and surfaces the real error loudly.
    await waitUntil(
      () => readOps.some((op) => op.offset === 1 && op.limit === 2),
      'background prefetch attempt for lines 1..2',
    )
    await Bun.sleep(15)
    expect(updates.every((u) => !u.error)).toBe(true)
    const offset1AttemptsAfterFail = readOps.filter(
      (op) => op.offset === 1 && op.limit === 2,
    ).length
    expect(offset1AttemptsAfterFail).toBe(1)
    for (const turn of [2, 3, 4]) {
      const readsBeforeTurn = readOps.length
      snapshot = { ...snapshot, terminals: [{ ...term, turn }] }
      for (const listener of listeners) listener(snapshot)
      await waitUntil(
        () => readOps.length > readsBeforeTurn,
        `watched tail refresh for turn ${turn}`,
      )
    }
    await Bun.sleep(15)
    expect(
      readOps.filter((op) => op.offset === 1 && op.limit === 2).length,
    ).toBe(offset1AttemptsAfterFail)
    const failed = await service.loadEarlier('box/t-sf')
    expect(failed.error).toContain('SSH read failed')

    // Once healthy again, prefetch caches 1..2; setPaused(true) invalidates it so next loadEarlier re-reads.
    failOffset1 = false
    const offset1BeforeReopen = readOps.filter(
      (op) => op.offset === 1 && op.limit === 2,
    ).length
    service.unwatch('box/t-sf')
    await service.getTranscript('box/t-sf', true)
    await waitUntil(
      () =>
        readOps.filter((op) => op.offset === 1 && op.limit === 2).length >
        offset1BeforeReopen,
      'background prefetch of lines 1..2 after reopen',
    )
    await Bun.sleep(10)
    const readsFor1BeforePause = readOps.filter(
      (op) => op.offset === 1 && op.limit === 2,
    ).length
    expect(readsFor1BeforePause).toBeGreaterThanOrEqual(1)
    service.setPaused(true)
    const readsBeforeReload = readOps.filter(
      (op) => op.offset === 1 && op.limit === 2,
    ).length
    const reloaded = await service.loadEarlier('box/t-sf')
    expect(reloaded.error).toBeUndefined()
    expect(reloaded.messages.map((m) => m.text)).toEqual([
      'm1',
      'm2',
      'm3',
      'm4',
      'm5',
      'm6',
    ])
    expect(
      readOps.filter((op) => op.offset === 1 && op.limit === 2).length,
    ).toBe(readsBeforeReload + 1)

    // File truncation during watched tail resets state and invalidates any cached earlier prefetch.
    const service3 = new HerdrTranscriptService({
      client,
      homeDir: home,
      pageSize: 2,
      prefetchDelayMs: 5,
    })
    const service3Updates: HerdrTranscriptState<Message>[] = []
    service3.onUpdate((s) => service3Updates.push(s))
    const readsBeforeS3 = readOps.length
    await service3.getTranscript('box/t-sf', true)
    await waitUntil(
      () =>
        readOps
          .slice(readsBeforeS3)
          .some((op) => op.offset === 3 && op.limit === 2),
      'service3 initial prefetch of lines 3..4',
    )
    files[rel] = [10, 11, 12, 13].map(mkUser).join('')
    snapshot = { ...snapshot, terminals: [{ ...term, turn: 2 }] }
    for (const listener of listeners) listener(snapshot)
    await waitUntil(
      () =>
        service3Updates
          .at(-1)
          ?.messages.map((m) => m.text)
          .join(',') === 'm12,m13',
      'service3 truncation reopen update',
    )
    const afterTruncate = await service3.loadEarlier('box/t-sf')
    expect(afterTruncate.messages.map((m) => m.text)).toEqual([
      'm10',
      'm11',
      'm12',
      'm13',
    ])
    service3.dispose()

    // Unwatching or disposing before prefetchDelayMs fires leaks zero background reads.
    const service2 = new HerdrTranscriptService({
      client,
      homeDir: home,
      pageSize: 2,
      prefetchDelayMs: 40,
    })
    await service2.getTranscript('box/t-sf', true)
    service2.unwatch('box/t-sf')
    const countAfterUnwatch = readOps.length
    await Bun.sleep(70)
    expect(readOps.length).toBe(countAfterUnwatch)

    await service2.getTranscript('box/t-sf', true)
    service2.dispose()
    const countAfterDispose = readOps.length
    await Bun.sleep(70)
    expect(readOps.length).toBe(countAfterDispose)

    service.dispose()
  })

  test('guards truncation open() race, undetected file shrinkage, and stale loadEarlier writeback after rebind or dispose', async () => {
    const home = makeHome()
    const uuidB = '22222222-3333-4444-5555-666666666666'
    const relA = `.claude/projects/${encodeClaudeCwd('/workspace/app')}/${UUID_A}.jsonl`
    const relB = `.claude/projects/${encodeClaudeCwd('/workspace/app')}/${uuidB}.jsonl`
    const mkUser = (n: number) =>
      `${JSON.stringify({
        type: 'user',
        uuid: `u${n}`,
        timestamp: `2026-12-17T00:00:${String(n).padStart(2, '0')}Z`,
        message: { role: 'user', content: `m${n}` },
      })}\n`
    const files: Record<string, string> = {
      [relA]: [1, 2, 3, 4, 5, 6].map(mkUser).join(''),
      [relB]: [50, 51].map(mkUser).join(''),
    }
    const termA = makeTerminal({
      address: 'box/t-race2',
      machine: 'box',
      labels: { 'vela.session': `claude:id:${UUID_A}` },
      turn: 1,
    })
    const termVela = makeTerminal({
      address: 't-vela-race',
      machine: null,
      engine: 'vela',
      labels: { 'vela.session': 'vela:id:sess-race' },
      foreground: { pid: 55, name: 'vela', argv: ['vela'], cwd: '/repo' },
      status: { state: 'idle', app: 'vela' },
    })

    let gateEarlierRead = false
    let releaseEarlierRead: (() => void) | null = null
    let gateTruncateProbe = false
    let releaseTruncateProbe: (() => void) | null = null
    let snapshot: HerdrSnapshot = {
      connection: 'connected',
      socketPath: '/tmp/fake.sock',
      version: '0.1.23',
      coreName: 'local',
      features: [],
      terminals: [termA, termVela],
      machines: [],
      docs: {},
      templates: [],
      herdrAppAvailable: false,
      sessionTitles: {},
    }
    const listeners = new Set<(snap: HerdrSnapshot) => void>()
    const client = {
      getSnapshot: () => snapshot,
      subscribe(listener: (snap: HerdrSnapshot) => void) {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
      async fileRead({
        path: filePath,
        offset = 1,
        limit = 200,
      }: {
        path: string
        offset?: number
        limit?: number
      }) {
        if (
          filePath === relA &&
          offset === 3 &&
          limit === 2 &&
          gateEarlierRead
        ) {
          gateEarlierRead = false
          await new Promise<void>((resolve) => {
            releaseEarlierRead = resolve
          })
        }
        if (
          filePath === relA &&
          offset === 1 &&
          limit === 1 &&
          gateTruncateProbe
        ) {
          gateTruncateProbe = false
          await new Promise<void>((resolve) => {
            releaseTruncateProbe = resolve
          })
        }
        const content = files[filePath] ?? ''
        const rows = content.trimEnd().split('\n')
        if (offset > rows.length) {
          throw new Error(`offset ${offset}: the file has ${rows.length} lines`)
        }
        const end = Math.min(rows.length, offset + limit - 1)
        return {
          text: `${rows.slice(offset - 1, end).join('\n')}\n`,
          first: offset,
          last: end,
          lines: rows.length,
        }
      },
      async machineExec() {
        return {
          stdout: '',
          stderr: '',
          stdoutBytes: new Uint8Array(),
          stderrBytes: new Uint8Array(),
          stdoutBase64: '',
          stderrBase64: '',
          code: 1,
          signal: null,
          truncated: false,
          timed_out: false,
          ms: 1,
        }
      },
    }

    let releaseVelaEarlier: (() => void) | null = null
    const service = new HerdrTranscriptService({
      client,
      homeDir: home,
      pageSize: 2,
      prefetchDelayMs: 500,
      async fetchVelaMessages(input) {
        if (input.before === 'c1') {
          await new Promise<void>((resolve) => {
            releaseVelaEarlier = resolve
          })
          return {
            messages: [
              {
                id: 'v1',
                sessionId: 'sess-race',
                role: 'user',
                text: 'Vela earlier',
                createdAt: '2026-12-17T00:00:00Z',
              },
            ],
          }
        }
        return {
          messages: [
            {
              id: 'v2',
              sessionId: 'sess-race',
              role: 'user',
              text: 'Vela latest',
              createdAt: '2026-12-17T00:00:01Z',
            },
          ],
          prevCursor: 'c1',
        }
      },
    })
    const updates: HerdrTranscriptState<Message>[] = []
    service.onUpdate((s) => updates.push(s))

    // 1. Truncation open() racing with in-flight + fresh loadEarlier() returns the freshly opened file, never an empty half-cleared snapshot.
    const init = await service.getTranscript('box/t-race2', true)
    expect(init.messages.map((m) => m.text)).toEqual(['m5', 'm6'])

    gateEarlierRead = true
    releaseEarlierRead = null
    const inFlightEarlier = service.loadEarlier('box/t-race2')
    await waitUntil(() => releaseEarlierRead !== null, 'gated earlier read')
    expect(releaseEarlierRead).not.toBeNull()

    // File truncates to 3 lines while loadEarlier is in flight; trigger watched tail() which calls open().
    files[relA] = [20, 21, 22].map(mkUser).join('')
    gateTruncateProbe = true
    releaseTruncateProbe = null
    snapshot = { ...snapshot, terminals: [{ ...termA, turn: 2 }, termVela] }
    for (const listener of listeners) listener(snapshot)
    await waitUntil(
      () => releaseTruncateProbe !== null,
      'gated truncation probe',
    )
    expect(releaseTruncateProbe).not.toBeNull()

    // Start a fresh loadEarlier while open() is mid-await AND release the stale earlier read.
    const freshDuringOpen = service.loadEarlier('box/t-race2')
    releaseEarlierRead!()
    await Bun.sleep(5)
    releaseTruncateProbe!()

    const [resOld, resFresh] = await Promise.all([
      inFlightEarlier,
      freshDuringOpen,
    ])
    expect(resOld.messages.map((m) => m.text)).toEqual(['m21', 'm22'])
    expect(resFresh.messages.map((m) => m.text)).toEqual(['m21', 'm22'])

    // 2. Undetected shrinkage during direct loadEarlier (without tail()) recovers via open() instead of mixing stale lines.
    files[relA] = [1, 2, 3, 4, 5, 6].map(mkUser).join('')
    await service.getTranscript('box/t-race2', true, true)
    files[relA] = [30, 31, 32, 33, 34].map(mkUser).join('') // shrank 6 -> 5 while firstLine === 5
    const shrunkRecovered = await service.loadEarlier('box/t-race2')
    expect(shrunkRecovered.messages.map((m) => m.text)).toEqual(['m33', 'm34'])

    // 3. Rebinding via bindTranscript while a slow file loadEarlier is in-flight must NOT overwrite the new session.
    files[relA] = [1, 2, 3, 4, 5, 6].map(mkUser).join('')
    await service.getTranscript('box/t-race2', true, true)
    gateEarlierRead = true
    releaseEarlierRead = null
    const staleFileEarlier = service.loadEarlier('box/t-race2')
    await waitUntil(
      () => releaseEarlierRead !== null,
      'gated stale earlier read',
    )
    expect(releaseEarlierRead).not.toBeNull()
    const rebound = await service.bindTranscript('box/t-race2', uuidB, relB)
    expect(rebound.messages.map((m) => m.text)).toEqual(['m50', 'm51'])
    const updatesAfterRebind = updates.length
    releaseEarlierRead!()
    await staleFileEarlier
    await Bun.sleep(10)
    expect(updates.length).toBe(updatesAfterRebind)
    const currentAfterRebind = await service.getTranscript('box/t-race2', true)
    expect(currentAfterRebind.messages.map((m) => m.text)).toEqual([
      'm50',
      'm51',
    ])

    // 4. Disposing while a vela-rpc loadEarlier is in-flight must NOT resurrect cache or emit updates.
    await service.getTranscript('t-vela-race', false)
    releaseVelaEarlier = null
    const staleVelaEarlier = service.loadEarlier('t-vela-race')
    await waitUntil(
      () => releaseVelaEarlier !== null,
      'gated vela earlier read',
    )
    expect(releaseVelaEarlier).not.toBeNull()
    const updatesBeforeDispose = updates.length
    service.dispose()
    releaseVelaEarlier!()
    await staleVelaEarlier
    await Bun.sleep(10)
    expect(updates.length).toBe(updatesBeforeDispose)
  })

  test('deduplicates concurrent cold getTranscript loads and reuses cached binding across working polls until turn changes', async () => {
    const home = makeHome()
    const rel = `.claude/projects/${encodeClaudeCwd('/home/bob/app')}/${UUID_A}.jsonl`
    const mkUser = (text: string) =>
      `${JSON.stringify({ type: 'user', message: { role: 'user', content: text } })}\n`
    const files: Record<string, string> = {
      [rel]: mkUser('turn-1'),
    }
    let term = makeTerminal({
      address: 'box/t-dedup',
      machine: 'box',
      cwd: '/home/bob/app',
      labels: {},
      turn: 1,
      status: { state: 'working', app: 'claude-code' },
      foreground: {
        pid: 4242,
        name: 'claude',
        argv: ['claude'],
        cwd: '/home/bob/app',
      },
    })
    let snapshot: HerdrSnapshot = {
      connection: 'connected',
      socketPath: '/tmp/fake.sock',
      version: '0.1.23',
      coreName: 'local',
      features: [],
      terminals: [term],
      machines: [],
      docs: {},
      templates: [],
      herdrAppAvailable: false,
      sessionTitles: {},
    }
    const listeners = new Set<(snap: HerdrSnapshot) => void>()
    let execCalls = 0
    let fileReads = 0
    let completedTranscriptReads = 0
    const client = {
      getSnapshot: () => snapshot,
      subscribe(listener: (snap: HerdrSnapshot) => void) {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
      async fileRead({
        path: filePath,
        offset = 1,
        limit = 200,
      }: {
        path: string
        offset?: number
        limit?: number
      }) {
        if (filePath === '.claude/sessions/4242.json') {
          execCalls += 1
          await Bun.sleep(15)
          fileReads += 1
          const text = JSON.stringify({
            sessionId: UUID_A,
            cwd: '/home/bob/app',
          })
          return { text: `${text}\n`, first: 1, last: 1, lines: 1 }
        }
        await Bun.sleep(15)
        fileReads += 1
        completedTranscriptReads += 1
        const content = files[filePath] ?? ''
        if (!content) return { text: '', first: 1, last: 0, lines: 0 }
        const rows = content.trimEnd().split('\n')
        const end = Math.min(rows.length, offset + limit - 1)
        return {
          text: `${rows.slice(offset - 1, end).join('\n')}\n`,
          first: offset,
          last: end,
          lines: rows.length,
        }
      },
      async machineExec() {
        execCalls += 1
        return {
          stdout: '',
          stderr: '',
          stdoutBytes: new Uint8Array(),
          stderrBytes: new Uint8Array(),
          stdoutBase64: '',
          stderrBase64: '',
          code: 1,
          signal: null,
          truncated: false,
          timed_out: false,
          ms: 1,
        }
      },
    }

    const service = new HerdrTranscriptService({
      client,
      homeDir: home,
      remoteWorkingPollMs: 40,
    })
    try {
      // Concurrent cold calls (watch=false then watch=true) share one binding + one open read,
      // and the watch=true caller still attaches the working poll watcher.
      const [first, second] = await Promise.all([
        service.getTranscript('box/t-dedup', false),
        service.getTranscript('box/t-dedup', true),
      ])
      expect(first.messages.map((m) => m.text)).toEqual(['turn-1'])
      expect(second.messages.map((m) => m.text)).toEqual(['turn-1'])
      // 1 LookScript attempt (failed in mock) + 1 fallback PID metadata read, shared across both concurrent callers.
      expect(execCalls).toBe(2)
      expect(fileReads).toBe(2) // 1 PID metadata read + 1 transcript open read

      // Working polls read transcript directly without re-running binding resolution.
      const bindingProbesBeforePoll = execCalls
      const readsBeforePoll = fileReads
      const transcriptReadsBeforePoll = completedTranscriptReads
      await waitUntil(
        () => completedTranscriptReads > transcriptReadsBeforePoll,
        'working poll transcript read',
      )
      expect(fileReads).toBeGreaterThan(readsBeforePoll)
      expect(execCalls).toBe(bindingProbesBeforePoll)

      // Advancing turn forces binding re-probe cleanly.
      term = { ...term, turn: 2 }
      snapshot = { ...snapshot, terminals: [term] }
      for (const listener of listeners) listener(snapshot)
      await waitUntil(
        () => execCalls > bindingProbesBeforePoll,
        'binding re-probe after turn change',
      )
      expect(execCalls).toBeGreaterThan(bindingProbesBeforePoll)
    } finally {
      service.dispose()
    }
  })

  test('internal watch=false preview reads reuse cached binding and do not poison lastEmittedSig', async () => {
    const home = makeHome()
    const relPath = `.claude/projects/${encodeClaudeCwd('/home/bob/app')}/${UUID_A}.jsonl`
    const line1 = JSON.stringify({
      type: 'assistant',
      uuid: 'm1',
      timestamp: '2026-12-20T00:00:01.000Z',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'First reply' }],
      },
    })
    const line2 = JSON.stringify({
      type: 'assistant',
      uuid: 'm2',
      timestamp: '2026-12-20T00:00:02.000Z',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'Second reply for HUD and chat' }],
      },
    })
    const files: Record<string, string> = {
      [relPath]: `${line1}\n`,
    }

    let term = makeTerminal({
      address: 'box/t-preview',
      machine: 'box',
      cwd: '/home/bob/app',
      foreground: {
        pid: 4242,
        name: 'claude',
        argv: ['claude'],
        cwd: '/home/bob/app',
      },
      status: { state: 'working', app: 'claude-code' },
    })
    let snapshot: HerdrSnapshot = {
      connection: 'connected',
      socketPath: '/tmp/fake.sock',
      version: '0.1.23',
      coreName: 'local',
      features: [],
      terminals: [term],
      machines: [],
      docs: {},
      templates: [],
      herdrAppAvailable: false,
      sessionTitles: {},
    }
    const listeners = new Set<(snap: HerdrSnapshot) => void>()
    let bindingProbes = 0
    const client = {
      getSnapshot: () => snapshot,
      subscribe: (fn: (snap: HerdrSnapshot) => void) => {
        listeners.add(fn)
        return () => listeners.delete(fn)
      },
      async fileRead({
        path: filePath,
        offset = 1,
        limit = 200,
      }: {
        path: string
        offset?: number
        limit?: number
      }) {
        if (filePath === '.claude/sessions/4242.json') {
          bindingProbes += 1
          const text = JSON.stringify({
            sessionId: UUID_A,
            cwd: '/home/bob/app',
          })
          return { text: `${text}\n`, first: 1, last: 1, lines: 1 }
        }
        const content = files[filePath] ?? ''
        if (!content) return { text: '', first: 1, last: 0, lines: 0 }
        const rows = content.trimEnd().split('\n')
        const end = Math.min(rows.length, offset + limit - 1)
        return {
          text: `${rows.slice(offset - 1, end).join('\n')}\n`,
          first: offset,
          last: end,
          lines: rows.length,
        }
      },
      async machineExec() {
        bindingProbes += 1
        return {
          stdout: '',
          stderr: '',
          stdoutBytes: new Uint8Array(),
          stderrBytes: new Uint8Array(),
          stdoutBase64: '',
          stderrBase64: '',
          code: 1,
          signal: null,
          truncated: false,
          timed_out: false,
          ms: 1,
        }
      },
    }

    const updates: HerdrTranscriptState<Message>[] = []
    const service = new HerdrTranscriptService({
      client,
      homeDir: home,
      remoteWorkingPollMs: 10_000,
    })
    const unsub = service.onUpdate((state) => updates.push(state))
    try {
      const initial = await service.getTranscript('box/t-preview', true)
      expect(initial.messages.map((m) => m.text)).toEqual(['First reply'])
      // 1 LookScript attempt (failed in mock) + 1 fallback PID fileRead.
      expect(bindingProbes).toBe(2)

      // New assistant reply lands; notification preview reads with watch=false, fresh=true.
      files[relPath] = `${line1}\n${line2}\n`
      const preview = await service.getTranscript('box/t-preview', false, true)
      expect(preview.messages.map((m) => m.text)).toEqual([
        'First reply',
        'Second reply for HUD and chat',
      ])
      // Cached binding was reused without running a redundant binding probe.
      expect(bindingProbes).toBe(2)

      // Subsequent watched refresh (e.g. turn completion) MUST still emit the update.
      term = {
        ...term,
        turn: 2,
        status: { state: 'done', app: 'claude-code' },
      }
      snapshot = { ...snapshot, terminals: [term] }
      for (const fn of listeners) fn(snapshot)

      await waitUntil(
        () =>
          updates.some((u) =>
            u.messages.some((m) => m.text === 'Second reply for HUD and chat'),
          ),
        'watched HERDR_TRANSCRIPT_UPDATE after preview read',
      )
      expect(updates.at(-1)?.messages.map((m) => m.text)).toEqual([
        'First reply',
        'Second reply for HUD and chat',
      ])
    } finally {
      unsub()
      service.dispose()
    }
  })

  test('Issue #1174: terminalBindingSignature ignores Claude spinner glyphs but detects title and status.title changes', () => {
    const base = makeTerminal({
      engine: 'claude',
      title: '⠋ Working on issue',
      status: { state: 'working', app: 'claude-code', title: 'Initial' },
    })
    const nextSpinner = makeTerminal({
      ...base,
      title: '⠙ Working on issue',
    })
    const resumedTitle = makeTerminal({
      ...base,
      title: '✳ Resumed historical thread',
    })
    const resumedStatusTitle = makeTerminal({
      ...base,
      status: { state: 'idle', app: 'claude-code', title: 'Resumed Agy' },
    })

    expect(terminalBindingSignature(base)).toBe(
      terminalBindingSignature(nextSpinner),
    )
    expect(terminalBindingSignature(resumedTitle)).not.toBe(
      terminalBindingSignature(base),
    )
    expect(terminalBindingSignature(resumedStatusTitle)).not.toBe(
      terminalBindingSignature(base),
    )
  })

  test('Issue #1174: watched live Codex terminal rebinds on /resume title change and updates vela.session', async () => {
    const home = makeHome()
    const cwd = '/home/bob/app'
    const oldId = '019d8f34-1111-7000-8000-000000000001'
    const newId = '019d8f34-2222-7000-8000-000000000002'
    const oldRel = `.codex/sessions/2026/12/23/rollout-2026-12-23T17-00-00-${oldId}.jsonl`
    const newRel = `.codex/sessions/2026/12/23/rollout-2026-12-23T10-12-00-${newId}.jsonl`
    const makeCodexRollout = (id: string, prompt: string, reply: string) =>
      `${[
        JSON.stringify({
          type: 'session_meta',
          payload: { id, cwd },
        }),
        JSON.stringify({
          type: 'event_msg',
          payload: { type: 'user_message', message: prompt },
        }),
        JSON.stringify({
          type: 'event_msg',
          payload: { type: 'agent_message', message: reply },
        }),
      ].join('\n')}\n`

    const files: Record<string, string> = {
      [oldRel]: makeCodexRollout(oldId, 'Old prompt', 'Old reply'),
      [newRel]: makeCodexRollout(
        newId,
        'Resumed prompt',
        'Resumed historical reply',
      ),
    }

    let activeRel = oldRel
    let activeLockId = oldId

    const termInit = makeTerminal({
      address: 'devbox/t-codex-resume',
      machine: 'devbox',
      engine: 'codex',
      title: 'app',
      cwd,
      pid: 100,
      created_ms: Date.now(),
      labels: {
        [HERDR_GUI_LAUNCH_LABEL]: '1',
        'vela.session': `codex:id:${oldId}`,
      },
      argv: ['codex'],
      foreground: { pid: 200, name: 'codex', argv: ['codex'], cwd },
      status: { state: 'idle', app: 'codex' },
    })
    const { client, pushTerminals } = makeFakeClient([termInit], files)
    const labelWrites: Array<{
      terminal: string
      labels: Record<string, string>
    }> = []
    const labeledClient = {
      ...client,
      async label(terminal: string, labels: Record<string, string>) {
        labelWrites.push({ terminal, labels })
      },
      async machineExec({ argv }: { argv: string[] }) {
        let stdout = ''
        let code = 1
        if (argv[0] === 'printenv' && argv[1] === 'HOME') {
          stdout = '/home/bob\n'
          code = 0
        } else if (argv[0] === 'sh' && argv[1] === '-c') {
          stdout = `0100002\t/home/bob/${activeRel}\n0100002\t/home/bob/.codex/thread-writer-locks/${activeLockId}.lock\n`
          code = 0
        }
        return {
          stdout,
          stderr: '',
          stdoutBytes: new Uint8Array(),
          stderrBytes: new Uint8Array(),
          stdoutBase64: '',
          stderrBase64: '',
          code,
          signal: null,
          truncated: false,
          timed_out: false,
          ms: 1,
        }
      },
    }

    const updates: HerdrTranscriptState<Message>[] = []
    const service = new HerdrTranscriptService({
      client: labeledClient,
      homeDir: home,
    })
    const unsub = service.onUpdate((state) => updates.push(state))
    try {
      const initial = await service.getTranscript('devbox/t-codex-resume', true)
      expect(initial.binding.kind).toBe('file')
      if (initial.binding.kind === 'file') {
        expect(initial.binding.sessionId).toBe(oldId)
      }
      expect(initial.messages.map((m) => m.text)).toEqual([
        'Old prompt',
        'Old reply',
      ])

      // Simulate in-TUI `/resume` switching writer lock + rollout FD and updating terminal title.
      activeRel = newRel
      activeLockId = newId
      pushTerminals([
        {
          ...termInit,
          title: '写一封年末给我的信',
        },
      ])

      await waitUntil(
        () =>
          updates.some(
            (u) =>
              u.binding.kind === 'file' &&
              u.binding.sessionId === newId &&
              u.messages.some((m) => m.text === 'Resumed historical reply'),
          ),
        'codex /resume rebind update',
      )
      expect(
        labelWrites.some(
          (w) =>
            w.terminal === 'devbox/t-codex-resume' &&
            w.labels['vela.session'] === `codex:id:${newId}`,
        ),
      ).toBe(true)
    } finally {
      unsub()
      service.dispose()
    }
  })

  test('Issue #1174: live Agy terminal rebinds on Terminal->Chat refresh (getTranscript(addr, true)) without flickering on transient probe miss', async () => {
    const home = makeHome()
    const oldId = 'aaaaaaaa-1111-4111-8111-111111111111'
    const newId = 'bbbbbbbb-2222-4222-8222-222222222222'
    const makeAgyTranscript = (prompt: string, reply: string) =>
      `${[
        JSON.stringify({
          type: 'USER_INPUT',
          content: prompt,
          timestamp: '2026-12-23T10:00:00.000Z',
        }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          content: reply,
          created_at: '2026-12-23T10:00:01.000Z',
        }),
      ].join('\n')}\n`

    const files: Record<string, string> = {
      [`.gemini/antigravity-cli/brain/${oldId}/.system_generated/logs/transcript.jsonl`]:
        makeAgyTranscript('Old agy prompt', 'Old agy reply'),
      [`.gemini/antigravity-cli/brain/${newId}/.system_generated/logs/transcript.jsonl`]:
        makeAgyTranscript('Resumed agy prompt', 'Resumed agy history'),
    }

    let activeLockId: string | null = oldId
    const termInit = makeTerminal({
      address: 'devbox/t-agy-resume',
      machine: 'devbox',
      engine: 'agy',
      title: '',
      cwd: '/home/bob/app',
      pid: 100,
      created_ms: Date.now(),
      labels: {
        [HERDR_GUI_LAUNCH_LABEL]: '1',
        'vela.session': `agy:id:${oldId}`,
      },
      argv: ['agy'],
      foreground: {
        pid: 200,
        name: 'agy',
        argv: ['agy'],
        cwd: '/home/bob/app',
      },
      status: { state: 'idle', app: 'agy' },
    })
    const { client } = makeFakeClient([termInit], files)
    const labelWrites: Array<{
      terminal: string
      labels: Record<string, string>
    }> = []
    const labeledClient = {
      ...client,
      async label(terminal: string, labels: Record<string, string>) {
        labelWrites.push({ terminal, labels })
      },
      async machineExec({ argv }: { argv: string[] }) {
        let stdout = ''
        let code = 1
        if (argv[0] === 'uname' && argv[1] === '-s') {
          stdout = 'Linux\n'
          code = 0
        } else if (argv[0] === 'python3') {
          stdout = activeLockId
            ? `.gemini/antigravity-cli/presence/${activeLockId}.lock\n`
            : ''
          code = 0
        }
        return {
          stdout,
          stderr: '',
          stdoutBytes: new Uint8Array(),
          stderrBytes: new Uint8Array(),
          stdoutBase64: '',
          stderrBase64: '',
          code,
          signal: null,
          truncated: false,
          timed_out: false,
          ms: 1,
        }
      },
    }

    const updates: HerdrTranscriptState<Message>[] = []
    const service = new HerdrTranscriptService({
      client: labeledClient,
      homeDir: home,
    })
    const unsub = service.onUpdate((state) => updates.push(state))
    try {
      const initial = await service.getTranscript('devbox/t-agy-resume', true)
      expect(initial.binding.kind).toBe('file')
      if (initial.binding.kind === 'file') {
        expect(initial.binding.sessionId).toBe(oldId)
      }
      expect(initial.messages.map((m) => m.text)).toEqual([
        'Old agy prompt',
        'Old agy reply',
      ])

      // Simulate in-TUI `/resume` switching presence lock while terminal title stays empty.
      activeLockId = newId

      // Switching back from Terminal -> Chat calls getTranscript(addr, true).
      await service.getTranscript('devbox/t-agy-resume', true)
      await waitUntil(
        () =>
          updates.some(
            (u) =>
              u.binding.kind === 'file' &&
              u.binding.sessionId === newId &&
              u.messages.some((m) => m.text === 'Resumed agy history'),
          ),
        'agy background rebind on Terminal->Chat refresh',
      )
      expect(
        labelWrites.some(
          (w) =>
            w.terminal === 'devbox/t-agy-resume' &&
            w.labels['vela.session'] === `agy:id:${newId}`,
        ),
      ).toBe(true)

      // Transient probe miss must NOT drop the already-bound resumed transcript.
      const countBeforeTransient = updates.length
      activeLockId = null
      const afterMiss = await service.getTranscript('devbox/t-agy-resume', true)
      expect(afterMiss.binding.kind).toBe('file')
      if (afterMiss.binding.kind === 'file') {
        expect(afterMiss.binding.sessionId).toBe(newId)
      }
      await Bun.sleep(40)
      expect(updates.length).toBe(countBeforeTransient)
    } finally {
      unsub()
      service.dispose()
    }
  })

  test('Issue #1174: in-flight background rebind aborts cleanly when bindTranscript or setPaused(true) intervenes', async () => {
    const home = makeHome()
    const oldId = 'cccccccc-1111-4111-8111-111111111111'
    const newId = 'dddddddd-2222-4222-8222-222222222222'
    const manualId = 'eeeeeeee-3333-4333-8333-333333333333'
    const makeAgyTranscript = (prompt: string, reply: string) =>
      `${[
        JSON.stringify({
          type: 'USER_INPUT',
          content: prompt,
          timestamp: '2026-12-23T10:00:00.000Z',
        }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          content: reply,
          created_at: '2026-12-23T10:00:01.000Z',
        }),
      ].join('\n')}\n`

    const manualRel = `.gemini/antigravity-cli/brain/${manualId}/.system_generated/logs/transcript.jsonl`
    const newRel = `.gemini/antigravity-cli/brain/${newId}/.system_generated/logs/transcript.jsonl`
    const files: Record<string, string> = {
      [`.gemini/antigravity-cli/brain/${oldId}/.system_generated/logs/transcript.jsonl`]:
        makeAgyTranscript('Old prompt', 'Old reply'),
      [newRel]: makeAgyTranscript('Rebound prompt', 'Rebound reply'),
      [manualRel]: makeAgyTranscript('Manual prompt', 'Manual reply'),
    }

    let activeLockId = oldId
    let releaseSlowRead: (() => void) | null = null
    let holdNewRead = false

    const termInit = makeTerminal({
      address: 'devbox/t-agy-race',
      machine: 'devbox',
      engine: 'agy',
      title: '',
      cwd: '/home/bob/app',
      pid: 100,
      created_ms: Date.now(),
      labels: {
        [HERDR_GUI_LAUNCH_LABEL]: '1',
        'vela.session': `agy:id:${oldId}`,
      },
      argv: ['agy'],
      foreground: {
        pid: 200,
        name: 'agy',
        argv: ['agy'],
        cwd: '/home/bob/app',
      },
      status: { state: 'idle', app: 'agy' },
    })
    const { client } = makeFakeClient([termInit], files)
    const labelWrites: Array<Record<string, string>> = []
    const racedClient = {
      ...client,
      async label(_terminal: string, labels: Record<string, string>) {
        labelWrites.push(labels)
      },
      async fileRead(params: {
        path: string
        offset?: number
        limit?: number
      }) {
        if (holdNewRead && params.path === newRel) {
          await new Promise<void>((resolve) => {
            releaseSlowRead = resolve
          })
        }
        return client.fileRead(params)
      },
      async machineExec({ argv }: { argv: string[] }) {
        let stdout = ''
        let code = 1
        if (argv[0] === 'uname' && argv[1] === '-s') {
          stdout = 'Linux\n'
          code = 0
        } else if (argv[0] === 'python3') {
          stdout = `.gemini/antigravity-cli/presence/${activeLockId}.lock\n`
          code = 0
        }
        return {
          stdout,
          stderr: '',
          stdoutBytes: new Uint8Array(),
          stderrBytes: new Uint8Array(),
          stdoutBase64: '',
          stderrBase64: '',
          code,
          signal: null,
          truncated: false,
          timed_out: false,
          ms: 1,
        }
      },
    }

    const updates: HerdrTranscriptState<Message>[] = []
    const service = new HerdrTranscriptService({
      client: racedClient,
      homeDir: home,
    })
    const unsub = service.onUpdate((state) => updates.push(state))
    try {
      await service.getTranscript('devbox/t-agy-race', true)
      activeLockId = newId
      holdNewRead = true

      // Trigger background rebind via cache hit and wait until fileRead for newRel is in flight.
      await service.getTranscript('devbox/t-agy-race', true)
      await waitUntil(
        () => releaseSlowRead !== null,
        'slow background read started',
      )

      // Intervene with manual bindTranscript BEFORE the slow background read finishes.
      const manualState = await service.bindTranscript(
        'devbox/t-agy-race',
        manualId,
        manualRel,
      )
      expect(manualState.binding.kind).toBe('file')
      if (manualState.binding.kind === 'file') {
        expect(manualState.binding.sessionId).toBe(manualId)
      }

      // Let the slow background read finish: it MUST NOT overwrite manual binding or write vela.session.
      holdNewRead = false
      const release = releaseSlowRead as (() => void) | null
      release?.()
      await Bun.sleep(40)

      const current = await service.getTranscript('devbox/t-agy-race', true)
      expect(current.binding.kind).toBe('file')
      if (current.binding.kind === 'file') {
        expect(current.binding.sessionId).toBe(manualId)
      }
      expect(labelWrites).toEqual([])
      expect(
        updates.some(
          (u) => u.binding.kind === 'file' && u.binding.sessionId === newId,
        ),
      ).toBe(false)
    } finally {
      unsub()
      service.dispose()
    }
  })

  test('respects post-completion cooldown on remote working refreshes and defaults remoteWorkingPollMs to 800ms without PTY scraping', async () => {
    const unboundTerm: HerdrTerminal = makeTerminal({
      address: 'buildbox/shell',
      machine: 'buildbox',
      engine: null,
      title: 'zsh',
      labels: {},
      argv: ['zsh'],
      cwd: '/srv/repo',
      status: { state: 'working', app: 'make' },
      foreground: { pid: 11, name: 'make', argv: ['make'], cwd: '/srv/repo' },
      identity: 'id-shell',
    })
    const remoteClaudeTerm: HerdrTerminal = makeTerminal({
      address: 'buildbox/slow-claude',
      machine: 'buildbox',
      engine: 'claude',
      title: 'claude',
      labels: {
        'vela.session': `claude:id:${UUID_A}`,
      },
      argv: ['claude'],
      cwd: '/srv/repo',
      status: { state: 'working', app: 'claude-code' },
      foreground: {
        pid: 12,
        name: 'claude',
        argv: ['claude'],
        cwd: '/srv/repo',
      },
      identity: 'id-slow-claude',
    })
    const remotePiTerm: HerdrTerminal = makeTerminal({
      address: 'buildbox/slow-pi',
      machine: 'buildbox',
      engine: 'pi',
      title: 'pi',
      labels: {
        'pi.session_file': '/home/dev/.pi/agent/sessions/slow.jsonl',
      },
      argv: ['pi'],
      cwd: '/srv/repo',
      status: { state: 'working', app: 'pi' },
      foreground: { pid: 13, name: 'pi', argv: ['pi'], cwd: '/srv/repo' },
      identity: 'id-slow-pi',
    })
    let execCalls = 0
    let slowFileReads = 0
    let claudeAttachCalls = 0
    let readScreenCalls = 0
    const slowReadStarts: number[] = []
    const slowReadEnds: number[] = []
    const jsonlRows = [
      JSON.stringify({
        type: 'session',
        id: 'slow-pi',
        cwd: '/srv/repo',
        timestamp: '2026-12-18T12:00:00.000Z',
      }),
      JSON.stringify({
        type: 'message',
        id: 'u1',
        timestamp: '2026-12-18T12:00:01.000Z',
        message: { role: 'user', content: [{ type: 'text', text: 'hi' }] },
      }),
    ]
    const snap: HerdrSnapshot = {
      connection: 'connected',
      socketPath: '/tmp/herdr.sock',
      version: '0.1.23',
      coreName: 'herdr-core',
      features: [],
      terminals: [unboundTerm, remoteClaudeTerm, remotePiTerm],
      machines: [],
      docs: {},
      templates: [],
      herdrAppAvailable: false,
      sessionTitles: {},
    }
    let trackPolls = false
    const service = new HerdrTranscriptService({
      homeDir: '/home/dev',
      remoteWorkingPollMs: 70,
      client: {
        getSnapshot: () => snap,
        subscribe: () => () => {},
        readScreen: async () => {
          readScreenCalls++
          return { text: '', complete: true, how: 'screen', why: null }
        },
        attach: async (opts) => {
          if (opts.terminal === 'buildbox/slow-claude') claudeAttachCalls++
          return {
            terminal: remotePiTerm,
            automaticInput: false,
            resizeNotifications: false,
            write: () => {},
            resize: () => {},
            focus: () => {},
            ack: () => {},
            close: async () => {},
          }
        },
        fileRead: async ({ offset = 1, limit = 200 }) => {
          if (trackPolls) {
            slowFileReads++
            slowReadStarts.push(Date.now())
            await Bun.sleep(90)
            slowReadEnds.push(Date.now())
          }
          if (offset > jsonlRows.length) {
            return {
              text: '',
              first: offset,
              last: jsonlRows.length,
              lines: jsonlRows.length,
            }
          }
          const end = Math.min(jsonlRows.length, offset - 1 + limit)
          return {
            text: `${jsonlRows.slice(offset - 1, end).join('\n')}\n`,
            first: offset,
            last: end,
            lines: jsonlRows.length,
          }
        },
        machineExec: async () => {
          execCalls++
          return {
            stdout: '',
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
      },
    })

    try {
      await service.getTranscript('buildbox/shell', true)
      const execAfterInitial = execCalls
      await Bun.sleep(160)
      expect(execCalls).toBe(execAfterInitial)

      // Claude never attaches observe stream or calls readScreen for live preview.
      await service.getTranscript('buildbox/slow-claude', true)
      await Bun.sleep(40)
      expect(claudeAttachCalls).toBe(0)
      expect(readScreenCalls).toBe(0)
      service.unwatch('buildbox/slow-claude')

      await service.getTranscript('buildbox/slow-pi', true)
      trackPolls = true
      await Bun.sleep(360)
      expect(slowFileReads).toBeGreaterThanOrEqual(2)
      for (let i = 1; i < slowReadStarts.length; i++) {
        const gapAfterPrevEnd = slowReadStarts[i]! - slowReadEnds[i - 1]!
        expect(gapAfterPrevEnd).toBeGreaterThanOrEqual(55)
      }
    } finally {
      service.dispose()
    }

    // Verify default REMOTE_WORKING_THROTTLE_MS is tightened to 800ms (fires well before legacy 1200ms).
    let defaultPollCount = 0
    const defaultService = new HerdrTranscriptService({
      homeDir: '/home/dev',
      client: {
        getSnapshot: () => snap,
        subscribe: () => () => {},
        fileRead: async ({ offset = 1, limit = 200 }) => {
          defaultPollCount++
          if (offset > jsonlRows.length) {
            return {
              text: '',
              first: offset,
              last: jsonlRows.length,
              lines: jsonlRows.length,
            }
          }
          const end = Math.min(jsonlRows.length, offset - 1 + limit)
          return {
            text: `${jsonlRows.slice(offset - 1, end).join('\n')}\n`,
            first: offset,
            last: end,
            lines: jsonlRows.length,
          }
        },
        machineExec: async () => ({
          stdout: '',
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
      },
    })
    try {
      await defaultService.getTranscript('buildbox/slow-pi', true)
      const afterInitial = defaultPollCount
      await Bun.sleep(980)
      expect(defaultPollCount).toBeGreaterThan(afterInitial)
    } finally {
      defaultService.dispose()
    }
  })
})
