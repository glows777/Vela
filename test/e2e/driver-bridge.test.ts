import { expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  type ChannelAdapterContext,
  type ChannelOutboundMessage,
  createRuntime,
} from '@glows777/vela'
import { createFauxModel, fauxText, fauxToolCall } from '@glows777/vela/testing'

test('hub session_start refuses an external child in a Docker project', async () => {
  const model = createFauxModel({
    responses: [
      fauxToolCall('session_start', {
        title: 'Worker',
        brief: 'Run a turn',
        driver: 'pi',
      }),
      fauxText('Done'),
    ],
  })
  const rt = createRuntime({ ephemeral: true, defaultModel: model })
  try {
    const project = await rt.projects.create({
      name: 'Docker guard',
      cwd: rt.agentDir,
    })
    const hub = project.hubSessionId!
    await rt.projects.update(project.id, {
      defaultLocation: { environment: 'container', cwd: '/workspace' },
    })
    await rt.prompt(hub, { text: 'Start a worker' })
    await rt.waitForIdle(hub)
    expect(model.calls.at(-1)?.toolResults).toContainEqual(
      expect.objectContaining({
        toolName: 'session_start',
        output: expect.stringMatching(/pi cannot run in Docker/),
      }),
    )
    const options = { projectId: project.id, includeArchived: true }
    expect((await rt.sessions.list(options)).map((s) => s.id)).toEqual([hub])
    expect(await rt.worktrees.list(options)).toEqual([])
  } finally {
    await rt.dispose()
  }
})

function bridgeRuntime(dir: string, driverIds: string[]) {
  const log = join(dir, 'adapter.jsonl')
  const drivers = Object.fromEntries(
    driverIds.map((id) => [
      id,
      {
        command: process.execPath,
        args: [join(import.meta.dir, '../fixtures/driver-turns.mjs'), id, log],
      },
    ]),
  )
  writeFileSync(
    join(dir, 'config.json'),
    JSON.stringify({ drivers, worktreeBasePath: join(dir, 'trees') }),
  )
  return {
    rt: createRuntime({ agentDir: dir, hostEnv: { HOME: dir } }),
    records: () =>
      existsSync(log)
        ? readFileSync(log, 'utf8')
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line))
        : [],
  }
}

test('an ACP hub delegates over MCP to a pi worker in its own checkout', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'vela-bridge-')))
  const repo = join(dir, 'repo')
  mkdirSync(repo)
  writeFileSync(join(repo, 'hub-result.txt'), 'native hub')
  const git = (...args: string[]) =>
    execFileSync('git', [
      '-C',
      repo,
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=test@example.invalid',
      ...args,
    ])
  git('init', '-q', '-b', 'main')
  git('commit', '--allow-empty', '-qm', 'initial')
  const { rt, records } = bridgeRuntime(dir, ['claude-code', 'pi'])
  try {
    const project = await rt.projects.create({
      name: 'bridge',
      cwd: repo,
      defaultDriver: 'claude-code',
    })
    const foreign = await rt.projects.create({ name: 'other' })
    const hub = project.hubSessionId!
    await rt.prompt(hub, { text: `bridge-hub ${hub} ${foreign.hubSessionId}` })
    await rt.waitForIdle(hub)
    expect(records().filter((r) => r.bridgeError)).toEqual([])
    const report = records().find((r) => r.bridge?.child)?.bridge
    expect(report?.tools).toEqual([
      'send_file',
      'session_forward',
      'session_list',
      'session_message',
      'session_read',
      'session_start',
      'skip_reply',
      'subscriptions',
      'timers',
    ])
    expect(report.denied.error).toContain('unavailable')
    expect(report.timers).toMatchObject({ timers: [] })
    expect(report.subscriptions).toEqual({ subscriptions: [] })
    expect(report.file).toMatchObject({
      filename: 'hub-result.txt',
      sizeBytes: 10,
    })
    expect(report.extra.error).toContain('callerSessionId')
    expect(report.foreign.error).toBeTruthy()
    expect(report.unknown).toEqual({
      error: expect.stringMatching(/gemini.*cannot run turns.*vela/i),
    })
    const options = { projectId: project.id, includeArchived: true }
    expect((await rt.sessions.list(options)).map((s) => s.id).sort()).toEqual(
      [hub, report.child.sessionId].sort(),
    )
    expect(await rt.worktrees.list(options)).toHaveLength(1)
    const id = report.child.sessionId
    await rt.waitForIdle(id)
    expect(records().filter((r) => r.bridgeError)).toEqual([])
    const child = await rt.sessions.get(id)
    expect(child).toMatchObject({
      driver: 'pi',
      model: 'fixture/b',
      thinkingLevel: 'high',
      parentSessionId: hub,
      state: 'waiting_human',
    })
    expect(child?.worktreeId).toBeTruthy()
    const worker = records().find((r) => r.bridge?.subscription)?.bridge
    expect(worker.message).toMatchObject({ queued: true, target: { id: hub } })
    await rt.waitForIdle(hub)
    expect(
      (await rt.sessions.messages({ sessionId: hub })).messages,
    ).toContainEqual(
      expect.objectContaining({
        role: 'user',
        text: expect.stringMatching(
          /Message from Vela[\s\S]*Worker sent a coordination note\./,
        ),
      }),
    )
    expect(worker.tools).toEqual([
      'send_file',
      'session_list',
      'session_message',
      'session_read',
      'subscriptions',
      'timers',
      'wait_for_input',
    ])
    expect(
      worker.sessions.sessions.map((s: { id: string }) => s.id).sort(),
    ).toEqual([hub, id].sort())
    expect(worker.hub).toMatchObject({ sessionId: hub })
    expect(worker.foreign.error).toContain('does not belong to this project')
    expect(worker.denied.error).toContain('unavailable')
    expect(worker.skip.error).toContain('unavailable')
    expect(worker.cwd).toBe(child?.location?.cwd)
    expect(worker.cwd).not.toBe(repo)
    expect(worker.file.sizeBytes).toBe(15)
    expect(
      (await rt.approvals.list(id)).some(
        (a) => a.id === worker.wait.approvalId,
      ),
    ).toBe(true)
    const endpoint = records().find((r) => r.req?.method === 'session/new').req
      .params.mcpServers[0]
    expect(new URL(endpoint.url).hostname).toBe('127.0.0.1')
    const authorization = endpoint.headers[0].value
    const rpc = (credential: string, method: string, params: object = {}) =>
      fetch(endpoint.url, {
        method: 'POST',
        headers: {
          Authorization: credential,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      })
    expect((await rpc('Bearer unknown', 'tools/list')).status).toBe(401)
    const idle = await (
      await rpc(authorization, 'tools/call', {
        name: 'session_start',
        arguments: { title: 'idle', brief: 'idle' },
      })
    ).json()
    expect(idle).toMatchObject({ result: { isError: true } })
    await rt.sessions.reset(hub)
    expect((await rpc(authorization, 'tools/list')).status).toBe(401)
    await rt.prompt(hub, { text: 'first' })
    await rt.waitForIdle(hub)
    const next = records()
      .filter((r) => r.req?.method === 'session/new')
      .at(-1).req.params.mcpServers[0]
    expect(next.headers[0].value === authorization).toBe(false)
    expect((await rpc(next.headers[0].value, 'tools/list')).status).toBe(200)
  } finally {
    await rt.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
}, 20000)

