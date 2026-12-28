import { describe, expect, test } from 'bun:test'
import { parseAgyTranscript } from '../../src/main/herdr/parsers/agy.ts'
import { parseClaudeTranscript } from '../../src/main/herdr/parsers/claude.ts'
import { parseCodexTranscript } from '../../src/main/herdr/parsers/codex.ts'
import { parsePiTranscript } from '../../src/main/herdr/parsers/pi.ts'
import {
  projectThreadTodoSummary,
  projectTranscriptTodoSummary,
} from '../../src/main/projects/todo-projector.ts'
import type { Message } from '../../src/shared/bridge-messages.ts'

function msg(tools: Message['tools']): Pick<Message, 'tools'> {
  return { tools }
}

describe('passive native Todo/Plan projector (ZERO custom Todo)', () => {
  test('returns null when no native Todo/Plan calls exist or list is cleared (never fabricates todos)', () => {
    expect(projectThreadTodoSummary([])).toBeNull()
    expect(projectTranscriptTodoSummary(null)).toBeNull()
    expect(projectTranscriptTodoSummary({ messages: [] })).toBeNull()

    // Normal coding tools + markdown checklist prose must NEVER fabricate todos.
    expect(
      projectThreadTodoSummary([
        msg([
          {
            id: 't1',
            name: 'Bash',
            input: { command: 'bun test' },
            status: 'done',
          },
          {
            id: 't2',
            name: 'Edit',
            input: { path: 'a.ts' },
            status: 'done',
          },
        ]),
      ]),
    ).toBeNull()

    // Cleared TodoWrite or Vela todo returns null.
    expect(
      projectThreadTodoSummary([
        msg([
          {
            id: 't1',
            name: 'TodoWrite',
            input: {
              todos: [{ content: 'Step 1', status: 'in_progress' }],
            },
            status: 'done',
          },
          {
            id: 't2',
            name: 'TodoWrite',
            input: { todos: [] },
            status: 'done',
          },
        ]),
      ]),
    ).toBeNull()
  })

  test('projects Claude Code TodoWrite and TaskCreate/TaskUpdate (including error skipping and deletions)', () => {
    const todoWrite = projectThreadTodoSummary([
      msg([
        {
          id: 'tw1',
          name: 'TodoWrite',
          input: {
            todos: [
              { content: 'Audit paths', status: 'completed' },
              {
                content: 'Write launcher',
                status: 'in_progress',
                activeForm: 'Writing launcher',
              },
              { content: 'Run tests', status: 'pending' },
            ],
          },
          status: 'done',
        },
        // Errored subsequent call MUST be ignored so prior valid snapshot survives.
        {
          id: 'tw2',
          name: 'TodoWrite',
          input: { todos: [{ content: 'Broken', status: 'pending' }] },
          isError: true,
          status: 'error',
        },
      ]),
    ])
    expect(todoWrite).toEqual({
      completed: 1,
      total: 3,
      items: [
        { text: 'Audit paths', status: 'completed' },
        {
          text: 'Write launcher',
          status: 'in_progress',
          activeForm: 'Writing launcher',
        },
        { text: 'Run tests', status: 'pending' },
      ],
    })

    // TaskCreate + TaskUpdate incremental lifecycle
    const taskCrud = projectThreadTodoSummary([
      msg([
        {
          id: 'tc1',
          name: 'TaskCreate',
          input: {
            subject: 'Build socket lock',
            activeForm: 'Building socket lock',
          },
          output: 'Task #1 created successfully',
          status: 'done',
        },
        {
          id: 'tc2',
          name: 'TaskCreate',
          input: { subject: 'Build reconciler' },
          output: '{"id":"2"}',
          status: 'done',
        },
        {
          id: 'tc3',
          name: 'TaskCreate',
          input: { subject: 'Obsolete task' },
          output: 'Task #3 created',
          status: 'done',
        },
      ]),
      msg([
        {
          id: 'tu1',
          name: 'TaskUpdate',
          input: { taskId: '1', status: 'completed' },
          status: 'done',
        },
        {
          id: 'tu2',
          name: 'TaskUpdate',
          input: { taskId: '#2', status: 'in_progress' },
          status: 'done',
        },
        {
          id: 'tu3',
          name: 'TaskUpdate',
          input: { taskId: '3', status: 'deleted' },
          status: 'done',
        },
      ]),
    ])
    expect(taskCrud).toEqual({
      completed: 1,
      total: 2,
      items: [
        {
          id: '1',
          text: 'Build socket lock',
          status: 'completed',
          activeForm: 'Building socket lock',
        },
        {
          id: '2',
          text: 'Build reconciler',
          status: 'in_progress',
        },
      ],
    })
  })

  test('projects Codex update_plan, AGY write_todos, and Vela/Pi todo across real Herdr parsers', () => {
    // 1. Real Claude parser -> TodoWrite
    const claudeParsed = parseClaudeTranscript(
      [
        {
          lineNumber: 1,
          text: JSON.stringify({
            type: 'assistant',
            timestamp: '2026-12-26T10:00:00Z',
            message: {
              id: 'msg_1',
              content: [
                {
                  type: 'tool_use',
                  id: 'toolu_1',
                  name: 'TodoWrite',
                  input: {
                    todos: [
                      { id: 'a', content: 'Design C1', status: 'completed' },
                      { id: 'b', content: 'Verify C1', status: 'pending' },
                    ],
                  },
                },
              ],
            },
          }),
        },
      ],
      'sess-claude',
    )
    expect(projectThreadTodoSummary(claudeParsed.messages)).toEqual({
      completed: 1,
      total: 2,
      items: [
        { id: 'a', text: 'Design C1', status: 'completed' },
        { id: 'b', text: 'Verify C1', status: 'pending' },
      ],
    })

    // 2. Real Codex parser -> update_plan
    const codexParsed = parseCodexTranscript(
      [
        {
          lineNumber: 1,
          text: JSON.stringify({
            type: 'response_item',
            timestamp: '2026-12-26T10:00:00Z',
            payload: {
              type: 'function_call',
              call_id: 'call_plan_1',
              name: 'update_plan',
              arguments: JSON.stringify({
                explanation: 'Tracking worktree launch steps',
                plan: [
                  { step: 'Create worktree', status: 'completed' },
                  { step: 'Launch worker', status: 'completed' },
                  { step: 'Verify labels', status: 'in_progress' },
                ],
              }),
            },
          }),
        },
      ],
      'sess-codex',
    )
    expect(projectThreadTodoSummary(codexParsed.messages)).toEqual({
      completed: 2,
      total: 3,
      items: [
        { text: 'Create worktree', status: 'completed' },
        { text: 'Launch worker', status: 'completed' },
        { text: 'Verify labels', status: 'in_progress' },
      ],
    })

    // 3. Real AGY parser -> default_api:write_todos (with cancelled item excluded)
    const agyParsed = parseAgyTranscript(
      [
        {
          lineNumber: 1,
          text: JSON.stringify({
            type: 'PLANNER_RESPONSE',
            step_index: 1,
            status: 'DONE',
            created_at: '2026-12-26T10:00:00Z',
            tool_calls: [
              {
                id: 'agy_tc_1',
                name: 'default_api:write_todos',
                args: {
                  todos: JSON.stringify([
                    { description: 'Probe CLIs', status: 'completed' },
                    {
                      description: 'Implement projector',
                      status: 'in_progress',
                    },
                    { description: 'Dropped step', status: 'cancelled' },
                  ]),
                },
              },
            ],
          }),
        },
      ],
      'sess-agy',
    )
    expect(projectThreadTodoSummary(agyParsed.messages)).toEqual({
      completed: 1,
      total: 2,
      items: [
        { text: 'Probe CLIs', status: 'completed' },
        { text: 'Implement projector', status: 'in_progress' },
      ],
    })

    // 4. Real Pi / Vela parser -> built-in `todo` tool (`done` normalized to `completed`)
    const piParsed = parsePiTranscript(
      [
        {
          lineNumber: 1,
          text: JSON.stringify({
            type: 'message',
            id: 'e1',
            timestamp: '2026-12-26T10:00:00Z',
            message: {
              role: 'assistant',
              content: [
                {
                  type: 'toolCall',
                  id: 'vela_todo_1',
                  name: 'todo',
                  arguments: {
                    items: [
                      { text: 'Read specs', status: 'done' },
                      { text: 'Run quality check', status: 'pending' },
                    ],
                  },
                },
              ],
            },
          }),
        },
      ],
      'sess-pi',
    )
    expect(
      projectTranscriptTodoSummary({ messages: piParsed.messages }),
    ).toEqual({
      completed: 1,
      total: 2,
      items: [
        { text: 'Read specs', status: 'completed' },
        { text: 'Run quality check', status: 'pending' },
      ],
    })
  })

  test('projects AGY update_steps (JSON-stringified and array args, skipped/failed statuses, rewind, and empty clear)', () => {
    const agySteps = parseAgyTranscript(
      [
        {
          lineNumber: 1,
          text: JSON.stringify({
            type: 'PLANNER_RESPONSE',
            step_index: 1,
            status: 'DONE',
            created_at: '2026-12-28T05:00:00Z',
            tool_calls: [
              {
                name: 'update_steps',
                args: {
                  steps: JSON.stringify([
                    { title: 'Inspect parser', status: 'done' },
                    { title: 'Wire todo projector', status: 'in_progress' },
                    { title: 'Retry flaky check', status: 'failed' },
                    { title: 'Obsolete step', status: 'skipped' },
                  ]),
                },
              },
            ],
          }),
        },
        {
          lineNumber: 2,
          text: JSON.stringify({
            type: 'PLANNER_RESPONSE',
            step_index: 2,
            status: 'DONE',
            created_at: '2026-12-28T05:01:00Z',
            tool_calls: [
              {
                name: 'update_steps',
                args: {
                  steps: [{ title: 'Abandoned step', status: 'pending' }],
                },
              },
            ],
          }),
        },
        // Rewind to step_index 2 drops the abandoned update_steps call above.
        {
          lineNumber: 3,
          text: JSON.stringify({
            type: 'USER_INPUT',
            step_index: 2,
            status: 'DONE',
            created_at: '2026-12-28T05:02:00Z',
            content: '<USER_REQUEST>Continue</USER_REQUEST>',
          }),
        },
      ],
      'sess-agy-steps',
    )
    expect(projectThreadTodoSummary(agySteps.messages)).toEqual({
      completed: 1,
      total: 3,
      items: [
        { text: 'Inspect parser', status: 'completed' },
        { text: 'Wire todo projector', status: 'in_progress' },
        { text: 'Retry flaky check', status: 'pending' },
      ],
    })

    // Clearing via empty steps: [] returns null and never fabricates synthetic todos.
    const agyCleared = parseAgyTranscript(
      [
        {
          lineNumber: 1,
          text: JSON.stringify({
            type: 'PLANNER_RESPONSE',
            step_index: 1,
            status: 'DONE',
            tool_calls: [
              {
                name: 'update_steps',
                args: {
                  steps: JSON.stringify([
                    { title: 'Temporary step', status: 'in_progress' },
                  ]),
                },
              },
            ],
          }),
        },
        {
          lineNumber: 2,
          text: JSON.stringify({
            type: 'PLANNER_RESPONSE',
            step_index: 2,
            status: 'DONE',
            tool_calls: [
              {
                name: 'update_steps',
                args: { steps: '[]' },
              },
            ],
          }),
        },
      ],
      'sess-agy-clear',
    )
    expect(projectThreadTodoSummary(agyCleared.messages)).toBeNull()
  })
})
