import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  existsSync,
  lstatSync,
  readlinkSync,
  realpathSync,
  rmSync,
} from 'node:fs'
import { mkdir, readFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { alive, type CoreRun, waitForExit } from './verify-electron-harness.ts'

export const tail = (engine: string) => `${engine} live answer`

export const answer = (engine: string) =>
  [
    ...Array.from(
      { length: 65 },
      (_, i) => `Line ${i + 1} of the terminal history.`,
    ),
    '',
    tail(engine),
  ].join('\n')

function responses(text: string) {
  const item = {
    type: 'message',
    id: 'msg_live',
    role: 'assistant',
    phase: 'final_answer',
    status: 'completed',
    content: [{ type: 'output_text', text, annotations: [] }],
  }
  const response = {
    id: 'resp_live',
    object: 'response',
    created_at: Math.floor(Date.now() / 1000),
    model: 'gpt-5.4',
    status: 'completed',
    output: [item],
    usage: { input_tokens: 20, output_tokens: 350, total_tokens: 370 },
  }
  const events = [
    {
      type: 'response.created',
      response: { ...response, status: 'in_progress', output: [] },
    },
    {
      type: 'response.output_item.added',
      output_index: 0,
      item: { ...item, status: 'in_progress', content: [] },
    },
    {
      type: 'response.output_text.delta',
      output_index: 0,
      content_index: 0,
      item_id: item.id,
      delta: text,
    },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response },
  ]
  return new Response(
    events
      .map(
        (event, sequence_number) =>
          `event: ${event.type}\ndata: ${JSON.stringify({ ...event, sequence_number })}\n\n`,
      )
      .join(''),
    { headers: { 'content-type': 'text/event-stream' } },
  )
}

export async function providers(
  { scratch, env, defer, report }: CoreRun,
  work: string,
  transcript?: string,
) {
  const requests: string[] = []
  report.requests = requests
  report.providers = {
    codex: 'loopback Responses SSE',
    pi: 'loopback Responses SSE',
    vela: 'faux scenario',
  }
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname
      requests.push(`${request.method} ${path}`)
      if (
        request.method === 'POST' &&
        (path === '/codex/responses' || path === '/pi/responses')
      ) {
        const body = await request.text()
        const marker = body.match(/(?:shared|finished)-probe-\d/)?.[0]
        return responses(transcript ?? answer(marker ?? path.split('/')[1]!))
      }
      return new Response('Expected a local Responses POST', { status: 404 })
    },
  })
  defer(async () => {
    await server.stop(true)
  })
  const base = `http://127.0.0.1:${server.port}`
  const codex = join(env.HOME!, '.codex')
  const pi = join(env.HOME!, '.pi/agent')
  await mkdir(codex)
  defer(() => stopCodex(codex))
  await mkdir(pi, { recursive: true })
  Object.assign(env, {
    CODEX_HOME: codex,
    PI_CODING_AGENT_DIR: pi,
    PI_OFFLINE: '1',
    TERM: 'xterm-256color',
    NO_PROXY: '127.0.0.1,localhost',
    no_proxy: '127.0.0.1,localhost',
    GIT_ALLOW_PROTOCOL: 'file',
  })
  await Bun.write(
    join(codex, 'config.toml'),
    `model = "gpt-5.4"
model_provider = "local_verify"
check_for_update_on_startup = false
[features]
plugins = false
[analytics]
enabled = false
[model_providers.local_verify]
name = "Local verification"
base_url = "${base}/codex"
wire_api = "responses"
[projects."${work}"]
trust_level = "trusted"
`,
  )
  await Bun.write(
    join(pi, 'settings.json'),
    JSON.stringify({ defaultProvider: 'local', defaultModel: 'gpt-5.4' }),
  )
  await Bun.write(
    join(pi, 'models.json'),
    JSON.stringify({
      providers: {
        local: {
          baseUrl: `${base}/pi`,
          api: 'openai-responses',
          apiKey: 'verify-local',
          models: [{ id: 'gpt-5.4' }],
        },
      },
    }),
  )
  const scenario = join(scratch, 'scenario.json')
  await Bun.write(
    scenario,
    JSON.stringify({
      responses: [{ text: answer('vela') }],
      generate: [{ text: 'Live test' }],
    }),
  )
  env.VELA_MODEL = `faux:${scenario}`
  return requests
}

