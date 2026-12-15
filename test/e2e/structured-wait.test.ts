import { expect, spyOn, test } from 'bun:test'
import { join } from 'node:path'
import {
  type ChannelAdapterContext,
  connectRuntime,
  createRuntime,
} from '@glows777/vela'
import {
  createFauxModel,
  fauxText,
  fauxToolCall,
  tempDir,
} from '@glows777/vela/testing'
import { startDaemonServer } from '../../packages/vela/src/daemon/index.ts'
import { openDatabase } from '../../packages/vela/src/db/sqlite.ts'

const question = 'Which weekday?'
const options = [
  {
    id: 'mon',
    label: 'Monday',
    description: 'Start of week',
    recommended: true,
  },
  { id: 'fri', label: 'Friday' },
]

test('daemon restores a structured wait and commits one racing answer, event, wake and continuation', async () => {
  const dir = tempDir('vela-choices-')
  await Bun.write(
    join(dir.path, 'config.json'),
    JSON.stringify({ extensions: ['builtin:collaboration'] }),
  )
  const model = createFauxModel({
    responses: [
      fauxToolCall('wait_for_input', {
        question: ' Which weekday? ',
        reason: 'unused',
        options: [options[0], { id: ' fri ', label: ' Friday ' }],
      }),
      fauxText(question),
      fauxText('Date saved'),
    ],
  })
  const requests = spyOn(model, 'doStream')
  const config = {
    agentDir: dir.path,
    hostEnv: {},
    defaultModel: model,
    registerSignalHandlers: false,
    enableLark: false,
    enableWebhooks: false,
  }
  let server = await startDaemonServer(config)
  const connect = () =>
    connectRuntime({ agentDir: dir.path, hostEnv: {}, autoStart: false })
  let client = await connect()
  try {
    const session = await client.sessions.create({
      location: { environment: 'local', cwd: dir.path },
    })
    await client.prompt(session.id, { text: 'Choose the date' })
    await client.waitForIdle(session.id)
    const [wait] = await client.approvals.list(session.id)
    expect(wait).toMatchObject({
      summary: question,
      input: { question, reason: question, options },
      status: 'pending',
    })
    const schema = requests.mock.calls[0]![0].tools.find(
      (t: { name: string }) => t.name === 'wait_for_input',
    ).inputSchema
    expect(schema).toMatchObject({
      type: 'object',
      additionalProperties: false,
      properties: { question: {}, options: {}, reason: {} },
    })
    for (const key of ['oneOf', 'anyOf', 'allOf'])
      expect(schema).not.toHaveProperty(key)
    await client.dispose()
    await server.close()
    server = await startDaemonServer(config)
    client = await connect()
    expect(await client.approvals.list(session.id)).toEqual([wait!])
    for (const bad of [
      { decision: 'denied', optionId: 'fri' },
      { decision: 'cancelled', optionId: 'fri' },
      { decision: 'approved', optionId: '  ' },
      { decision: 'approved', optionId: 'tue' },
    ] as const) {
      await expect(
        client.approvals.resolve({ approvalId: wait!.id, ...bad }),
      ).rejects.toThrow(/option/i)
    }
    expect(await client.approvals.list(session.id)).toEqual([wait!])
    const other = await connect()
    try {
      const choices = await Promise.allSettled([
        client.approvals.resolve({
          approvalId: wait!.id,
          decision: 'approved',
          optionId: ' fri ',
        }),
        other.approvals.resolve({
          approvalId: wait!.id,
          decision: 'approved',
          optionId: 'mon',
          reason: ' First day please ',
        }),
      ])
      expect(choices.filter((x) => x.status === 'fulfilled')).toHaveLength(1)
      expect(choices.filter((x) => x.status === 'rejected')).toHaveLength(1)
      const friday = choices[0]!.status === 'fulfilled'
      const optionId = friday ? 'fri' : 'mon'
      const reason = friday ? 'Friday' : 'First day please'
      await client.waitForIdle(session.id)
      const events = await client.events.list({ sessionId: session.id })
      const decisions = events.filter((e) => e.type === 'approval_resolved')
      expect(decisions).toHaveLength(1)
      expect(decisions[0]).toMatchObject({
        approvalId: wait!.id,
        reason,
        optionId,
      })
      expect(events.filter((e) => e.type === 'run_started')).toHaveLength(2)
      const db = openDatabase({
        path: join(dir.path, 'vela.db'),
        readonly: true,
      })
      try {
        expect(
          db.get(
            'SELECT decision_reason FROM approvals WHERE id = ?',
            wait!.id,
          ),
        ).toEqual({ decision_reason: reason })
        const wakes = db.all<{ payload_json: string }>(
          "SELECT payload_json FROM inbox_events WHERE session_id = ? AND source = 'approval'",
          session.id,
        )
        expect(wakes).toHaveLength(1)
        expect(JSON.parse(wakes[0]!.payload_json)).toMatchObject({
          approvalId: wait!.id,
          reason,
          optionId,
        })
      } finally {
        db.close()
      }
      expect(model.calls).toHaveLength(3)
      expect(model.calls[2]!.lastUserText).toContain(optionId)
      expect(model.calls[2]!.lastUserText).toContain(reason)
      for (const call of requests.mock.calls.slice(1))
        expect(call[0].tools).toEqual(requests.mock.calls[0]![0].tools)
      expect(model.calls.map((c) => c.system)).toEqual(
        Array(3).fill(model.calls[0]!.system),
      )
    } finally {
      await other.dispose()
    }
  } finally {
    await client.dispose()
    await server.close()
    dir.cleanup()
  }
})

