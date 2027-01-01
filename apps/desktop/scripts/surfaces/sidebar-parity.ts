/**
 * Pack A sidebar status-mark parity suite (`blocked` / `working` / `thinking` / `idle`)
 * comparing Projects vs Agents rows across Light and Dark Mono themes.
 */

import assert from 'node:assert/strict'
import type { Page } from 'playwright'
import { PRESET_TOKEN_OVERRIDES } from '../../src/shared/theme-palette-tokens.ts'
import type { LiveRun, startCore } from '../verify-electron-harness.ts'

export async function verifySidebarStatusMarkParity(
  page: Page,
  core: NonNullable<ReturnType<typeof startCore>>,
  repoDir: string,
  idleProjectSlug: string,
  report: LiveRun['report'],
  snapshot: LiveRun['snapshot'],
  defer: LiveRun['defer'],
): Promise<void> {
  const createdTerminals: string[] = []
  const spawnOscTerminal = (oscPayload: string, labels: string[]): string => {
    const script = `printf '\\033]7501;${oscPayload}\\033\\\\' && exec cat`
    const { address } = JSON.parse(
      core.hc(
        'run',
        '--bg',
        '--no-parent',
        '--cwd',
        repoDir,
        '--',
        '/bin/sh',
        '-c',
        script,
      ),
    ) as { address: string }
    createdTerminals.push(address)
    if (labels.length > 0) core.hc('label', address, ...labels)
    return address
  }

  try {
    const b64 = (text: string) => Buffer.from(text, 'utf8').toString('base64')
    const specs = [
      {
        state: 'blocked' as const,
        osc: `state=blocked:kind=permission:msg=${b64('Allow?')}:app=claude`,
        agentTitle: 'Agent Blocked',
        projectName: 'Alpha Blocked',
        expectedSize: 13,
      },
      {
        state: 'working' as const,
        osc: `state=working:kind=command:msg=${b64('Running tests')}:app=codex`,
        agentTitle: 'Agent Working',
        projectName: 'Beta Working',
        expectedSize: 13,
      },
      {
        state: 'thinking' as const,
        osc: 'state=working:app=agy',
        agentTitle: 'Agent Thinking',
        projectName: 'Delta Thinking',
        expectedSize: 12,
      },
    ]

    const agentAddrs: Record<string, string> = {}
    const projectSlugs: Record<string, string> = {}

    for (const spec of specs) {
      agentAddrs[spec.state] = spawnOscTerminal(spec.osc, [
        'vela.gui=1',
        `vela.title=${spec.agentTitle}`,
        'herdr.space=sp-parity',
      ])
      const proj = await page.evaluate(
        async ({ name, path }) =>
          window.vela.projects.createProject({
            name,
            goal: 'Pack A sidebar parity',
            repos: [{ id: 'r1', path, machine: null, defaultBranch: 'main' }],
          }),
        { name: spec.projectName, path: repoDir },
      )
      projectSlugs[spec.state] = proj.slug
      const projTermAddr = spawnOscTerminal(spec.osc, ['vela.gui=1'])
      await page.evaluate(
        async ({ slug, addr, title }) =>
          window.vela.projects.adoptTerminal({
            projectSlug: slug,
            terminalAddress: addr,
            title,
          }),
        {
          slug: proj.slug,
          addr: projTermAddr,
          title: `${spec.projectName} Th`,
        },
      )
    }

    await page
      .getByLabel('Sidebar')
      .getByRole('button', { name: 'Home', exact: true })
      .click()

    for (const spec of specs) {
      await page
        .locator(
          `[data-sidebar-project="${projectSlugs[spec.state]}"][data-project-status-mark="${spec.state}"] [data-status-mark="${spec.state}"]`,
        )
        .waitFor({ timeout: 15_000 })
      await page
        .locator(
          `[data-herdr-row="${agentAddrs[spec.state]}"] [data-agent-status="${spec.state}"] [data-status-mark="${spec.state}"]`,
        )
        .waitFor({ timeout: 15_000 })
    }
    await page
      .locator(
        `[data-sidebar-project="${idleProjectSlug}"][data-project-status-mark="idle"]`,
      )
      .waitFor({ timeout: 10_000 })

    const parityByTheme: Record<string, unknown> = {}
    for (const theme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme: theme })
      await page.waitForFunction(
        (expected) =>
          getComputedStyle(document.documentElement)
            .getPropertyValue('--vela-ink')
            .trim() === expected,
        PRESET_TOKEN_OVERRIDES.mono[theme]['vela-ink'],
      )

      const measured = await page.evaluate(
        ({ slugs, addrs, idleSlug }) => {
          const measureMark = (btn: HTMLElement | null) => {
            if (!btn) return null
            const mark = btn.querySelector<HTMLElement>('[data-status-mark]')
            if (!mark) return null
            const visual = mark.querySelector<HTMLElement | SVGElement>(
              'svg, .vela-thinking-mark',
            )
            // Measure the untransformed [data-status-mark] inline-flex wrapper rather than
            // the inner spinning <svg>, whose rotated bounding box varies 13..18px mid-frame.
            const rect = mark.getBoundingClientRect()
            const colorSource =
              mark.querySelector<HTMLElement>('.vela-thinking-mark') ?? mark
            return {
              state: mark.getAttribute('data-status-mark'),
              hasVisual: Boolean(visual),
              width: Math.round(rect.width),
              height: Math.round(rect.height),
              color: getComputedStyle(colorSource).color,
              overflowPx: Math.max(0, btn.scrollWidth - btn.clientWidth),
            }
          }
          const sidebarPanel = document.querySelector<HTMLElement>(
            '.vela-sidebar-panel',
          )
          const projectsSection = document.querySelector<HTMLElement>(
            '[data-sidebar-projects="true"]',
          )
          const idleBtn = document.querySelector<HTMLElement>(
            `[data-sidebar-project="${idleSlug}"]`,
          )
          const pairs: Record<
            string,
            {
              project: ReturnType<typeof measureMark>
              agent: ReturnType<typeof measureMark>
            }
          > = {}
          for (const state of ['blocked', 'working', 'thinking'] as const) {
            pairs[state] = {
              project: measureMark(
                document.querySelector<HTMLElement>(
                  `[data-sidebar-project="${slugs[state]}"]`,
                ),
              ),
              agent: measureMark(
                document.querySelector<HTMLElement>(
                  `[data-herdr-row="${addrs[state]}"] button`,
                ),
              ),
            }
          }
          return {
            pairs,
            idleHasMark: Boolean(idleBtn?.querySelector('[data-status-mark]')),
            legacyCount: document.querySelectorAll(
              '[data-project-waiting-badge], [data-project-working-dot]',
            ).length,
            sidebarOverflowPx: sidebarPanel
              ? Math.max(0, sidebarPanel.scrollWidth - sidebarPanel.clientWidth)
              : -1,
            projectsSectionOverflowPx: projectsSection
              ? Math.max(
                  0,
                  projectsSection.scrollWidth - projectsSection.clientWidth,
                )
              : -1,
          }
        },
        { slugs: projectSlugs, addrs: agentAddrs, idleSlug: idleProjectSlug },
      )

      assert.equal(
        measured.legacyCount,
        0,
        `Legacy project badge/dot found in ${theme}`,
      )
      assert.equal(
        measured.idleHasMark,
        false,
        `Idle project must not render a status mark in ${theme}`,
      )
      assert(
        measured.sidebarOverflowPx <= 1,
        `Sidebar overflow in ${theme}: ${measured.sidebarOverflowPx}px`,
      )
      for (const spec of specs) {
        const pair = measured.pairs[spec.state]!
        assert(pair.project && pair.agent, `Missing ${spec.state} in ${theme}`)
        assert(pair.project.hasVisual && pair.agent.hasVisual)
        assert.equal(pair.project.state, spec.state)
        assert.equal(pair.agent.state, spec.state)
        assert.equal(pair.project.width, spec.expectedSize)
        assert.equal(pair.agent.width, spec.expectedSize)
        assert.equal(pair.project.height, spec.expectedSize)
        assert.equal(pair.agent.height, spec.expectedSize)
        assert.equal(
          pair.project.color,
          pair.agent.color,
          `Color mismatch for ${spec.state} in ${theme}: project=${pair.project.color} agent=${pair.agent.color}`,
        )
        assert(pair.project.overflowPx <= 1)
        assert(pair.agent.overflowPx <= 1)
      }
      parityByTheme[theme] = measured
    }

    await page.emulateMedia({ colorScheme: null })
    await snapshot('sidebar-pack-a')
    report.sidebarStatusMarkParity = parityByTheme
  } finally {
    const cleanupFailures: string[] = []
    for (const addr of createdTerminals) {
      try {
        core.hc('kill', addr)
      } catch (error) {
        cleanupFailures.push(`kill ${addr}: ${String(error)}`)
      }
    }
    if (cleanupFailures.length > 0) {
      const failure = new Error(
        `sidebarStatusMarkParity terminal cleanup failed: ${cleanupFailures.join('; ')}`,
      )
      defer(async () => {
        throw failure
      })
    }
  }
}
