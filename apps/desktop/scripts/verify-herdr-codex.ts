import assert from 'node:assert/strict'
import { join } from 'node:path'
import type { Page } from 'playwright'
import type { LiveRun, Terminal } from './verify-electron-harness.ts'
import { ownedCodexPid, tail } from './verify-herdr-providers.ts'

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
export async function withPtySamples<T>(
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

// Two TUIs share one managed app-server, which holds every writer lock. Each
// Chat must follow its own terminal, including after /new and /resume (#1178).
export async function sharedCodex(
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

// Unlabeled normal-exit Codex sessions must resume directly from Ctrl+K / ⌘K
// (both unwatched and watched-before-exit) and expose Resume session on the
// finished bar without manual Bind transcript, while finished shells stay read-only (#1186).
export async function finishedCodexResume(
  page: Page,
  run: LiveRun,
  hc: (...args: string[]) => string,
  list: () => Terminal[],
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
