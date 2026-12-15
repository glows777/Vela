import { afterEach, expect, test } from 'bun:test'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  clientEnv,
  recordRequests,
} from '../../../../../../test/support/loopback.ts'
import {
  openCodex,
  probeCodex,
} from '../../../../src/driver/external/codex/index.ts'
import { nativePolicy } from '../../../../src/driver/external/codex/policy.ts'
import { openThread } from '../../../../src/driver/external/codex/thread.ts'
import { connect, Refusal } from '../../../../src/driver/external/codex/wire.ts'
import { listenForRuntimeControl } from '../../../../src/mcp/control-endpoint.ts'
import { closeHarnesses, harness, input } from './harness.ts'

afterEach(closeHarnesses)

const binary = process.env.VELA_TEST_CODEX

function installed() {
  const h = harness(binary)
  Object.assign(h.launch.env, clientEnv(h.options.cwd))
  return h
}

function probeProvider(name: string) {
  let requests = 0
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(req) {
      if (req.method === 'POST') requests++
      return Response.json({ data: [] })
    },
  })
  return {
    url: `http://127.0.0.1:${server.port}/v1`,
    [Symbol.dispose]() {
      server.stop(true)
      expect(requests).toBe(0)
      recordRequests(name, requests)
    },
  }
}
test.skipIf(!binary)(
  'installed App Server probes without inference, persists, forks at an earlier turn and resumes cold',
  async () => {
    const { options, target, home, close, closeLast, launch } = installed()
    const endpoint = await listenForRuntimeControl()
    const calls: string[] = []
    const questions: string[] = []
    options.ask = async (request) => {
      questions.push(request.kind)
      return {
        outcome: {
          outcome: 'selected',
          optionId: questions.length === 1 ? 'accept' : 'decline',
        },
      }
    }
    const grant = (name: string) =>
      endpoint.grant({
        list: async () => [
          { name, inputSchema: { type: 'object', properties: {} } },
        ],
        call: async () => {
          calls.push(name)
          return { ok: true }
        },
      })
    const parent = grant('parent_tool')
    const worker = grant('worker_tool')
    const other = grant('other_tool')
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const requests: string[] = []
    const provider = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        if (!req.url.endsWith('/responses')) return Response.json({ data: [] })
        requests.push(await req.text())
        if (requests.length === 4) {
          entered.resolve()
          await release.promise
        }
        const id = crypto.randomUUID()
        const response = {
          id,
          object: 'response',
          status: 'in_progress',
          output: [],
        }
        const call = requests.length === 7 || requests.length === 9
        const item = call
          ? {
              type: 'function_call',
              id: `fc_${id}`,
              name: 'worker_tool',
              namespace: 'mcp__vela_runtime',
              call_id: `call_${id}`,
              arguments: '',
              status: 'in_progress',
            }
          : {
              type: 'message',
              role: 'assistant',
              id: `msg_${id}`,
              content: [],
              status: 'in_progress',
            }
        const text = `reply ${requests.length}`
        const done = call
          ? { ...item, arguments: '{}', status: 'completed' }
          : {
              ...item,
              status: 'completed',
              content: [{ type: 'output_text', text, annotations: [] }],
            }
        const usage = {
          input_tokens: 30,
          output_tokens: 8,
          total_tokens: 38,
          input_tokens_details: { cached_tokens: 5 },
          output_tokens_details: { reasoning_tokens: 1 },
        }
        const stream = [
          { type: 'response.created', response },
          { type: 'response.output_item.added', item, output_index: 0 },
          call
            ? {
                type: 'response.function_call_arguments.delta',
                delta: '{}',
                output_index: 0,
                item_id: item.id,
              }
            : {
                type: 'response.output_text.delta',
                delta: text,
                output_index: 0,
                item_id: item.id,
                content_index: 0,
              },
          { type: 'response.output_item.done', item: done, output_index: 0 },
          {
            type: 'response.completed',
            response: {
              ...response,
              status: 'completed',
              output: [done],
              usage,
            },
          },
        ]
          .map(
            (e, sequence_number) =>
              'event: ' +
              e.type +
              '\ndata: ' +
              JSON.stringify({ ...e, sequence_number }) +
              '\n\n',
          )
          .join('')
        return new Response(stream, {
          headers: { 'Content-Type': 'text/event-stream' },
        })
      },
    })
    try {
      writeFileSync(
        join(home, 'config.toml'),
        `model_provider="mock"
model="gpt-5.4"
check_for_update_on_startup=false
[analytics]
enabled=false
[model_providers.mock]
name="mock"
base_url="http://127.0.0.1:${provider.port}/v1"
wire_api="responses"
[mcp_servers.other]
url="${other.url}"
http_headers={Authorization="Bearer ${other.token}"}
`,
      )
      expect((await probeCodex(options)).models.length).toBeGreaterThan(0)
      await close()
      expect(requests).toHaveLength(0)
      recordRequests('codex-discovery', requests.length)
      const peer = await openCodex({ ...options, control: parent })
      const first = await peer.prompt(input('first marker'), () => {})
      expect(first.replyText).toBe('reply 1')
      expect(requests[0]?.includes('parent_tool')).toBe(true)
      expect(requests[0]?.includes('other_tool')).toBe(true)
      expect(requests[0]?.includes(parent.token)).toBe(false)
      const second = await peer.prompt(input('second marker'), () => {})
      expect(second.before).toBe(first.after)
      expect(second.report?.usage?.inputTokens).toBe(25)
      const reader = await openCodex({
        ...options,
        branching: true,
        previous: peer.id,
        history: 'confirmed',
      })
      const fork = await reader.branch(first.after, target)
      expect(fork.file).not.toBe(peer.id)
      await closeLast()
      const child = await openCodex({
        ...options,
        control: worker,
        previous: fork.file,
        cwd: target,
        history: 'confirmed',
      })
      const result = await child.prompt(input('third marker'), () => {})
      expect(result.before).toBe(first.after)
      expect(result.replyText).toBe('reply 3')
      expect(result.report?.usage?.inputTokens).toBe(25)
      expect(requests[2]).toContain('first marker')
      expect(requests[2]).not.toContain('second marker')
      expect(requests[2]?.includes('parent_tool')).toBe(false)
      expect(requests[2]?.includes('worker_tool')).toBe(true)
      expect(requests[2]?.includes('other_tool')).toBe(true)
      const start = input('steer start')
      const follow = input('steer marker')
      const running = child.prompt(start, () => {})
      await Promise.race([entered.promise, running])
      expect(await child.steer(follow)).toBe(true)
      release.resolve()
      const steered = await running
      expect(steered.inputIds).toEqual([start.id, follow.id])
      expect(requests[4]?.includes('steer marker')).toBe(true)
      expect(steered.replyText).toBe('reply 5')
      // Steering cancels the blocked response. Codex reports only the replacement.
      expect(steered.report?.usage?.inputTokens).toBe(25)
      expect(
        (await peer.prompt(input('independent parent'), () => {})).replyText,
      ).toBe('reply 6')
      expect(requests[5]?.includes('second marker')).toBe(true)
      expect(requests[5]?.includes('third marker')).toBe(false)
      expect(requests[5]?.includes('parent_tool')).toBe(true)
      expect(requests[5]?.includes('worker_tool')).toBe(false)
      await close()
      const controlled = await openCodex({
        ...options,
        previous: fork.file,
        history: 'confirmed',
        cwd: target,
        control: worker,
        mode: 'default',
      })
      expect(controlled.id).toBe(fork.file!)
      const approved = await controlled.prompt(input('accept tool'), () => {})
      expect(approved.report?.usage?.inputTokens).toBe(50)
      expect(questions).toEqual(['permission'])
      expect(calls).toEqual(['worker_tool'])
      const denied = await controlled.prompt(input('deny tool'), () => {})
      expect(denied.replyText).toBe('reply 10')
      expect(questions).toEqual(['permission', 'permission'])
      expect(calls).toEqual(['worker_tool'])
      await close()
      worker.revoke()
      const detached = await openCodex({
        ...options,
        previous: fork.file,
        cwd: target,
        history: 'confirmed',
      })
      await detached.prompt(input('no grant'), () => {})
      const last = JSON.stringify(JSON.parse(requests[10]!).tools)
      expect(last.includes('worker_tool')).toBe(false)
      expect(last.includes('other_tool')).toBe(true)
      await close()
      await warmSdkFork(options.cwd, launch.env, requests)
      recordRequests('codex-turns', requests.length)
      await policyRoundTrips(provider.port!, requests)
    } finally {
      release.resolve()
      provider.stop(true)
      await endpoint.close()
    }
  },
  60000,
)

