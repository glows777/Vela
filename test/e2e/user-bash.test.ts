import { afterEach, expect, test } from 'bun:test'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import type {
  ModelMessage,
  SessionMessageEntry,
} from '../../packages/vela/src/driver/index.ts'
import { entriesToMessages } from '../../packages/vela/src/driver/session/entries.ts'
import {
  fauxText,
  fauxToolCall,
} from '../../packages/vela/src/testing/core/index.ts'
import { cleanupTestVelas, createTestVela, tempDir } from '../support/vela.ts'

afterEach(cleanupTestVelas)

const entries = async (t: ReturnType<typeof createTestVela>) => {
  await t.ready()
  return (await t.runtime.sessions.tree(t.sessionId)).entries
}

const contextUserTexts = async (t: ReturnType<typeof createTestVela>) => {
  await t.ready()
  const { branch } = await t.runtime.sessions.tree(t.sessionId)
  return entriesToMessages(branch)
    .filter((message: ModelMessage) => message.role === 'user')
    .map((message: ModelMessage) => message.content)
}

const execBash = async (
  t: ReturnType<typeof createTestVela>,
  command: string,
  options?: { excludeFromContext?: boolean; id?: string },
) => {
  await t.ready()
  const res = await t.runtime.sessions.execBash(t.sessionId, command, options)
  await t.refreshMessages()
  return res
}

test('`!` runs a command, records it and sends it to the model with the next prompt (like pi)', async () => {
  const t = createTestVela({
    responses: [(req) => fauxText(JSON.stringify(req.prompt))],
  })
  const result = await execBash(t, 'echo hi; exit 3', { id: 'b1' })
  expect(result).toEqual({
    output: 'hi',
    exitCode: 3,
    cancelled: false,
    truncated: false,
  })
  expect(
    t.deltas
      .flatMap((d) =>
        d.type === 'bash_output_delta' && d.bashId === 'b1' ? [d.delta] : [],
      )
      .join(''),
  ).toContain('hi')
  expect(await contextUserTexts(t)).toEqual([
    'Ran `echo hi; exit 3`\n```\nhi\n```\n\nCommand exited with code 3',
  ])
  // Written right away, and it starts the session history like a user message
  const saved = (await entries(t)).filter((e) => e.type === 'bash_execution')
  expect(saved).toEqual([
    expect.objectContaining({
      command: 'echo hi; exit 3',
      output: 'hi',
      exitCode: 3,
      cancelled: false,
      truncated: false,
    }),
  ])
  await t.run('what happened?')
  expect(t.lastAssistantText()).toContain('Ran `echo hi; exit 3`')
  expect(t.eventsOf('message_committed')).toHaveLength(2)
})

test('`!!` is recorded but never sent to the model', async () => {
  const t = createTestVela({
    responses: [(req) => fauxText(JSON.stringify(req.prompt))],
  })
  await execBash(t, 'echo secret', { excludeFromContext: true })
  expect(t.messages).toEqual([])
  await t.run('hello')
  expect(t.lastAssistantText()).not.toContain('secret')
  expect(
    (await entries(t)).find((e) => e.type === 'bash_execution'),
  ).toMatchObject({ command: 'echo secret', excludeFromContext: true })

  // Resumed: still kept out of the context
  await t.cleanup({ keepDir: true })
  const resumed = createTestVela({ cwd: t.cwd })
  try {
    await resumed.ready()
    expect(JSON.stringify(resumed.messages)).not.toContain('secret')
  } finally {
    await resumed.cleanup()
    rmSync(t.cwd, { recursive: true, force: true })
  }
})

test('a command that finishes while the agent runs is recorded after the run, not between a tool call and its result', async () => {
  const t = createTestVela({
    responses: [
      fauxToolCall('bash', { command: 'sleep 0.3' }),
      fauxText('done'),
      (req) => fauxText(JSON.stringify(req.prompt)),
    ],
  })
  let started!: () => void
  const toolStarted = new Promise<void>((resolve) => {
    started = resolve
  })
  const unsub = t.runtime.events.subscribe((event) => {
    if (event.type === 'tool_started') started()
  })
  try {
    const running = t.run('go')
    await toolStarted
    const result = await t.runtime.sessions.execBash(t.sessionId, 'echo side')
    expect(result.output).toBe('side')
    // Still running: not interleaved into the step's history
    expect(JSON.stringify(await entries(t))).not.toContain('echo side')
    await running
    expect(t.messages.map((m) => m.role)).toEqual([
      'user',
      'assistant',
      'tool',
      'assistant',
    ])
    await t.run('next')
    expect(t.lastAssistantText()).toContain('Ran `echo side`')
    expect(
      (await entries(t))
        .filter((e) => e.type === 'message' || e.type === 'bash_execution')
        .map((e) => (e.type === 'message' ? e.message.role : e.type)),
    ).toEqual([
      'user',
      'assistant',
      'tool',
      'assistant',
      'bash_execution',
      'user',
      'assistant',
    ])
  } finally {
    unsub()
  }
})

