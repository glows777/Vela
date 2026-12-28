import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { Page } from 'playwright'
import {
  captureTerminalFailure,
  type LiveRun,
  managedScript,
  startCore,
} from './verify-electron-harness.ts'
import {
  finishedCodexResume,
  sharedCodex,
  withPtySamples,
} from './verify-herdr-codex.ts'
import { providers, tail } from './verify-herdr-providers.ts'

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
    assert.doesNotMatch(screen, /\uFFFD|Showing live terminal/)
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
      await captureTerminalFailure(page, evidence, engine, list, hc)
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
      await captureTerminalFailure(page, evidence, 'shared', list, hc, {
        scale: 'css',
      })
    }
    codex.finishedResume = finished
    try {
      await finishedCodexResume(page, run, hc, list, finished)
      finished.status = 'PASS'
    } catch (error) {
      console.error(error)
      codex.status = 'FAIL'
      Object.assign(finished, { status: 'FAIL', reason: String(error) })
      await captureTerminalFailure(
        page,
        evidence,
        'finished-resume',
        list,
        hc,
        { scale: 'css' },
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