test.each([
  { driver: 'codex', kind: 'hub' },
  { driver: 'pi', kind: 'topic' },
] as const)(
  '$driver $kind skip_reply suppresses channel delivery and transcript projection for one turn',
  async ({ driver, kind }) => {
    const dir = mkdtempSync(join(tmpdir(), 'vela-external-silence-'))
    const { rt, records } = bridgeRuntime(dir, [driver])
    const delivered: ChannelOutboundMessage[] = []
    try {
      const project = await rt.projects.create({
        name: 'Channel project',
        cwd: dir,
        defaultDriver: driver,
      })
      const topic =
        kind === 'topic'
          ? await rt.sessions.create({ projectId: project.id, kind, driver })
          : undefined
      const sessionId = topic?.id ?? project.hubSessionId!
      let channel!: ChannelAdapterContext
      await rt.registerChannel({
        name: 'fixture',
        async start(ctx) {
          channel = ctx
        },
        async stop() {},
        async deliver(message) {
          delivered.push(message)
          return { externalMessageId: `reply-${delivered.length}` }
        },
      })
      const binding = {
        channel: 'fixture',
        kind: 'group' as const,
        projectId: project.id,
        externalId: 'group',
      }
      await rt.bindings.upsert(binding)
      if (topic)
        await rt.bindings.upsert({ ...binding, sessionId, threadId: 'topic' })
      const send = async (text: string, passive: boolean) => {
        const receipt = await channel.ingestWithReceipt!({
          channel: binding.channel,
          kind: binding.kind,
          externalChatId: binding.externalId,
          ...(topic && { threadId: 'topic' }),
          requireExistingSession: true,
          dedupeKey: text,
          messageId: text,
          senderId: 'user',
          senderName: 'User',
          text,
          passive,
          wake: true,
          timestamp: new Date().toISOString(),
        })
        expect(receipt).toMatchObject({ admitted: true, sessionId })
        await rt.waitForIdle(sessionId)
      }
      const messages = async () =>
        (await rt.sessions.messages({ sessionId })).messages
      const finishes = async () =>
        (await rt.events.list({ sessionId })).filter(
          (e) => e.type === 'run_finished',
        )

      await send('bridge-silence', true)
      expect(records().filter((record) => record.bridgeError)).toEqual([])
      const skip = records().find((record) => record.bridge)?.bridge
      expect(skip.tools).toContain('skip_reply')
      expect(skip.skip).toBe('No reply will be sent. End the run.')
      const [silent] = await finishes()
      expect(silent).toMatchObject({ status: 'completed', silent: true })
      expect(silent?.replyPending).toBeUndefined()
      expect(delivered).toEqual([])
      expect(
        (await messages()).map(({ role, text }) => ({ role, text })),
      ).toEqual([{ role: 'user', text: 'bridge-silence' }])
      expect((await rt.sessions.branchInfo(sessionId)).entries).toEqual([
        expect.objectContaining({
          role: 'user',
          text: 'bridge-silence',
          ...(driver === 'pi' ? { forkPosition: 'before' } : {}),
        }),
      ])

      await send('Please respond', false)
      expect((await finishes()).at(-1)).toMatchObject({
        status: 'completed',
        replyPending: true,
      })
      expect(delivered).toEqual([
        expect.objectContaining({ replyToMessageId: 'Please respond' }),
      ])
      expect(
        (await messages()).filter((message) => message.role === 'assistant'),
      ).toHaveLength(1)
    } finally {
      await rt.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  },
  20000,
)

for (const driver of ['claude-code', 'codex', 'pi'] as const) {
  test(`${driver} receives stable Hub and Worker guidance through the system prompt`, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vela-external-guidance-'))
    const { rt, records } = bridgeRuntime(dir, [driver])
    try {
      const project = await rt.projects.create({
        name: 'Project name kept out of policy',
        cwd: dir,
        defaultDriver: driver,
      })
      const hub = project.hubSessionId!
      const worker = await rt.sessions.create({
        projectId: project.id,
        kind: 'work',
        driver,
      })
      const topic = await rt.sessions.create({
        projectId: project.id,
        kind: 'topic',
        driver,
      })
      await rt.bindings.upsert({
        channel: 'fixture',
        kind: 'group',
        projectId: project.id,
        externalId: 'group',
        threadId: 'topic',
        sessionId: topic.id,
      })
      const chat = await rt.sessions.create({ kind: 'chat', driver })
      const send = async (sessionId: string, text: string) => {
        const before = records().length
        await rt.prompt(sessionId, { text })
        await rt.waitForIdle(sessionId)
        const turn = records().slice(before)
        if (driver === 'pi') {
          const input = turn.find((r) => r.req?.type === 'prompt')?.req.message
          expect(input).toEndWith(text)
          expect(input).not.toContain('Use subscriptions')
          return Object.values(
            turn.find((r) => r.systemPromptSections)?.systemPromptSections ??
              {},
          ).join('\n')
        }
        if (driver === 'codex') {
          const input = turn.find((r) => r.req?.method === 'turn/start')?.req
            .params.input
          expect(input).toEqual([
            {
              type: 'text',
              text: expect.stringContaining(text),
              text_elements: [],
            },
          ])
          expect(input[0].text).not.toContain('Use subscriptions')
          return turn.find((r) => r.instructions)?.instructions ?? ''
        }
        const prompt = turn.find((r) => r.req?.method === 'session/prompt')?.req
          .params.prompt
        expect(prompt).toEqual([
          { type: 'text', text: expect.stringContaining(text) },
        ])
        expect(prompt[0].text).not.toContain('Use subscriptions')
        const setup = turn.find((r) =>
          ['session/new', 'session/resume'].includes(r.req?.method),
        )
        const systemPrompt = setup?.req.params.systemPrompt
        if (systemPrompt) expect(systemPrompt.mode).toBe('append')
        return (
          systemPrompt?.content
            .map((block: { text: string }) => block.text)
            .join('\n') ?? ''
        )
      }
      const hubPrompt = await send(hub, 'First human input')
      expect(hubPrompt).toContain('You are the hub session for this project.')
      expect(hubPrompt).toContain('session_start')
      expect(hubPrompt).toContain('session_forward')
      expect(hubPrompt).toContain('skip_reply')
      expect(hubPrompt).toContain('github:<owner>/<repo>#issues')
      const workerPrompt = await send(worker.id, 'Worker human input')
      expect(workerPrompt).toContain(
        'This session works on one task inside a project.',
      )
      expect(workerPrompt).toContain('target="hub"')
      expect(workerPrompt).toContain('github:<owner>/<repo>#pr/<n>')
      expect(workerPrompt).not.toContain('session_start')
      expect(await send(topic.id, 'Topic human input')).toBe(workerPrompt)
      expect(workerPrompt).toContain('When skip_reply is available')
      expect(await send(chat.id, 'Chat human input')).toBe('')
      expect([hubPrompt, workerPrompt].join('\n')).not.toMatch(
        /Project name kept out of policy|human input/i,
      )
      expect(hubPrompt).not.toContain(project.id)
      expect(workerPrompt).not.toContain(worker.id)

      if (driver === 'pi')
        expect(await send(hub, 'Second human input')).toBe(hubPrompt)

      // Binding the hub changes the launch context and resumes its saved session.
      await rt.bindings.upsert({
        channel: 'fixture',
        kind: 'group',
        projectId: project.id,
        externalId: 'group',
      })
      const identity = (await rt.sessions.get(hub))?.externalSessionId
      expect(identity).toBeTruthy()
      expect(await send(hub, 'Human input after reconnect')).toBe(hubPrompt)
      expect((await rt.sessions.get(hub))?.externalSessionId).toBe(identity)
    } finally {
      await rt.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  }, 20000)
}