test('invalid model questions create no approval or approval_requested event', async () => {
  const dir = tempDir('vela-bad-questions-')
  const invalid = [
    {},
    { question: ' ', reason: 'fallback' },
    { reason: 'a'.repeat(2001) },
    { question, options: [] },
    { question, options: [{ id: ' ', label: 'Monday' }] },
    { question, options: [{ id: 'mon', label: ' ' }] },
    {
      question,
      options: [options[0], { id: ' mon ', label: 'Another Monday' }],
    },
  ]
  const model = createFauxModel({
    responses: invalid.flatMap((input) => [
      fauxToolCall('wait_for_input', input),
      fauxText('End'),
    ]),
  })
  const runtime = createRuntime({
    agentDir: dir.path,
    extensions: ['builtin:collaboration'],
    defaultModel: model,
    hostEnv: {},
    mcp: false,
  })
  try {
    for (const _input of invalid) {
      const { id } = await runtime.sessions.create({
        location: { environment: 'local', cwd: dir.path },
      })
      await runtime.prompt(id, { text: 'Ask a question' })
      await runtime.waitForIdle(id)
      expect(await runtime.approvals.list(id)).toEqual([])
      expect(
        (await runtime.events.list({ sessionId: id })).some(
          (e) => e.type === 'approval_requested',
        ),
      ).toBe(false)
    }
    expect(model.pending()).toBe(0)
  } finally {
    await runtime.dispose()
    dir.cleanup()
  }
})

test('an existing reason-only pending row still accepts an ordinary numeric reply after restart', async () => {
  const dir = tempDir('vela-legacy-question-')
  const config = {
    agentDir: dir.path,
    hostEnv: {},
    mcp: false,
    extensions: ['builtin:collaboration'],
  }
  let runtime = createRuntime({
    ...config,
    defaultModel: createFauxModel({
      responses: [
        fauxToolCall('wait_for_input', { reason: 'How many?' }),
        fauxText('How many?'),
      ],
    }),
  })
  try {
    const { id } = await runtime.sessions.create({
      location: { environment: 'local', cwd: dir.path },
    })
    await runtime.prompt(id, { text: 'Count' })
    await runtime.waitForIdle(id)
    const [wait] = await runtime.approvals.list(id)
    await runtime.dispose()
    const db = openDatabase({ path: join(dir.path, 'vela.db') })
    try {
      db.run(
        'UPDATE approvals SET input_json = ? WHERE id = ?',
        JSON.stringify({ reason: 'How many?' }),
        wait!.id,
      )
    } finally {
      db.close()
    }
    const model = createFauxModel({ responses: [fauxText('Saved')] })
    runtime = createRuntime({ ...config, defaultModel: model })
    await runtime.ready()
    await expect(
      runtime.approvals.resolve({
        approvalId: wait!.id,
        decision: 'approved',
        optionId: '1',
      }),
    ).rejects.toThrow(/option/i)
    await runtime.prompt(id, { text: '12' })
    await runtime.waitForIdle(id)
    const decisions = (await runtime.events.list({ sessionId: id })).filter(
      (e) => e.type === 'approval_resolved',
    )
    expect(decisions).toHaveLength(1)
    expect(decisions[0]).toMatchObject({ reason: '12' })
    expect(decisions[0]).not.toHaveProperty('optionId')
    expect(model.calls[0]!.lastUserText).toContain('12')
  } finally {
    await runtime.dispose()
    dir.cleanup()
  }
})