test('abortBash() cancels the command, which is still recorded as cancelled', async () => {
  const t = createTestVela()
  await t.ready()
  const running = t.runtime.sessions.execBash(
    t.sessionId,
    'echo started; sleep 10',
  )
  while (
    !(await t.runtime.sessions.inspect(t.sessionId, { includeEntries: false }))
      .isBashRunning
  ) {
    await Bun.sleep(1)
  }
  await expect(
    t.runtime.sessions.execBash(t.sessionId, 'echo two'),
  ).rejects.toThrow('already running')
  await Bun.sleep(100)
  await t.runtime.sessions.abortBash(t.sessionId)
  const result = await running
  await t.refreshMessages()
  expect(result).toMatchObject({ cancelled: true, exitCode: undefined })
  expect(
    (await t.runtime.sessions.inspect(t.sessionId, { includeEntries: false }))
      .isBashRunning,
  ).toBe(false)
  expect((await contextUserTexts(t)).at(-1)).toContain('(command cancelled)')
})

test('disposing the runtime during a command cancels it and still saves it', async () => {
  const t = createTestVela()
  await t.ready()
  const running = t.runtime.sessions.execBash(
    t.sessionId,
    'echo started; sleep 10',
  )
  let settled = false
  void running.then(() => {
    settled = true
  })
  await Bun.sleep(200)
  await t.cleanup({ keepDir: true })
  // dispose() waited for the command, so its entry was saved before dispose() returned
  expect(settled).toBe(true)
  expect(await running).toMatchObject({ cancelled: true })

  const reopened = createTestVela({ cwd: t.cwd })
  try {
    expect(
      (await entries(reopened)).filter(
        (entry) => entry.type === 'bash_execution',
      ),
    ).toMatchObject([{ command: 'echo started; sleep 10', cancelled: true }])
  } finally {
    await reopened.cleanup()
    rmSync(t.cwd, { recursive: true, force: true })
  }
})

test('a missing shell reports an error without mutating the active tool set', async () => {
  const dir = tempDir()
  try {
    const t = createTestVela({
      cwd: dir.path,
      shellPath: join(dir.path, 'missing-bash.exe'),
      responses: [
        fauxToolCall('bash', { command: 'echo this must not run' }),
        (req) => {
          expect(req.tools).toContain('bash')
          expect(req.tools).not.toContain('ls')
          expect(req.tools).not.toContain('grep')
          expect(req.tools).not.toContain('find')
          return fauxText('Reported missing bash without mutating tools.')
        },
      ],
    })

    await t.run('inspect the project')

    expect(t.lastAssistantText()).toBe(
      'Reported missing bash without mutating tools.',
    )
    expect(t.model.calls[1]!.tools).toContain('bash')
    expect(t.model.calls[1]!.tools).not.toContain('ls')
    const bashResult = t
      .eventsOf('tool_finished')
      .find((event) => event.toolName === 'bash')
    expect(bashResult?.isError).toBe(true)
  } finally {
    await cleanupTestVelas()
    dir.cleanup()
  }
})

test('a missing shell preserves an explicit tool allowlist', async () => {
  const dir = tempDir()
  try {
    const t = createTestVela({
      cwd: dir.path,
      shellPath: join(dir.path, 'missing-bash.exe'),
      session: { tools: ['bash'] },
      responses: [
        fauxToolCall('bash', { command: 'echo this must not run' }),
        (req) => {
          expect(req.tools).toEqual(['bash'])
          return fauxText('The configured tool allowlist remains in force.')
        },
      ],
    })

    await t.run('inspect the project')

    expect(t.lastAssistantText()).toBe(
      'The configured tool allowlist remains in force.',
    )
    expect(t.model.calls[1]!.tools).toEqual(['bash'])
  } finally {
    await cleanupTestVelas()
    dir.cleanup()
  }
})

test('a session with only `!` commands is listed for resuming', async () => {
  const t = createTestVela()
  await execBash(t, 'echo hi', { excludeFromContext: true })
  expect(await t.runtime.sessions.listSummaries()).toMatchObject([
    { id: 'default', messageCount: 1, firstMessage: '!!echo hi' },
  ])
})

test('long output keeps its end and points to the full output file; events stream all of it', async () => {
  const t = createTestVela()
  const result = await execBash(t, 'seq 1 3000', { id: 'seq' })
  expect(result.truncated).toBe(true)
  // Deltas carry all of the output, not only the kept end (like pi)
  const streamed = t.deltas
    .map((delta) =>
      delta.type === 'bash_output_delta' && delta.bashId === 'seq'
        ? delta.delta
        : '',
    )
    .join('')
  expect(streamed.split('\n')).toHaveLength(3001)
  expect(streamed.endsWith('2999\n3000\n')).toBe(true)
  expect(result.output.split('\n')).toHaveLength(2000)
  expect(result.output.endsWith('3000')).toBe(true)
  expect(result.fullOutputPath).toBeString()
  expect((await contextUserTexts(t)).at(-1)).toContain(
    `[Output truncated. Full output: ${result.fullOutputPath}]`,
  )
})

