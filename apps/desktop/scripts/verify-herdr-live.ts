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
import type { Page } from 'playwright'
import {
  alive,
  type CoreRun,
  type LiveRun,
  managedScript,
  startCore,
  waitForExit,
} from './verify-surfaces-live.ts'

const engines = ['codex', 'pi', 'vela', 'claude', 'agy'] as const
type Engine = (typeof engines)[number]
type Result = {
  status: 'NOT RUN' | 'PASS' | 'FAIL' | 'BLOCKED'
  binary: string | null
  reason?: string
  binding?: unknown
  freshGui?: string
  sharedDaemon?: Record<string, unknown>
  finishedResume?: Record<string, unknown>
  ptySamples?: unknown
  unboundFrames?: number
  terminal?: unknown
}
const labels = { codex: 'Codex (codex)', pi: 'pi', vela: 'Vela CLI (vela)' }
const tail = (engine: string) => `${engine} live answer`
const answer = (engine: string) =>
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

async function ownedCodexPid(file: string, home: string) {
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

async function watchSize(
  page: Page,
  address: string,
  cols: number,
  rows: number,
) {
  return page.evaluateHandle(
    async ({ address, cols, rows }) => {
      const stats = {
        samples: 0,
        changes: [] as number[][],
        notifications: false,
      }
      const check = (size: { cols: number; rows: number }) => {
        stats.samples++
        if (size.cols !== cols || size.rows !== rows)
          stats.changes.push([size.cols, size.rows])
      }
      // A read-only attach sees the actual PTY resize stream even while Chat hides xterm.
      const handle = await window.vela.herdr.attach(
        {
          terminal: address,
          observe: true,
          cols,
          rows,
          resizeNotifications: true,
          history: 0,
        },
        (event) => {
          if (event.type === 'resize') check(event)
        },
      )
      stats.notifications = handle.resizeNotifications
      check(handle.terminal)
      let running = true
      const poll = async () => {
        while (running) {
          check(await window.vela.herdr.get(address))
          await new Promise<void>((resolve) =>
            requestAnimationFrame(() => resolve()),
          )
        }
      }
      const sampling = poll()
      return async () => {
        running = false
        try {
          await sampling
        } finally {
          await handle.close()
        }
        return stats
      }
    },
    { address, cols, rows },
  )
}

// Sample the PTY size on every frame while fn switches views.
async function withPtySamples<T>(
  page: Page,
  address: string,
  size: { cols: number; rows: number },
  record: (stats: unknown) => void,
  fn: () => Promise<T>,
) {
  const sizes = await watchSize(page, address, size.cols, size.rows)
  let done = false
  try {
    const value = await fn()
    done = true
    return value
  } finally {
    const observed = await sizes
      .evaluate((stop) => stop())
      .catch((error) => {
        if (done) throw error
        return null
      })
    if (observed) {
      record(observed)
      if (done) {
        assert(observed.samples > 2, 'No continuous PTY samples')
        assert.deepEqual(observed.changes, [], 'PTY changed while switching')
      }
    }
  }
}

async function toggle(
  page: Page,
  address: string,
  marker: string,
  capture: (step: string) => Promise<void>,
) {
  const mode = (value: string) =>
    page.locator(`label:has(input[type=radio][value="${value}"])`)
  const pane = page.locator(
    `[data-terminal-address="${address}"][data-terminal-visible=true][data-terminal-status=attached]`,
  )
  const rows = pane.locator('.xterm-rows')
  await mode('terminal').click()
  await rows.waitFor()
  await page.waitForFunction(
    ({ address, marker }) =>
      document
        .querySelector(`[data-terminal-address="${address}"] .xterm-rows`)
        ?.textContent?.replace(/\s+/g, '')
        .includes(marker.replace(/\s+/g, '')),
    { address, marker },
  )
  // Leave the reader partway through a real, overflowing PTY. A bottom-only
  // comparison misses both a reset to the prompt and a hidden first paint.
  const line = await rows.evaluateHandle((rows, marker) => {
    const row = [...rows.children].find((row) =>
      row.textContent?.replace(/\s+/g, '').includes(marker.replace(/\s+/g, '')),
    )
    if (!row) throw Error('Missing answer in rendered xterm rows')
    return row
  }, marker)
  const rect = await rows.boundingBox()
  assert(rect && rect.width > 0 && rect.height > 0)
  async function roundTrip(scrolled: boolean) {
    const samples = await pane.evaluateHandle(
      (el, { line, marker, scrolled }) => {
        const wrap = el.querySelector<HTMLElement>('[data-terminal-fitted]')!
        const slider = el.querySelector<HTMLElement>(
          '.scrollbar.vertical .slider',
        )
        const rows = el.querySelector<HTMLElement>('.xterm-rows')!
        const sample = {
          frames: 0,
          returned: 0,
          hidden: 0,
          rescroll: 0,
          frame: 0,
          scrollTop: wrap.scrollTop,
          scrollHeight: wrap.scrollHeight,
          scrollLeft: wrap.scrollLeft,
          rowY: line.getBoundingClientRect().y,
          clientHeight: wrap.clientHeight,
          top: slider?.style.top,
          rows: rows.children.length,
          shifted: null as null | number[],
        }
        const tick = () => {
          if (el.getAttribute('data-terminal-visible') === 'true') {
            sample.frames++
            if (sample.hidden) sample.returned++
            if (
              Math.abs(wrap.scrollTop - sample.scrollTop) > 1 ||
              Math.abs(wrap.scrollLeft - sample.scrollLeft) > 1 ||
              Math.abs(line.getBoundingClientRect().y - sample.rowY) > 1 ||
              !rows.textContent
                ?.replace(/\s+/g, '')
                .includes(marker.replace(/\s+/g, '')) ||
              rows.children.length !== sample.rows ||
              slider?.style.top !== sample.top
            ) {
              sample.shifted ??= [
                wrap.scrollTop,
                wrap.scrollLeft,
                line.getBoundingClientRect().y,
              ]
              sample.rescroll++
            }
          } else sample.hidden++
          sample.frame = requestAnimationFrame(tick)
        }
        const viewport = wrap.getBoundingClientRect()
        if (
          scrolled &&
          (sample.rowY < viewport.top ||
            line.getBoundingClientRect().bottom > viewport.bottom)
        )
          throw Error('Terminal answer outside visible viewport')
        tick()
        return sample
      },
      { line, marker, scrolled },
    )
    await mode('chat').click()
    await page
      .locator('[data-role="assistant"]')
      .filter({ hasText: marker })
      .waitFor()
    await mode('terminal').click()
    await rows.waitFor()
    await page.waitForFunction((sample) => sample.returned > 8, samples)
    const result = await samples.evaluate(({ frame, ...stats }) => {
      cancelAnimationFrame(frame)
      return stats
    })
    const screen = await rows.innerText()
    assert(!screen.includes('\x1b'), 'Escape sequence visible in terminal')
    assert.doesNotMatch(screen, /�|Showing live terminal/)
    return result
  }
  const initial = await roundTrip(false)
  const bounds = await pane.locator('[data-terminal-fitted]').boundingBox()
  assert(bounds)
  const center = bounds.y + bounds.height / 2
  const delta =
    (await line.evaluate((el) => el.getBoundingClientRect().y)) - center
  await page.mouse.move(bounds.x + 3, center)
  await page.mouse.wheel(0, Math.round(delta))
  await page.waitForFunction(
    ({ line, center }) =>
      Math.abs(line.getBoundingClientRect().y - center) < 30,
    { line, center },
    { timeout: 5000 },
  )
  await capture('before')
  const history = await roundTrip(true)
  await capture('after')
  await mode('chat').click()
  await page
    .locator('[data-role="assistant"]')
    .filter({ hasText: marker })
    .waitFor()
  return { initial, history, rect }
}

async function launchEngine(
  page: Page,
  engine: keyof typeof labels,
  work: string,
) {
  await page.getByRole('button', { name: 'New agent', exact: true }).click()
  const dialog = page.getByRole('dialog')
  await dialog.locator('#new-agent-engine').click()
  await page.getByRole('option', { name: labels[engine], exact: true }).click()
  if (!(await dialog.locator('#new-agent-folder').count())) {
    await dialog.locator('#new-agent-space').click()
    await page.getByRole('option', { name: /New space/ }).click()
  }
  await dialog.locator('#new-agent-folder').fill(work)
  const bypass = dialog.locator(
    '#new-agent-bypass-permissions[aria-checked=true]',
  )
  if (await bypass.count()) await bypass.click()
  await dialog.locator('#new-agent-message').fill(`Run the ${engine} preview`)
  await dialog.getByRole('button', { name: 'Launch agent' }).click()
}

// Two TUIs share one managed app-server, which holds every writer lock. Each
// Chat must follow its own terminal, including after /new and /resume (#1178).
async function sharedCodex(
  page: Page,
  run: LiveRun,
  hc: (...args: string[]) => string,
  result: Record<string, unknown>,
) {
  const home = run.env.CODEX_HOME!
  const daemon = join(home, 'app-server-daemon/daemon.pid')
  const known: string[] = []
  const steps: unknown[] = []
  result.steps = steps
  async function until(what: string, ok: () => boolean) {
    const deadline = Date.now() + 25000
    while (!ok()) {
      assert(Date.now() < deadline, `Timed out waiting for ${what}`)
      await Bun.sleep(150)
    }
  }
  // The TUI footer names the current thread once it has a prompt.
  const footer = (address: string) =>
    hc('read', address)
      .split('\n')
      .findLast((line) => line.includes('gpt-5.4 default · '))
      ?.trim() ?? ''
  async function replied(address: string, key: string) {
    await until(`${key} reply in ${address}`, () =>
      hc('read', address).includes(tail(key)),
    )
    const pid = await ownedCodexPid(daemon, home)
    assert(pid, 'Expected a live shared Codex app-server')
    result.pid ??= pid
    assert.equal(pid, result.pid, 'Codex clients did not share one daemon')
  }
  async function start(key: string) {
    const { address } = JSON.parse(
      hc('run', '--bg', '--no-parent', '--', 'codex', '--no-alt-screen', key),
    )
    await replied(address, key)
    return address as string
  }
  async function check(
    step: string,
    address: string,
    key: string,
    others: string[],
    sessionId?: string,
  ) {
    await page
      .locator(`button[data-agent-status][title$="(${address})"]`)
      .click()
    const marker = tail(key)
    const deadline = Date.now() + 15000
    for (;;) {
      const state = await page.evaluate(
        (address) => window.vela.herdr.getTranscript(address),
        address,
      )
      const { binding, messages } = state
      const crossed = others.filter((other) =>
        messages.some((m) => m.text.includes(tail(other))),
      )
      let problem: string | undefined
      if (binding.kind !== 'file') problem = JSON.stringify(binding)
      else if (crossed.length) problem = `cross-bound to ${crossed.join(', ')}`
      else if (sessionId && binding.sessionId !== sessionId)
        problem = `bound to ${binding.sessionId}, expected ${sessionId}`
      else if (
        !messages.some((m) => m.role === 'assistant' && m.text.includes(marker))
      )
        problem = `no ${key} reply in ${binding.sessionId}`
      if (problem && Date.now() < deadline) {
        await Bun.sleep(200)
        continue
      }
      steps.push({ step, address, key, binding, problem })
      await page.screenshot({
        path: join(run.evidence, `shared-${step}-${address}.png`),
        scale: 'css',
      })
      if (problem || binding.kind !== 'file') {
        known.push(`${step} ${address} (${key}): ${problem}`)
        return
      }
      assert.equal(binding.engine, 'codex')
      assert.notEqual(binding.source, 'manual')
      await page
        .locator(`[data-herdr-terminal="${address}"] [data-role="assistant"]`)
        .filter({ hasText: marker })
        .waitFor({ timeout: 15000 })
      return binding.sessionId
    }
  }
  const [one, two, three] = [
    'shared-probe-1',
    'shared-probe-2',
    'shared-probe-3',
  ]
  const a = await start(one!)
  const b = await start(two!)
  const first = await check('initial', a, one!, [two!])
  const second = await check('initial', b, two!, [one!])
  await check('revisit', a, one!, [two!], first)
  // Move the second terminal to a new thread, then /resume its first thread.
  hc('send', b, '/new')
  await until(`/new in ${b}`, () => {
    const line = footer(b)
    return line !== '' && !line.includes(two!)
  })
  hc('send', b, three!)
  await replied(b, three!)
  await check('new', b, three!, [one!, two!])
  hc('send', b, '/resume')
  await until(`/resume picker in ${b}`, () =>
    hc('read', b).includes('Resume a previous session'),
  )
  hc('send', b, two!)
  await until(`/resume ${two} in ${b}`, () => footer(b).endsWith(`· ${two}`))
  await check('resume', b, two!, [one!, three!], second)
  await check('revisit', a, one!, [two!, three!], first)
  if (first && second) assert.notEqual(first, second)
  // An unbound terminal has no Chat view to switch from. The last check left
  // terminal A selected, so the PTY is sampled there.
  if (known.length) result.ptySamples = 'NOT RUN: binding failed'
  else await switchViews(page, hc, a, tail(one!), result)
  return known
}

// The first Terminal view fits the PTY to the pane. Later switches keep it.
async function switchViews(
  page: Page,
  hc: (...args: string[]) => string,
  address: string,
  marker: string,
  result: Record<string, unknown>,
) {
  const mode = (value: string) =>
    page.locator(`label:has(input[type=radio][value="${value}"])`)
  const rows = page.locator(
    `[data-terminal-address="${address}"][data-terminal-visible=true][data-terminal-status=attached] .xterm-rows`,
  )
  const chat = page
    .locator(`[data-herdr-terminal="${address}"] [data-role="assistant"]`)
    .filter({ hasText: marker })
  await mode('terminal').click()
  await rows.waitFor()
  const deadline = Date.now() + 10000
  let size = { cols: 0, rows: 0 }
  for (let stable = 0; stable < 3; ) {
    assert(Date.now() < deadline, 'Terminal size never settled')
    await Bun.sleep(200)
    const next = JSON.parse(hc('get', address))
    const same = next.cols === size.cols && next.rows === size.rows
    stable = same ? stable + 1 : 0
    size = { cols: next.cols, rows: next.rows }
  }
  result.pty = size
  await withPtySamples(
    page,
    address,
    size,
    (observed) => {
      result.ptySamples = observed
    },
    async () => {
      for (let i = 0; i < 3; i++) {
        await mode('chat').click()
        await chat.waitFor()
        await mode('terminal').click()
        await rows.waitFor()
      }
      await mode('chat').click()
      await chat.waitFor()
    },
  )
}

async function herdr(run: LiveRun) {
  const { scratch, env, report, snapshot, evidence } = run
  const results = {} as Record<Engine, Result>
  const hcBinary = Bun.which('hc')
  report.engines = results
  for (const engine of engines) {
    const binary = Bun.which(engine)
    const reason = !hcBinary
      ? 'hc missing'
      : !binary
        ? `${engine} missing`
        : engine === 'agy' || engine === 'claude'
          ? 'No isolated login'
          : undefined
    results[engine] = { binary, status: reason ? 'BLOCKED' : 'NOT RUN', reason }
  }
  if (!hcBinary) {
    report.status = 'BLOCKED'
    return
  }
  const work = join(scratch, 'project')
  await mkdir(work)
  const requests = await providers(run, work)
  const { list, hc } = startCore(run, work, hcBinary)
  const page = await run.launch()
  await page.waitForFunction(async (socket) => {
    const snap = await window.vela.herdr.getSnapshot()
    return snap.connection === 'connected' && snap.socketPath === socket
  }, env.HC_SOCKET)
  for (const engine of ['codex', 'pi', 'vela'] as const) {
    const result = results[engine]
    if (result.status === 'BLOCKED') continue
    console.log(`Launching ${engine}`)
    const banner = await page.evaluateHandle(() => {
      const sample = { count: 0, frame: 0 }
      function tick() {
        if (
          document.body.innerText.includes('could not be bound automatically')
        )
          sample.count++
        sample.frame = requestAnimationFrame(tick)
      }
      tick()
      return sample
    })
    try {
      await launchEngine(page, engine, work)
      const marker = tail(engine)
      await page
        .locator('[data-role="assistant"]')
        .filter({ hasText: marker })
        .waitFor({ timeout: 25000 })
      const terminal = list().find((t) => t.argv[0] === engine)
      assert(terminal && terminal.state === 'live', JSON.stringify(list()))
      if (engine === 'codex') assert(terminal.argv.includes('--no-daemon'))
      const { address } = terminal
      const state = await page.evaluate(
        (address) => window.vela.herdr.getTranscript(address),
        address,
      )
      result.binding = state.binding
      assert(state.binding.kind === 'file' || state.binding.kind === 'vela-rpc')
      assert.equal(state.binding.engine, engine)
      assert.notEqual(state.binding.source, 'manual')
      assert(
        state.messages.some(
          (m) => m.role === 'assistant' && m.text.includes(marker),
        ),
      )
      if (engine !== 'vela')
        assert(requests.includes(`POST /${engine}/responses`))
      await snapshot(`${engine}-chat`)
      const stats = await withPtySamples(
        page,
        address,
        terminal,
        (observed) => {
          result.ptySamples = observed
        },
        () =>
          toggle(page, address, marker, async (step) => {
            await page.screenshot({
              path: join(evidence, `${engine}-terminal-${step}.png`),
              scale: 'css',
            })
            if (step === 'after') await snapshot(`${engine}-terminal`)
          }),
      )
      const after = list().find((t) => t.address === address)
      const pty = [terminal.cols, terminal.rows]
      result.terminal = { ...stats, pty }
      assert.deepEqual([after?.cols, after?.rows], pty, 'PTY resized')
      for (const sample of [stats.initial, stats.history]) {
        assert.equal(
          sample.rescroll,
          0,
          `Terminal shifted from ${sample.scrollTop}px to ${sample.shifted?.[0]}px on return`,
        )
      }
      assert.equal(
        await banner.evaluate((s) => s.count),
        0,
        'Unexpected unbound fallback',
      )
      result.status = 'PASS'
    } catch (error) {
      result.status = 'FAIL'
      result.reason = String(error)
      console.error(error)
      await page.screenshot({ path: join(evidence, `${engine}-failed.png`) })
      await Bun.write(
        join(evidence, `${engine}.txt`),
        [
          await page.locator('body').ariaSnapshot(),
          ...list().map(
            (t) => `${JSON.stringify(t)}\n${hc('read', t.address)}`,
          ),
        ].join('\n'),
      )
    } finally {
      result.unboundFrames = await banner.evaluate(({ frame, count }) => {
        cancelAnimationFrame(frame)
        return count
      })
    }
  }
  const codex = results.codex
  codex.freshGui = codex.status
  const shared: Record<string, unknown> = { status: 'NOT RUN' }
  const finished: Record<string, unknown> = { status: 'NOT RUN' }
  if (codex.status !== 'BLOCKED') {
    codex.sharedDaemon = shared
    try {
      const known = await sharedCodex(page, run, hc, shared)
      shared.status = 'PASS'
      if (known.length) {
        const message = `#1178: ${known.join('; ')}`
        if (!process.argv.includes('--allow-known-1178')) throw Error(message)
        shared.status = 'DIAGNOSTIC'
        report.knownIssue = message
        console.warn(message)
      }
    } catch (error) {
      console.error(error)
      codex.status = 'FAIL'
      Object.assign(shared, { status: 'FAIL', reason: String(error) })
      await page.screenshot({
        path: join(evidence, 'shared-failed.png'),
        scale: 'css',
      })
      await Bun.write(
        join(evidence, 'shared.txt'),
        [
          await page.locator('body').ariaSnapshot(),
          ...list().map(
            (t) => `${JSON.stringify(t)}\n${hc('read', t.address)}`,
          ),
        ].join('\n'),
      )
    }
    codex.finishedResume = finished
    try {
      await finishedCodexResume(page, run, hc, list, finished)
      finished.status = 'PASS'
    } catch (error) {
      console.error(error)
      codex.status = 'FAIL'
      Object.assign(finished, { status: 'FAIL', reason: String(error) })
      await page.screenshot({
        path: join(evidence, 'finished-resume-failed.png'),
        scale: 'css',
      })
      await Bun.write(
        join(evidence, 'finished-resume.txt'),
        [
          await page.locator('body').ariaSnapshot(),
          ...list().map(
            (t) => `${JSON.stringify(t)}\n${hc('read', t.address)}`,
          ),
        ].join('\n'),
      )
    }
  }
  if (engines.some((e) => results[e].status === 'FAIL'))
    throw Error('Herdr journey failed. Inspect engine evidence.')
  if (
    results.codex.status !== 'PASS' ||
    (results.vela.status !== 'PASS' && results.pi.status !== 'PASS')
  )
    report.status = 'BLOCKED'
  else if (shared.status === 'DIAGNOSTIC') report.status = 'DIAGNOSTIC'
  else if (engines.some((e) => results[e].status === 'BLOCKED'))
    report.status = 'PARTIAL'
}

if (import.meta.main) await managedScript('verify-herdr-live')(herdr)

// Unlabeled normal-exit Codex sessions must resume directly from Ctrl+K / ⌘K
// (both unwatched and watched-before-exit) and expose Resume session on the
// finished bar without manual Bind transcript, while finished shells stay read-only (#1186).
async function finishedCodexResume(
  page: Page,
  run: LiveRun,
  hc: (...args: string[]) => string,
  list: () => { address: string; state: string; argv: string[] }[],
  result: Record<string, unknown>,
) {
  const shortcut = process.platform === 'darwin' ? 'Meta+k' : 'Control+k'
  async function until<T>(
    what: string,
    probe: () => T | undefined | false,
    timeoutMs = 25000,
  ): Promise<T> {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const val = probe()
      if (val) return val
      assert(Date.now() < deadline, `Timed out waiting for ${what}`)
      await Bun.sleep(150)
    }
  }
  async function selectInPalette(query: string, optionText = 'Finished') {
    await page.keyboard.press(shortcut)
    const palette = page.locator('.vela-palette-content')
    await palette.waitFor({ timeout: 10000 })
    await palette.locator('input[role="combobox"]').fill(query)
    const option = palette
      .locator('[role="option"]')
      .filter({ hasText: optionText })
      .first()
    await option.waitFor({ timeout: 10000 })
    await option.click()
    await palette.waitFor({ state: 'detached', timeout: 10000 })
  }

  // 1. Unwatched Codex terminal exits normally via /quit with no vela.session label -> Ctrl+K resumes & deduplicates.
  const { address: mike } = JSON.parse(
    hc(
      'run',
      '--bg',
      '--no-parent',
      '--name',
      'codex-mike',
      '--',
      'codex',
      '--no-alt-screen',
      'finished-probe-1',
    ),
  ) as { address: string }
  await until(`finished-probe-1 reply in ${mike}`, () =>
    hc('read', mike).includes(tail('finished-probe-1')),
  )
  hc('send', mike, '/quit')
  const mikeFinished = await until(`${mike} finished`, () => {
    const info = JSON.parse(hc('get', mike)) as {
      state: string
      labels?: Record<string, string>
    }
    return info.state === 'finished' ? info : undefined
  })
  assert.equal(
    mikeFinished.labels?.['vela.session'],
    undefined,
    `Expected unwatched ${mike} to have no vela.session label`,
  )
  assert(
    hc('read', '--lines', '0', mike).includes('codex resume '),
    `Expected ${mike} finished screen to print codex resume <id>`,
  )

  const liveBeforeMike = new Set(
    list()
      .filter((t) => t.state === 'live')
      .map((t) => t.address),
  )
  await selectInPalette('codex-mike')
  const mikeResumed = await until(
    'live resumed terminal for codex-mike',
    () =>
      list().find((t) => t.state === 'live' && !liveBeforeMike.has(t.address))
        ?.address,
  )
  await page
    .locator(`[data-herdr-terminal="${mikeResumed}"] [data-role="assistant"]`)
    .filter({ hasText: tail('finished-probe-1') })
    .waitFor({ timeout: 20000 })
  assert.equal(
    await page.locator(`[data-herdr-finished-bar="${mike}"]`).count(),
    0,
    'Ctrl+K opened read-only finished page instead of resuming codex-mike',
  )
  assert(
    !(await page.evaluate(() =>
      document.body.innerText.includes('could not be bound automatically'),
    )),
    'Unexpected unbound banner after Ctrl+K resume of codex-mike',
  )
  await page.screenshot({
    path: join(run.evidence, 'finished-mike-resumed.png'),
    scale: 'css',
  })

  // Selecting the finished codex-mike row again in Ctrl+K must reuse the live tab.
  const liveCountAfterMike = list().filter((t) => t.state === 'live').length
  await selectInPalette('codex-mike')
  await page
    .locator(`[data-herdr-terminal="${mikeResumed}"] [data-role="assistant"]`)
    .filter({ hasText: tail('finished-probe-1') })
    .waitFor({ timeout: 10000 })
  assert.equal(
    list().filter((t) => t.state === 'live').length,
    liveCountAfterMike,
    'Second Ctrl+K on codex-mike spawned a duplicate live terminal',
  )

  // 2. Watched live Codex terminal exits via /quit -> finished page shows conversation + Resume session button.
  const { address: oscar } = JSON.parse(
    hc(
      'run',
      '--bg',
      '--no-parent',
      '--name',
      'codex-oscar',
      '--',
      'codex',
      '--no-alt-screen',
      'finished-probe-2',
    ),
  ) as { address: string }
  await until(`finished-probe-2 reply in ${oscar}`, () =>
    hc('read', oscar).includes(tail('finished-probe-2')),
  )
  await page.locator(`button[data-agent-status][title$="(${oscar})"]`).click()
  await page
    .locator(`[data-herdr-terminal="${oscar}"] [data-role="assistant"]`)
    .filter({ hasText: tail('finished-probe-2') })
    .waitFor({ timeout: 20000 })
  hc('send', oscar, '/quit')
  await until(`${oscar} finished`, () => {
    const info = JSON.parse(hc('get', oscar)) as { state: string }
    return info.state === 'finished'
  })
  const oscarBar = page.locator(`[data-herdr-finished-bar="${oscar}"]`)
  await oscarBar.waitFor({ timeout: 15000 })
  const oscarResumeBtn = oscarBar.getByRole('button', {
    name: 'Resume session',
    exact: true,
  })
  await oscarResumeBtn.waitFor({ timeout: 10000 })
  await page
    .locator(`[data-herdr-terminal="${oscar}"] [data-role="assistant"]`)
    .filter({ hasText: tail('finished-probe-2') })
    .waitFor({ timeout: 10000 })
  assert(
    !(await page.evaluate(() =>
      document.body.innerText.includes('could not be bound automatically'),
    )),
    'Unexpected unbound banner on finished watched codex-oscar page',
  )
  await page.screenshot({
    path: join(run.evidence, 'finished-oscar-bar.png'),
    scale: 'css',
  })

  const liveBeforeOscar = new Set(
    list()
      .filter((t) => t.state === 'live')
      .map((t) => t.address),
  )
  await oscarResumeBtn.click()
  const oscarResumed = await until(
    'live resumed terminal for codex-oscar',
    () =>
      list().find((t) => t.state === 'live' && !liveBeforeOscar.has(t.address))
        ?.address,
  )
  await page
    .locator(`[data-herdr-terminal="${oscarResumed}"] [data-role="assistant"]`)
    .filter({ hasText: tail('finished-probe-2') })
    .waitFor({ timeout: 20000 })
  await page.screenshot({
    path: join(run.evidence, 'finished-oscar-resumed.png'),
    scale: 'css',
  })

  // 3. Finished shell opens read-only finished page from Ctrl+K with no Resume session button and no new spawn.
  const { address: lima } = JSON.parse(
    hc(
      'run',
      '--bg',
      '--no-parent',
      '--name',
      'shell-lima',
      '--',
      'sh',
      '-c',
      'printf "SHELL_LIMA_DONE\\n"',
    ),
  ) as { address: string }
  await until(`${lima} finished`, () => {
    const info = JSON.parse(hc('get', lima)) as { state: string }
    return info.state === 'finished'
  })
  const liveBeforeLima = list()
    .filter((t) => t.state === 'live')
    .map((t) => t.address)
    .sort()
  await selectInPalette('shell-lima')
  const limaBar = page.locator(`[data-herdr-finished-bar="${lima}"]`)
  await limaBar.waitFor({ timeout: 10000 })
  assert.equal(
    await limaBar
      .getByRole('button', { name: 'Resume session', exact: true })
      .count(),
    0,
    'Finished shell unexpectedly rendered Resume session',
  )
  assert.deepEqual(
    list()
      .filter((t) => t.state === 'live')
      .map((t) => t.address)
      .sort(),
    liveBeforeLima,
    'Selecting finished shell in Ctrl+K unexpectedly spawned a new terminal',
  )
  await page.screenshot({
    path: join(run.evidence, 'finished-shell-lima.png'),
    scale: 'css',
  })
  Object.assign(result, {
    mike: { finished: mike, resumed: mikeResumed },
    oscar: { finished: oscar, resumed: oscarResumed },
    lima: { finished: lima, readOnly: true },
  })
}
