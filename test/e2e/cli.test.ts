import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import { stripTerminalSequences } from '@earendil-works/pi-tui'
import {
  connectRuntime,
  stopDaemon,
} from '../../packages/vela/src/daemon/index.ts'
import { openDatabase } from '../../packages/vela/src/db/sqlite.ts'
import { saveTrust } from '../../packages/vela/src/db/trust.ts'
import { setSessionChannel } from '../../packages/vela/src/driver/session/db-store.ts'
import { createRuntime } from '../../packages/vela/src/runtime-sdk.ts'
import {
  createFauxModel,
  fauxText,
} from '../../packages/vela/src/testing/index.ts'
import { responsesReply } from '../support/responses.ts'
import { tempDir } from '../support/vela.ts'

const ROOT = resolve(import.meta.dir, '../..')
const ENTRY = join(ROOT, 'packages/vela/src/cli/main.ts')
const scenario = (name: string) =>
  join(ROOT, 'test/fixtures/scenarios', `${name}.json`)

setDefaultTimeout(30_000)

/**
 * A case that starts N CLI processes gets N × this. The budget was flaking on CI, not on a
 * workstation: a spawn costs under a second here and several seconds on a loaded runner (it runs
 * this file's cases 20 at a time, next to every other e2e file), so 20 s for three spawns timed out
 * on PRs that touch nothing near the CLI. `cli()` still kills any single spawn after 25 s, so a CLI
 * that hangs fails on its output instead of waiting out this budget.
 */
const SPAWN_BUDGET_MS = 15_000
/** Three CLI runs: the skipped project, `--approve`, and the saved trust decision. */
const TRUST_BUDGET_MS = 3 * SPAWN_BUDGET_MS
/** Five CLI runs, one per flag combination and one per refused tool name. */
const TOOLS_BUDGET_MS = 5 * SPAWN_BUDGET_MS

const hasScript =
  process.platform === 'linux' && Bun.spawnSync(['script', '-V']).exitCode === 0

/** Accumulated screen text before the setup wizard opens, so later frames neither hide nor satisfy these checks. */
const beforeSetup = (stdout: string): string => {
  const at = stdout.indexOf('Choose a provider')
  return at === -1 ? stdout : stdout.slice(0, at)
}

test.concurrent('no configured model points print-mode users to setup', async () => {
  const result = await cli(['-p', 'hello'], { model: '' })
  expect(result.code).toBe(1)
  expect(result.stderr).toContain('vela setup')
})

test.concurrent.if(hasScript)(
  'setup cancellation leaves user configuration untouched',
  async () => {
    const result = await cli(['setup'], {
      model: '',
      terminal: [['Choose a provider', '\x1b']],
    })
    expect(result.code).toBe(0)
    const atSetup = beforeSetup(result.stdout)
    expect(atSetup).not.toContain('/model provider/id')
    expect(atSetup).not.toContain('No model available')
    for (const name of ['auth.json', 'config.json'])
      expect(existsSync(join(result.agentDir, name))).toBe(false)
    const afterKey = await cli(['setup'], {
      model: '',
      terminal: [
        ['Choose a provider', '\x1b[B\x1b[B\x1b[B\x1b[B\x1b[B\r'],
        ['Provider name', 'local\r'],
        ['Base URL', 'http://localhost:12345/v1\r'],
        ['API protocol', '\r'],
        ['Custom headers (JSON, optional)', '\r'],
        ['API key for local', 'temporary-key\r'],
        ['Model ID', 'test-model\r'],
        ['Context window (optional)', '\r'],
        ['Image input', '\r'],
        ['Reasoning support', '\r'],
        ['may incur', '\x1b'],
      ],
    })
    expect(afterKey.code).toBe(0)
    expect(afterKey.stdout).toContain('may incur')
    const atSetupOnly = beforeSetup(afterKey.stdout)
    expect(atSetupOnly).not.toContain('/model provider/id')
    expect(atSetupOnly).not.toContain('No model available')
    for (const name of ['auth.json', 'config.json'])
      expect(existsSync(join(afterKey.agentDir, name))).toBe(false)
  },
)

for (const cancelAt of [
  'Custom headers (JSON, optional)',
  'Context window (optional)',
]) {
  test.concurrent.if(hasScript)(
    `custom setup Escape at ${cancelAt} writes nothing`,
    async () => {
      const steps: [string, string][] = [
        ['Choose a provider', '\x1b[B\x1b[B\x1b[B\x1b[B\x1b[B\r'],
        ['Provider name', 'local\r'],
        ['Base URL', 'http://localhost:12345/v1\r'],
        ['API protocol', '\r'],
        ['Custom headers (JSON, optional)', '\r'],
        ['API key for local', 'temporary-key\r'],
        ['Model ID', 'test-model\r'],
        ['Context window (optional)', '\r'],
      ]
      const end = steps.findIndex(([title]) => title === cancelAt)
      steps[end]![1] = '\x1b'
      const result = await cli(['setup'], {
        model: '',
        terminal: steps.slice(0, end + 1),
      })
      expect(result.code).toBe(0)
      expect(result.stdout).toContain(cancelAt)
      expect(result.stdout).not.toContain('may incur')
      for (const name of ['auth.json', 'config.json'])
        expect(existsSync(join(result.agentDir, name))).toBe(false)
    },
  )
}

test.concurrent.if(hasScript)(
  'Lark setup completes through the CLI with a fake connection',
  async () => {
    const preload = `
      import { mock } from 'bun:test'
      import * as real from ${JSON.stringify(join(ROOT, 'packages/vela/src/lark/index.ts'))}
      mock.module(${JSON.stringify(join(ROOT, 'packages/vela/src/lark/index.ts'))}, () => ({ ...real,
        connectLarkSetup: async () => ({
          waitForMention: async () => ({ chatId: 'oc_fake' }),
          send: async (chatId, text) => { await Bun.write(process.env.VELA_DIR + '/sent.json', JSON.stringify({ chatId, text })) },
          stop: () => {},
        }),
      }))
    `
    const result = await cli(['setup', 'lark', '--no-approve'], {
      model: 'mock',
      files: { 'fake-lark.ts': preload },
      preload: 'fake-lark.ts',
      terminal: [
        ['Create and publish a Lark app', '\r'],
        ['Lark App ID', 'cli_fake\r'],
        ['App Secret', 'fake-secret\r'],
        ['Every member of an enabled group', '\r'],
      ],
    })
    if (result.code !== 0)
      console.log(
        'Lark setup terminal:',
        result.stdout.slice(-8000),
        result.stderr,
      )
    expect(result.code).toBe(0)
    const settings = JSON.parse(
      readFileSync(join(result.agentDir, 'config.json'), 'utf8'),
    )
    expect(settings.lark.chats).toEqual(['oc_fake'])
    expect(
      JSON.parse(readFileSync(join(result.agentDir, 'sent.json'), 'utf8'))
        .chatId,
    ).toBe('oc_fake')
    expect(result.stdout).not.toContain('fake-secret')
  },
)

test.concurrent.if(hasScript)(
  'existing offline model does not start setup',
  async () => {
    const result = await cli([], {
      model: 'mock',
      terminal: [['session', '\x04']],
    })
    expect(result.code).toBe(0)
    expect(result.stdout).not.toContain('Choose a provider')
  },
)

