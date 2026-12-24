import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { BridgeUiCompileResponse } from '../src/bridge/intelligent-ui.ts'
import { createBridgeServer } from '../src/bridge/server.ts'
import type { HerdrTranscriptState } from '../src/shared/herdr.ts'
import { withTimeout } from './verification-timeout.ts'
import { providers } from './verify-herdr-live.ts'
import { type CoreRun, startCore } from './verify-surfaces-live.ts'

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
    userDataDir: home,
    enableVelaDaemon: false,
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
  // The simulator's existing pairing fixture replays these exact host responses.
  await Bun.write(
    join(scratch, 'reply.json'),
    JSON.stringify({ text, compiled }),
  )
  console.log({
    ...report,
    endpoint: bridge.baseUrl,
    address,
    binding: state.binding,
    compile: compiled.status,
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