async function policyRoundTrips(port: number, requests: string[]) {
  const { options, home, close, target } = installed()
  const { cwd } = options
  const file = join(home, 'config.toml')
  const start = requests.length
  const policy = (
    s: NonNullable<Awaited<ReturnType<typeof openThread>>['settings']>,
  ) => ({
    sandbox: s.sandbox,
    approvalPolicy: s.approvalPolicy,
    approvalsReviewer: s.approvalsReviewer,
    activePermissionProfile: s.activePermissionProfile,
    runtimeWorkspaceRoots: s.runtimeWorkspaceRoots,
    cwd: s.cwd,
  })
  const cases = [
    ['', 'readOnly', 'on-request'],
    [
      'sandbox_mode="workspace-write"\n[sandbox_workspace_write]\nexclude_slash_tmp=true\nexclude_tmpdir_env_var=true',
      'workspaceWrite',
      'on-request',
    ],
    [
      'sandbox_mode="read-only"\n[sandbox_workspace_write]\nexclude_slash_tmp=true\nexclude_tmpdir_env_var=true',
      'readOnly',
      'on-request',
    ],
    [
      `[projects."${cwd}"]\ntrust_level="trusted"`,
      'workspaceWrite',
      'on-request',
    ],
    [
      `[projects."${cwd}"]\ntrust_level="untrusted"`,
      'workspaceWrite',
      'untrusted',
    ],
    [
      `sandbox_mode="workspace-write"
approvals_reviewer="auto_review"
[sandbox_workspace_write]
writable_roots=["${target}"]
network_access=true
exclude_tmpdir_env_var=true
exclude_slash_tmp=true`,
      'workspaceWrite',
      'on-request',
    ],
    [
      `default_permissions="work"
[permissions.work]
extends=":workspace"
[permissions.work.filesystem]
"${target}"="write"`,
      'workspaceWrite',
      'on-request',
    ],
    [
      'sandbox_mode="danger-full-access"\napproval_policy="on-request"',
      'dangerFullAccess',
      'on-request',
    ],
    [
      'sandbox_mode="danger-full-access"\napproval_policy="never"',
      'dangerFullAccess',
      'never',
    ],
  ] as const
  let previous: string | null = null
  for (const [extra, type, approval] of cases) {
    const config = `model_provider="mock"
model="gpt-5.4"
check_for_update_on_startup=false
${extra}
[analytics]
enabled=false
[model_providers.mock]
name="mock"
base_url="http://127.0.0.1:${port}/v1"
wire_api="responses"
`
    writeFileSync(file, config)
    const before = requests.length
    const control = await openThread(await connect(options), {
      ...options,
      mode: 'default',
    })
    const expected = policy(control.settings!)
    expect(expected.sandbox.type).toBe(type)
    expect(expected.approvalPolicy).toBe(approval)
    expect(expected.approvalsReviewer).toBe(
      extra.includes('auto_review') ? 'auto_review' : 'user',
    )
    if (extra.includes('writable_roots')) {
      expect(expected.sandbox).toMatchObject({
        writableRoots: [target],
        networkAccess: true,
        excludeTmpdirEnvVar: true,
        excludeSlashTmp: true,
      })
      expect(expected.runtimeWorkspaceRoots).toEqual([cwd, target])
    } else expect(expected.runtimeWorkspaceRoots).toEqual([cwd])
    if (extra.includes('permissions.work'))
      expect(expected.activePermissionProfile?.id).toBe('work')
    await close()
    const forced = await openCodex({
      ...options,
      previous,
      history: previous ? 'confirmed' : 'new',
    })
    if (previous) expect(forced.id).toBe(previous)
    previous = forced.id
    const marker = `forced marker ${before}`
    expect((await forced.prompt(input(marker), () => {})).status).toBe(
      'completed',
    )
    await close()
    const resume = { previous, history: 'confirmed' as const, mode: 'default' }
    const restored = await openCodex({ ...options, ...resume })
    expect(restored.id).toBe(previous)
    expect(
      (await restored.prompt(input('native again'), () => {})).status,
    ).toBe('completed')
    expect(requests.at(-1)).toContain(marker)
    await close()
    const cold = await openThread(await connect(options), {
      ...options,
      ...resume,
    })
    expect(cold.id).toBe(previous)
    expect(policy(cold.settings!)).toEqual(expected)
    await close()
    expect(readFileSync(file, 'utf8')).toBe(config)
    expect(requests).toHaveLength(before + 2)
  }
  recordRequests('codex-restoration', requests.length - start)
}