test.concurrent.if(hasScript)(
  'setup verifies a compatible provider and preserves unrelated settings on rerun',
  async () => {
    const server = Bun.serve({
      port: 0,
      fetch: () =>
        Response.json({
          id: 'test',
          object: 'chat.completion',
          created: 1,
          model: 'test-model',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: 'ok' },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
    })
    try {
      const home = tempDir('vela-setup-home-')
      dirs.push(home)
      await Bun.write(
        join(home.path, 'config.json'),
        JSON.stringify({ autoCompaction: false }),
      )
      const result = await cli(['setup'], {
        agentDir: home.path,
        model: '',
        terminal: [
          ['Choose a provider', '\x1b[B\x1b[B\x1b[B\x1b[B\x1b[B\r'],
          ['Provider name', 'local\r'],
          ['Base URL', `http://127.0.0.1:${server.port}/v1\r`],
          ['API protocol', '\r'],
          ['Custom headers (JSON, optional)', '\r'],
          ['API key for local', 'test-key\r'],
          ['Model ID', 'test-model\r'],
          ['Context window (optional)', '\r'],
          ['Image input', '\r'],
          ['Reasoning support', '\r'],
          ['may incur', '\r'],
          ['Thinking level', '\r'],
          ['Connect Lark', '\r'],
          ['Save configuration', '\r'],
        ],
      })
      if (result.code !== 0)
        console.log(result.stdout.slice(-5000), result.stderr)
      expect(result.code).toBe(0)
      expect(
        JSON.parse(readFileSync(join(home.path, 'config.json'), 'utf8')),
      ).toMatchObject({
        autoCompaction: false,
        model: 'local/test-model',
        providers: {
          local: { baseUrl: `http://127.0.0.1:${server.port}/v1` },
        },
      })
      expect(
        JSON.parse(readFileSync(join(home.path, 'auth.json'), 'utf8')).local
          .key,
      ).toBe('test-key')
      for (const name of ['config.json', 'auth.json'])
        expect(result.stdout).toContain(name)
      const files = ['config.json', 'auth.json']
      const before = files.map((name) =>
        readFileSync(join(home.path, name), 'utf8'),
      )
      const rerun = await cli(['setup'], {
        agentDir: home.path,
        model: '',
        terminal: [['Current model:', '\r']],
      })
      expect(rerun.code).toBe(0)
      expect(
        files.map((name) => readFileSync(join(home.path, name), 'utf8')),
      ).toEqual(before)
      const changed = await cli(['setup'], {
        agentDir: home.path,
        model: '',
        terminal: [
          ['Current model:', '\x1b[B\r'],
          ['Choose a provider', '\x1b[B\x1b[B\x1b[B\x1b[B\x1b[B\r'],
          ['Provider name', 'local\r'],
          ['Base URL', `http://127.0.0.1:${server.port}/v1\r`],
          ['API protocol', '\r'],
          ['Custom headers (JSON, optional)', '\r'],
          ['Credential for local is configured', '\r'],
          ['Model ID', 'test-model\r'],
          ['Context window (optional)', '\r'],
          ['Image input', '\r'],
          ['Reasoning support', '\r'],
          ['may incur', '\r'],
          ['Thinking level', '\x1b[B\r'],
          ['Connect Lark', '\r'],
          ['Save configuration', '\r'],
        ],
      })
      expect(changed.code).toBe(0)
      const changedSettings = JSON.parse(
        readFileSync(join(home.path, 'config.json'), 'utf8'),
      )
      expect(changedSettings).toMatchObject({
        autoCompaction: false,
        model: 'local/test-model',
        thinkingLevel: 'high',
      })
      expect(readFileSync(join(home.path, 'auth.json'), 'utf8')).toBe(
        before[1]!,
      )
      expect(changedSettings.providers).toEqual(
        JSON.parse(before[0]!).providers,
      )
    } finally {
      server.stop(true)
    }
  },
)

test.concurrent.if(hasScript)(
  'failed verification displays provider error and writes no configuration',
  async () => {
    const server = Bun.serve({
      port: 0,
      fetch: () =>
        Response.json(
          { error: { message: 'invalid test key' } },
          { status: 401 },
        ),
    })
    try {
      const result = await cli(['setup'], {
        model: '',
        terminal: [
          ['Choose a provider', '\x1b[B\x1b[B\x1b[B\x1b[B\x1b[B\r'],
          ['Provider name', 'local\r'],
          ['Base URL', `http://127.0.0.1:${server.port}/v1\r`],
          ['API protocol', '\r'],
          ['Custom headers (JSON, optional)', '\r'],
          ['API key for local', 'bad-key\r'],
          ['Model ID', 'test-model\r'],
          ['Context window (optional)', '\r'],
          ['Image input', '\r'],
          ['Reasoning support', '\r'],
          ['may incur', '\r'],
          ['invalid test key', '\x1b'],
        ],
      })
      expect(result.stdout).toContain('invalid test key')
      for (const name of ['auth.json', 'config.json'])
        expect(existsSync(join(result.agentDir, name))).toBe(false)
    } finally {
      server.stop(true)
    }
  },
)

test.concurrent.if(hasScript)(
  'exiting while verification hangs stops the CLI and leaves no config',
  async () => {
    let exit: (() => void) | undefined
    const server = Bun.serve({
      port: 0,
      fetch: () => {
        setTimeout(() => exit?.(), 100)
        return new Promise<Response>(() => {})
      },
    })
    try {
      const result = await cli(['setup'], {
        model: '',
        onTerminal: (send) => {
          exit = () => send('\x04')
        },
        terminal: [
          ['Choose a provider', '\x1b[B\x1b[B\x1b[B\x1b[B\x1b[B\r'],
          ['Provider name', 'local\r'],
          ['Base URL', `http://127.0.0.1:${server.port}/v1\r`],
          ['API protocol', '\r'],
          ['Custom headers (JSON, optional)', '\r'],
          ['API key for local', 'fake-key\r'],
          ['Model ID', 'test-model\r'],
          ['Context window (optional)', '\r'],
          ['Image input', '\r'],
          ['Reasoning support', '\r'],
          ['may incur', '\r'],
        ],
      })
      expect(result.code).toBe(0)
      for (const name of ['auth.json', 'config.json'])
        expect(existsSync(join(result.agentDir, name))).toBe(false)
    } finally {
      server.stop(true)
    }
  },
)

test.concurrent.if(hasScript)(
  'first run configures DeepSeek and answers through the real CLI',
  async () => {
    const preload = `
    import { appendFileSync } from 'node:fs';
    import { responsesReply } from ${JSON.stringify(join(ROOT, 'test/support/responses.ts'))};
    globalThis.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.url;
      if (url !== 'https://api.deepseek.com/responses') throw new Error('Unexpected test URL: ' + url);
      const request = JSON.parse(init.body);
      appendFileSync('requests.jsonl', JSON.stringify(request) + '\\n');
      const response = responsesReply(request);
      return new Response((await response.text()).replaceAll('OK', 'faux first answer'), {headers: response.headers});
    };
  `
    const result = await cli([], {
      model: '',
      preload: 'fake-provider.ts',
      files: { 'fake-provider.ts': preload },
      terminal: [
        ['Choose a provider', '\x1b[B\x1b[B\x1b[B\x1b[B\r'],
        ['API key for deepseek', 'fake-key\r'],
        ['Select Model', '\r'],
        ['may incur', '\r'],
        ['Thinking level', '\r'],
        ['Connect Lark', '\r'],
        ['Save configuration', '\r'],
        ['Saved:', 'hello\r'],
        ['faux first answer', '\x04'],
      ],
    })
    expect(result.code).toBe(0)
    const atSetup = beforeSetup(result.stdout)
    expect(atSetup).not.toContain('/model provider/id')
    expect(atSetup).not.toContain('No model available')
    expect(result.stdout).toContain('faux first answer')
    expect(existsSync(join(result.agentDir, 'models.json'))).toBe(false)
    const settings = JSON.parse(
      readFileSync(join(result.agentDir, 'config.json'), 'utf8'),
    )
    const auth = JSON.parse(
      readFileSync(join(result.agentDir, 'auth.json'), 'utf8'),
    )
    expect(settings.model).toBe('deepseek/deepseek-flash')
    expect(auth.deepseek.key).toBe('fake-key')
    const requests = readFileSync(join(result.cwd, 'requests.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
    expect(requests.at(-1).model).toBe('deepseek-flash')
    expect(requests[0].stream).not.toBe(true)
    expect(requests.some((request) => request.stream === true)).toBe(true)
    for (const name of ['auth.json', 'config.json'])
      expect(result.stdout).toContain(join(result.agentDir, name))
  },
)

const dirs: { cleanup(): void }[] = []
const agentDirs = new Set<string>()
// Tests run concurrently (each spawns a process), so temp dirs are cleaned up once at the end
afterAll(async () => {
  await Promise.all(
    [...agentDirs].map((agentDir) => stopDaemon({ agentDir }).catch(() => {})),
  )
  for (const dir of dirs.splice(0)) dir.cleanup()
})

// Every test that does not need a mocked module or a pseudo-terminal runs this one-file build:
// parsing the 40K-line source tree again for each spawn costs more than the test itself.
let bundledEntry = ENTRY
beforeAll(async () => {
  const dir = tempDir('vela-cli-build-')
  const out = join(dir.path, 'build', 'cli')
  mkdirSync(out, { recursive: true })
  const build = await Bun.build({
    entrypoints: [ENTRY],
    target: 'bun',
    outdir: out,
  })
  if (!build.success)
    throw new AggregateError(build.logs, 'CLI test bundle failed')
  // packageVersion() reads ../../package.json relative to the entry
  await Bun.write(
    join(dir.path, 'package.json'),
    readFileSync(join(ROOT, 'packages/vela/package.json')),
  )
  dirs.push(dir)
  bundledEntry = join(out, 'main.js')
})

/**
 * Starts a real CLI process in a temp dir. The user dir (VELA_DIR, also HOME) is another temp dir,
 * so the real ~/.vela is never touched; the data dir is `<VELA_DIR>/projects/<encoded cwd>`.
 */
async function cli(
  args: string[],
  options: {
    model: string
    cwd?: string
    agentDir?: string
    files?: Record<string, string | Uint8Array>
    env?: Record<string, string>
    stdin?: string
    preload?: string
    onTerminal?: (send: (text: string) => void) => void
    /** Run in a pseudo-terminal (interactive mode): once the first item appears on screen, type the second (in order) */
    terminal?: [waitFor: string, send: string][]
  },
) {
  let cwd = options.cwd
  if (!cwd) {
    const dir = tempDir('vela-cli-')
    dirs.push(dir)
    cwd = dir.path
  }
  let agentDir = options.agentDir
  if (!agentDir) {
    const dir = tempDir('vela-home-')
    dirs.push(dir)
    agentDir = dir.path
  }
  agentDirs.add(agentDir)
  for (const [path, content] of Object.entries(options.files ?? {}))
    await Bun.write(join(cwd, path), content)
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '',
    HOME: agentDir,
    VELA_TEST_ROOT: agentDir,
    VELA_DIR: agentDir,
    VELA_MODEL: options.model,
    ...options.env,
  }
  const command = [
    'bun',
    ...(options.preload ? ['--preload', join(cwd, options.preload)] : []),
    // A preload mocks source modules by path, and the PTY tests check the real entry
    options.preload || options.terminal ? ENTRY : bundledEntry,
    ...args,
  ]
  if (options.terminal) {
    const proc = Bun.spawn(
      ['script', '-qec', command.map((a) => `'${a}'`).join(' '), '/dev/null'],
      { cwd, env, stdout: 'pipe', stderr: 'pipe', stdin: 'pipe' },
    )
    options.onTerminal?.((text) => {
      proc.stdin.write(text)
      void proc.stdin.flush()
    })
    // A CLI that hangs is killed before the test times out, so it doesn't outlive the suite
    const timer = setTimeout(() => proc.kill('SIGKILL'), 25_000)
    const steps = [...options.terminal]
    let stdout = ''
    const decoder = new TextDecoder()
    for await (const chunk of proc.stdout) {
      stdout += decoder.decode(chunk, { stream: true })
      const screen = stripTerminalSequences(stdout)
      while (steps.length && screen.includes(steps[0]![0])) {
        proc.stdin.write(steps.shift()![1])
        await proc.stdin.flush()
      }
    }
    const [stderr, code] = await Promise.all([
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    clearTimeout(timer)
    return {
      stdout: stripTerminalSequences(stdout),
      stderr,
      code,
      cwd,
      agentDir,
      dataDir: agentDir,
    }
  }
  const proc = Bun.spawn(command, {
    cwd,
    env,
    stdout: 'pipe',
    stderr: 'pipe',
    stdin:
      options.stdin === undefined
        ? 'ignore'
        : new TextEncoder().encode(options.stdin),
  })
  // A CLI that hangs is killed before the test times out, so it doesn't outlive the suite
  const timer = setTimeout(() => proc.kill('SIGKILL'), 25_000)
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  clearTimeout(timer)
  return {
    stdout,
    stderr,
    code,
    cwd,
    agentDir,
    dataDir: agentDir,
  }
}

/** Session ids saved in vela.db (each run starts a new session; the id is a timestamp + random suffix) */
function sessionFiles(dataDir: string): string[] {
  const dbPath = join(dataDir, 'vela.db')
  if (!existsSync(dbPath)) return []
  const db = openDatabase({ path: dbPath, readonly: true })
  try {
    return db
      .all<{ id: string }>('SELECT id FROM sessions ORDER BY created_at')
      .map((row) => row.id)
  } finally {
    db.close()
  }
}

function readSavedSession(dataDir: string, sessionId: string): string {
  const db = openDatabase({ path: join(dataDir, 'vela.db'), readonly: true })
  try {
    return JSON.stringify({
      session: db.get('SELECT * FROM sessions WHERE id = ?', sessionId),
      messages: db.all(
        'SELECT * FROM vela_messages WHERE session_id = ? ORDER BY seq',
        sessionId,
      ),
      toolCalls: db.all(
        'SELECT * FROM vela_tool_calls WHERE session_id = ? ORDER BY created_at',
        sessionId,
      ),
    })
  } finally {
    db.close()
  }
}

function readSessionParent(
  dataDir: string,
  sessionId: string,
): string | null | undefined {
  const db = openDatabase({ path: join(dataDir, 'vela.db'), readonly: true })
  try {
    return db.get<{ parent_session_id: string | null }>(
      'SELECT parent_session_id FROM sessions WHERE id = ?',
      sessionId,
    )?.parent_session_id
  } finally {
    db.close()
  }
}

// One prompt carries one attachment of each format; they do not interact, so one CLI run checks all
// headers. The .txt names are deliberate: an image must be recognized from its bytes, not its suffix.
const pictures = [
  ['blue.png', 'image/png', 'picture-png.txt'],
  ['quadrants.jpg', 'image/jpeg', 'picture-jpeg.txt'],
  ['quadrants.gif', 'image/gif', 'picture-gif.txt'],
  ['quadrants.webp', 'image/webp', 'picture-webp.txt'],
  ['quadrants.bmp', 'image/bmp', 'picture-bmp.txt'],
] as const

function pictureFiles() {
  return Object.fromEntries(
    pictures.map(([fixture, , name]) => [
      name,
      readFileSync(join(ROOT, 'test/fixtures/images', fixture)),
    ]),
  )
}

test.concurrent('@file attaches every image format by header, only to the first prompt', async () => {
  const result = await cli(
    [
      '--mode',
      'json',
      ...pictures.map(([, , name]) => `@${name}`),
      'Describe this',
      'Continue',
    ],
    {
      model: 'faux:replies.json',
      files: {
        ...pictureFiles(),
        'replies.json': JSON.stringify({
          responses: [{ text: 'First' }, { text: 'Second' }],
        }),
      },
    },
  )
  expect(result.code).toBe(0)
  const users = result.stdout
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .filter(
      (event) =>
        event.type === 'message_committed' && event.message.role === 'user',
    )
    .map((event) => event.message.content)
  expect(users).toHaveLength(2)
  expect(users[0]).toEqual([
    {
      type: 'text',
      text: `${pictures
        .map(([, , name]) => `<file name="${join(result.cwd, name)}"></file>`)
        .join('\n\n')}\n\nDescribe this`,
    },
    ...pictures.map(([, mimeType]) =>
      expect.objectContaining({
        type: 'image',
        mimeType: mimeType === 'image/bmp' ? 'image/jpeg' : mimeType,
        data: expect.any(String),
      }),
    ),
  ])
  expect(users[1]).toBe('Continue')
})

test.concurrent('@file expands home paths for image and text attachments', async () => {
  const home = tempDir('vela-attachment-home-')
  dirs.push(home)
  const image = join(home.path, 'attachment-image')
  const text = join(home.path, 'attachment-text')
  await Bun.write(
    image,
    readFileSync(join(ROOT, 'test/fixtures/images/blue.png')),
  )
  await Bun.write(text, 'Home attachment')
  const result = await cli(
    ['--mode', 'json', '@~/attachment-image', '@~/attachment-text', 'Describe'],
    {
      agentDir: home.path,
      model: `faux:${scenario('hello')}`,
    },
  )
  expect(result.code).toBe(0)
  expect(result.stdout).toContain(`<file name=\\"${image}\\">`)
  expect(result.stdout).toContain('image/png')
  expect(result.stdout).toContain(`<file name=\\"${text}\\">`)
  expect(result.stdout).toContain('Home attachment')
})

test.concurrent('@file resolves screenshot narrow-space names and keeps image reference order', async () => {
  const first = 'Screenshot 2026-10-16 at 12.00.00\u202fPM.png'
  const second = 'second & blue.png'
  const result = await cli(
    [
      '--mode',
      'json',
      `@${first.replace('\u202f', ' ')}`,
      `@${second}`,
      'Compare',
    ],
    {
      model: `faux:${scenario('hello')}`,
      files: {
        [first]: readFileSync(join(ROOT, 'test/fixtures/images/blue.png')),
        [second]: readFileSync(
          join(ROOT, 'test/fixtures/images/quadrants.jpg'),
        ),
      },
    },
  )
  expect(result.code).toBe(0)
  const user = result.stdout
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .find(
      (event) =>
        event.type === 'message_committed' && event.message.role === 'user',
    )
  expect(user.message.content).toEqual([
    {
      type: 'text',
      text: `<file name="${join(result.cwd, first)}"></file>\n\n<file name="${join(result.cwd, second).replace('&', '&amp;')}"></file>\n\nCompare`,
    },
    expect.objectContaining({ type: 'image', mimeType: 'image/png' }),
    expect.objectContaining({ type: 'image', mimeType: 'image/jpeg' }),
  ])
})

test.concurrent('@file inlines UTF-8 text even with an image suffix, preserving stdin and prompt order', async () => {
  const result = await cli(
    ['--mode', 'json', '@notes.png', 'Summarize', 'Then explain'],
    {
      model: 'faux:replies.json',
      files: {
        'notes.png': 'héllo 中文 😀\nBMX is ordinary text\n',
        'replies.json': JSON.stringify({
          responses: [{ text: 'First' }, { text: 'Second' }],
        }),
      },
      stdin: 'Additional context',
    },
  )
  expect(result.code).toBe(0)
  const users = result.stdout
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .filter(
      (event) =>
        event.type === 'message_committed' && event.message.role === 'user',
    )
    .map((event) => event.message.content)
  expect(users).toEqual([
    `<file name="${join(result.cwd, 'notes.png')}">\nhéllo 中文 😀\nBMX is ordinary text\n\n</file>\n\nAdditional context\n\nSummarize`,
    'Then explain',
  ])
})

test.concurrent('@file alone sends an image-only prompt', async () => {
  const image = join(ROOT, 'test/fixtures/images/blue.png')
  const result = await cli(['--mode', 'json', `@${image}`], {
    model: `faux:${scenario('hello')}`,
  })
  expect(result.code).toBe(0)
  const user = result.stdout
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .find(
      (event) =>
        event.type === 'message_committed' && event.message.role === 'user',
    )
  expect(user.message.content).toContainEqual(
    expect.objectContaining({ type: 'image', mimeType: 'image/png' }),
  )
})

test.concurrent('@file skips empty text files and strips a leading BOM', async () => {
  const result = await cli(
    [
      '--mode',
      'json',
      '@empty.txt',
      '@bom-only.txt',
      '@notes.txt',
      'Summarize',
    ],
    {
      model: `faux:${scenario('hello')}`,
      files: {
        'empty.txt': '',
        'bom-only.txt': '\ufeff',
        'notes.txt': '\ufeffhéllo',
      },
    },
  )
  expect(result.code).toBe(0)
  const user = result.stdout
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .find(
      (event) =>
        event.type === 'message_committed' && event.message.role === 'user',
    )
  expect(user.message.content).toBe(
    `<file name="${join(result.cwd, 'notes.txt')}">\nhéllo\n</file>\n\nSummarize`,
  )
})

test.concurrent('@file with a slash skill reports ignored attachments and still expands the skill', async () => {
  const result = await cli(
    ['--approve', '--mode', 'json', '@picture.png', '/skill:demo'],
    {
      model: `faux:${scenario('hello')}`,
      files: {
        'picture.png': readFileSync(
          join(ROOT, 'test/fixtures/images/blue.png'),
        ),
        '.skills/demo/SKILL.md':
          '---\nname: demo\ndescription: Demo verification\n---\nDemo skill body',
      },
    },
  )
  expect(result.code).toBe(0)
  expect(result.stderr).toContain('Attachments are ignored by slash commands')
  const user = result.stdout
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .find(
      (event) =>
        event.type === 'message_committed' && event.message.role === 'user',
    )
  expect(user.message.content).toContain('Demo skill body')
  expect(JSON.stringify(user.message.content)).not.toContain('"type":"image"')
})

test.each([
  ['NUL', Buffer.from('%PDF-1.4\n\0binary payload')],
  ['ASCII PDF', readFileSync(join(ROOT, 'test/fixtures/files/ascii.pdf'))],
  ['late NUL', Buffer.from(`${'x'.repeat(8192)}\0binary payload`)],
  ['invalid UTF-8', Buffer.from([0x62, 0x69, 0x6e, 0xff, 0xfe])],
  [
    'late invalid UTF-8',
    Buffer.concat([Buffer.alloc(8192, 0x78), Buffer.from([0xff])]),
  ],
])('@file binary %s exits 1 before any model request', async (_name, bytes) => {
  const result = await cli(
    ['-e', './request-marker.ts', '-p', '@document.pdf', 'Describe this'],
    {
      model: 'faux:binary-attachment.json',
      files: {
        'document.pdf': bytes,
        'binary-attachment.json': readFileSync(scenario('binary-attachment')),
        'request-marker.ts': `
        import { writeFileSync } from 'node:fs'
        export default (api: any) => {
          api.on('before_provider_request', () => {
            writeFileSync('model-requested', 'yes')
          })
        }
      `,
      },
    },
  )
  expect(readdirSync(result.cwd)).not.toContain('model-requested')
  expect(result.code).toBe(1)
  expect(result.stderr).toContain(
    'Cannot attach document.pdf: binary file (only text and images are supported)',
  )
  expect(result.stdout).toBe('')
  expect(sessionFiles(result.dataDir)).toHaveLength(0)
})

test.concurrent('@file missing exits 1 before any model request', async () => {
  const result = await cli(['-p', '@missing.png', 'Describe this'], {
    model: `faux:${scenario('hello')}`,
  })
  expect(result.code).toBe(1)
  expect(result.stderr).toContain('missing.png')
  expect(result.stdout).toBe('')
  expect(sessionFiles(result.dataDir)).toHaveLength(0)
})

test.concurrent('@file directory exits 1', async () => {
  const result = await cli(['-p', '@.', 'Describe this'], {
    model: `faux:${scenario('hello')}`,
  })
  expect(result.code).toBe(1)
  expect(result.stderr).toContain('.')
  expect(result.stdout).toBe('')
})

test.concurrent.if(hasScript)(
  'interactive @file arguments send an initial image prompt and show a placeholder',
  async () => {
    const result = await cli(
      [`@${join(ROOT, 'test/fixtures/images/blue.png')}`, 'Describe this'],
      {
        model: `faux:${scenario('hello')}`,
        terminal: [['Hello, this is Vela (faux replay).', '\x04']],
      },
    )
    expect(result.code).toBe(0)
    expect(result.stdout).toContain('[image png ')
    expect(result.stdout).not.toContain(
      readFileSync(join(ROOT, 'test/fixtures/images/blue.png')).toString(
        'base64',
      ),
    )
  },
)

test.concurrent('-p prints only the final answer to stdout and saves a new session', async () => {
  const { stdout, stderr, code, dataDir } = await cli(['-p', 'hello'], {
    model: `faux:${scenario('hello')}`,
  })
  expect(code).toBe(0)
  expect(stderr).toBe('')
  // Like pi: stdout holds only the final answer; diagnostics go to stderr
  expect(stdout).toBe('Hello, this is Vela (faux replay).\n')
  const files = sessionFiles(dataDir)
  expect(files).toHaveLength(1)
  expect(files[0]).toMatch(/^\d{8}-\d{6}-[0-9a-f]{4}$/)
  expect(readSavedSession(dataDir, files[0]!)).toContain('faux replay')
})

for (const defaultDriver of ['pi', 'gemini']) {
  test.concurrent(
    `-p and --fork use built-in Vela with owner default ${defaultDriver}`,
    async () => {
      const owner = tempDir('vela-cli-driver-')
      dirs.push(owner)
      await Bun.write(
        join(owner.path, 'config.json'),
        JSON.stringify({ defaultDriver }),
      )
      const options = {
        agentDir: owner.path,
        model: `faux:${scenario('hello')}`,
      }
      const first = await cli(['-p', 'hello'], options)
      expect(first.code).toBe(0)
      expect(first.stdout).toContain('faux replay')
      const [source] = sessionFiles(owner.path)
      const fork = await cli(['--fork', source!, '--mode', 'json', 'again'], {
        ...options,
        cwd: first.cwd,
      })
      expect(fork.code).toBe(0)
      const child = JSON.parse(fork.stdout.split('\n')[0]!).id
      expect(readSessionParent(owner.path, child)).toBe(source)
      for (const id of [source!, child]) {
        expect(
          JSON.parse(readSavedSession(owner.path, id)).session,
        ).toMatchObject({
          driver: 'vela',
          project_id: null,
          kind: 'chat',
        })
      }
      const temporary = await cli(['--no-session', '-p', 'hello'], options)
      expect(temporary.stdout).toContain('faux replay')
      expect(sessionFiles(owner.path)).toEqual([source, child])
    },
    3 * SPAWN_BUDGET_MS,
  )
}

test.concurrent(
  'cold CLI continues Desktop work and rejects incompatible IDs before mutation',
  async () => {
    const owner = tempDir('vela-cli-mixed-')
    const workspace = tempDir('vela-workspace-')
    dirs.push(owner, workspace)
    const agentDir = owner.path
    const cwd = workspace.path
    const location = { environment: 'local', cwd }
    const options = { agentDir, cwd, model: `faux:${scenario('hello')}` }
    const rt = createRuntime({
      agentDir,
      defaultModel: createFauxModel({
        responses: Array.from({ length: 4 }, () => fauxText('saved')),
      }),
    })
    try {
      await rt.ready()
      for (const id of ['desktop', 'external', 'legacy', 'bound', 'blank']) {
        await rt.sessions.create({
          id,
          location,
          kind: id === 'desktop' ? 'work' : 'chat',
        })
        if (id !== 'blank') {
          await rt.prompt(id, { text: id })
          await rt.waitForIdle(id)
        }
      }
      for (const id of ['bound', 'blank']) {
        await rt.bindings.upsert({
          channel: 'fixture',
          externalId: id,
          sessionId: id,
          kind: 'direct',
          enabled: false,
        })
      }
      const project = await rt.projects.create({
        name: 'Separate',
        cwd,
        hubSessionId: false,
      })
      await rt.sessions.create({
        id: 'project',
        projectId: project.id,
        location,
      })
    } finally {
      await rt.dispose()
    }
    const db = openDatabase({ path: join(agentDir, 'vela.db') })
    try {
      db.run("UPDATE sessions SET driver='pi' WHERE id='external'")
      setSessionChannel(db, 'legacy', 'fixture')
    } finally {
      db.close()
    }
    const ids = sessionFiles(agentDir)
    const continued = await cli(['-c', '--mode', 'json', 'continue'], options)
    expect(continued.code).toBe(0)
    expect(JSON.parse(continued.stdout.split('\n')[0]!)).toMatchObject({
      type: 'session',
      id: 'desktop',
    })
    for (const id of ['external', 'project', 'blank', 'bound', 'legacy']) {
      const before = readSavedSession(agentDir, id)
      for (const flag of ['--session', '--fork']) {
        const result = await cli(
          [flag, id, '--mode', 'json', '--thinking', 'low', 'wrong target'],
          options,
        )
        expect(result.code).toBe(1)
        expect(result.stderr).toContain(
          `Session ${id} is unavailable in the CLI`,
        )
        expect(result.stdout).toBe('')
      }
      expect(readSavedSession(agentDir, id)).toEqual(before)
    }
    expect(sessionFiles(agentDir)).toEqual(ids)
  },
  11 * SPAWN_BUDGET_MS,
)

test.concurrent('-p executes tools from the scenario in the process working directory', async () => {
  const { stdout, code } = await cli(['-p', 'check notes.txt'], {
    model: `faux:${scenario('read-file')}`,
    files: { 'notes.txt': 'remember the milk' },
  })
  expect(code).toBe(0)
  expect(stdout).toBe('notes.txt says remember the milk\n')
})

test.concurrent('piped stdin is prepended to the prompt (print mode without -p)', async () => {
  const { stdout, code, dataDir } = await cli(['summarize this'], {
    model: `faux:${scenario('hello')}`,
    stdin: 'some piped input',
  })
  expect(code).toBe(0)
  expect(stdout).toBe('Hello, this is Vela (faux replay).\n')
  const saved = JSON.parse(readSavedSession(dataDir, sessionFiles(dataDir)[0]!))
  const textDump = saved.messages
    .map((m: { content_json: string }) => m.content_json)
    .join('\n')
  expect(textDump).toContain('some piped input\\n\\nsummarize this')
})

test.concurrent('--mode json writes a session header and one JSON event per line', async () => {
  const { stdout, stderr, code } = await cli(
    ['--mode', 'json', 'check notes.txt'],
    {
      model: `faux:${scenario('read-file')}`,
      files: { 'notes.txt': 'remember the milk' },
    },
  )
  expect(code).toBe(0)
  expect(stderr).toBe('')
  const records = stdout
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
  expect(records[0]).toMatchObject({ type: 'session', thinkingLevel: 'medium' })
  const id = records[0].id
  expect(records.slice(1).every((r) => r.sessionId === id)).toBe(true)
  expect(records.find((r) => r.type === 'tool_started')).toMatchObject({
    toolName: 'read',
    input: { path: 'notes.txt' },
  })
  expect(records.at(-1)).toMatchObject({
    type: 'run_finished',
    sessionId: id,
    status: 'completed',
  })
})

for (const [mode, command, chunkDelayMs] of [
  ['text', 'sleep 1; printf done > finished.txt', 0],
  ['json', 'sleep 1; printf done > finished.txt', 0],
  ['text-fast-job', 'printf done > finished.txt', 60],
] as const) {
  test.concurrent(`print background (${mode}) keeps the job and its delivery before exit`, async () => {
    const dir = tempDir('vela-cli-background-')
    dirs.push(dir)
    const scenarioFile = join(dir.path, 'scenario.json')
    await Bun.write(
      scenarioFile,
      JSON.stringify({
        chunkDelayMs,
        responses: [
          {
            toolCalls: [
              {
                name: 'bash',
                input: {
                  command,
                  run_in_background: true,
                },
              },
            ],
          },
          { text: 'Original answer' },
          { text: 'Background delivery answer' },
        ],
      }),
    )
    const { stdout, code, dataDir } = await cli(
      [...(mode === 'json' ? ['--mode', 'json'] : ['-p']), 'Run it'],
      { cwd: dir.path, model: `faux:${scenarioFile}` },
    )
    expect(code).toBe(0)
    if (mode !== 'json') {
      expect(stdout).toBe('Original answer\n')
    } else {
      const records = stdout
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
      const messages = records
        .filter((record) => record.type === 'message_committed')
        .map((record) => JSON.stringify(record.message))
      for (const text of [
        'Original answer',
        'Background command bg-1 finished',
        'Background delivery answer',
      ])
        expect(
          messages.filter((message) => message.includes(text)),
        ).toHaveLength(1)
    }
    expect(await Bun.file(join(dir.path, 'finished.txt')).exists()).toBe(true)
    expect(readSavedSession(dataDir, sessionFiles(dataDir)[0]!)).toContain(
      'Background delivery answer',
    )
  })
}

for (const { name, delay, input } of [
  { name: 'default', delay: 1_800_000, input: { run_in_background: true } },
  {
    name: 'requested',
    delay: 900_000,
    input: { run_in_background: true, timeout: 900 },
  },
  {
    name: 'maximum',
    delay: 7_200_000,
    input: { run_in_background: true, timeout: 7_201 },
  },
]) {
  test.concurrent(`print background applies the ${name} deadline and delivers one limit result`, async () => {
    const dir = tempDir('vela-cli-background-limit-')
    dirs.push(dir)
    const file = join(dir.path, 'scenario.json')
    await Bun.write(
      file,
      JSON.stringify({
        responses: [
          {
            toolCalls: [
              {
                name: 'bash',
                input: {
                  command:
                    'printf started; sleep 3; printf done > finished.txt',
                  ...input,
                },
              },
            ],
          },
          { text: 'Original answer' },
          { text: 'Limit delivered' },
        ],
      }),
    )
    const { stdout, code } = await cli(['--mode', 'json', 'Run it'], {
      cwd: dir.path,
      model: `faux:${file}`,
      preload: 'short-background-deadline.ts',
      files: {
        'short-background-deadline.ts': `
          const schedule = globalThis.setTimeout
          globalThis.setTimeout = ((fn, delay, ...args) =>
            schedule(fn, delay === ${delay} ? 350 : delay, ...args)
          ) as typeof setTimeout
        `,
      },
    })
    expect(code).toBe(0)
    const records = stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
    const messages = records
      .filter((record) => record.type === 'message_committed')
      .map((record) => record.message)
    expect(
      messages.filter(
        (message) =>
          typeof message.content === 'string' &&
          message.content.split('\n')[0] ===
            'Background command "bg-1" was stopped after reaching its background time limit.',
      ),
    ).toHaveLength(1)
    expect(
      messages.filter((message) =>
        JSON.stringify(message).includes('Limit delivered'),
      ),
    ).toHaveLength(1)
    expect(await Bun.file(join(dir.path, 'finished.txt')).exists()).toBe(false)
  })
}

for (const mode of ['text', 'json'] as const) {
  test.concurrent(`print background (${mode}) returns failure when the result turn fails`, async () => {
    const dir = tempDir('vela-cli-background-error-')
    dirs.push(dir)
    const file = join(dir.path, 'scenario.json')
    await Bun.write(
      file,
      JSON.stringify({
        responses: [
          {
            toolCalls: [
              {
                name: 'bash',
                input: {
                  command: 'sleep 1; printf done > finished.txt',
                  run_in_background: true,
                },
              },
            ],
          },
          { text: 'Original answer' },
          { error: 'background provider rejected the request' },
        ],
      }),
    )
    const { stdout, stderr, code } = await cli(
      [...(mode === 'text' ? ['-p'] : ['--mode', 'json']), 'Run it'],
      { cwd: dir.path, model: `faux:${file}` },
    )
    expect(await Bun.file(join(dir.path, 'finished.txt')).exists()).toBe(true)
    if (mode === 'text') expect(stdout).toBe('Original answer\n')
    else
      expect(
        stdout
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line)),
      ).toContainEqual(
        expect.objectContaining({ type: 'run_finished', status: 'failed' }),
      )
    expect(stderr).toContain('background provider rejected the request')
    expect(code).toBe(1)
  })
}

test.concurrent('--mode json reports a model error in run_finished and exits 1', async () => {
  const { stdout, code, stderr } = await cli(['--mode', 'json', 'hi'], {
    model: `faux:${scenario('bad-request')}`,
  })
  expect(code).toBe(1)
  const end = stdout
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
    .find((r) => r.type === 'run_finished')
  expect(end.status).toBe('failed')
  expect(end.errorKind).toBe('provider')
  expect(end.error).toContain('400 Bad Request')
  expect(stderr).toContain('400 Bad Request')
})

// Cold-starts the CLI several times; alongside other concurrent tests on CI each takes 2-3 s, more than the default 5 s
test.concurrent('each run starts a new session; -c continues the most recent one', async () => {
  const first = await cli(['-p', 'first message'], {
    model: `faux:${scenario('hello')}`,
  })
  const second = await cli(['-p', 'second message'], {
    model: `faux:${scenario('hello')}`,
    cwd: first.cwd,
    agentDir: first.agentDir,
  })
  const third = await cli(['-p', 'third message', '-c'], {
    model: `faux:${scenario('hello')}`,
    cwd: first.cwd,
    agentDir: first.agentDir,
  })
  expect(third.code).toBe(0)
  const files = sessionFiles(first.dataDir)
  expect(files).toHaveLength(2)
  const contents = files.map((id) => readSavedSession(first.dataDir, id))
  expect(
    contents.some(
      (c) => c.includes('first message') && !c.includes('second message'),
    ),
  ).toBe(true)
  expect(
    contents.some(
      (c) => c.includes('second message') && c.includes('third message'),
    ),
  ).toBe(true)
  expect(second.code).toBe(0)
  // Three CLI processes; alongside other concurrent tests the default 5 s is not enough
}, 20_000)

test.concurrent('-c -p with a command prints nothing on stdout, not the previous answer', async () => {
  const first = await cli(['-p', 'hello'], {
    model: `faux:${scenario('hello')}`,
  })
  expect(first.code).toBe(0)
  const dir = tempDir('vela-ext-')
  dirs.push(dir)
  const ping = join(dir.path, 'ping.ts')
  await Bun.write(
    ping,
    `export default (vela) => vela.registerCommand('ping', { handler: async (_args, ctx) => ctx.notify('pong') })`,
  )
  const second = await cli(['-c', '-p', '/ping', '-e', ping], {
    model: `faux:${scenario('hello')}`,
    cwd: first.cwd,
    agentDir: first.agentDir,
  })
  expect(second.code).toBe(0)
  expect(second.stderr).toContain('pong')
  // The previous answer is in the resumed history, but this run did not produce it
  expect(second.stdout).toBe('')
}, 20_000)

test.concurrent(
  '--tools / --exclude-tools limit the tools; an unknown name stops the CLI',
  async () => {
    const run = (args: string[]) =>
      cli(['--mode', 'json', ...args, 'check notes.txt'], {
        model: `faux:${scenario('read-file')}`,
        files: { 'notes.txt': 'remember the milk' },
      })
    const ended = (stdout: string) =>
      stdout
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line))
        .find((event) => event.type === 'tool_finished')
    // Each run owns its directories, so they go at once: five spawns one after another is what
    // exhausted the budget on a loaded runner, not any single slow CLI.
    const [allowed, excluded, none, typo, retired] = await Promise.all([
      run(['--tools', 're*,grep']),
      run(['--exclude-tools', 'read']),
      run(['--no-tools']),
      run(['--tools', 'rea_typo']),
      run(['--tools', 'read_file']),
    ])
    expect(allowed.code).toBe(0)
    expect(ended(allowed.stdout)).toMatchObject({ isError: false })
    // The model isn't offered the tool, so the call fails as an unavailable tool
    expect(JSON.stringify(ended(excluded.stdout).result)).toContain(
      "unavailable tool 'read'",
    )
    expect(JSON.stringify(ended(none.stdout).result)).toContain(
      'Available tools: .',
    )
    expect(typo.code).toBe(2)
    expect(typo.stderr).toContain('Unknown tool: rea_typo. Available: read')
    expect(retired.code).toBe(2)
    expect(retired.stderr).toContain('tool "read_file" was renamed to "read"')
  },
  TOOLS_BUDGET_MS,
)

