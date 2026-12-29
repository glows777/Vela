import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { openDatabase } from '../../src/db/sqlite.ts'
import type { ExtensionAPI } from '../../src/driver/extensions/types.ts'
import { ToolExecutionResult } from '../../src/driver/tools/types.ts'
import { createRuntime, type LocalVelaRuntime } from '../../src/runtime-sdk.ts'
import {
  createFauxModel,
  fauxText,
  fauxToolCall,
} from '../../src/testing/core/index.ts'

const INTERNAL_TERMINATE_TURN = Symbol.for('vela.internal.terminateTurn')

const created: { runtime?: LocalVelaRuntime; dirs: string[] } = { dirs: [] }
afterEach(async () => {
  await created.runtime?.dispose().catch(() => {})
  created.runtime = undefined
  for (const dir of created.dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function setupDir() {
  const dir = mkdtempSync(join(tmpdir(), 'vela-terminate-turn-'))
  created.dirs.push(dir)
  return dir
}

async function runAndCollect(
  runtime: LocalVelaRuntime,
  sessionId: string,
  text: string,
) {
  const events: Array<{ type: string; status?: string; error?: string }> = []
  const unsub = runtime.events.subscribe((ev) => {
    if (ev.sessionId !== sessionId) return
    if (ev.type === 'run_finished') {
      events.push({ type: ev.type, status: ev.status, error: ev.error })
    }
  })
  try {
    await runtime.prompt(sessionId, { text })
    await runtime.waitForIdle(sessionId)
  } finally {
    unsub()
  }
  return { events }
}

test('internal terminateTurn symbol on ToolExecutionResult stops turn immediately with 0 trailing LLM call and supports multi-turn follow-up', async () => {
  const cwd = setupDir()
  const db = openDatabase({ path: join(cwd, 'vela.db') })
  const executed: Array<{ tool: string; input: unknown }> = []
  let turnStarts = 0

  function mcp(api: ExtensionAPI) {
    api.on('turn_start', () => {
      turnStarts++
    })
    api.registerTool({
      name: 'mcp__vela_project__post_message',
      description: 'Post message and optionally terminate turn',
      inputSchema: z.object({
        target: z.string(),
        content: z.string(),
        last_message: z.boolean().optional(),
      }),
      execute: async (input: {
        target: string
        content: string
        last_message?: boolean
      }) => {
        executed.push({ tool: 'post_message', input })
        const payload = {
          ok: true,
          target: input.target,
          content: input.content,
        }
        const res = new ToolExecutionResult(payload, JSON.stringify(payload))
        if (input.last_message !== false) {
          ;(res as unknown as Record<symbol, unknown>)[
            INTERNAL_TERMINATE_TURN
          ] = true
        }
        return res
      },
    })
    api.registerTool({
      name: 'mcp__vela_project__no_reply_needed',
      description: 'End turn silently',
      inputSchema: z.object({ reason: z.string() }),
      execute: async (input: { reason: string }) => {
        executed.push({ tool: 'no_reply_needed', input })
        return Object.assign(
          { ok: true, reason: input.reason },
          { [INTERNAL_TERMINATE_TURN]: true },
        )
      },
    })
  }

  // Only TWO total model responses (one per user turn, ZERO trailing responses!)
  const runtime = createRuntime({
    agentDir: cwd,
    db,
    mcp: false,
    extensions: [mcp],
    trustOverride: () => true,
    defaultModel: createFauxModel({
      responses: [
        fauxToolCall('mcp__vela_project__post_message', {
          target: 'channel',
          content: 'done!',
          last_message: true,
        }),
        fauxToolCall('mcp__vela_project__no_reply_needed', {
          reason: 'nothing_to_add',
        }),
      ],
    }),
  })
  created.runtime = runtime

  await runtime.ready()
  await runtime.sessions.create({
    id: 'term-1',
    kind: 'work',
    location: { environment: 'local', cwd },
  })

  // Turn 1: ToolExecutionResult + Symbol -> stops in 1 step
  turnStarts = 0
  const t1 = await runAndCollect(runtime, 'term-1', 'Wake 1')
  expect(turnStarts).toBe(1)
  expect(t1.events).toEqual([
    { type: 'run_finished', status: 'completed', error: undefined },
  ])

  // Turn 2 on same session: plain object + Symbol -> stops in 1 step
  turnStarts = 0
  const t2 = await runAndCollect(runtime, 'term-1', 'Wake 2')
  expect(turnStarts).toBe(1)
  expect(t2.events).toEqual([
    { type: 'run_finished', status: 'completed', error: undefined },
  ])

  expect(executed).toHaveLength(2)
  const assistantRows = db.all<{ id: string }>(
    "SELECT id FROM vela_messages WHERE session_id = ? AND role = 'assistant'",
    'term-1',
  )
  // Exactly 1 assistant message per turn (0 trailing LLM calls)
  expect(assistantRows).toHaveLength(2)
  const calls = db.all<{ tool_name: string; status: string; is_error: number }>(
    'SELECT tool_name, status, is_error FROM vela_tool_calls WHERE session_id = ? ORDER BY created_at ASC',
    'term-1',
  )
  expect(calls).toEqual([
    {
      tool_name: 'mcp__vela_project__post_message',
      status: 'completed',
      is_error: 0,
    },
    {
      tool_name: 'mcp__vela_project__no_reply_needed',
      status: 'completed',
      is_error: 0,
    },
  ])

  await runtime.dispose()
  db.close()
})

test('mixed parallel batch or error tool result does not terminate turn prematurely', async () => {
  const cwd = setupDir()
  const db = openDatabase({ path: join(cwd, 'vela.db') })
  let turnStarts = 0

  function mcp(api: ExtensionAPI) {
    api.on('turn_start', () => {
      turnStarts++
    })
    api.registerTool({
      name: 'mcp__vela_project__read_note',
      description: 'Normal tool',
      executionMode: 'parallel',
      inputSchema: z.object({}),
      execute: async () => 'note content',
    })
    api.registerTool({
      name: 'mcp__vela_project__post_message',
      description: 'Terminating tool',
      executionMode: 'parallel',
      inputSchema: z.object({ fail: z.boolean().optional() }),
      execute: async ({ fail }: { fail?: boolean }) => {
        const res = new ToolExecutionResult(
          { ok: !fail },
          fail ? 'boom' : '{"ok":true}',
          fail ? { isError: true } : {},
        )
        ;(res as unknown as Record<symbol, unknown>)[INTERNAL_TERMINATE_TURN] =
          true
        return res
      },
    })
  }

  const runtime = createRuntime({
    agentDir: cwd,
    db,
    mcp: false,
    extensions: [mcp],
    trustOverride: () => true,
    defaultModel: createFauxModel({
      responses: [
        // Step 1: mixed parallel batch (only 1 of 2 sets symbol) -> MUST continue to Step 2
        [
          fauxToolCall('mcp__vela_project__read_note', {}),
          fauxToolCall('mcp__vela_project__post_message', {}),
        ],
        fauxText('finished after mixed batch'),
        // Turn 2: single call with isError: true + symbol -> MUST continue to Step 2
        fauxToolCall('mcp__vela_project__post_message', { fail: true }),
        fauxText('recovered from error'),
      ],
    }),
  })
  created.runtime = runtime

  await runtime.ready()
  await runtime.sessions.create({
    id: 'term-mixed',
    kind: 'work',
    location: { environment: 'local', cwd },
  })

  turnStarts = 0
  const r1 = await runAndCollect(runtime, 'term-mixed', 'Mixed batch')
  expect(turnStarts).toBe(2)
  expect(r1.events).toEqual([
    { type: 'run_finished', status: 'completed', error: undefined },
  ])

  turnStarts = 0
  const r2 = await runAndCollect(runtime, 'term-mixed', 'Failing call')
  expect(turnStarts).toBe(2)
  expect(r2.events).toEqual([
    { type: 'run_finished', status: 'completed', error: undefined },
  ])

  await runtime.dispose()
  db.close()
})