test.skipIf(!binary)(
  'installed Codex isolates permission lookup from WebSocket prewarm and required MCP servers',
  async () => {
    const { options, home, close } = installed()
    const hits: string[] = []
    const sentinel = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(req) {
        hits.push(req.url)
        return new Response(null, { status: 403 })
      },
    })
    const config = `model_provider="sentinel"
model="gpt-5.4"
check_for_update_on_startup=false
[analytics]
enabled=false
[model_providers.sentinel]
name="sentinel"
base_url="http://127.0.0.1:${sentinel.port}/v1"
wire_api="responses"
supports_websockets=true
[mcp_servers.required]
url="http://127.0.0.1:${sentinel.port}/mcp"
required=true
`
    const file = join(home, 'config.toml')
    try {
      writeFileSync(file, config)
      const main = await connect(options)
      expect((await nativePolicy(options, main)).sandbox.type).toBe('readOnly')
      const remote = `ws://127.0.0.1:${sentinel.port}/exec`
      await expect(
        nativePolicy(
          {
            ...options,
            launch: {
              ...options.launch,
              env: { ...options.launch.env, CODEX_EXEC_SERVER_URL: remote },
            },
          },
          main,
        ),
      ).rejects.toThrow('local-only')
      writeFileSync(
        join(home, 'environments.toml'),
        `include_local=true\n[[environments]]\nid="worker"\nurl="${remote}"\n`,
      )
      await expect(nativePolicy(options, main)).rejects.toThrow('local-only')
      await close()
      expect(hits).toEqual([])
      expect(readFileSync(file, 'utf8')).toBe(config)
      expect(existsSync(join(home, 'sessions'))).toBe(false)
      recordRequests('codex-lookup', hits.length)
    } finally {
      sentinel.stop(true)
    }
  },
  15000,
)