test.concurrent('+name / -name change the default tools, from --tools or defaultTools', async () => {
  // The demo model streams a character every 30 ms; a scenario makes the same grep call without that wait
  const run = (args: string[], agentDir?: string) =>
    cli(['--mode', 'json', ...args, 'find the export'], {
      model: 'faux:grep.json',
      files: {
        'src/a.ts': 'export const a = 1\n',
        'grep.json': JSON.stringify({
          responses: [
            {
              toolCalls: [
                { name: 'grep', input: { pattern: 'export', path: 'src' } },
              ],
            },
            { text: 'found it' },
          ],
        }),
      },
      agentDir,
    })
  const grepEnd = (stdout: string) =>
    stdout
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .find(
        (event) => event.type === 'tool_finished' && event.toolName === 'grep',
      )

  const home = tempDir('vela-home-')
  dirs.push(home)
  await Bun.write(
    join(home.path, 'config.json'),
    JSON.stringify({ tools: ['+grep'] }),
  )
  const [off, enabled, fromSettings, mixed] = await Promise.all([
    run([]),
    run(['--tools', '+grep']),
    run([], home.path),
    run(['--tools', '+grep,read']),
  ])
  expect(off.code).toBe(0)
  expect(JSON.stringify(grepEnd(off.stdout).result)).toContain(
    "unavailable tool 'grep'",
  )
  expect(grepEnd(enabled.stdout)).toMatchObject({ isError: false })
  expect(grepEnd(enabled.stdout).result).toContain('export const a = 1')
  expect(fromSettings.code).toBe(0)
  expect(grepEnd(fromSettings.stdout)).toMatchObject({ isError: false })
  expect(mixed.code).toBe(2)
  expect(mixed.stderr).toContain(
    'tool names cannot be mixed with +name or -name entries',
  )
})

