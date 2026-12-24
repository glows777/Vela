import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Page } from 'playwright'
import { type LiveRun, managedScript } from './verify-surfaces-live.ts'

const engines = ['codex', 'pi', 'vela', 'claude', 'agy'] as const
type Engine = (typeof engines)[number]
type Result = {
  status: 'NOT RUN' | 'PASS' | 'FAIL' | 'BLOCKED'
  binary: string | null
  reason?: string
  binding?: unknown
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

async function providers(
  { scratch, env, defer, report }: LiveRun,
  work: string,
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
        await request.arrayBuffer()
        return responses(answer(path.split('/')[1]!))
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

function alive(pid: number) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false
    throw error
  }
}
async function waitForExit(pid: number) {
  const deadline = Date.now() + 5000
  while (alive(pid) && Date.now() < deadline) await Bun.sleep(50)
  assert(!alive(pid), `Isolated process ${pid} still running`)
}

async function stopCodex(home: string) {
  for (const file of new Bun.Glob('**/app-server.pid').scanSync({
    cwd: home,
    absolute: true,
    dot: true,
  })) {
    const pid = Number((await readFile(file, 'utf8')).trim())
    assert(Number.isSafeInteger(pid) && pid > 1, `Invalid PID in ${file}`)
    if (!alive(pid)) continue
    const command = execFileSync('ps', ['-p', String(pid), '-o', 'command='], {
      encoding: 'utf8',
    })
    assert(
      /codex.*app-server/.test(command),
      `Unexpected app-server PID ${pid}`,
    )
    process.kill(pid, 'SIGTERM')
    await waitForExit(pid)
  }
}

type Terminal = {
  address: string
  state: string
  pid: number
  argv: string[]
  cols: number
  rows: number
}
function startCore(
  { env, report, defer, scratch }: LiveRun,
  work: string,
  binary: string,
) {
  const socket = join(scratch, 'hc.sock')
  env.HC_SOCKET = socket
  env.VELA_HERDR_SOCKET = socket
  const hc = (...args: string[]) =>
    execFileSync(binary, args, {
      cwd: work,
      env,
      encoding: 'utf8',
      timeout: 10000,
    })
  const list = (): Terminal[] =>
    JSON.parse(hc('ls', '--all')).terminals.map(
      ({ address }: { address: string }) => JSON.parse(hc('get', address)),
    )
  const core = JSON.parse(hc('server', 'start'))
  report.core = { binary, socket, pid: core.pid, version: core.version }
  defer(async () => {
    // Even a status probe can restart hc. Only poll the owned PID after stop.
    hc('server', 'stop')
    await waitForExit(core.pid)
    assert(!existsSync(socket), 'Isolated hc socket did not close')
  })
  defer(() => stopCodex(env.CODEX_HOME!))
  defer(async () => {
    const pids = []
    for (const terminal of list()) {
      if (terminal.state === 'live') {
        pids.push(terminal.pid)
        hc('kill', terminal.address)
      }
    }
    for (const pid of pids) await waitForExit(pid)
    for (const terminal of list()) hc('rm', terminal.address)
    assert.equal(list().length, 0, 'Leaked Herdr terminals')
  })
  assert(existsSync(socket))
  assert.equal(list().length, 0, 'Expected a fresh hc daemon')
  return { list, hc }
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
      const stats = await toggle(page, address, marker, async (step) => {
        await page.screenshot({
          path: join(evidence, `${engine}-terminal-${step}.png`),
          scale: 'css',
        })
        if (step === 'after') await snapshot(`${engine}-terminal`)
      })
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
  if (engines.some((e) => results[e].status === 'FAIL'))
    throw Error('Herdr journey failed. Inspect engine evidence.')
  if (
    results.codex.status !== 'PASS' ||
    (results.vela.status !== 'PASS' && results.pi.status !== 'PASS')
  )
    report.status = 'BLOCKED'
  else if (engines.some((e) => results[e].status === 'BLOCKED'))
    report.status = 'PARTIAL'
}

if (import.meta.main) await managedScript('verify-herdr-live')(herdr)
