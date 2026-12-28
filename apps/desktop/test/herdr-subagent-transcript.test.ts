import { afterEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HerdrArchiveService } from '../src/main/herdr/archive-service.ts'
import { dispatchHerdrRequest } from '../src/main/herdr/ipc-dispatch.ts'
import { parseClaudeTranscript } from '../src/main/herdr/parsers/claude.ts'
import { parsePiTranscript } from '../src/main/herdr/parsers/pi.ts'
import type {
  FileSessionBinding,
  TranscriptIO,
} from '../src/main/herdr/parsers/types.ts'
import {
  HerdrSubagentTranscriptService,
  readSubagentTranscript,
  settleBackgroundSubagents,
} from '../src/main/herdr/subagent-transcript.ts'
import {
  SUBAGENT_LAUNCH_GRACE_MS,
  SUBAGENT_STALE_MS,
} from '../src/main/herdr/subagent-transcript-io.ts'
import { HostServiceRouter } from '../src/main/protocol-router/index.ts'
import type { HerdrTerminal } from '../src/shared/herdr.ts'
import { herdrRpcContract } from '../src/shared/protocol/herdr-contract.ts'

const tempDirs: string[] = []
function makeTempDir(prefix = 'vela-subagent-tx-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function makeLocalIO(homeDir: string): TranscriptIO {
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

function makeRemoteIO(homeDir: string, remoteRoot: string): TranscriptIO {
  return {
    homeDir,
    isLocal: (on) => on === null || on === '',
    exec: async ({ argv }) => {
      try {
        const stdout = execFileSync(argv[0]!, argv.slice(1), {
          env: { ...process.env, HOME: remoteRoot },
          encoding: 'utf8',
          timeout: 5_000,
        })
        return { code: 0, stdout, stderr: '' }
      } catch (err) {
        return {
          code: 1,
          stdout: '',
          stderr: err instanceof Error ? err.message : String(err),
        }
      }
    },
    readLines: async ({ path, offset, limit }) => {
      const full = join(remoteRoot, path)
      const raw = await Bun.file(full).text()
      const all = raw.split(/\r?\n/)
      if (all.at(-1) === '') all.pop()
      const first = Math.max(1, offset)
      const slice = all.slice(first - 1, first - 1 + limit)
      const last = slice.length > 0 ? first + slice.length - 1 : first - 1
      return {
        text: slice.join('\n'),
        lines: all.length,
        first,
        last,
        eof: last >= all.length,
      }
    },
  }
}

function indexed(lines: string[]) {
  return lines.map((text, idx) => ({ lineNumber: idx + 1, text }))
}

function makeTerminal(
  address: string,
  overrides: Partial<HerdrTerminal> = {},
): HerdrTerminal {
  return {
    address,
    machine: null,
    engine: 'claude',
    name: null,
    title: address,
    labels: {},
    argv: ['claude'],
    cwd: '/workspace/app',
    state: 'live',
    created_ms: 1_000,
    finished_ms: null,
    pid: 100,
    parent: null,
    cols: 120,
    rows: 36,
    keep: true,
    reason: null,
    exit_code: null,
    signal: null,
    turn: 1,
    reported: true,
    status: { state: 'idle', app: 'claude-code' },
    status_ms: 2_000,
    records: {},
    foreground: {
      pid: 101,
      name: 'claude',
      argv: ['claude'],
      cwd: '/workspace/app',
    },
    first_message: null,
    template: null,
    identity: `id-${address}`,
    ...overrides,
  }
}

describe('Claude & Pi background subagent parsers and settlement', () => {
  test('parseClaudeTranscript tracks background Agent calls as running and settles via task-notification and queued_command', () => {
    const baseLines = [
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-12-28T08:00:00.000Z',
        message: {
          id: 'msg-1',
          role: 'assistant',
          content: [
            {
              type: 'tool_use',
              id: 'toolu_bg_1',
              name: 'Agent',
              input: {
                description: 'Audit build scripts',
                prompt: 'Inspect scripts/',
                run_in_background: true,
              },
            },
            {
              type: 'tool_use',
              id: 'toolu_bg_2',
              name: 'Task',
              input: {
                description: 'Check tests',
                prompt: 'Run tests',
                run_in_background: true,
              },
            },
          ],
        },
      }),
      JSON.stringify({
        type: 'user',
        timestamp: '2026-12-28T08:00:01.000Z',
        toolUseResult: {
          status: 'async_launched',
          isAsync: true,
          agentId: 'a1',
        },
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'toolu_bg_1',
              content: 'Async agent launched (agentId: a1)',
            },
            {
              type: 'tool_result',
              tool_use_id: 'toolu_bg_2',
              content: 'Async agent launched (agentId: a2)',
            },
          ],
        },
      }),
    ]

    const runningParsed = parseClaudeTranscript(indexed(baseLines), 'sess-1')
    const runningTools = runningParsed.messages[0]?.tools ?? []
    expect(runningTools).toHaveLength(2)
    expect(runningTools[0]?.background).toBe(true)
    expect(runningTools[0]?.status).toBe('running')
    expect(runningTools[1]?.background).toBe(true)
    expect(runningTools[1]?.status).toBe('running')

    const settledLines = [
      ...baseLines,
      JSON.stringify({
        type: 'user',
        timestamp: '2026-12-28T08:01:00.000Z',
        message: {
          role: 'user',
          content: [
            {
              type: 'text',
              text: '<task-notification><tool-use-id>toolu_bg_1</tool-use-id><status>completed</status><summary>Agent finished</summary></task-notification>',
            },
          ],
        },
      }),
      JSON.stringify({
        type: 'attachment',
        timestamp: '2026-12-28T08:01:10.000Z',
        attachment: {
          type: 'queued_command',
          prompt:
            '<task-notification><task-id>a2</task-id><status>failed</status><summary>Agent failed</summary></task-notification>',
        },
      }),
    ]
    const settledParsed = parseClaudeTranscript(indexed(settledLines), 'sess-1')
    const settledTools = settledParsed.messages[0]?.tools ?? []
    expect(settledTools[0]?.status).toBe('done')
    expect(settledTools[1]?.status).toBe('error')
    expect(settledTools[1]?.isError).toBe(true)
  })

  test('parsePiTranscript preserves id-less subagents:record and settles background tool calls', () => {
    const lines = [
      JSON.stringify({ type: 'session', id: 'pi-s1' }),
      JSON.stringify({
        id: 'm1',
        parentId: null,
        type: 'message',
        timestamp: '2026-12-28T08:00:00.000Z',
        message: {
          role: 'assistant',
          content: [
            {
              type: 'toolCall',
              id: 'call_pi_bg',
              name: 'subagent',
              arguments: {
                description: 'Scan docs',
                prompt: 'Read docs/',
              },
            },
          ],
        },
      }),
      JSON.stringify({
        id: 'm2',
        parentId: 'm1',
        type: 'message',
        timestamp: '2026-12-28T08:00:01.000Z',
        message: {
          role: 'toolResult',
          toolCallId: 'call_pi_bg',
          content: [{ type: 'text', text: 'Started in background' }],
          details: { status: 'background', agentId: 'agent-pi-1' },
        },
      }),
      JSON.stringify({
        type: 'custom',
        customType: 'subagents:record',
        timestamp: '2026-12-28T08:00:02.000Z',
        data: { id: 'agent-pi-1', status: 'running' },
      }),
    ]
    const activeParsed = parsePiTranscript(indexed(lines), 'pi-s1')
    const activeTool = activeParsed.messages[0]?.tools?.[0]
    expect(activeTool?.background).toBe(true)
    expect(activeTool?.status).toBe('running')

    const doneParsed = parsePiTranscript(
      indexed([
        ...lines,
        JSON.stringify({
          type: 'custom',
          customType: 'subagents:record',
          timestamp: '2026-12-28T08:00:30.000Z',
          data: { id: 'agent-pi-1', status: 'completed' },
        }),
      ]),
      'pi-s1',
    )
    expect(doneParsed.messages[0]?.tools?.[0]?.status).toBe('done')
  })

  test('settleBackgroundSubagents enforces 30s launch grace, meta finished:true, and 30m stale mtime fallback', async () => {
    const home = makeTempDir('vela-home-settle-')
    const projDir = join(home, '.claude', 'projects', 'app')
    const sessionFile = join(projDir, 'parent-1.jsonl')
    const subDir = join(projDir, 'parent-1', 'subagents')
    mkdirSync(subDir, { recursive: true })
    writeFileSync(sessionFile, '{}\n')

    const nowMs = Date.parse('2026-12-28T09:00:00.000Z')
    const binding: FileSessionBinding = {
      kind: 'file',
      engine: 'claude',
      path: sessionFile,
      sessionId: 'parent-1',
    }
    const io = makeLocalIO(home)

    // 1. No meta yet: within 30s launch grace stays running; past 30s settles to done.
    const msgGrace = {
      id: 'm-grace',
      sessionId: 'parent-1',
      role: 'assistant' as const,
      text: '',
      createdAt: new Date(nowMs - 10_000).toISOString(),
      tools: [
        {
          id: 'toolu_no_meta',
          name: 'Agent',
          status: 'running' as const,
          background: true,
        },
      ],
    }
    const withinGrace = await settleBackgroundSubagents({
      binding,
      on: null,
      io,
      messages: [msgGrace],
      nowMs,
    })
    expect(withinGrace[0]?.tools?.[0]?.status).toBe('running')

    const pastGrace = await settleBackgroundSubagents({
      binding,
      on: null,
      io,
      messages: [msgGrace],
      nowMs: nowMs + SUBAGENT_LAUNCH_GRACE_MS + 1_000,
    })
    expect(pastGrace[0]?.tools?.[0]?.status).toBe('done')

    // 2. Meta finished: true settles immediately; active fresh jsonl stays running; >30m stale jsonl settles.
    const activeJsonl = join(subDir, 'agent-a1.jsonl')
    writeFileSync(activeJsonl, '{}\n')
    utimesSync(activeJsonl, new Date(nowMs - 5_000), new Date(nowMs - 5_000))
    writeFileSync(
      join(subDir, 'agent-a1.meta.json'),
      JSON.stringify({ toolUseId: 'toolu_active', finished: false }),
    )
    const staleJsonl = join(subDir, 'agent-a2.jsonl')
    writeFileSync(staleJsonl, '{}\n')
    const staleTime = new Date(nowMs - SUBAGENT_STALE_MS - 60_000)
    utimesSync(staleJsonl, staleTime, staleTime)
    writeFileSync(
      join(subDir, 'agent-a2.meta.json'),
      JSON.stringify({ toolUseId: 'toolu_stale', finished: false }),
    )
    writeFileSync(
      join(subDir, 'agent-a3.meta.json'),
      JSON.stringify({ toolUseId: 'toolu_done', finished: true }),
    )

    const settled = await settleBackgroundSubagents({
      binding,
      on: null,
      io,
      messages: [
        {
          id: 'm-mix',
          sessionId: 'parent-1',
          role: 'assistant',
          text: '',
          createdAt: new Date(nowMs - 60_000).toISOString(),
          tools: [
            {
              id: 'toolu_active',
              name: 'Agent',
              status: 'running',
              background: true,
            },
            {
              id: 'toolu_stale',
              name: 'Agent',
              status: 'running',
              background: true,
            },
            {
              id: 'toolu_done',
              name: 'Agent',
              status: 'running',
              background: true,
            },
          ],
        },
      ],
      nowMs,
    })
    expect(settled[0]?.tools?.map((t) => t.status)).toEqual([
      'running',
      'done',
      'done',
    ])
  })
})