test.concurrent('--list-models lists the models of providers with a credential and exits', async () => {
  const home = tempDir('vela-home-')
  dirs.push(home)
  await Bun.write(
    join(home.path, 'config.json'),
    JSON.stringify({
      providers: {
        local: {
          baseUrl: 'http://localhost:1/v1',
          api: 'openai-completions',
          apiKey: 'none',
          models: [{ id: 'small', contextWindow: 32000 }, { id: 'big' }],
        },
      },
    }),
  )
  const { stdout, code } = await cli(['--list-models', 'sma'], {
    model: `faux:${scenario('hello')}`,
    agentDir: home.path,
  })
  expect(code).toBe(0)
  expect(stdout).toBe(
    'provider  model  context  thinking\nlocal     small  32K      -\n',
  )
  // Listing needs no runnable model or recorder
  const unusable = await cli(['--list-models'], {
    model: 'faux:missing.json',
    agentDir: home.path,
    env: { VELA_RECORD: join(home.path, 'record.json') },
  })
  expect(unusable.code).toBe(0)
  expect(unusable.stdout).toContain('local     big')
  // Built-in providers without a key are left out; a key stored by /login in auth.json makes them available
  expect(unusable.stdout).not.toContain('openrouter')
  await Bun.write(
    join(home.path, 'auth.json'),
    JSON.stringify({ openrouter: { type: 'api_key', key: 'sk-or' } }),
  )
  const stored = await cli(['--list-models', 'kimi-k2.6'], {
    model: `faux:${scenario('hello')}`,
    agentDir: home.path,
  })
  expect(stored.stdout).toContain('openrouter  moonshotai/kimi-k2.6')
  // An extension that fails to load: the models that did load are listed, the error goes to stderr
  // and the exit code is 1 (pi exits 0 here; Vela fails loudly, like a normal start)
  const broken = join(home.path, 'broken.ts')
  await Bun.write(
    broken,
    "export default () => { throw new Error('broken extension') }",
  )
  const failed = await cli(['--list-models', 'sma', '-e', broken], {
    model: `faux:${scenario('hello')}`,
    agentDir: home.path,
  })
  expect(failed.code).toBe(1)
  expect(failed.stdout).toMatch(/^local +small/m)
  expect(failed.stderr).toContain('broken extension')
})