test.skipIf(!binary)(
  'installed Codex honors trusted workspace, approval policy, network and tmp restrictions and confirms mode changes',
  async () => {
    const { options, home, close } = installed()
    using provider = probeProvider('codex-policy')
    const config = `model_provider="mock"
model="gpt-5.4"
check_for_update_on_startup=false
approval_policy="never"
approvals_reviewer="user"
[analytics]
enabled=false
[model_providers.mock]
name="mock"
base_url="${provider.url}"
wire_api="responses"
[projects."${options.cwd}"]
trust_level="trusted"
`
    writeFileSync(join(home, 'config.toml'), config)
    const { z } = await import('zod')
    const wire = await connect(options)
    const native = await openThread(wire, { ...options, mode: 'default' })
    expect(native.settings!.sandbox.type).toBe('workspaceWrite')
    expect(native.settings!.approvalPolicy).toBe('never')
    expect(native.settings!.approvalsReviewer).toBe('user')
    const late = await wire
      .request(
        'turn/steer',
        {
          threadId: native.id,
          expectedTurnId: crypto.randomUUID(),
          input: [{ type: 'text', text: 'late', text_elements: [] }],
        },
        z.unknown(),
      )
      .catch((error) => error)
    expect(late).toBeInstanceOf(Refusal)
    expect(late instanceof Refusal && late.inactive).toBe(true)
    await close()
    writeFileSync(
      join(home, 'config.toml'),
      'sandbox_mode="workspace-write"\n' +
        config +
        `
[sandbox_workspace_write]
network_access=true
exclude_slash_tmp=true
exclude_tmpdir_env_var=true
`,
    )
    const peer = await openCodex({
      ...options,
      previous: native.id,
      history: 'unsent',
      mode: 'read-only',
    })
    expect(peer.id).not.toBe(native.id)
    await close()
    const workspace = await openThread(await connect(options), {
      ...options,
      mode: 'workspace-write',
    })
    expect(workspace.settings!.sandbox).toMatchObject({
      type: 'workspaceWrite',
      networkAccess: true,
      excludeSlashTmp: true,
      excludeTmpdirEnvVar: true,
    })
    await close()
    writeFileSync(
      join(home, 'config.toml'),
      `sandbox_mode="read-only"\n${config}`,
    )
    const available = await probeCodex(options)
    const model = available.models.find((m) => m.thinkingLevels?.length)
    expect(model).toBeDefined()
    for (const entry of available.models) {
      expect(entry.thinkingLevels).not.toContain('ultra')
      expect(entry.thinkingLevels).not.toContain('persistent')
    }
    const restricted = await openCodex({ ...options, mode: 'default' })
    await restricted.set('model', model!.id)
    await restricted.set('thought_level', model!.thinkingLevels![0]!)
    await expect(restricted.set('thought_level', 'persistent')).rejects.toThrow(
      'Unsupported',
    )
    await close()
    await expect(
      openCodex({ ...options, mode: 'workspace-write' }),
    ).rejects.toThrow('exceeds')
    await close()
  },
  15000,
)

