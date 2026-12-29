import { describe, expect, test } from 'bun:test'
import { parseAgyTranscript } from '../src/main/herdr/parsers/agy.ts'
import type { IndexedLine } from '../src/main/herdr/parsers/types.ts'

function jsonl(entries: unknown[]): IndexedLine[] {
  return entries.map((entry, idx) => ({
    lineNumber: idx + 1,
    text: typeof entry === 'string' ? entry : JSON.stringify(entry),
  }))
}

describe('Agy parser GENERIC RUNNING and ERROR statuses', () => {
  const bgOutput =
    'Created At: 2026-12-29T10:16:04+08:00\nTool is running as a background task with task id: sess/task-10'

  test('settles backgrounded GENERIC status=RUNNING tools once followed by a later step and keeps trailing EOF running', () => {
    // 1. Single backgrounded GENERIC status=RUNNING followed by PLANNER_RESPONSE settles to done.
    const single = parseAgyTranscript(
      jsonl([
        {
          type: 'USER_INPUT',
          step_index: 1,
          status: 'DONE',
          content: '<USER_REQUEST>Run CI</USER_REQUEST>',
        },
        {
          type: 'PLANNER_RESPONSE',
          step_index: 2,
          status: 'DONE',
          tool_calls: [
            { name: 'run_command', args: { CommandLine: '"gh run watch"' } },
          ],
        },
        {
          type: 'GENERIC',
          step_index: 3,
          status: 'RUNNING',
          content: bgOutput,
        },
        {
          type: 'PLANNER_RESPONSE',
          step_index: 4,
          status: 'DONE',
          content: 'Command is running in background.',
        },
      ]),
      'agy-bg-single',
    )
    expect(single.messages).toHaveLength(3)
    expect(single.messages[1]!.tools).toHaveLength(1)
    expect(single.messages[1]!.tools![0]).toMatchObject({
      name: 'run_command',
      status: 'done',
      output: bgOutput,
    })
    expect(
      single.messages.some((m) =>
        m.tools?.some((t) => t.name === 'Tool output'),
      ),
    ).toBe(false)

    // 2. Parallel tool batch (update_steps DONE + run_command RUNNING + read_file DONE) followed by PLANNER_RESPONSE
    //    matches 1:1 in exactSequential with zero orphan Tool output messages and all status=done.
    const parallel = parseAgyTranscript(
      jsonl([
        {
          type: 'PLANNER_RESPONSE',
          step_index: 10,
          status: 'DONE',
          tool_calls: [
            { name: 'update_steps', args: { steps: '[]' } },
            { name: 'run_command', args: { CommandLine: '"git fetch"' } },
            { name: 'read_file', args: { Path: '"/repo/README.md"' } },
          ],
        },
        {
          type: 'GENERIC',
          step_index: 11,
          status: 'DONE',
          content: 'OK',
        },
        {
          type: 'GENERIC',
          step_index: 12,
          status: 'RUNNING',
          content: bgOutput,
        },
        {
          type: 'GENERIC',
          step_index: 13,
          status: 'DONE',
          content: '# README',
        },
        {
          type: 'PLANNER_RESPONSE',
          step_index: 14,
          status: 'DONE',
          content: 'Waiting for background command.',
        },
      ]),
      'agy-bg-parallel',
    )
    expect(parallel.messages).toHaveLength(2)
    expect(parallel.messages[0]!.tools).toEqual([
      {
        id: 'agy:agy-bg-parallel:s10:t0',
        name: 'update_steps',
        input: { steps: [] },
        output: 'OK',
        status: 'done',
      },
      {
        id: 'agy:agy-bg-parallel:s10:t1',
        name: 'run_command',
        input: { CommandLine: 'git fetch' },
        output: bgOutput,
        status: 'done',
      },
      {
        id: 'agy:agy-bg-parallel:s10:t2',
        name: 'read_file',
        input: { Path: '/repo/README.md' },
        output: '# README',
        status: 'done',
      },
    ])
    expect(parallel.messages[1]!.text).toBe('Waiting for background command.')

    // 3. Trailing GENERIC status=RUNNING at EOF stays status='running' (sibling DONE stays 'done').
    const trailing = parseAgyTranscript(
      jsonl([
        {
          type: 'PLANNER_RESPONSE',
          step_index: 20,
          status: 'DONE',
          tool_calls: [
            { name: 'update_steps', args: { steps: '[]' } },
            { name: 'run_command', args: { CommandLine: '"bun run test"' } },
          ],
        },
        {
          type: 'GENERIC',
          step_index: 21,
          status: 'DONE',
          content: 'OK',
        },
        {
          type: 'GENERIC',
          step_index: 22,
          status: 'RUNNING',
          content: bgOutput,
        },
      ]),
      'agy-bg-eof',
    )
    expect(trailing.messages).toHaveLength(1)
    expect(trailing.messages[0]!.tools).toEqual([
      {
        id: 'agy:agy-bg-eof:s20:t0',
        name: 'update_steps',
        input: { steps: [] },
        output: 'OK',
        status: 'done',
      },
      {
        id: 'agy:agy-bg-eof:s20:t1',
        name: 'run_command',
        input: { CommandLine: 'bun run test' },
        output: bgOutput,
        status: 'running',
      },
    ])

    // 4. Parallel batch ending at EOF with GENERIC RUNNING followed by GENERIC DONE
    //    settles the earlier RUNNING call because a later step already arrived.
    const runningThenDoneAtEof = parseAgyTranscript(
      jsonl([
        {
          type: 'PLANNER_RESPONSE',
          step_index: 25,
          status: 'DONE',
          tool_calls: [
            { name: 'run_command', args: { CommandLine: '"gh run watch"' } },
            { name: 'read_file', args: { Path: '"/repo/README.md"' } },
          ],
        },
        {
          type: 'GENERIC',
          step_index: 26,
          status: 'RUNNING',
          content: bgOutput,
        },
        {
          type: 'GENERIC',
          step_index: 27,
          status: 'DONE',
          content: '# README',
        },
      ]),
      'agy-bg-eof-mid',
    )
    expect(runningThenDoneAtEof.messages).toHaveLength(1)
    expect(runningThenDoneAtEof.messages[0]!.tools).toEqual([
      {
        id: 'agy:agy-bg-eof-mid:s25:t0',
        name: 'run_command',
        input: { CommandLine: 'gh run watch' },
        output: bgOutput,
        status: 'done',
      },
      {
        id: 'agy:agy-bg-eof-mid:s25:t1',
        name: 'read_file',
        input: { Path: '/repo/README.md' },
        output: '# README',
        status: 'done',
      },
    ])
  })

  test('handles standalone GENERIC status=RUNNING and parallel GENERIC status=ERROR', () => {
    // 1. Standalone GENERIC status=RUNNING skips blank content, stays running at EOF,
    //    and settles to done once a subsequent step arrives.
    const standaloneEof = parseAgyTranscript(
      jsonl([
        { type: 'GENERIC', step_index: 30, status: 'RUNNING', content: '   ' },
        {
          type: 'GENERIC',
          step_index: 31,
          status: 'RUNNING',
          content: bgOutput,
        },
      ]),
      'agy-bg-standalone',
    )
    expect(standaloneEof.messages).toHaveLength(1)
    expect(standaloneEof.messages[0]!.tools![0]).toMatchObject({
      name: 'Tool output',
      status: 'running',
      output: bgOutput,
    })

    const standaloneSettled = parseAgyTranscript(
      jsonl([
        {
          type: 'GENERIC',
          step_index: 31,
          status: 'RUNNING',
          content: bgOutput,
        },
        {
          type: 'SYSTEM_MESSAGE',
          step_index: 32,
          status: 'DONE',
          content: 'Task finished',
        },
      ]),
      'agy-bg-standalone',
    )
    expect(standaloneSettled.messages).toHaveLength(1)
    expect(standaloneSettled.messages[0]!.tools![0]).toMatchObject({
      name: 'Tool output',
      status: 'done',
      output: bgOutput,
    })

    // 2. Parallel batch containing GENERIC status=ERROR marks the failed call error+isError
    //    without breaking exactSequential alignment for sibling DONE tools.
    const erroredBatch = parseAgyTranscript(
      jsonl([
        {
          type: 'PLANNER_RESPONSE',
          step_index: 50,
          status: 'DONE',
          tool_calls: [
            { name: 'read_file', args: { Path: '"/missing.ts"' } },
            { name: 'read_file', args: { Path: '"/present.ts"' } },
          ],
        },
        {
          type: 'GENERIC',
          step_index: 51,
          status: 'ERROR',
          content: 'Encountered error in step execution: file does not exist',
        },
        {
          type: 'GENERIC',
          step_index: 52,
          status: 'DONE',
          content: 'export const ok = true',
        },
        {
          type: 'PLANNER_RESPONSE',
          step_index: 53,
          status: 'DONE',
          content: 'Handled missing file.',
        },
      ]),
      'agy-err-batch',
    )
    expect(erroredBatch.messages).toHaveLength(2)
    expect(erroredBatch.messages[0]!.tools).toMatchObject([
      {
        name: 'read_file',
        status: 'error',
        isError: true,
        output: 'Encountered error in step execution: file does not exist',
      },
      {
        name: 'read_file',
        status: 'done',
        output: 'export const ok = true',
      },
    ])
  })
})