// Each record names the Codex process that may own it.
const codexRecords: Record<string, string> = {
  'app-server.pid': 'app-server',
  'daemon.pid': '--managed-daemon',
  'daemon-updater.pid': 'daemon pid-update-loop',
}

export async function ownedCodexPid(file: string, home: string) {
  // Only a regular file inside this run's CODEX_HOME may name a PID to signal.
  const stat = lstatSync(file)
  assert(
    stat.isFile() &&
      stat.uid === process.getuid!() &&
      realpathSync(file).startsWith(`${realpathSync(home)}/`),
    `Refusing Codex PID record outside ${home}: ${file}`,
  )
  const role = codexRecords[basename(file)]
  assert(role, `Unknown Codex PID record ${file}`)
  const record = JSON.parse(await readFile(file, 'utf8'))
  const pid = typeof record === 'number' ? record : record.pid
  assert(Number.isSafeInteger(pid) && pid > 1, `Invalid PID in ${file}`)
  if (!alive(pid)) return
  const command = execFileSync(
    'ps',
    ['-ww', '-p', String(pid), '-o', 'command='],
    { encoding: 'utf8' },
  )
  const environment =
    process.platform === 'linux'
      ? (await readFile(`/proc/${pid}/environ`, 'utf8')).split('\0')
      : execFileSync('ps', ['eww', '-p', String(pid), '-o', 'command='], {
          encoding: 'utf8',
        }).split(/\s+/)
  assert(
    /(?:^|\/)codex app-server(?: |$)/.test(command) &&
      command.includes(role) &&
      environment.includes(`CODEX_HOME=${home}`),
    `Refusing unrelated PID ${pid} in ${file}: ${command.trim()}`,
  )
  return pid
}

async function stopCodex(home: string) {
  const canonicalHome = realpathSync(home)
  // Sorting stops the updater before the managed daemon so it cannot restart it.
  const files = [
    ...new Bun.Glob('**/{daemon-updater,daemon,app-server}.pid').scanSync({
      cwd: home,
      absolute: true,
      dot: true,
    }),
  ].sort()
  const errors = []
  for (const file of files) {
    let pid: number | undefined
    try {
      pid = await ownedCodexPid(file, home)
      if (pid) {
        process.kill(pid, 'SIGTERM')
        // The managed daemon drains clients before it exits.
        await waitForExit(pid, 20000)
      }
    } catch (error) {
      if (pid && alive(pid)) {
        try {
          process.kill(pid, 'SIGKILL')
          await waitForExit(pid, 3000)
        } catch {}
      }
      errors.push(String(error))
    }
  }
  const sockLinks: string[] = []
  // Codex links its daemon sockets from a shared per-user directory.
  for (const link of new Bun.Glob('**/*.sock').scanSync({
    cwd: home,
    absolute: true,
    dot: true,
    onlyFiles: false,
  })) {
    if (!lstatSync(link).isSymbolicLink()) continue
    sockLinks.push(link)
    const target = resolve(dirname(link), readlinkSync(link))
    if (existsSync(target)) errors.push(`Codex left socket ${target}`)
  }
  if (errors.length) throw Error(errors.join('\n'))

  // Remove verified dead Codex daemon records so preserved scratch never mimics
  // an unresolved Vela daemon launch on the next managed run (#1191).
  for (const record of new Bun.Glob(
    '**/{daemon-updater,daemon,app-server}.{pid,lock}',
  ).scanSync({
    cwd: home,
    absolute: true,
    dot: true,
    onlyFiles: false,
    followSymlinks: false,
  })) {
    const info = lstatSync(record, { throwIfNoEntry: false })
    if (
      info?.isFile() &&
      info.nlink === 1 &&
      realpathSync(record).startsWith(`${canonicalHome}/`)
    ) {
      rmSync(record, { force: true })
    }
  }
  for (const link of sockLinks) {
    const dirReal = realpathSync(dirname(link))
    if (dirReal === canonicalHome || dirReal.startsWith(`${canonicalHome}/`)) {
      rmSync(link, { force: true })
    }
  }
}
