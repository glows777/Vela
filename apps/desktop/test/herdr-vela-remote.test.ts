import { describe, expect, test } from 'bun:test'
import {
  listCandidates,
  resolveSessionBinding,
} from '../src/main/herdr/binding.ts'
import { isValidVelaSessionId } from '../src/main/herdr/parsers/normalize.ts'
import type {
  BindingTerminal,
  TranscriptExecResult,
  TranscriptIO,
} from '../src/main/herdr/parsers/types.ts'
import { isMissingTranscriptError } from '../src/main/herdr/transcript-tail.ts'
import {
  fetchRemoteVelaSession,
  fetchRemoteVelaTitle,
  fetchVelaRpcEarlierPage,
  foldPendingRemoteToolRows,
  isRemoteVelaSessionMissingError,
  listRemoteVelaCandidates,
  loadVelaRpcState,
  parseVelaContextUsage,
  RemoteVelaSessionMissingError,
} from '../src/main/herdr/vela-remote.ts'
import { applyVelaRpcEarlierPage } from '../src/main/herdr/vela-rpc-merge.ts'
import type { HerdrTerminal } from '../src/shared/herdr.ts'

function makeBindingTerminal(
  overrides: Partial<BindingTerminal> = {},
): BindingTerminal {
  return {
    address: 't1',
    machine: null,
    cwd: '/workspace/app',
    argv: ['vela'],
    state: 'live',
    pid: 100,
    foreground: {
      pid: 101,
      name: 'vela',
      argv: ['vela'],
      cwd: '/workspace/app',
    },
    labels: {},
    status: { app: 'vela', state: 'idle' },
    turn: 0,
    ...overrides,
  }
}

function makeIO(
  onExec?: (input: {
    on: string | null
    argv: string[]
    cwd?: string
    timeout?: number
  }) => TranscriptExecResult | Promise<TranscriptExecResult>,
): TranscriptIO {
  return {
    homeDir: '/Users/dev',
    isLocal: (on) => on === null,
    readLines: async () => {
      throw new Error('unexpected readLines')
    },
    readLocalFile: async () => null,
    exec: async (input) =>
      onExec ? onExec(input) : { code: 1, stdout: '', stderr: 'stubbed' },
  }
}