test('execBash on a reopened runtime appends to saved `!` history without losing earlier entries', async () => {
  const t = createTestVela()
  await execBash(t, 'echo saved')
  await t.cleanup({ keepDir: true })
  const second = createTestVela({ cwd: t.cwd })
  try {
    expect(await contextUserTexts(second)).toEqual([
      'Ran `echo saved`\n```\nsaved\n```',
    ])
    await execBash(second, 'echo hi')
    expect(await contextUserTexts(second)).toEqual([
      'Ran `echo saved`\n```\nsaved\n```',
      'Ran `echo hi`\n```\nhi\n```',
    ])
  } finally {
    await second.cleanup()
    rmSync(t.cwd, { recursive: true, force: true })
  }
})

test("tool messages record each tool's details, so a resumed session can show edit diffs", async () => {
  const t = createTestVela({
    files: { 'a.txt': 'one\n' },
    responses: [
      fauxToolCall('edit', {
        path: 'a.txt',
        edits: [{ oldText: 'one', newText: 'two' }],
      }),
      fauxText('edited'),
    ],
  })
  await t.run('edit a.txt')
  const allEntries = await entries(t)
  const tool = allEntries.find(
    (e): e is SessionMessageEntry =>
      e.type === 'message' && e.message.role === 'tool',
  )!
  const part = tool.message.content[0] as { toolCallId: string }
  const callId = part.toolCallId
  const details = tool.details as Record<string, { diff: string }>
  expect(details[callId]!.diff).toContain('+1 two')
  expect(allEntries).toContainEqual(
    expect.objectContaining({ details: tool.details }),
  )
})

test('a command that finishes while a tool waits for approval is saved durably and attached after the tool result', async () => {
  const t = createTestVela({
    responses: [fauxToolCall('bash', { command: 'echo approved-tool' })],
    toolApprovalCheck: (toolName) =>
      toolName === 'bash' ? { requireApproval: true } : undefined,
  })
  await t.run('go')
  const [approval] = await t.runtime.approvals.list(t.sessionId)
  expect(approval).toBeDefined()
  const result = await execBash(t, 'printf review-result')
  expect(result.output).toBe('review-result')
  expect(result.exitCode).toBe(0)
  // Not between the tool call and its result
  expect(JSON.stringify(await entries(t))).not.toContain('review-result')
  await t.cleanup({ keepDir: true })

  // Survives a restart while the approval is still pending
  const second = createTestVela({
    cwd: t.cwd,
    responses: [
      fauxText('tool done'),
      (req) => fauxText(JSON.stringify(req.prompt)),
    ],
  })
  try {
    await second.ready()
    await second.runtime.approvals.resolve({
      approvalId: approval!.id,
      decision: 'approved',
    })
    await second.runtime.waitForIdle(second.sessionId)
    await second.run('next')
    expect(second.lastAssistantText()).toContain('review-result')
    const kinds = (await entries(second))
      .filter((e) => e.type === 'message' || e.type === 'bash_execution')
      .map((e) => (e.type === 'message' ? e.message.role : e.type))
    expect(kinds.indexOf('bash_execution')).toBeGreaterThan(
      kinds.indexOf('tool'),
    )
  } finally {
    await second.cleanup()
    rmSync(t.cwd, { recursive: true, force: true })
  }
})

test('commands queued during an approval keep their order and are dropped by a reset', async () => {
  const approvalFixture = () =>
    createTestVela({
      responses: [
        fauxToolCall('bash', { command: 'echo tool' }),
        fauxText('tool done'),
        (req) => fauxText(JSON.stringify(req.prompt)),
      ],
      toolApprovalCheck: (toolName) =>
        toolName === 'bash' ? { requireApproval: true } : undefined,
    })
  const resolveApproval = async (t: ReturnType<typeof createTestVela>) => {
    const [approval] = await t.runtime.approvals.list(t.sessionId)
    await t.runtime.approvals.resolve({
      approvalId: approval!.id,
      decision: 'approved',
    })
    await t.runtime.waitForIdle(t.sessionId)
  }

  // Order: a result queued during the approval stays ahead of a later idle command
  const ordered = approvalFixture()
  await ordered.run('go')
  await execBash(ordered, 'printf earlier')
  await resolveApproval(ordered)
  await execBash(ordered, 'printf later')
  const outputs = (await entries(ordered))
    .filter((e) => e.type === 'bash_execution')
    .map((e) => (e.type === 'bash_execution' ? e.output : ''))
  expect(outputs).toEqual(['earlier', 'later'])
  await ordered.run('next')
  await ordered.cleanup()

  // Reset: a result queued before the reset never reaches the fresh conversation
  const reset = createTestVela({
    responses: [
      fauxToolCall('bash', { command: 'echo tool' }),
      (req) => fauxText(JSON.stringify(req.prompt)),
    ],
    toolApprovalCheck: (toolName) =>
      toolName === 'bash' ? { requireApproval: true } : undefined,
  })
  await reset.run('go')
  await execBash(reset, 'printf stale-output')
  await reset.runtime.sessions.reset(reset.sessionId)
  await reset.run('clean prompt')
  expect(reset.lastAssistantText()).not.toContain('stale-output')
})