test.skipIf(!binary)(
  'installed native Codex probes and opens with no account or configuration',
  async () => {
    const { options, launch, close } = installed()
    using provider = probeProvider('codex-native')
    Object.assign(launch.env, { OPENAI_BASE_URL: provider.url })
    const catalog = await probeCodex(options)
    expect(catalog.models.length).toBeGreaterThan(0)
    await close()
    const peer = await openCodex(options)
    expect(peer.id).toBeTruthy()
    await close()
  },
  15000,
)

async function warmSdkFork(
  cwd: string,
  hostEnv: NodeJS.ProcessEnv,
  requests: string[],
) {
  const { createRuntime } = await import('../../../../src/index.ts')
  const agentDir = join(cwd, 'vela')
  const { mkdirSync } = await import('node:fs')
  mkdirSync(agentDir, { recursive: true })
  writeFileSync(
    join(agentDir, 'config.json'),
    JSON.stringify({ drivers: { codex: { command: binary } } }),
  )
  const runtime = createRuntime({ agentDir, hostEnv })
  const start = requests.length
  try {
    const project = await runtime.projects.create({
      name: 'Native fork',
      cwd,
      defaultDriver: 'codex',
    })
    const id = project.hubSessionId!
    async function send(sessionId: string, text: string) {
      await runtime.prompt(sessionId, { text })
      await runtime.waitForIdle(sessionId)
      const messages = (await runtime.sessions.messages({ sessionId })).messages
      expect(messages.at(-1)?.role).toBe('assistant')
      return messages.at(-1)!.id
    }
    const first = await send(id, 'Main initial')
    const native = (await runtime.sessions.get(id))!.externalSessionId
    await expect(
      runtime.sessions.setMode(id, 'workspace-write'),
    ).rejects.toThrow('exceeds')
    await send(id, 'Main later')
    await runtime.sessions.setMode(id, 'default')
    expect((await runtime.sessions.get(id))!.externalSessionId).toBe(native)
    expect(
      (await runtime.drivers.models('codex', { sessionId: id })).models.length,
    ).toBeGreaterThan(0)
    const fork = await runtime.sessions.fork(id, first, { position: 'at' })
    expect(fork.cancelled).toBe(false)
    await send(fork.sessionId!, 'Worker input')
    await send(id, 'Main again')
    const [main, , worker, parent] = requests.slice(start)
    expect(main?.includes('You are the hub session for this project.')).toBe(
      true,
    )
    expect(
      worker?.includes('This session works on one task inside a project.'),
    ).toBe(true)
    expect(worker?.includes('You are the hub session for this project.')).toBe(
      false,
    )
    expect(worker?.includes('Main initial')).toBe(true)
    expect(worker?.includes('Main later')).toBe(false)
    expect(worker?.includes('session_start')).toBe(false)
    expect(parent?.includes('session_start')).toBe(true)
    expect(parent?.includes('Main later')).toBe(true)
    expect(parent?.includes('Worker input')).toBe(false)
    expect(await runtime.projects.usage(project.id)).toMatchObject({
      records: 4,
      inputTokens: 100,
      outputTokens: 32,
    })
  } finally {
    await runtime.dispose()
  }
}
