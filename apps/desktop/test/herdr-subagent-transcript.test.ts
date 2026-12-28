import { afterEach, describe, expect, test } from 'bun:test'
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseClaudeTranscript } from '../src/main/herdr/parsers/claude.ts'
import { parsePiTranscript } from '../src/main/herdr/parsers/pi.ts'
import type {
  FileSessionBinding,
  TranscriptIO,
} from '../src/main/herdr/parsers/types.ts'
import {
  readSubagentTranscript,
  settleBackgroundSubagents,
} from '../src/main/herdr/subagent-transcript.ts'
import {
  SUBAGENT_LAUNCH_GRACE_MS,
  SUBAGENT_STALE_MS,
} from '../src/main/herdr/subagent-transcript-io.ts'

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

function indexed(lines: string[]) {
  return lines.map((text, idx) => ({ lineNumber: idx + 1, text }))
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

  test('remote SSH probe failures surface status=error on readSubagentTranscript and preserve running on settleBackgroundSubagents', async () => {
    const nowMs = Date.parse('2026-12-28T09:05:00.000Z')
    const failureModes: Array<{
      name: string
      exec: TranscriptIO['exec']
    }> = [
      {
        name: 'ssh timeout rejection',
        exec: async () => {
          throw new Error('SSH probe timed out')
        },
      },
      {
        name: 'nonzero exit code',
        exec: async () => ({
          code: 255,
          stdout: '',
          stderr: 'ssh: connect to host devbox timed out',
        }),
      },
      {
        name: 'invalid JSON output',
        exec: async () => ({ code: 0, stdout: 'not-json', stderr: '' }),
      },
    ]

    for (const mode of failureModes) {
      const failingIO: TranscriptIO = {
        homeDir: '/local/unused',
        isLocal: (on) => on === null || on === '',
        exec: mode.exec,
        readLines: async () => ({
          text: '',
          lines: 0,
          first: 1,
          last: 0,
          eof: true,
        }),
      }

      for (const engine of ['claude', 'pi'] as const) {
        const path =
          engine === 'claude'
            ? '.claude/projects/app/parent.jsonl'
            : '.pi/agent/sessions/app/parent.jsonl'
        const binding: FileSessionBinding = {
          kind: 'file',
          engine,
          path,
          sessionId: 'parent',
        }
        const toolId = engine === 'claude' ? 'toolu_remote_1' : 'call_remote_1'

        // Older than 30s launch grace: must STAY running when SSH probe fails!
        const settled = await settleBackgroundSubagents({
          binding,
          on: 'devbox',
          io: failingIO,
          messages: [
            {
              id: 'm-remote',
              sessionId: 'parent',
              role: 'assistant',
              text: '',
              createdAt: new Date(nowMs - 120_000).toISOString(),
              tools: [
                {
                  id: toolId,
                  name: engine === 'claude' ? 'Agent' : 'subagent',
                  status: 'running',
                  background: true,
                },
              ],
            },
          ],
          nowMs,
        })
        expect(settled[0]?.tools?.[0]?.status).toBe('running')

        // Drill-down RPC must report status: 'error' (never fake 'missing').
        const drill = await readSubagentTranscript({
          target: {
            engine,
            binding,
            machine: 'devbox',
            isArchived: false,
          },
          toolUseId: toolId,
          io: failingIO,
          nowMs,
        })
        expect(drill.status).toBe('error')
        expect(drill.error).toBeTruthy()
      }
    }
  })
})