describe('Sidechain subagent JSONL discovery, security guards, remote SSH & RPC', () => {
  test('reads Claude sidechain JSONL (local & remote SSH) and rejects symlinks / path traversal', async () => {
    const home = makeTempDir('vela-home-claude-')
    const projDir = join(home, '.claude', 'projects', 'vela')
    const parentFile = join(projDir, 'sess-claude.jsonl')
    const subDir = join(projDir, 'sess-claude', 'subagents')
    mkdirSync(subDir, { recursive: true })
    writeFileSync(parentFile, '{}\n')

    const sideJsonl = join(subDir, 'agent-a9.jsonl')
    writeFileSync(
      join(subDir, 'agent-a9.meta.json'),
      JSON.stringify({
        toolUseId: 'toolu_side_9',
        agentType: 'Explore',
        description: 'Inspect desktop build',
        finished: false,
      }),
    )
    writeFileSync(
      sideJsonl,
      `${[
        JSON.stringify({
          type: 'user',
          isSidechain: true,
          timestamp: '2026-12-28T08:10:00.000Z',
          message: {
            role: 'user',
            content: 'Inspect package scripts and report back.',
          },
        }),
        JSON.stringify({
          type: 'assistant',
          isSidechain: true,
          timestamp: '2026-12-28T08:10:02.000Z',
          message: {
            id: 'sub-a1',
            role: 'assistant',
            content: [
              { type: 'thinking', thinking: 'Checking package.json scripts.' },
              {
                type: 'tool_use',
                id: 'sub_tool_1',
                name: 'Read',
                input: { file_path: 'apps/desktop/package.json' },
              },
            ],
          },
        }),
        JSON.stringify({
          type: 'user',
          isSidechain: true,
          timestamp: '2026-12-28T08:10:03.000Z',
          message: {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'sub_tool_1',
                content: '{"name":"@vela/desktop"}',
              },
            ],
          },
        }),
        JSON.stringify({
          type: 'assistant',
          isSidechain: true,
          timestamp: '2026-12-28T08:10:05.000Z',
          message: {
            id: 'sub-a2',
            role: 'assistant',
            content: [{ type: 'text', text: 'Found desktop scripts cleanly.' }],
          },
        }),
      ].join('\n')}\n`,
    )

    // Also add a symlinked malicious meta/jsonl pointing outside ~/.claude/projects.
    const outsideSecret = join(home, 'secret.jsonl')
    writeFileSync(
      outsideSecret,
      '{"type":"user","message":{"role":"user","content":"TOP_SECRET"}}\n',
    )
    writeFileSync(
      join(subDir, 'agent-evil.meta.json'),
      JSON.stringify({ toolUseId: 'toolu_evil', finished: false }),
    )
    symlinkSync(outsideSecret, join(subDir, 'agent-evil.jsonl'))

    const nowMs = Date.now()
    const target = {
      engine: 'claude',
      binding: {
        kind: 'file' as const,
        engine: 'claude' as const,
        path: parentFile,
        sessionId: 'sess-claude',
      },
      machine: null,
      cwd: '/workspace/vela',
      isArchived: false,
    }

    const res = await readSubagentTranscript({
      target,
      toolUseId: 'toolu_side_9',
      io: makeLocalIO(home),
      nowMs,
    })
    expect(res.status).toBe('ready')
    expect(res.agentType).toBe('Explore')
    expect(res.description).toBe('Inspect desktop build')
    expect(res.finished).toBe(false)
    expect(res.messages.length).toBeGreaterThanOrEqual(2)
    expect(res.canonicalTurns?.length).toBeGreaterThanOrEqual(2)
    expect(
      res.messages.some((m) =>
        m.text.includes('Found desktop scripts cleanly.'),
      ),
    ).toBe(true)

    // Symlinked outside file must NOT be read (returns missing).
    const evilRes = await readSubagentTranscript({
      target,
      toolUseId: 'toolu_evil',
      io: makeLocalIO(home),
      nowMs,
    })
    expect(evilRes.status).toBe('missing')
    expect(evilRes.messages).toEqual([])

    // Path traversal toolUseId must be rejected cleanly.
    const traversal = await readSubagentTranscript({
      target,
      toolUseId: '../secret',
      io: makeLocalIO(home),
      nowMs,
    })
    expect(traversal.status).toBe('error')

    // Remote SSH parity via python3 probe + readLines.
    const remoteRes = await readSubagentTranscript({
      target: {
        ...target,
        machine: 'devbox',
        binding: {
          ...target.binding,
          path: '.claude/projects/vela/sess-claude.jsonl',
        },
      },
      toolUseId: 'toolu_side_9',
      io: makeRemoteIO('/local/unused', home),
      nowMs,
    })
    expect(remoteRes.status).toBe('ready')
    expect(
      remoteRes.messages.some((m) =>
        m.text.includes('Found desktop scripts cleanly.'),
      ),
    ).toBe(true)
  })

  test('reads pi-subagents via subagents:record and piChildSession fallback (local & remote SSH)', async () => {
    const home = makeTempDir('vela-home-pi-')
    const sessDir = join(home, '.pi', 'agent', 'sessions', 'proj')
    mkdirSync(sessDir, { recursive: true })
    const parentFile = join(sessDir, '2026-12-28_parent.jsonl')
    const childRecorded = join(sessDir, '2026-12-28_child-rec.jsonl')
    const childFallback = join(sessDir, '2026-12-28_child-fb.jsonl')

    writeFileSync(
      childRecorded,
      `${[
        JSON.stringify({
          type: 'session',
          id: 'child-1',
          parentSession: parentFile,
        }),
        JSON.stringify({
          id: 'u1',
          parentId: null,
          type: 'message',
          timestamp: '2026-12-28T08:20:00.000Z',
          message: {
            role: 'user',
            content: [{ type: 'text', text: 'Check pi docs' }],
          },
        }),
        JSON.stringify({
          id: 'a1',
          parentId: 'u1',
          type: 'message',
          timestamp: '2026-12-28T08:20:05.000Z',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'Pi docs verified.' }],
          },
        }),
      ].join('\n')}\n`,
    )

    writeFileSync(
      childFallback,
      `${[
        JSON.stringify({
          type: 'session',
          id: 'child-2',
          parentSession: parentFile,
        }),
        JSON.stringify({
          id: 'u1',
          parentId: null,
          type: 'message',
          timestamp: '2026-12-28T08:21:00.000Z',
          message: {
            role: 'user',
            content: [
              { type: 'text', text: 'Unique fallback prompt alpha-77' },
            ],
          },
        }),
        JSON.stringify({
          id: 'a1',
          parentId: 'u1',
          type: 'message',
          timestamp: '2026-12-28T08:21:05.000Z',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'Fallback child OK.' }],
          },
        }),
      ].join('\n')}\n`,
    )

    writeFileSync(
      parentFile,
      `${[
        JSON.stringify({ type: 'session', id: 'pi-parent' }),
        JSON.stringify({
          id: 'p1',
          parentId: null,
          type: 'message',
          timestamp: '2026-12-28T08:19:59.000Z',
          message: {
            role: 'assistant',
            content: [
              {
                type: 'toolCall',
                id: 'call_rec',
                name: 'subagent',
                arguments: {
                  description: 'Recorded worker',
                  prompt: 'Check pi docs',
                },
              },
              {
                type: 'toolCall',
                id: 'call_fb',
                name: 'subagent',
                arguments: {
                  description: 'Fallback worker',
                  prompt: 'Unique fallback prompt alpha-77',
                },
              },
            ],
          },
        }),
        JSON.stringify({
          id: 'p2',
          parentId: 'p1',
          type: 'message',
          timestamp: '2026-12-28T08:20:00.000Z',
          message: {
            role: 'toolResult',
            toolCallId: 'call_rec',
            content: [{ type: 'text', text: 'bg launched' }],
            details: { status: 'background', agentId: 'worker-rec' },
          },
        }),
        JSON.stringify({
          type: 'custom',
          customType: 'subagents:record',
          data: {
            id: 'worker-rec',
            status: 'completed',
            type: 'researcher',
            description: 'Recorded worker',
            sessionFile: childRecorded,
          },
        }),
      ].join('\n')}\n`,
    )

    const target = {
      engine: 'pi',
      binding: {
        kind: 'file' as const,
        engine: 'pi' as const,
        path: parentFile,
        sessionId: 'pi-parent',
      },
      machine: null,
      isArchived: false,
    }
    const localIO = makeLocalIO(home)

    const recRes = await readSubagentTranscript({
      target,
      toolUseId: 'call_rec',
      io: localIO,
    })
    expect(recRes.status).toBe('ready')
    expect(recRes.finished).toBe(true)
    expect(recRes.agentType).toBe('researcher')
    expect(
      recRes.messages.some((m) => m.text.includes('Pi docs verified.')),
    ).toBe(true)

    const fbRes = await readSubagentTranscript({
      target,
      toolUseId: 'call_fb',
      io: localIO,
    })
    expect(fbRes.status).toBe('ready')
    expect(
      fbRes.messages.some((m) => m.text.includes('Fallback child OK.')),
    ).toBe(true)

    // Remote SSH parity for pi-subagents.
    const remoteRes = await readSubagentTranscript({
      target: {
        ...target,
        machine: 'devbox',
        binding: {
          ...target.binding,
          path: '.pi/agent/sessions/proj/2026-12-28_parent.jsonl',
        },
      },
      toolUseId: 'call_rec',
      io: makeRemoteIO('/local/unused', home),
    })
    expect(remoteRes.status).toBe('ready')
    expect(
      remoteRes.messages.some((m) => m.text.includes('Pi docs verified.')),
    ).toBe(true)
  })

  test('HerdrSubagentTranscriptService + HostServiceRouter serves live and archived:<id> RPC and rejects invalid toolUseId', async () => {
    const home = makeTempDir('vela-home-rpc-')
    const userData = makeTempDir('vela-ud-rpc-')
    const projDir = join(home, '.claude', 'projects', 'app')
    const parentFile = join(projDir, 'live-s1.jsonl')
    const subDir = join(projDir, 'live-s1', 'subagents')
    mkdirSync(subDir, { recursive: true })
    writeFileSync(parentFile, '{}\n')
    writeFileSync(
      join(subDir, 'agent-x1.meta.json'),
      JSON.stringify({
        toolUseId: 'toolu_arch_1',
        agentType: 'Explore',
        description: 'Archived subagent audit',
        finished: true,
      }),
    )
    writeFileSync(
      join(subDir, 'agent-x1.jsonl'),
      `${JSON.stringify({
        type: 'assistant',
        isSidechain: true,
        timestamp: '2026-12-28T08:30:00.000Z',
        message: {
          id: 'sub-arch',
          role: 'assistant',
          content: [{ type: 'text', text: 'Archived subagent result!' }],
        },
      })}\n`,
    )

    const term = makeTerminal('t-live')
    let archivedList: unknown[] = []
    const archiveService = new HerdrArchiveService({
      userDataDir: userData,
      homeDir: home,
      io: makeLocalIO(home),
      client: {
        getSnapshot: () => ({
          connection: 'connected',
          socketPath: '/tmp/test.sock',
          version: '0.1.24',
          coreName: 'test',
          features: [],
          terminals: [term],
          machines: [],
          docs: {},
          templates: [],
          herdrAppAvailable: false,
          sessionTitles: {},
        }),
        get: async () => term,
        kill: async () => term,
        rm: async () => {},
        run: async () => term,
        label: async () => term,
        machineExec: async () => ({ code: 1, stdout: '', stderr: '' }),
        fileRead: async () => ({
          text: '',
          lines: 0,
          first: 1,
          last: 0,
          eof: true,
        }),
        setArchivedChats: (list) => {
          archivedList = list
        },
      },
      transcriptService: {
        resolveActiveBinding: async () => ({
          binding: {
            kind: 'file',
            engine: 'claude',
            path: parentFile,
            sessionId: 'live-s1',
            source: 'label',
          },
        }),
        getTranscript: async () => ({
          terminal: 't-live',
          binding: {
            kind: 'file',
            engine: 'claude',
            path: parentFile,
            sessionId: 'live-s1',
            source: 'label',
          },
          messages: [],
          hasEarlier: false,
          totalLines: 0,
        }),
      },
    })
    const archived = await archiveService.archiveTerminal('t-live')
    expect(archivedList.length).toBe(1)

    const subagentService = new HerdrSubagentTranscriptService({
      io: makeLocalIO(home),
      resolveLiveTarget: async (addr) =>
        addr === 't-live'
          ? {
              engine: 'claude',
              binding: {
                kind: 'file',
                engine: 'claude',
                path: parentFile,
                sessionId: 'live-s1',
              },
              machine: null,
              cwd: term.cwd,
              isArchived: false,
            }
          : null,
      resolveArchivedTarget: (archiveId) =>
        archiveService.resolveArchivedSubagentTarget(archiveId),
    })

    const router = new HostServiceRouter()
    const sender = { id: 1, isDestroyed: () => false, sendEvent: () => {} }
    router.registerDomain({
      contract: herdrRpcContract,
      handler: (payload) =>
        dispatchHerdrRequest(
          {} as never,
          {} as never,
          {} as never,
          sender,
          payload,
          undefined,
          { subagentTranscriptService: subagentService },
        ),
    })

    const liveRpc = (await router.dispatch(
      'herdr',
      {
        method: 'getSubagentTranscript',
        input: { terminal: 't-live', toolUseId: 'toolu_arch_1' },
      },
      { caller: 'bridge' },
    )) as {
      status: string
      finished: boolean
      messages: Array<{ text: string }>
    }
    expect(liveRpc.status).toBe('ready')
    expect(liveRpc.finished).toBe(true)
    expect(liveRpc.messages[0]?.text).toContain('Archived subagent result!')

    const archivedRpc = (await router.dispatch(
      'herdr',
      {
        method: 'getSubagentTranscript',
        input: {
          terminal: `archived:${archived.id}`,
          toolUseId: 'toolu_arch_1',
        },
      },
      { caller: 'bridge' },
    )) as {
      status: string
      finished: boolean
      messages: Array<{ text: string }>
    }
    expect(archivedRpc.status).toBe('ready')
    expect(archivedRpc.finished).toBe(true)
    expect(archivedRpc.messages[0]?.text).toContain('Archived subagent result!')

    await expect(
      router.dispatch(
        'herdr',
        {
          method: 'getSubagentTranscript',
          input: { terminal: 't-live', toolUseId: '../etc/passwd' },
        },
        { caller: 'bridge' },
      ),
    ).rejects.toThrow()
  })
})
