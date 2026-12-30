import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { BridgeUiCompileResponse } from '../src/bridge/intelligent-ui.ts'
import { createBridgeServer } from '../src/bridge/server.ts'
import type { HerdrTranscriptState } from '../src/shared/herdr.ts'
import type { ProjectMessage } from '../src/shared/projects.ts'
import { withTimeout } from './verification-timeout.ts'
import { type CoreRun, startCore } from './verify-electron-harness.ts'
import { providers } from './verify-herdr-providers.ts'

// Called by apps/mobile/scripts/verify-simulator.sh with a private scratch
// directory and HOME. The simulator replays the host replies saved here.
const scratch = process.argv[2]!
const home = join(scratch, 'home')
assert.equal(process.env.HOME, home)
const work = join(scratch, 'project')
const cleanups: Array<() => Promise<unknown>> = []
const report: Record<string, unknown> = {}
const run: CoreRun = {
  scratch,
  report,
  defer: (fn) => cleanups.push(fn),
  env: {
    HOME: home,
    PATH: process.env.PATH!,
    LANG: 'en_US.UTF-8',
    TMPDIR: scratch,
    XDG_STATE_HOME: join(scratch, 'state'),
    XDG_RUNTIME_DIR: scratch,
  },
}
const body = [
  '**Bridge heading**',
  '',
  '```vela-ui',
  'return <Text>Widget source</Text>',
  '```',
  '',
  '```html',
  '<!doctype html><h1>Artifact card</h1>',
  '```',
].join('\n')

const abort = new AbortController()
for (const name of ['SIGINT', 'SIGTERM'] as const)
  process.once(name, () => abort.abort(Error(name)))