test.each(['session', 'project hub'] as const)(
  'the approval bridge checks every binding for its adapter on a %s and reads the committed choice',
  async (kind) => {
    const dir = tempDir('vela-channel-approval-scope-')
    const runtime = createRuntime({
      agentDir: dir.path,
      hostEnv: {},
      mcp: false,
      toolApprovalCheck: (name) =>
        name === 'read' ? { requireApproval: true } : undefined,
      defaultModel: createFauxModel({
        responses:
          kind === 'project hub'
            ? [fauxToolCall('read', { path: 'fixture.txt' }), fauxText('Saved')]
            : [
                fauxToolCall('wait_for_input', { question, options }),
                fauxText(question),
                fauxText('Saved'),
              ],
      }),
    })
    try {
      await Bun.write(join(dir.path, 'fixture.txt'), 'Fixture')
      let ctx!: ChannelAdapterContext
      await runtime.registerChannel({
        name: 'fixture',
        start: async (context) => {
          ctx = context
        },
        stop: async () => {},
        deliver: async () => ({}),
      })
      const create = () =>
        runtime.sessions.create({
          location: { environment: 'local', cwd: dir.path },
        })
      const local = await create()
      const project =
        kind === 'project hub'
          ? await runtime.projects.create({ name: 'Scope', cwd: dir.path })
          : undefined
      const boundId = project ? project.hubSessionId! : (await create()).id
      await runtime.bindings.upsert({
        channel: 'older-adapter',
        kind: 'direct',
        externalId: 'first',
        sessionId: boundId,
      })
      // A still-enabled topic under a disabled root is ineligible too.
      await runtime.bindings.upsert({
        channel: 'fixture',
        kind: 'group',
        externalId: 'disabled-root',
        enabled: false,
      })
      await runtime.bindings.upsert({
        channel: 'fixture',
        kind: 'group',
        externalId: 'disabled-root',
        threadId: 'old-topic',
        sessionId: boundId,
      })
      const binding = await runtime.bindings.upsert({
        channel: 'fixture',
        kind: project ? 'group' : 'direct',
        externalId: 'active',
        ...(project ? { projectId: project.id } : { sessionId: boundId }),
      })
      await runtime.prompt(boundId, { text: 'Ask' })
      await runtime.waitForIdle(boundId)
      const pending = ctx.listApprovals!(boundId)
      expect(pending).toHaveLength(1)
      const [record] = pending
      const decision = {
        approvalId: record!.id,
        decision: 'approved',
        ...(project ? {} : { optionId: 'fri' }),
        reason: 'A different reason',
        decidedBy: 'Fixture member',
      } as const
      for (const sid of ['', local.id]) {
        expect(ctx.listApprovals!(sid)).toEqual([])
        expect(ctx.getApproval!(sid, record!.id)).toBeUndefined()
        expect(() => ctx.resolveApproval!(sid, decision)).toThrow('unavailable')
      }
      await runtime.bindings.setEnabled(binding.id, false)
      expect(ctx.listApprovals!(boundId)).toEqual([])
      expect(() => ctx.resolveApproval!(boundId, decision)).toThrow(
        'unavailable',
      )
      await runtime.bindings.setEnabled(binding.id, true)
      ctx.resolveApproval!(boundId, decision)
      await runtime.waitForIdle(boundId)
      expect(ctx.listApprovals!(boundId)).toEqual([])
      expect(ctx.getApproval!(boundId, record!.id)).toMatchObject({
        status: 'approved',
        ...(project ? {} : { optionId: 'fri' }),
        decisionReason: 'A different reason',
        decidedBy: 'Fixture member',
      })
    } finally {
      await runtime.dispose()
      dir.cleanup()
    }
  },
)