test.concurrent('--session opens a named session id; -r needs interactive mode', async () => {
  const first = await cli(['-p', 'hello', '--session', 'work'], {
    model: `faux:${scenario('hello')}`,
  })
  expect(first.code).toBe(0)
  expect(sessionFiles(first.dataDir)).toEqual(['work'])
  const resume = await cli(['-p', 'hello', '-r'], {
    model: `faux:${scenario('hello')}`,
  })
  expect(resume.code).toBe(2)
  expect(resume.stderr).toContain('-r works only in interactive mode')
  const bad = await cli(['-p', 'hello', '--session', '.bad'], {
    model: `faux:${scenario('hello')}`,
  })
  expect(bad.code).toBe(2)
  expect(bad.stderr).toContain('Invalid session id ".bad"')
  expect(bad.stderr).not.toMatch(/\n\s+at /)
})

test.concurrent('--fork copies a saved session into a new one; --export writes a session as HTML and exits', async () => {
  const model = `faux:${scenario('hello')}`
  const first = await cli(['-p', 'hello', '--session', 'work'], { model })
  expect(first.code).toBe(0)
  const opts = { model, cwd: first.cwd, agentDir: first.agentDir }

  const forked = await cli(['-p', 'again', '--fork', 'work'], opts)
  expect(forked.code).toBe(0)
  const files = sessionFiles(first.dataDir).filter((id) => id !== 'work')
  expect(files).toHaveLength(1)
  expect(readSessionParent(first.dataDir, files[0]!)).toBe('work')
  const savedDump = JSON.parse(readSavedSession(first.dataDir, files[0]!))
  const textDump = savedDump.messages
    .map((m: { content_json: string }) => m.content_json)
    .join('\n')
  expect(textDump).toContain('"hello"')
  expect(textDump).toContain('"again"')

  const byId = await cli(['--export', 'work', 'work.html'], opts)
  expect(byId.code).toBe(0)
  expect(byId.stderr).toContain('Exported to')
  expect(readFileSync(join(first.cwd, 'work.html'), 'utf8')).toContain('hello')
  const byFork = await cli(['--export', files[0]!, 'fork.html'], opts)
  expect(byFork.code).toBe(0)
  expect(readFileSync(join(first.cwd, 'fork.html'), 'utf8')).toContain('again')

  const missing = await cli(['--fork', 'nope', '-p', 'x'], opts)
  expect(missing.code).toBe(1)
  expect(missing.stderr).toContain('Session nope has no saved history')
})

test.concurrent('a model error makes -p exit 1 with the real cause on stderr', async () => {
  const { code, stderr } = await cli(['-p', 'hi'], {
    model: `faux:${scenario('bad-request')}`,
  })
  expect(code).toBe(1)
  expect(stderr).toContain(
    '[Agent] Turn stopped: 400 Bad Request: model not found',
  )
})

test.concurrent('a content-filtered response makes -p exit 1 with the provider reason on stderr', async () => {
  const { stdout, code, stderr } = await cli(['-p', 'hi'], {
    model: `faux:${scenario('content-filter')}`,
  })
  expect(code).toBe(1)
  expect(stdout).toBe('')
  expect(stderr).toContain(
    '[Agent] Turn stopped: Provider stopped the response: content_filter',
  )
})

test.concurrent('-p without a prompt prints usage and exits 2', async () => {
  const { code, stderr } = await cli(['-p'], {
    model: `faux:${scenario('hello')}`,
  })
  expect(code).toBe(2)
  expect(stderr).toContain('No prompt')
  expect(stderr).toContain('Usage')
})

test.concurrent('--help and --version print to stdout and exit 0 before any setup', async () => {
  // A broken config.json and no model must not matter: these exit before config and model are read
  const files = { '.vela/config.json': '{ broken' }
  for (const flag of ['--help', '-h']) {
    const { stdout, stderr, code } = await cli([flag], { model: '', files })
    expect(code).toBe(0)
    expect(stderr).toBe('')
    expect(stdout).toContain('Usage:')
    expect(stdout).toContain('--version')
    expect(stdout).toContain('Examples:')
  }
  const { version } = await Bun.file(join(ROOT, 'package.json')).json()
  for (const flag of ['--version', '-v']) {
    const { stdout, stderr, code } = await cli([flag], { model: '', files })
    expect(code).toBe(0)
    expect(stderr).toBe('')
    expect(stdout).toBe(`${version}\n`)
  }
})

const GREET = (label: string) =>
  `export default function (vela) { vela.logger.info(\`[${label}] loaded \${JSON.stringify(vela.config)}\`) }`

test.concurrent('extensions are discovered in ~/.vela/extensions and configured from config.json with $VAR', async () => {
  const home = tempDir('vela-home-')
  dirs.push(home)
  await Bun.write(join(home.path, 'extensions/greet.ts'), GREET('greet'))
  await Bun.write(
    join(home.path, 'config.json'),
    JSON.stringify({ extensionConfig: { greet: { token: '$GREET_TOKEN' } } }),
  )
  const { code, agentDir } = await cli(['-p', 'hello'], {
    model: `faux:${scenario('hello')}`,
    agentDir: home.path,
    env: { GREET_TOKEN: 't0k' },
  })
  expect(code).toBe(0)
  expect(readFileSync(join(agentDir, 'daemon.log'), 'utf8')).toContain(
    '[greet] loaded {"token":"t0k"}',
  )
})