async function verify() {
  await mkdir(work)
  await providers(run, work, body)
  const { hc } = startCore(run, work, Bun.which('hc')!)
  const { address } = JSON.parse(
    hc(
      'run',
      '--bg',
      '--no-parent',
      '--',
      'codex',
      '--no-daemon',
      '--no-alt-screen',
      'Show the mobile preview',
    ),
  )
  const bridge = await createBridgeServer({
    host: '127.0.0.1',
    port: 0,
    configOptions: { configPath: join(scratch, 'mobile-bridge.json') },
    herdrOptions: { socketPath: run.env.HC_SOCKET, home },
    enableProjects: true,
    velaAgentDir: join(home, '.vela'),
    userDataDir: home,
    notificationEnv: {},
  })
  run.defer(() => bridge.dispose())
  const ws = new WebSocket(`${bridge.baseUrl.replace(/^http/, 'ws')}/v1/ws`, {
    headers: { Authorization: `Bearer ${bridge.getToken()}` },
  } as unknown as string[])
  run.defer(async () => {
    ws.close()
  })
  await withTimeout(
    new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve()
      ws.onerror = () => reject(Error('Host Bridge WebSocket failed'))
    }),
    5000,
    'Host Bridge connect',
  )
  async function rpc<T>(scope: string, payload: object) {
    abort.signal.throwIfAborted()
    const id = crypto.randomUUID()
    return withTimeout(
      new Promise<T>((resolve, reject) => {
        ws.onmessage = (event) => {
          if (typeof event.data !== 'string') return
          const msg = JSON.parse(event.data)
          if (msg.type !== 'res' || msg.id !== id) return
          if (msg.ok) resolve(msg.data)
          else reject(Error(JSON.stringify(msg.error)))
        }
        ws.send(JSON.stringify({ type: 'req', id, scope, payload }))
      }),
      5000,
      `${scope} response`,
    )
  }
  const deadline = Date.now() + 30000
  while (
    !bridge.runtime.client
      .getSnapshot()
      .terminals.some((t) => t.address === address) ||
    !hc('read', address).includes('Artifact card')
  ) {
    abort.signal.throwIfAborted()
    assert(Date.now() < deadline, 'Missing real Codex terminal or mixed reply')
    await Bun.sleep(150)
  }
  const state = await rpc<HerdrTranscriptState<{ role: string; text: string }>>(
    'herdr',
    { method: 'getTranscript', terminal: address },
  )
  assert(
    state.binding.kind === 'file' && state.binding.engine === 'codex',
    JSON.stringify(state.binding),
  )
  const text = state.messages.find((m) => m.role === 'assistant')?.text
  assert.equal(text, body)
  const displaySegments = state.canonicalTurns?.find(
    (t) => t.message.role === 'assistant',
  )?.displaySegments
  assert(
    Array.isArray(displaySegments) &&
      displaySegments.some((s) => s.kind === 'prose') &&
      displaySegments.some((s) => s.kind === 'mdx') &&
      displaySegments.some((s) => s.kind === 'artifact_card'),
    `Missing host-projected displaySegments: ${JSON.stringify(displaySegments)}`,
  )
  const source = text.split('```vela-ui\n')[1]!.split('\n```')[0]
  const compiled = await rpc<BridgeUiCompileResponse>('ui', {
    method: 'compile',
    source,
    includeRuntime: true,
  })
  assert(
    compiled.status === 'ok' && compiled.runtimeSource,
    'Missing compiled UI or runtime',
  )
  // Verify real Host Bridge Projects `listMessages` displaySegments + `ui.compile`.
  assert(bridge.projectRuntime, 'Missing bridge ProjectRuntime')
  await rpc('projects', {
    method: 'createProject',
    name: 'Sim Parity',
    slug: 'sim-parity',
    goal: 'Verify Projects displaySegments parity over Host Bridge',
  })
  const projectMdxBody = [
    '**Project rollout**',
    '',
    '<vela-js>',
    'const [ready, setReady] = useState(true);',
    '</vela-js>',
    '',
    '<Card title="Rollout Status">',
    '  <Text>{ready ? "Ready to ship" : "Paused"}</Text>',
    '</Card>',
  ].join('\n')
  const projectArtifactBody = [
    'Review the deliverables below:',
    '',
    '```html',
    '<!doctype html><title>Project Preview</title><h1>Project Preview</h1>',
    '```',
    '',
    'Inspect open-artifacts://artifact/art_proj_sim',
  ].join('\n')
  await bridge.projectRuntime.channelStore.appendMessage('sim-parity', {
    target: 'channel',
    author: { kind: 'coordinator', threadId: 'main_sim' },
    content: projectMdxBody,
  })
  await bridge.projectRuntime.channelStore.appendMessage('sim-parity', {
    target: 'channel',
    author: { kind: 'coordinator', threadId: 'main_sim' },
    content: projectArtifactBody,
  })
  const projectPage = await rpc<{ messages: ProjectMessage[] }>('projects', {
    method: 'listMessages',
    projectSlug: 'sim-parity',
    target: 'channel',
  })
  const projectMdxSegments = projectPage.messages[0]?.displaySegments
  const projectArtifactSegments = projectPage.messages[1]?.displaySegments
  const projectMdx = projectMdxSegments?.find((s) => s.kind === 'mdx')
  assert(
    projectMdx && projectMdx.kind === 'mdx' && projectMdx.mode === 'mdx',
    `Missing projected Project MDX displaySegment: ${JSON.stringify(projectMdxSegments)}`,
  )
  assert(
    Array.isArray(projectArtifactSegments) &&
      projectArtifactSegments.some((s) => s.kind === 'prose') &&
      projectArtifactSegments.some(
        (s) => s.kind === 'artifact_card' && s.card.kind === 'html',
      ) &&
      projectArtifactSegments.some(
        (s) => s.kind === 'artifact_card' && s.card.kind === 'open-artifacts',
      ),
    `Missing projected Project artifact displaySegments: ${JSON.stringify(projectArtifactSegments)}`,
  )
  const projectCompiled = await rpc<BridgeUiCompileResponse>('ui', {
    method: 'compile',
    source: projectMdx.source,
    mode: projectMdx.mode,
    includeRuntime: true,
  })
  assert(
    projectCompiled.status === 'ok' && projectCompiled.runtimeSource,
    'Missing compiled Project MDX UI or runtime',
  )
  // The simulator's existing pairing fixture replays these exact host responses.
  await Bun.write(
    join(scratch, 'reply.json'),
    JSON.stringify({ text, compiled, displaySegments }),
  )
  console.log({
    ...report,
    endpoint: bridge.baseUrl,
    address,
    binding: state.binding,
    compile: compiled.status,
    projectsDisplaySegments: [
      ...(projectMdxSegments ?? []).map((s) => s.kind),
      ...projectArtifactSegments.map((s) => s.kind),
    ],
    projectsCompile: projectCompiled.status,
  })
}
let failure: unknown
try {
  await verify()
  abort.signal.throwIfAborted()
} catch (error) {
  failure = error
}
const errors = []
for (const close of cleanups.reverse()) {
  try {
    await close()
  } catch (error) {
    errors.push(error)
  }
}
if (errors.length) {
  // The caller keeps scratch for recovery and reports the leak.
  await Bun.write(
    join(scratch, 'cleanup-failed'),
    errors.map(String).join('\n'),
  )
}
if (failure || errors.length)
  throw new AggregateError(
    failure ? [failure, ...errors] : errors,
    failure ? 'Host Bridge journey failed' : 'Host Bridge cleanup failed',
  )