describe('vela-remote adapter (read, list, title, error classification, cursors)', () => {
  test('reads remote session, folds tool results and errors, extracts metadata, and supports --before pagination', async () => {
    const calls: { on: string | null; argv: string[]; timeout?: number }[] = []
    const io = makeIO((input) => {
      calls.push(input)
      if (input.argv.includes('--before')) {
        return {
          code: 0,
          stdout: JSON.stringify({
            session: {
              id: 'sess-1',
              title: 'Earlier title',
              model: 'anthropic/claude-sonnet-4-5',
              thinkingLevel: 'medium',
            },
            messages: [
              {
                id: 'm0',
                sessionId: 'sess-1',
                runId: null,
                seq: 1,
                kind: 'message',
                role: 'user',
                text: 'Earlier prompt',
                content: [{ type: 'text', text: 'Earlier prompt' }],
                createdAt: '2026-12-18T00:00:00Z',
              },
            ],
          }),
          stderr: '',
        }
      }
      return {
        code: 0,
        stdout: JSON.stringify({
          session: {
            id: 'sess-1',
            title: '## **Fix** `auth` bug\n',
            model: 'anthropic/claude-sonnet-4-5',
            thinkingLevel: 'high',
          },
          prevCursor: '10',
          messages: [
            {
              id: 'sys-hidden',
              sessionId: 'sess-1',
              runId: null,
              seq: 9,
              kind: 'message',
              role: 'system',
              text: 'internal',
              content: [],
              createdAt: '2026-12-18T00:00:59Z',
            },
            {
              id: 'm1',
              sessionId: 'sess-1',
              runId: null,
              seq: 10,
              kind: 'message',
              role: 'user',
              text: 'Check tests',
              content: [{ type: 'text', text: 'Check tests' }],
              createdAt: '2026-12-18T00:01:00Z',
            },
            {
              id: 'm2',
              sessionId: 'sess-1',
              runId: 'run-1',
              seq: 11,
              kind: 'message',
              role: 'assistant',
              text: 'Running checks.',
              content: [
                { type: 'thinking', text: 'Inspect test output' },
                { type: 'text', text: 'Running checks.' },
                {
                  type: 'tool_call',
                  toolCallId: 'tc-ok',
                  toolName: 'bash',
                  input: { command: 'bun test' },
                },
                {
                  type: 'tool_call',
                  toolCallId: 'tc-err',
                  toolName: 'read',
                  input: { path: 'missing.ts' },
                },
              ],
              createdAt: '2026-12-18T00:01:01Z',
            },
            {
              id: 'm3',
              sessionId: 'sess-1',
              runId: 'run-1',
              seq: 12,
              kind: 'message',
              role: 'tool',
              text: '',
              content: [
                {
                  type: 'tool_result',
                  toolCallId: 'tc-ok',
                  output: { type: 'text', value: 'all 12 passed' },
                },
                {
                  type: 'tool_result',
                  toolCallId: 'tc-err',
                  isError: true,
                  output: { type: 'error-text', value: 'ENOENT: missing.ts' },
                },
              ],
              createdAt: '2026-12-18T00:01:02Z',
            },
          ],
        }),
        stderr: '',
      }
    })

    const recent = await fetchRemoteVelaSession(io, 'buildbox', {
      sessionId: 'sess-1',
    })
    expect(calls[0]).toEqual({
      on: 'buildbox',
      argv: [
        'vela',
        'sessions',
        'read',
        'sess-1',
        '--recent',
        '--limit',
        '80',
        '--json',
      ],
      timeout: 10,
    })
    expect(recent.prevCursor).toBe('10')
    expect(recent.model).toBe('anthropic/claude-sonnet-4-5')
    expect(recent.effort).toBe('high')
    expect(recent.title).toBe('Fix auth bug')
    expect(recent.unmatchedToolRows).toBeUndefined()
    expect(recent.messages).toHaveLength(2)
    expect(recent.messages[0]?.text).toBe('Check tests')
    expect(recent.messages[1]?.thinking).toBe('Inspect test output')
    expect(recent.messages[1]?.tools).toEqual([
      {
        id: 'tc-ok',
        name: 'bash',
        input: { command: 'bun test' },
        status: 'done',
        output: 'all 12 passed',
      },
      {
        id: 'tc-err',
        name: 'read',
        input: { path: 'missing.ts' },
        status: 'error',
        isError: true,
        output: 'ENOENT: missing.ts',
      },
    ])

    const earlier = await fetchRemoteVelaSession(io, 'buildbox', {
      sessionId: 'sess-1',
      before: '10',
      limit: 40,
    })
    expect(calls[1]?.argv).toEqual([
      'vela',
      'sessions',
      'read',
      'sess-1',
      '--before',
      '10',
      '--limit',
      '40',
      '--json',
    ])
    expect(earlier.prevCursor).toBeUndefined()
    expect(earlier.messages.map((m) => m.text)).toEqual(['Earlier prompt'])
  })

  test('enforces strict Vela session IDs and numeric cursors before executing remote commands', async () => {
    let executed = false
    const io = makeIO(() => {
      executed = true
      return { code: 0, stdout: '{}', stderr: '' }
    })

    for (const badId of ['--agent-dir', '--help', '-x', 'sess.1', '../etc']) {
      expect(isValidVelaSessionId(badId)).toBe(false)
      await expect(
        fetchRemoteVelaSession(io, 'box', { sessionId: badId }),
      ).rejects.toThrow(TypeError)
    }
    expect(isValidVelaSessionId('sess_01-abc')).toBe(true)
    expect(isValidVelaSessionId('_scratch')).toBe(true)

    for (const badCursor of ['', 'abc', '--recent', '-5', '12.3']) {
      await expect(
        fetchRemoteVelaSession(io, 'box', {
          sessionId: 'sess-1',
          before: badCursor,
        }),
      ).rejects.toThrow(TypeError)
    }
    expect(executed).toBe(false)

    // Non-numeric prevCursor in remote JSON is ignored cleanly.
    const malformedCursorIo = makeIO(() => ({
      code: 0,
      stdout: JSON.stringify({
        session: { id: 'sess-1' },
        prevCursor: 'not-a-number',
        messages: [],
      }),
      stderr: '',
    }))
    const page = await fetchRemoteVelaSession(malformedCursorIo, 'box', {
      sessionId: 'sess-1',
    })
    expect(page.prevCursor).toBeUndefined()
  })

  test('parses additive remote notices and session.usage while staying compatible with v0.13.3 responses', async () => {
    const io = makeIO(({ argv }) => {
      if (argv.includes('--before')) {
        return {
          code: 0,
          stdout: JSON.stringify({
            session: {
              id: 'sess-notices',
              usage: { tokens: 80_000, contextWindow: 200_000, percent: 40 },
            },
            notices: [
              {
                seq: 15,
                level: 'info',
                message: 'Should be ignored on --before',
                createdAt: '2026-12-18T00:02:00.000Z',
              },
            ],
            messages: [
              {
                id: 'm0',
                sessionId: 'sess-notices',
                runId: null,
                seq: 1,
                kind: 'message',
                role: 'user',
                text: 'Older turn',
                content: [{ type: 'text', text: 'Older turn' }],
                createdAt: '2026-12-18T00:00:01.000Z',
              },
            ],
          }),
          stderr: '',
        }
      }
      if (argv[3] === 'sess-legacy') {
        return {
          code: 0,
          stdout: JSON.stringify({
            session: {
              id: 'sess-legacy',
              model: 'openai/gpt-5',
            },
            messages: [
              {
                id: 'lm1',
                sessionId: 'sess-legacy',
                runId: null,
                seq: 1,
                kind: 'message',
                role: 'user',
                text: 'Legacy CLI message',
                content: [{ type: 'text', text: 'Legacy CLI message' }],
                createdAt: '2026-12-18T00:00:01.000Z',
              },
            ],
          }),
          stderr: '',
        }
      }
      return {
        code: 0,
        stdout: JSON.stringify({
          session: {
            id: 'sess-notices',
            model: 'anthropic/claude-sonnet-4-5',
            thinkingLevel: 'medium',
            usage: { tokens: 125_000, contextWindow: 200_000, percent: 63 },
          },
          prevCursor: '10',
          notices: [
            {
              seq: 12,
              level: 'info',
              message: '[dream] Consolidated 3 memories\n  • Saved notes',
              createdAt: '2026-12-18T00:01:02.000Z',
            },
            {
              seq: 9,
              level: 'info',
              message: '[memory] 3 memories',
              createdAt: '2026-12-18T00:01:02.000Z',
            },
            {
              seq: 11,
              level: 'warning',
              message: '   ',
              createdAt: '2026-12-18T00:01:02.000Z',
            },
            {
              seq: 14,
              level: 'error',
              message: '[tasks] No background tasks running',
              createdAt: '2026-12-18T00:01:06.000Z',
            },
          ],
          messages: [
            {
              id: 'm1',
              sessionId: 'sess-notices',
              runId: null,
              seq: 10,
              kind: 'message',
              role: 'user',
              text: 'Check memory',
              content: [{ type: 'text', text: 'Check memory' }],
              createdAt: '2026-12-18T00:01:00.000Z',
            },
            {
              id: 'm2',
              sessionId: 'sess-notices',
              runId: 'run-1',
              seq: 13,
              kind: 'message',
              role: 'assistant',
              text: 'Done checking.',
              content: [{ type: 'text', text: 'Done checking.' }],
              createdAt: '2026-12-18T00:01:04.000Z',
            },
          ],
        }),
        stderr: '',
      }
    })

    const recent = await fetchRemoteVelaSession(io, 'box', {
      sessionId: 'sess-notices',
    })
    expect(recent.contextUsage).toEqual({
      usedTokens: 125_000,
      maxTokens: 200_000,
      percent: 63,
    })
    expect(
      recent.messages.map((m) => ({ id: m.id, role: m.role, text: m.text })),
    ).toEqual([
      { id: 'm1', role: 'user', text: 'Check memory' },
      { id: 'notify:9', role: 'system', text: '[memory] 3 memories' },
      {
        id: 'notify:12',
        role: 'system',
        text: '[dream] Consolidated 3 memories\n  • Saved notes',
      },
      { id: 'm2', role: 'assistant', text: 'Done checking.' },
      {
        id: 'notify:14',
        role: 'system',
        text: '[tasks] No background tasks running',
      },
    ])

    const earlier = await fetchRemoteVelaSession(io, 'box', {
      sessionId: 'sess-notices',
      before: '10',
    })
    expect(earlier.contextUsage).toEqual({
      usedTokens: 80_000,
      maxTokens: 200_000,
      percent: 40,
    })
    expect(earlier.messages.map((m) => m.id)).toEqual(['m0'])

    const legacy = await fetchRemoteVelaSession(io, 'box', {
      sessionId: 'sess-legacy',
    })
    expect(legacy.contextUsage).toBeUndefined()
    expect(legacy.messages.map((m) => m.id)).toEqual(['lm1'])

    // Context usage parsing clamps percent to 0..100 and omits percent when contextWindow <= 0.
    expect(
      parseVelaContextUsage({
        tokens: 42_000,
        contextWindow: 0,
        percent: 50,
      }),
    ).toEqual({
      usedTokens: 42_000,
      maxTokens: null,
      percent: null,
    })
    expect(
      parseVelaContextUsage({
        tokens: 240_000,
        contextWindow: 200_000,
        percent: 120.4,
      }),
    ).toEqual({
      usedTokens: 240_000,
      maxTokens: 200_000,
      percent: 100,
    })
    expect(
      parseVelaContextUsage({
        tokens: 5_000,
        contextWindow: 200_000,
        percent: -3,
      }),
    ).toEqual({
      usedTokens: 5_000,
      maxTokens: 200_000,
      percent: 0,
    })
  })

  test('bounds remote recent-page notices to messages[0].createdAt when prevCursor is set so loadEarlier stays chronological', async () => {
    const io = makeIO(({ argv }) => {
      if (argv.includes('--before')) {
        return {
          code: 0,
          stdout: JSON.stringify({
            session: { id: 'sess-paged' },
            messages: [
              {
                id: 'm0',
                sessionId: 'sess-paged',
                runId: null,
                seq: 1,
                kind: 'message',
                role: 'user',
                text: 'Earlier question',
                content: [{ type: 'text', text: 'Earlier question' }],
                createdAt: '2026-12-18T00:00:10.000Z',
              },
              {
                id: 'm1',
                sessionId: 'sess-paged',
                runId: 'run-0',
                seq: 2,
                kind: 'message',
                role: 'assistant',
                text: 'Earlier answer',
                content: [{ type: 'text', text: 'Earlier answer' }],
                createdAt: '2026-12-18T00:00:20.000Z',
              },
            ],
          }),
          stderr: '',
        }
      }
      return {
        code: 0,
        stdout: JSON.stringify({
          session: { id: 'sess-paged' },
          prevCursor: '10',
          notices: [
            {
              seq: 3,
              level: 'info',
              message: '[memory] Pre-window notice before m2',
              createdAt: '2026-12-18T00:00:15.000Z',
            },
            {
              seq: 11,
              level: 'info',
              message: '[dream] In-window notice between m2 and m3',
              createdAt: '2026-12-18T00:01:05.000Z',
            },
          ],
          messages: [
            {
              id: 'm2',
              sessionId: 'sess-paged',
              runId: null,
              seq: 10,
              kind: 'message',
              role: 'user',
              text: 'Recent question',
              content: [{ type: 'text', text: 'Recent question' }],
              createdAt: '2026-12-18T00:01:00.000Z',
            },
            {
              id: 'm3',
              sessionId: 'sess-paged',
              runId: 'run-1',
              seq: 12,
              kind: 'message',
              role: 'assistant',
              text: 'Recent answer',
              content: [{ type: 'text', text: 'Recent answer' }],
              createdAt: '2026-12-18T00:01:10.000Z',
            },
          ],
        }),
        stderr: '',
      }
    })

    const terminal: HerdrTerminal = {
      address: 'box/t1',
      machine: 'box',
      engine: 'vela',
      name: null,
      title: 'vela',
      labels: { 'vela.session': 'vela:id:sess-paged' },
      argv: ['vela'],
      cwd: '/srv/app',
      state: 'live',
      created_ms: 1000,
      finished_ms: null,
      pid: 100,
      parent: null,
      cols: 80,
      rows: 24,
      keep: true,
      reason: null,
      exit_code: null,
      signal: null,
      turn: 1,
      reported: true,
      status: { app: 'vela', state: 'idle' },
      status_ms: 1000,
      records: {},
      foreground: null,
      first_message: null,
      template: null,
      identity: 'id-box-t1',
    }
    const binding = {
      kind: 'vela-rpc' as const,
      engine: 'vela' as const,
      sessionId: 'sess-paged',
      source: 'label' as const,
    }

    const recent = await loadVelaRpcState({
      address: terminal.address,
      terminal,
      binding,
      io,
    })
    expect(recent.prevCursor).toBe('10')
    expect(recent.state.messages.map((m) => m.id)).toEqual([
      'm2',
      'notify:11',
      'm3',
    ])

    const earlierPage = await fetchVelaRpcEarlierPage({
      terminal,
      binding,
      prevCursor: recent.prevCursor!,
      io,
    })
    const combined = applyVelaRpcEarlierPage({
      address: terminal.address,
      binding,
      cached: recent.state,
      pendingRemoteToolRows: recent.pendingRemoteToolRows,
      page: earlierPage,
    })
    expect(combined.state.messages.map((m) => m.id)).toEqual([
      'm0',
      'm1',
      'm2',
      'notify:11',
      'm3',
    ])
  })

  test('distinguishes tagged missing-session errors from exec rejections, missing binary, exit-1 daemon ENOENT, exit-2 validation errors, and legacy CLI', async () => {
    // 1. Only exact Slice 1 missing-session stderr throws RemoteVelaSessionMissingError.
    for (const stderr of [
      'Session sess-fresh not found',
      'Session sess-fresh has no saved history',
    ]) {
      const io = makeIO(() => ({ code: 1, stdout: '', stderr }))
      try {
        await fetchRemoteVelaSession(io, 'box', { sessionId: 'sess-fresh' })
        throw new Error('expected throw')
      } catch (error) {
        expect(error).toBeInstanceOf(RemoteVelaSessionMissingError)
        expect(isRemoteVelaSessionMissingError(error)).toBe(true)
        expect(isMissingTranscriptError(error)).toBe(true)
      }
    }

    // 2. io.exec rejecting with binary-missing error maps to unavailable CLI (not missing session).
    const execMissingBinIo = makeIO(async () => {
      throw new Error('exec: "vela": executable file not found in $PATH')
    })
    try {
      await fetchRemoteVelaSession(execMissingBinIo, 'box', {
        sessionId: 'sess-1',
      })
      throw new Error('expected throw')
    } catch (error) {
      expect((error as Error).message).toBe(
        'Remote Vela CLI is unavailable on box. Install @glows777/vela v0.13.3+ and ensure "vela" is in PATH.',
      )
      expect(isRemoteVelaSessionMissingError(error)).toBe(false)
      expect(isMissingTranscriptError(error)).toBe(false)
    }

    // 3. io.exec rejecting with HerdrRpcError { kind: 'not_found' } (e.g. unknown machine) is NOT a missing session.
    const execRpcNotFoundIo = makeIO(async () => {
      const err = Object.assign(new Error('machine "box" not found'), {
        kind: 'not_found',
      })
      throw err
    })
    try {
      await fetchRemoteVelaSession(execRpcNotFoundIo, 'box', {
        sessionId: 'sess-1',
      })
      throw new Error('expected throw')
    } catch (error) {
      expect((error as Error).message).toContain(
        'Failed to run remote "vela sessions read" on box: machine "box" not found',
      )
      expect(isRemoteVelaSessionMissingError(error)).toBe(false)
    }

    // 4. Exit-1 daemon ENOENT error is NOT missing binary and NOT missing session.
    const daemonEnoentIo = makeIO(() => ({
      code: 1,
      stdout: '',
      stderr:
        'Error: ENOENT: no such file or directory, connect /home/u/.vela/vela-ipc.sock',
    }))
    try {
      await fetchRemoteVelaSession(daemonEnoentIo, 'box', {
        sessionId: 'sess-1',
      })
      throw new Error('expected throw')
    } catch (error) {
      expect((error as Error).message).toContain(
        'Remote "vela sessions read" failed on box (exit 1): Error: ENOENT: no such file or directory',
      )
      expect(isRemoteVelaSessionMissingError(error)).toBe(false)
    }

    // 5. Exit-127 missing binary maps to actionable unavailable message.
    const exit127Io = makeIO(() => ({
      code: 127,
      stdout: '',
      stderr: 'sh: vela: command not found',
    }))
    try {
      await fetchRemoteVelaSession(exit127Io, 'box', { sessionId: 'sess-1' })
      throw new Error('expected throw')
    } catch (error) {
      expect((error as Error).message).toContain(
        'Remote Vela CLI is unavailable on box',
      )
      expect(isRemoteVelaSessionMissingError(error)).toBe(false)
      expect(isMissingTranscriptError(error)).toBe(false)
    }

    // 6. Legacy v0.13.2 CLI errors map to actionable upgrade message.
    for (const res of [
      { code: 2, stdout: '', stderr: 'Unknown option --recent' },
      { code: 1, stdout: '', stderr: 'No prompt provided' },
      { code: 2, stdout: 'Usage: vela [prompt...]', stderr: '' },
    ]) {
      const io = makeIO(() => res)
      try {
        await fetchRemoteVelaSession(io, 'box', { sessionId: 'sess-1' })
        throw new Error('expected throw')
      } catch (error) {
        expect((error as Error).message).toBe(
          'Remote Vela CLI on box does not support "vela sessions read". Upgrade @glows777/vela to v0.13.3+ on that machine.',
        )
        expect(isRemoteVelaSessionMissingError(error)).toBe(false)
      }
    }

    // 7. v0.13.3+ exit-2 sessions validation errors are NOT misclassified as legacy CLI.
    for (const stderr of [
      'Invalid session id "bad.id": must match /^[A-Za-z0-9_-]{1,128}$/',
      'Unknown sessions subcommand "foo"',
      '--cwd requires a directory path',
      '--limit must be an integer between 1 and 500',
    ]) {
      const io = makeIO(() => ({ code: 2, stdout: '', stderr }))
      await expect(
        fetchRemoteVelaSession(io, 'box', { sessionId: 'sess-1' }),
      ).rejects.toThrow(`Remote "vela sessions read" failed on box (exit 2)`)
    }

    // 8. Timeout and truncated JSON fail loudly.
    const timedOutIo = makeIO(() => ({
      code: null,
      stdout: '',
      stderr: '',
      timedOut: true,
    }))
    await expect(
      fetchRemoteVelaSession(timedOutIo, 'box', { sessionId: 'sess-1' }),
    ).rejects.toThrow(/Timed out/)

    const truncatedIo = makeIO(() => ({
      code: 0,
      stdout: '{"session":',
      stderr: '',
      truncated: true,
    }))
    await expect(
      fetchRemoteVelaSession(truncatedIo, 'box', { sessionId: 'sess-1' }),
    ).rejects.toThrow(/truncated/)
  })

  test('lists remote Vela candidates with trimmed cwd, filters invalid IDs, and fetches normalized remote titles', async () => {
    const seen: string[][] = []
    const io = makeIO(({ argv }) => {
      seen.push(argv)
      if (argv[2] === 'list') {
        return {
          code: 0,
          stdout: JSON.stringify({
            sessions: [
              {
                id: 'sess-named',
                name: 'Release audit',
                firstMessage: 'Ignored fallback',
                cwd: '/srv/app',
                updatedAt: '2026-12-18T05:00:00Z',
              },
              {
                id: 'sess-first',
                firstMessage: 'Fix   flaky\nworker test',
                cwd: '/srv/app',
                updatedAt: '2026-12-18T04:00:00Z',
              },
              {
                id: '--help',
                firstMessage: 'Flag injection',
                cwd: '/srv/app',
                updatedAt: '2026-12-18T03:30:00Z',
              },
              {
                id: 'sess.dotted',
                firstMessage: 'Dotted ID rejected',
                cwd: '/srv/app',
                updatedAt: '2026-12-18T03:00:00Z',
              },
            ],
          }),
          stderr: '',
        }
      }
      return {
        code: 0,
        stdout: JSON.stringify({
          session: { id: 'sess-named', title: '>  **Deploy** `v0.14` ' },
          messages: [],
        }),
        stderr: '',
      }
    })

    const withCwd = await listRemoteVelaCandidates(
      io,
      'box',
      '  /srv/app  ',
      15,
    )
    expect(seen[0]).toEqual([
      'vela',
      'sessions',
      'list',
      '--cwd',
      '/srv/app',
      '--limit',
      '15',
      '--json',
    ])
    expect(withCwd).toEqual([
      {
        engine: 'vela',
        sessionId: 'sess-named',
        path: 'sess-named',
        title: 'Release audit',
        updatedAtMs: Date.parse('2026-12-18T05:00:00Z'),
      },
      {
        engine: 'vela',
        sessionId: 'sess-first',
        path: 'sess-first',
        title: 'Fix flaky worker test',
        updatedAtMs: Date.parse('2026-12-18T04:00:00Z'),
      },
    ])

    // Whitespace-only cwd omits --cwd.
    await listRemoteVelaCandidates(io, 'box', '   \t ', 10)
    expect(seen[1]).toEqual([
      'vela',
      'sessions',
      'list',
      '--limit',
      '10',
      '--json',
    ])

    expect(await fetchRemoteVelaTitle(io, 'box', 'sess-named')).toBe(
      'Deploy v0.14',
    )
    expect(seen[2]).toEqual([
      'vela',
      'sessions',
      'read',
      'sess-named',
      '--recent',
      '--limit',
      '1',
      '--json',
    ])
  })

  test('retains unmatched leading tool rows and folds them across page boundaries', async () => {
    const io = makeIO(({ argv }) => {
      if (argv.includes('--before')) {
        return {
          code: 0,
          stdout: JSON.stringify({
            session: { id: 'sess-1' },
            messages: [
              {
                id: 'm1',
                sessionId: 'sess-1',
                runId: 'run-1',
                seq: 11,
                kind: 'message',
                role: 'assistant',
                text: 'Checking build',
                content: [
                  {
                    type: 'tool_call',
                    toolCallId: 'tc-boundary',
                    toolName: 'bash',
                    input: { command: 'bun run build' },
                  },
                ],
                createdAt: '2026-12-18T00:01:00Z',
              },
            ],
          }),
          stderr: '',
        }
      }
      return {
        code: 0,
        stdout: JSON.stringify({
          session: { id: 'sess-1' },
          prevCursor: '12',
          messages: [
            {
              id: 'm2-tool',
              sessionId: 'sess-1',
              runId: 'run-1',
              seq: 12,
              kind: 'message',
              role: 'tool',
              text: '',
              content: [
                {
                  type: 'tool_result',
                  toolCallId: 'tc-boundary',
                  output: { type: 'text', value: 'build ok' },
                },
              ],
              createdAt: '2026-12-18T00:01:01Z',
            },
            {
              id: 'm3',
              sessionId: 'sess-1',
              runId: 'run-1',
              seq: 13,
              kind: 'message',
              role: 'assistant',
              text: 'Build succeeded.',
              content: [{ type: 'text', text: 'Build succeeded.' }],
              createdAt: '2026-12-18T00:01:02Z',
            },
          ],
        }),
        stderr: '',
      }
    })

    const page1 = await fetchRemoteVelaSession(io, 'box', {
      sessionId: 'sess-1',
    })
    expect(page1.unmatchedToolRows).toHaveLength(1)
    expect(page1.unmatchedToolRows?.[0]?.id).toBe('m2-tool')

    const page2 = await fetchRemoteVelaSession(io, 'box', {
      sessionId: 'sess-1',
      before: '12',
    })
    expect(page2.messages[0]?.tools?.[0]?.status).toBe('pending')

    const remaining = foldPendingRemoteToolRows(
      page2.messages,
      page1.unmatchedToolRows,
      page2.unmatchedToolRows,
    )
    expect(remaining).toBeUndefined()
    expect(page2.messages[0]?.tools).toEqual([
      {
        id: 'tc-boundary',
        name: 'bash',
        input: { command: 'bun run build' },
        status: 'done',
        output: 'build ok',
      },
    ])
  })

  test('binding resolves vela --session argv, rejects flag/dotted Vela IDs, and lists local/remote candidates', async () => {
    const io = makeIO(({ argv }) => {
      if (argv[0] === 'vela' && argv[2] === 'list') {
        return {
          code: 0,
          stdout: JSON.stringify({
            sessions: [
              {
                id: 'remote-s1',
                firstMessage: 'Remote hello',
                cwd: '/srv/repo',
                updatedAt: '2026-12-18T06:00:00Z',
              },
            ],
          }),
          stderr: '',
        }
      }
      return { code: 1, stdout: '', stderr: '' }
    })

    expect(
      await resolveSessionBinding({
        terminal: makeBindingTerminal({
          argv: [
            '/bin/zsh',
            '-lic',
            'exec "$@"',
            '_',
            'vela',
            '--session=s-eq',
          ],
          foreground: null,
        }),
        io,
      }),
    ).toEqual({
      kind: 'vela-rpc',
      engine: 'vela',
      sessionId: 's-eq',
      source: 'argv',
    })

    // Post-`--` args are never treated as --session flags.
    expect(
      await resolveSessionBinding({
        terminal: makeBindingTerminal({
          argv: ['vela', '--', '--session', 'not-a-flag'],
          foreground: {
            pid: 101,
            name: 'vela',
            argv: ['vela', '--', '--session', 'not-a-flag'],
            cwd: '/workspace/app',
          },
        }),
        io,
      }),
    ).toEqual({
      kind: 'unbound',
      engine: 'vela',
      reason: 'missing_vela_session_label',
    })

    // Leading-dash and dotted IDs are rejected in labels, argv, and manual bindings.
    for (const badId of ['--agent-dir', '--help', '-x', 'sess.1']) {
      expect(
        await resolveSessionBinding({
          terminal: makeBindingTerminal({
            machine: 'box',
            labels: { 'vela.session': `vela:id:${badId}` },
          }),
          io,
        }),
      ).toEqual({
        kind: 'unbound',
        engine: 'vela',
        reason: 'missing_vela_session_label',
      })
      expect(
        await resolveSessionBinding({
          terminal: makeBindingTerminal({
            machine: 'box',
            argv: ['vela', '--session', badId],
            foreground: {
              pid: 101,
              name: 'vela',
              argv: ['vela', '--session', badId],
              cwd: '/workspace/app',
            },
          }),
          io,
        }),
      ).toEqual({
        kind: 'unbound',
        engine: 'vela',
        reason: 'missing_vela_session_label',
      })
      expect(
        await resolveSessionBinding({
          terminal: makeBindingTerminal({ machine: 'box' }),
          io,
          manual: { engine: 'vela', sessionId: badId },
        }),
      ).toEqual({
        kind: 'unbound',
        engine: 'vela',
        reason: 'invalid_manual_binding',
      })
    }

    const localCandidates = await listCandidates(
      makeBindingTerminal({ cwd: '/work/local' }),
      io,
      10,
      {
        listLocalVelaCandidates: async (cwd, limit) => [
          {
            engine: 'vela',
            sessionId: 'local-s1',
            path: 'local-s1',
            title: `${cwd}:${limit}`,
          },
        ],
      },
    )
    expect(localCandidates).toEqual([
      {
        engine: 'vela',
        sessionId: 'local-s1',
        path: 'local-s1',
        title: '/workspace/app:10',
      },
    ])

    const remoteCandidates = await listCandidates(
      makeBindingTerminal({
        machine: 'box',
        cwd: '/srv/repo',
        foreground: {
          pid: 101,
          name: 'vela',
          argv: ['vela'],
          cwd: '/srv/repo',
        },
      }),
      io,
      5,
    )
    expect(remoteCandidates).toEqual([
      {
        engine: 'vela',
        sessionId: 'remote-s1',
        path: 'remote-s1',
        title: 'Remote hello',
        updatedAtMs: Date.parse('2026-12-18T06:00:00Z'),
      },
    ])
  })
})