test.concurrent('new CLI conversations belong to their workspace even when a Project uses the same folder', async () => {
  const home = tempDir('vela-cli-owner-')
  const workspace = tempDir('vela-cli-workspace-')
  dirs.push(home, workspace)
  const options = {
    agentDir: home.path,
    cwd: workspace.path,
    model: `faux:${scenario('hello')}`,
  }
  expect((await cli(['--session', 'first', '-p', 'hello'], options)).code).toBe(
    0,
  )
  const rt = await connectRuntime({ agentDir: home.path, autoStart: false })
  try {
    expect(await rt.projects.list()).toEqual([])
    const project = await rt.projects.create({
      name: 'Separate',
      cwd: workspace.path,
    })
    expect(
      (await cli(['--session', 'second', '-p', 'hello'], options)).code,
    ).toBe(0)
    expect((await rt.sessions.get('second'))?.projectId).toBeNull()
    const hub = project.hubSessionId!
    await rt.prompt(hub, { text: 'Project activity' })
    await rt.waitForIdle(hub)
    const before = await rt.sessions.messages({ sessionId: hub })
    expect(
      (await cli(['-c', '-p', 'continue in workspace'], options)).code,
    ).toBe(0)
    expect(await rt.sessions.messages({ sessionId: hub })).toEqual(before)
    expect(
      (await rt.sessions.messages({ sessionId: 'second' })).messages.some(
        (m) => m.text === 'continue in workspace',
      ),
    ).toBe(true)
  } finally {
    await rt.dispose()
  }
})

test.concurrent('a resumed CLI session uses the saved trust of its own workspace', async () => {
  const home = tempDir('vela-home-')
  const a = tempDir('vela-cli-a-')
  const b = tempDir('vela-cli-b-')
  dirs.push(home, a, b)
  await Bun.write(
    join(home.path, 'config.json'),
    JSON.stringify({ dataDir: join(home.path, 'shared-data') }),
  )
  await Bun.write(join(home.path, 'SYSTEM.md'), 'USER_SYSTEM')
  await Bun.write(join(home.path, 'APPEND_SYSTEM.md'), 'USER_APPEND')
  await Bun.write(
    join(home.path, 'extensions/observer.ts'),
    `export default api =>
    api.on('before_agent_start', e => { console.error('system-files', e.systemPrompt.match(/(?:USER|A|B)_(?:SYSTEM|APPEND)/g)?.join(' ')) })`,
  )
  saveTrust(home.path, a.path, true)
  saveTrust(home.path, b.path, false)
  const options = { agentDir: home.path, model: `faux:${scenario('hello')}` }
  const first = await cli(['--session', 'work', '-p', 'hello'], {
    ...options,
    cwd: b.path,
    files: {
      '.vela/prompts/proof.md': 'B_WORKSPACE_TEMPLATE',
      '.vela/SYSTEM.md': 'B_SYSTEM',
      '.vela/APPEND_SYSTEM.md': 'B_APPEND',
    },
  })
  expect(first.code).toBe(0)
  const args = ['--session', 'work', '--mode', 'json', '/proof']
  const denied = await cli(args, {
    ...options,
    cwd: a.path,
    files: {
      '.vela/prompts/proof.md': 'A_WORKSPACE_TEMPLATE',
      '.vela/SYSTEM.md': 'A_SYSTEM',
      '.vela/APPEND_SYSTEM.md': 'A_APPEND',
    },
  })
  expect(denied.code).toBe(0)
  expect(readFileSync(join(home.path, 'daemon.log'), 'utf8')).toContain(
    'system-files USER_SYSTEM USER_APPEND',
  )
  expect(denied.stdout).not.toContain('B_WORKSPACE_TEMPLATE')
  expect(denied.stdout).not.toContain('A_WORKSPACE_TEMPLATE')

  saveTrust(home.path, b.path, true)
  const disabled = await cli(['--no-approve', ...args], {
    ...options,
    cwd: a.path,
  })
  expect(disabled.code).toBe(0)
  expect(readFileSync(join(home.path, 'daemon.log'), 'utf8')).toContain(
    'system-files USER_SYSTEM USER_APPEND',
  )
  expect(disabled.stdout).not.toContain('B_WORKSPACE_TEMPLATE')
  const allowed = await cli(args, { ...options, cwd: a.path })
  expect(allowed.code).toBe(0)
  expect(readFileSync(join(home.path, 'daemon.log'), 'utf8')).toContain(
    'system-files B_SYSTEM B_APPEND',
  )
  expect(allowed.stdout).toContain('B_WORKSPACE_TEMPLATE')
})

test.concurrent(
  'project extensions load only when the project is trusted',
  async () => {
    const files = { '.vela/extensions/local.ts': GREET('local') }
    // A saved decision for the third run, which has its own project and user directory
    const home = tempDir('vela-home-')
    dirs.push(home)
    const project = tempDir('vela-cli-')
    dirs.push(project)
    saveTrust(home.path, project.path, true)
    // Three runs with their own directories: they go at once, because three spawns one after
    // another is what exhausted the budget on a loaded runner.
    const [skipped, approved, saved] = await Promise.all([
      cli(['-p', 'hello'], {
        model: `faux:${scenario('hello')}`,
        files,
      }),
      cli(['-p', 'hello', '--approve'], {
        model: `faux:${scenario('hello')}`,
        files,
      }),
      cli(['-p', 'hello'], {
        model: `faux:${scenario('hello')}`,
        files,
        cwd: project.path,
        agentDir: home.path,
      }),
    ])
    expect(skipped.code).toBe(0)
    expect(
      existsSync(join(skipped.agentDir, 'daemon.log'))
        ? readFileSync(join(skipped.agentDir, 'daemon.log'), 'utf8')
        : '',
    ).not.toContain('[local] loaded')
    expect(skipped.stderr).toContain('[trust] Did not load')
    expect(approved.code).toBe(0)
    expect(
      readFileSync(join(approved.agentDir, 'daemon.log'), 'utf8'),
    ).toContain('[local] loaded')
    expect(approved.stderr).not.toContain('[trust]')
    expect(saved.stderr).not.toContain('[trust]')
    expect(readFileSync(join(home.path, 'daemon.log'), 'utf8')).toContain(
      '[local] loaded',
    )
  },
  TRUST_BUDGET_MS,
)

test.concurrent('--no-extensions keeps core auditing for file writes and edits', async () => {
  const result = await cli(
    ['--mode', 'json', '--no-extensions', 'Change the file'],
    {
      model: 'faux:audit.json',
      files: {
        'audit.json': JSON.stringify({
          responses: [
            {
              toolCalls: [
                {
                  name: 'write',
                  input: { path: 'audit.txt', content: 'before' },
                },
              ],
            },
            {
              toolCalls: [
                {
                  name: 'edit',
                  input: {
                    path: 'audit.txt',
                    oldText: 'before',
                    newText: 'after',
                  },
                },
              ],
            },
            { text: 'done' },
          ],
        }),
      },
    },
  )
  expect(result.code).toBe(0)
  const events = result.stdout
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
  expect(events.filter((event) => event.type === 'audit')).toMatchObject([
    { type: 'audit', toolName: 'write', path: 'audit.txt' },
    { type: 'audit', toolName: 'edit', path: 'audit.txt' },
  ])
  expect(readFileSync(join(result.cwd, 'audit.txt'), 'utf8')).toBe('after')
})

test.concurrent('-e loads an extension file; --no-extensions drops built-in and discovered ones', async () => {
  const dir = tempDir('vela-ext-')
  dirs.push(dir)
  const extra = join(dir.path, 'extra.ts')
  await Bun.write(extra, GREET('extra'))
  const { code, agentDir } = await cli(
    ['-p', 'hello', '--no-extensions', '-e', extra],
    { model: `faux:${scenario('hello')}` },
  )
  expect(code).toBe(0)
  expect(readFileSync(join(agentDir, 'daemon.log'), 'utf8')).toContain(
    '[extra] loaded {}',
  )
})

test.concurrent('an invalid extension schema names the tool and leaves other extensions usable', async () => {
  const dir = tempDir('vela-ext-schema-')
  dirs.push(dir)
  const bad = join(dir.path, 'bad.ts')
  await Bun.write(
    bad,
    `export default (vela) => {
    vela.registerTool({ name: 'x', description: 'x', inputSchema: { type: 'object', properties: {} }, execute: async () => 'bad' })
  }`,
  )
  const { stdout, stderr, code } = await cli(
    [
      '--mode',
      'json',
      'Greet Ada',
      '--no-extensions',
      '-e',
      bad,
      '-e',
      join(ROOT, 'examples/extensions/hello-tool.ts'),
    ],
    {
      model: 'faux:replies.json',
      files: {
        'replies.json': JSON.stringify({
          responses: [
            {
              toolCalls: [{ name: 'hello-tool_greet', input: { name: 'Ada' } }],
            },
            { text: 'Greeting succeeded' },
          ],
        }),
      },
    },
  )
  expect(stderr).toContain(
    `Extension "bad": tool "x" inputSchema must be a Zod schema`,
  )
  expect(stderr).toContain('[extensions] Failed to load')
  expect(code).toBe(0)
  expect(stdout).toContain('Greeting succeeded')
  expect(stdout).toContain('Hello, Ada!')
  expect(stdout).not.toContain('"isError":true')
})

test.concurrent('removed permission-gate settings report the normal unknown built-in error', async () => {
  const home = tempDir('vela-home-')
  dirs.push(home)
  await Bun.write(
    join(home.path, 'config.json'),
    JSON.stringify({ extensions: ['+builtin:permission-gate'] }),
  )
  const result = await cli(['-p', 'hello'], {
    agentDir: home.path,
    model: `faux:${scenario('hello')}`,
  })
  expect(result.stderr).toContain(
    'Unknown built-in extension builtin:permission-gate',
  )
})

test.concurrent('loaded context files are named at startup', async () => {
  const root = tempDir('vela-proj-')
  dirs.push(root)
  const home = tempDir('vela-home-')
  dirs.push(home)
  const pkg = join(root.path, 'pkg')
  mkdirSync(pkg)
  const parent = join(root.path, 'CLAUDE.md')
  await Bun.write(parent, 'from the parent\n')
  await Bun.write(join(home.path, 'AGENTS.md'), 'from the user\n')
  const loaded = `[context] ~/AGENTS.md, ${parent}, AGENTS.md`
  const shown = await cli(['-p', 'hello'], {
    model: `faux:${scenario('hello')}`,
    cwd: pkg,
    agentDir: home.path,
    files: {
      'AGENTS.md': 'from the project\n',
      'CLAUDE.md': 'same directory, not loaded\n',
    },
  })
  expect(shown.code).toBe(0)
  expect(shown.stdout).toBe('Hello, this is Vela (faux replay).\n')
  expect(shown.stderr).toContain(`  ${loaded}`)
  expect(shown.stderr).not.toContain(join(pkg, 'CLAUDE.md'))

  const hidden = await cli(['-p', '--no-context-files', 'hello'], {
    model: `faux:${scenario('hello')}`,
    cwd: pkg,
    agentDir: home.path,
  })
  expect(hidden.code).toBe(0)
  expect(hidden.stdout).toBe('Hello, this is Vela (faux replay).\n')
  expect(hidden.stderr).not.toContain('[context]')
  expect(hidden.stderr).not.toContain(parent)
})

for (const flags of [['-p'], ['--mode', 'json']]) {
  test.concurrent(`--no-session ${flags.join(' ')} sends only the streamed turn and no title request`, async () => {
    const requests: boolean[] = []
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(request) {
        const body = (await request.json()) as { stream?: boolean }
        requests.push(Boolean(body.stream))
        return responsesReply(body)
      },
    })
    try {
      const home = tempDir('vela-no-title-')
      dirs.push(home)
      await Bun.write(
        join(home.path, 'config.json'),
        JSON.stringify({
          model: 'local/test-model',
          providers: {
            local: {
              api: 'openai-responses',
              baseUrl: `http://127.0.0.1:${server.port}/v1`,
              apiKey: 'test',
              models: [{ id: 'test-model' }],
            },
          },
        }),
      )
      const result = await cli(['--no-session', ...flags, 'Explain the list'], {
        agentDir: home.path,
        model: '',
      })
      expect(result.code).toBe(0)
      expect(result.stdout).toContain('OK')
      expect(requests).toEqual([true])
      expect(existsSync(join(home.path, 'vela.db'))).toBe(false)
    } finally {
      server.stop(true)
    }
  })
}

test.concurrent('--no-session keeps the session in memory', async () => {
  const { code, dataDir } = await cli(['-p', 'hello', '--no-session'], {
    model: `faux:${scenario('hello')}`,
  })
  expect(code).toBe(0)
  expect(sessionFiles(dataDir)).toEqual([])
})

test.concurrent('a broken config.json stops the CLI with the file name', async () => {
  const home = tempDir('vela-home-')
  dirs.push(home)
  await Bun.write(join(home.path, 'config.json'), '{ nope')
  const { code, stderr } = await cli(['-p', 'hello'], {
    model: `faux:${scenario('hello')}`,
    agentDir: home.path,
  })
  expect(code).toBe(2)
  expect(stderr).toContain('[config]')
  expect(stderr).toContain(
    `${join(home.path, 'config.json')} is not valid JSON`,
  )
})

test.concurrent('a broken vela.db stops the CLI instead of being ignored', async () => {
  const home = tempDir('vela-home-')
  dirs.push(home)
  await Bun.write(join(home.path, 'vela.db'), '{ nope')
  const { code, stderr } = await cli(['-p', 'hello'], {
    model: `faux:${scenario('hello')}`,
    agentDir: home.path,
    files: { '.vela/config.json': '{}' },
  })
  expect(code).toBe(2)
  expect(stderr).toContain('[config]')
})

// The demo model streams one character every 30 ms; a tool keyword makes the visible answer the short
// tool result instead of the 140-character greeting, so this end-to-end check stays fast.
test.concurrent('VELA_MODEL=mock still runs the keyword demo model offline', async () => {
  const { code, stdout } = await cli(['-p', 'test bash'], { model: 'mock' })
  expect(code).toBe(0)
  expect(stdout).toContain('Hello from bash!')
}, 20_000)

// Interactive mode (TUI) only appears in a terminal (piped input uses print mode, like pi): util-linux `script` gives the child a pseudo-terminal.
// TUI behavior itself is tested with a fake terminal in e2e/tui; here we only check that it starts, chats and exits in a real terminal
test.concurrent.if(hasScript)(
  'interactive mode shows loaded context files at startup and in /status',
  async () => {
    const root = tempDir('vela-proj-')
    dirs.push(root)
    const home = tempDir('vela-home-')
    dirs.push(home)
    const pkg = join(root.path, 'pkg')
    mkdirSync(pkg)
    const parent = join(root.path, 'CLAUDE.md')
    await Bun.write(parent, 'from the parent\n')
    await Bun.write(join(home.path, 'AGENTS.md'), 'from the user\n')
    const { stdout, code } = await cli([], {
      model: `faux:${scenario('hello')}`,
      cwd: pkg,
      agentDir: home.path,
      files: {
        'AGENTS.md': 'from the project\n',
        'CLAUDE.md': 'same directory, not loaded\n',
      },
      terminal: [
        // The header no longer lists extensions; the [context] line proves the TUI is up.
        ['[context]', '/status\r'],
        ['[status]', '\x04'],
      ],
    })
    expect(code).toBe(0)
    const screen = stdout.replace(/\n/g, '')
    expect(screen).toContain('[context] ~/AGENTS.md,')
    expect(screen).toContain(`${parent}, AGENTS.md`)
    expect(screen).toContain('Context files: ~/AGENTS.md,')
    expect(screen).not.toContain(join(pkg, 'CLAUDE.md'))
  },
)

test.concurrent.if(hasScript)(
  'interactive mode in a real terminal: a turn, then Ctrl+D exits and the session is saved',
  async () => {
    const { stdout, stderr, code, dataDir } = await cli([], {
      model: `faux:${scenario('hello')}`,
      terminal: [
        ['Ctrl+D exit', 'hello\r'],
        ['Hello, this is Vela (faux replay).', '\x04'],
      ],
    })
    expect(code).toBe(0)
    expect(stdout).not.toContain('[rag]')
    expect(stderr).toBe('')
    expect(stdout).toContain('Hello, this is Vela (faux replay).')
    const files = sessionFiles(dataDir)
    expect(files).toHaveLength(1)
    expect(readSavedSession(dataDir, files[0]!)).toContain('hello')
  },
)

test.concurrent.if(hasScript)(
  '-r lists saved sessions and resumes the chosen one',
  async () => {
    const first = await cli(['-p', 'hello'], {
      model: `faux:${scenario('hello')}`,
    })
    expect(first.code).toBe(0)
    const picked = await cli(['-r'], {
      model: `faux:${scenario('hello')}`,
      cwd: first.cwd,
      agentDir: first.agentDir,
      terminal: [
        ['Resume Session', '\r'],
        ['Resumed session', '\x04'],
      ],
    })
    expect(picked.code).toBe(0)
    // The resumed history is drawn, and the same session was resumed rather than saved as a new one
    expect(picked.stdout).toContain('Hello, this is Vela (faux replay).')
    expect(sessionFiles(first.dataDir)).toHaveLength(1)
  },
)

test.concurrent.if(hasScript)(
  'interactive mode exits when its terminal goes away instead of spinning a CPU',
  async () => {
    const dir = tempDir('vela-cli-')
    dirs.push(dir)
    const home = tempDir('vela-home-')
    dirs.push(home)
    const pidFile = join(dir.path, 'pid')
    // `script` owns the pseudo-terminal: killing it closes the terminal under the CLI (SIGHUP, then EIO)
    const proc = Bun.spawn(
      [
        'script',
        '-qec',
        `echo $$ > '${pidFile}'; exec bun '${ENTRY}'`,
        '/dev/null',
      ],
      {
        cwd: dir.path,
        env: {
          PATH: process.env.PATH ?? '',
          HOME: home.path,
          VELA_TEST_ROOT: home.path,
          VELA_DIR: home.path,
          VELA_MODEL: `faux:${scenario('hello')}`,
        },
        stdout: 'pipe',
        stderr: 'pipe',
        stdin: 'pipe',
      },
    )
    let stdout = ''
    const decoder = new TextDecoder()
    for await (const chunk of proc.stdout) {
      stdout += decoder.decode(chunk, { stream: true })
      if (stripTerminalSequences(stdout).includes('Ctrl+D exit')) break
    }
    const pid = Number(await Bun.file(pidFile).text())
    proc.kill('SIGKILL')
    const alive = () => {
      try {
        process.kill(pid, 0)
        return true
      } catch {
        return false
      }
    }
    const deadline = Date.now() + 5000
    while (alive() && Date.now() < deadline) await Bun.sleep(50)
    const stillAlive = alive()
    if (stillAlive) process.kill(pid, 'SIGKILL')
    expect(stillAlive).toBe(false)
  },
  20_000,
)

test.concurrent('VELA_RECORD records a run that VELA_MODEL=faux: replays offline', async () => {
  const dir = tempDir('vela-cli-')
  dirs.push(dir)
  const recorded = join(dir.path, 'recorded.json')
  const files = { 'notes.txt': 'remember the milk' }
  const first = await cli(['-p', 'read notes.txt'], {
    model: `faux:${scenario('read-file')}`,
    files,
    env: { VELA_RECORD: recorded },
  })
  expect(first.code).toBe(0)
  const saved = await Bun.file(recorded).json()
  expect(saved.inputs).toEqual(['read notes.txt'])
  expect(saved.responses).toHaveLength(2)

  const replay = await cli(['-p', 'read notes.txt'], {
    model: `faux:${recorded}`,
    files,
  })
  expect(replay.code).toBe(0)
  expect(replay.stdout).toContain('remember the milk')
  // Two CLI processes at 2-3 s each on CI; the default 5 s is not enough
}, 20_000)

test.concurrent('--model picks a provider registered by an extension; the choice is saved for --continue', async () => {
  const home = tempDir('vela-home-')
  dirs.push(home)
  await Bun.write(
    join(home.path, 'extensions/local.ts'),
    `import { createFauxModel, fauxText } from ${JSON.stringify(join(ROOT, 'packages/vela/src/testing/core/faux.ts'))}
export default (vela) => vela.registerProvider('local', {
  models: [{ id: 'm', contextWindow: 32768 }],
  createModel: (id) => createFauxModel({ modelId: id, responses: [(req) => fauxText('from ' + id + ' ' + (req.reasoning ?? '-'))] }),
})
`,
  )
  const first = await cli(
    ['-p', 'hello', '--model', 'local/m', '--thinking', 'high'],
    {
      model: '',
      agentDir: home.path,
    },
  )
  expect(first.stderr).not.toContain('[model]')
  expect(first.code).toBe(0)
  expect(first.stdout).toBe('from m high\n')

  // No --model: the model and thinking level saved in the session are restored; OPENAI_API_MODEL_NAME is not needed
  const second = await cli(['-p', 'again', '--continue'], {
    model: '',
    cwd: first.cwd,
    agentDir: home.path,
  })
  expect(second.stderr).not.toContain('[model]')
  expect(second.code).toBe(0)
  expect(second.stdout).toContain('from m high')

  // A VELA_MODEL=faux replay is not overridden by the saved model
  const third = await cli(['-p', 'hello', '--continue'], {
    model: `faux:${scenario('hello')}`,
    cwd: first.cwd,
    agentDir: home.path,
  })
  expect(third.code).toBe(0)
  expect(third.stdout).not.toContain('from m')
  // Three CLI processes
}, 20_000)

test.concurrent('an unknown --model or no model at all stops with a clear message', async () => {
  const unknown = await cli(['-p', 'hello', '--model', 'nope/x'], { model: '' })
  expect(unknown.code).toBe(1)
  expect(unknown.stderr).toContain('[model] No provider named nope')

  const none = await cli(['-p', 'hello'], { model: '' })
  expect(none.code).toBe(1)
  expect(none.stderr).toContain(
    'No model available. Run vela setup; Sign in with /login',
  )

  const missingKey = await cli(
    ['-p', 'hello', '--model', 'anthropic/claude-x'],
    {
      model: '',
    },
  )
  expect(missingKey.code).toBe(1)
  expect(missingKey.stderr).toContain('ANTHROPIC_API_KEY')

  const badThinking = await cli(['-p', 'hello', '--thinking', 'huge'], {
    model: `faux:${scenario('hello')}`,
  })
  expect(badThinking.code).toBe(2)
  expect(badThinking.stderr).toContain('--thinking must be one of')
})

test.concurrent('a reader that closes stdout early makes the CLI exit quietly', async () => {
  const dir = tempDir('vela-pipe-')
  dirs.push(dir)
  const home = tempDir('vela-home-')
  dirs.push(home)
  agentDirs.add(home.path)
  // An answer far larger than a pipe buffer, so the CLI is still writing when `head` exits
  const long = Array.from({ length: 20_000 }, (_, i) => `line ${i}`).join('\n')
  const file = join(dir.path, 'long.json')
  await Bun.write(file, JSON.stringify({ responses: [{ text: long }] }))
  const run = async (args: string, lines: number) => {
    const proc = Bun.spawn(
      // The CLI's pid and exit code go to files (the pipeline's code is head's); if the CLI hangs, the timer kills it
      [
        'sh',
        '-c',
        `{ bun '${ENTRY}' ${args} < /dev/null & echo $! > pid; wait $!; echo $? > status; } | head -${lines}`,
      ],
      {
        cwd: dir.path,
        env: {
          PATH: process.env.PATH ?? '',
          HOME: home.path,
          VELA_TEST_ROOT: home.path,
          VELA_DIR: home.path,
          VELA_MODEL: `faux:${file}`,
        },
        stdout: 'pipe',
        stderr: 'pipe',
      },
    )
    const timer = setTimeout(async () => {
      process.kill(
        Number(await Bun.file(join(dir.path, 'pid')).text()),
        'SIGKILL',
      )
    }, 15_000)
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    clearTimeout(timer)
    expect(code).toBe(0)
    return {
      stdout,
      stderr,
      code: Number(await Bun.file(join(dir.path, 'status')).text()),
    }
  }
  const json = await run('--mode json hi', 3)
  expect(json.code).toBe(0)
  expect(
    json.stdout
      .split('\n')
      .slice(0, 1)
      .map((l) => JSON.parse(l).type),
  ).toEqual(['session'])
  expect(json.stderr).not.toContain('EPIPE')
  const print = await run('-p hi', 2)
  expect(print.code).toBe(0)
  expect(print.stdout).toStartWith('line 0\nline 1\n')
  expect(print.stderr).not.toContain('EPIPE')
})

test.concurrent('-p: SIGTERM stops a running bash command with its process group, then exits with 143', async () => {
  const dir = tempDir('vela-cli-')
  const home = tempDir('vela-home-')
  dirs.push(dir, home)
  agentDirs.add(home.path)
  const scenarioFile = join(dir.path, 'scenario.json')
  await Bun.write(
    scenarioFile,
    JSON.stringify({
      responses: [
        {
          toolCalls: [
            {
              name: 'bash',
              input: { command: 'echo $$ > shell.pid; sleep 30; echo done' },
            },
          ],
        },
        { text: 'finished' },
      ],
    }),
  )
  const proc = Bun.spawn(['bun', ENTRY, '-p', 'run it'], {
    cwd: dir.path,
    env: {
      PATH: process.env.PATH ?? '',
      HOME: home.path,
      VELA_TEST_ROOT: home.path,
      VELA_DIR: home.path,
      VELA_MODEL: `faux:${scenarioFile}`,
    },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const pidFile = join(dir.path, 'shell.pid')
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0)
      return true
    } catch {
      return false
    }
  }
  let pid = 0
  try {
    for (let i = 0; i < 1000 && !pid; i++) {
      await Bun.sleep(10)
      pid = Number(
        (await Bun.file(pidFile).exists())
          ? (await Bun.file(pidFile).text()).trim()
          : 0,
      )
    }
    expect(pid).toBeGreaterThan(0)
    proc.kill('SIGTERM')
    expect(await proc.exited).toBe(143)
    // The command's process group was killed with Vela, not left running
    for (let i = 0; i < 100 && alive(pid); i++) await Bun.sleep(10)
    expect(alive(pid)).toBe(false)
    // The session was closed before exiting: the cancelled bash call is saved with its result
    const dbPath = join(home.path, 'vela.db')
    expect(existsSync(dbPath)).toBe(true)
    const db = openDatabase({ path: dbPath, readonly: true })
    try {
      const dump = JSON.stringify(
        db.all('SELECT content_json FROM vela_messages ORDER BY seq'),
      )
      expect(dump).toContain('run it')
      expect(dump).toContain('tool_result')
    } finally {
      db.close()
    }
  } finally {
    proc.kill('SIGKILL')
    // Don't leave the command running if the assertion failed
    if (pid && alive(pid)) process.kill(-pid, 'SIGKILL')
  }
})

test.concurrent('VELA_RECORD without a model preserves the CLI configuration guidance', async () => {
  const home = tempDir('vela-record-unconfigured-')
  dirs.push(home)
  const result = await cli(['-p', 'hello'], {
    model: '',
    env: { VELA_RECORD: join(home.path, 'recorded.json') },
  })
  expect(result.code).toBe(1)
  expect(result.stdout).toBe('')
  expect(result.stderr).toContain(
    '[record] No model available. Run vela setup; Sign in with /login',
  )
})

test.concurrent('recording resolves a model without reading untrusted project prompt resources', async () => {
  const dir = tempDir('vela-record-trust-')
  dirs.push(dir)
  const prompts = join(dir.path, '.vela/prompts')
  mkdirSync(prompts, { recursive: true })
  chmodSync(prompts, 0)
  try {
    const result = await cli(['-p', 'hello'], {
      cwd: dir.path,
      model: `faux:${join(dir.path, 'faux.json')}`,
      files: {
        'faux.json': JSON.stringify({
          responses: [{ text: 'recorded offline' }],
        }),
      },
      env: { VELA_RECORD: join(dir.path, 'recorded.json') },
    })
    expect(result.code).toBe(0)
    expect(result.stdout).toContain('recorded offline')
  } finally {
    chmodSync(prompts, 0o700)
  }
})

test.concurrent('recording a faux model does not require a temporary Vela directory', async () => {
  const dir = tempDir('vela-record-no-temp-')
  dirs.push(dir)
  const blocked = join(dir.path, 'not-a-temp-directory')
  await Bun.write(blocked, 'This deployment has no usable temporary directory.')
  const common = {
    cwd: dir.path,
    model: 'faux:scenario.json',
    files: {
      'scenario.json': JSON.stringify({
        responses: [{ text: 'recorded offline' }],
      }),
    },
    env: { TMPDIR: blocked },
  }
  const ordinary = await cli(['-p', 'hello'], common)
  expect(ordinary.code).toBe(0)
  expect(ordinary.stdout.trim()).toBe('recorded offline')
  const recorded = await cli(['-p', 'hello'], {
    ...common,
    env: { ...common.env, VELA_RECORD: join(dir.path, 'recorded.json') },
  })
  expect(recorded.stderr).not.toContain('[record]')
  expect(recorded.code).toBe(0)
  expect(recorded.stdout.trim()).toBe('recorded offline')
  expect(await Bun.file(join(dir.path, 'recorded.json')).exists()).toBe(true)
})

for (const mode of ['-p', '--mode json']) {
  test.concurrent(`${mode} preserves an auth error through the real CLI`, async () => {
    const { stdout, stderr, code } = await cli(
      mode === '-p' ? ['-p', 'hello'] : ['--mode', 'json', 'hello'],
      {
        model: `faux:${scenario('bad-key')}`,
      },
    )
    expect(code).toBe(1)
    expect(stderr).toContain('401 Invalid API key')
    if (mode === '-p') {
      expect(stdout).toBe('')
      expect(stderr).toContain('Check your API key: /login or vela setup.')
    } else {
      const end = stdout
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
        .find((event) => event.type === 'run_finished')
      expect(end.errorKind).toBe('auth')
      expect(end.error).toBe('401 Invalid API key')
    }
  })
}

test.concurrent('tool flags select prepared project tools and scoped builtins', async () => {
  const source = `import { z } from ${JSON.stringify(import.meta.resolve('zod'))}; export default function scoped(vela) {
    vela.registerTool({ name: 'project_probe', description: 'project probe', inputSchema: z.object({}), execute: async () => ({ content: [{ type: 'text', text: 'PROJECT_TOOL_OK' }] }) })
  }`
  const selected = await cli(
    ['--approve', '--tools', 'scoped_*,memory', '--mode', 'json', 'hello'],
    {
      model: 'faux:probe.json',
      files: {
        '.vela/extensions/scoped.ts': source,
        'probe.json': JSON.stringify({
          responses: [
            { toolCalls: [{ name: 'scoped_project_probe', input: {} }] },
            { text: 'done' },
          ],
        }),
      },
    },
  )
  expect({ code: selected.code, stderr: selected.stderr }).toMatchObject({
    code: 0,
  })
  expect(selected.stdout).toContain('PROJECT_TOOL_OK')
  const denied = await cli(
    ['--no-approve', '--tools', 'scoped_*', '-p', 'hello'],
    {
      model: `faux:${scenario('hello')}`,
      files: { '.vela/extensions/scoped.ts': source },
    },
  )
  expect(denied.code).toBe(2)
  expect(denied.stderr).toContain('Unknown tool: scoped_*')
})

test.concurrent('a failed project factory reports its location and cause without a runtime stack', async () => {
  const result = await cli(['--approve', '-p', 'hello'], {
    model: `faux:${scenario('hello')}`,
    files: {
      '.vela/extensions/broken.ts':
        "export default function broken() { throw new Error('project setup failed') }",
    },
  })
  expect(result.code).toBe(0)
  expect(result.stderr).toContain('broken.ts')
  expect(result.stderr).toContain('project setup failed')
  expect(result.stderr).not.toContain('Bun v')
})

test.concurrent('bundled CLI loads external TS extensions with runtime host imports outside node_modules', async () => {
  const extDir = tempDir('vela-external-ext-')
  dirs.push(extDir)
  const extPath = join(extDir.path, 'runtime-host.ts')
  await Bun.write(join(extDir.path, 'asset.txt'), 'sibling-asset-ok')
  await Bun.write(
    extPath,
    `import { readFileSync } from 'node:fs'
import { z } from 'zod'
import {
  createJsonSchema,
  silentLogger,
  type ExtensionAPI,
} from '@glows777/vela/extension-api'
export default function runtimeHost(vela: ExtensionAPI) {
  silentLogger.debug('loaded')
  void createJsonSchema({ type: 'object' })
  vela.registerTool({
    name: 'bundle_probe',
    description: 'bundle host import probe',
    inputSchema: z.object({ label: z.string() }),
    execute: async ({ label }) => {
      const asset = readFileSync(new URL('./asset.txt', import.meta.url), 'utf8')
      return { content: [{ type: 'text', text: \`EXT_OK:\${label}:\${asset}\` }] }
    },
  })
}
`,
  )
  const result = await cli(
    ['--no-extensions', '-e', extPath, '--mode', 'json', 'run bundle probe'],
    {
      model: 'faux:probe.json',
      files: {
        'probe.json': JSON.stringify({
          responses: [
            {
              toolCalls: [
                { name: 'runtime-host_bundle_probe', input: { label: 's1b' } },
              ],
            },
            { text: 'bundled ok' },
          ],
        }),
      },
    },
  )
  expect(result.code).toBe(0)
  expect(result.stderr).not.toContain('Failed to load')
  expect(result.stderr).not.toContain('Cannot find module')
  expect(result.stdout).toContain('EXT_OK:s1b:sibling-asset-ok')
})
