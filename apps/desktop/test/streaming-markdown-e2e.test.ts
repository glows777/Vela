import { expect, test } from 'bun:test'
import type { Page } from 'playwright'
import type { Event, Message, SettingsState } from '../src/shared/bridge.ts'
import {
  initialSettings,
  setupRendererHarness,
} from './renderer-test-harness.ts'
import {
  makeLocalSpaceDocs,
  makeSnapshot,
  makeTerminal,
  makeTranscriptState,
} from './support/fixtures.ts'
import { installHerdrUiBridge } from './support/herdr-ui-bridge.ts'

declare global {
  interface Window {
    __a3E2e?: {
      copied: string[]
      openedLinks: string[]
      savedCsvs: Array<{ csv: string; suggestedName?: string }>
      emit: (event: Event) => void
    }
  }
}

let page: Page
const { openRenderer } = setupRendererHarness((p) => {
  page = p
})

const A3_SHOWCASE_MARKDOWN = [
  'Paths ~/alpha/config and ~/beta/config stay intact while ~~removed~~ strikes.',
  '',
  'Summary before rule',
  '---',
  'After rule with `http://localhost:3000` and `curl http://localhost:3000`.',
  '',
  '| Item | Notes | Price |',
  '| --- | --- | ---: |',
  '| Vela, Desktop | Quoted "cell" | $5 |',
  '| Math | $E = mc^2$ | $10 |',
  '',
  '> [!NOTE]',
  '> Note alert body.',
  '',
  '> [!TIP]',
  '> Tip alert body.',
  '',
  '> [!IMPORTANT]',
  '> Important alert body.',
  '',
  '> [!WARNING]',
  '> Warning alert body.',
  '',
  '> [!CAUTION]',
  '> Caution alert body.',
  '',
  '<details ontoggle="alert(1)">',
  '<summary onclick="alert(2)"><script>alert(3)</script>Inspect trace</summary>',
  '',
  'Safe **disclosed** body with `<script>` stripped.',
  '',
  '<iframe src="https://evil.test"></iframe>',
  '</details>',
].join('\n')

test('Slice A3 real Electron 45 E2E: single-tilde, ExtDashRules, table Copy+CSV, 5 GitHub Alerts (Light/Dark/HC), CodeLink, and safe <details>', async () => {
  const messages: Message[] = [
    {
      id: 'u-a3',
      sessionId: 'sess-a3-1',
      role: 'user',
      text: 'Render A3 markdown showcase.',
      createdAt: '2026-12-25T04:00:00.000Z',
    },
    {
      id: 'a-a3',
      sessionId: 'sess-a3-1',
      role: 'assistant',
      text: A3_SHOWCASE_MARKDOWN,
      createdAt: '2026-12-25T04:00:01.000Z',
    },
  ]
  const herdrSnapshot = makeSnapshot(
    [
      makeTerminal('t-a3', {
        title: 'Slice A3 E2E',
        labels: { 'herdr.space': 'sp-a3', 'vela.title': 'Slice A3 E2E' },
        cwd: '/fixture/a3',
        rows: 36,
        keep: false,
        turn: 2,
        status: { state: 'idle', app: 'claude' },
        foreground: {
          pid: 1002,
          name: 'claude',
          argv: ['claude'],
          cwd: '/fixture/a3',
        },
        identity: 't-a3',
      }),
    ],
    {
      socketPath: '/tmp/herdr.sock',
      version: '0.1.23',
      coreName: 'herdr-core',
      features: ['v1'],
      herdrAppAvailable: true,
      docs: makeLocalSpaceDocs(['t-a3'], {
        spaceId: 'sp-a3',
        spaceName: 'Slice A3 E2E',
        folder: '/fixture/a3',
        tabId: 'tab-a3',
        tabName: '1',
      }),
    },
  )

  const script = await installHerdrUiBridge(
    page,
    {
      settings: initialSettings,
      snapshot: herdrSnapshot,
      transcripts: {
        't-a3': makeTranscriptState('t-a3', {
          binding: {
            kind: 'file',
            engine: 'claude',
            sessionId: 'sess-a3-1',
            source: 'label',
          },
          messages,
        }),
      },
    },
    () => {
      const tb = window.__velaTestBridge!
      const listeners = new Set<(event: Event) => void>()
      const copied: string[] = []
      const openedLinks: string[] = []
      const savedCsvs: Array<{ csv: string; suggestedName?: string }> = []
      const emit = (event: Event) => {
        for (const listener of listeners) listener(event)
      }
      window.__a3E2e = { copied, openedLinks, savedCsvs, emit }

      tb.patchBridge({
        savePreferences: async (patch: Partial<SettingsState>) => {
          const prev = tb.getSettings()
          const next: SettingsState = {
            ...prev,
            ...patch,
            resolvedLocale:
              patch.locale === 'zh-Hans'
                ? 'zh-Hans'
                : patch.locale === 'en'
                  ? 'en'
                  : prev.resolvedLocale,
          }
          tb.setSettings(next)
          emit({ type: 'settings', value: next })
          if (patch.locale) {
            emit({
              type: 'locale_changed',
              locale: patch.locale,
              resolvedLocale: next.resolvedLocale,
            })
          }
          return next
        },
        openMessageLink: async (url: string) => {
          openedLinks.push(url)
        },
        copyMessageCode: async (text: string) => {
          copied.push(text)
        },
        saveMessageTableCsv: async (input: {
          csv: string
          suggestedName?: string
        }) => {
          savedCsvs.push(input)
          return { saved: true, path: '/tmp/table.csv' }
        },
        onEvent: (listener: (event: Event) => void) => {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
      })
    },
  )

  const pageErrors: string[] = []
  const onPageError = (err: Error) => pageErrors.push(err.message)
  page.on('pageerror', onPageError)
  try {
    await openRenderer()
    await page
      .locator(
        'aside[aria-label="Sidebar"] button[title="Slice A3 E2E (t-a3)"]',
      )
      .click()
    await page.locator('[data-alert="caution"]').waitFor()
    expect(pageErrors).toEqual([])

    // 1. Single-tilde trap fixed & ExtDashRules renders <hr> instead of <h2>.
    const proseChecks = await page.evaluate(() => {
      const prose = document.querySelector('.vela-prose')!
      const dels = [...prose.querySelectorAll('del')].map(
        (el) => el.textContent,
      )
      const h2s = [...prose.querySelectorAll('h2')].map((el) => el.textContent)
      const hrs = prose.querySelectorAll('hr').length
      return {
        dels,
        h2s,
        hrs,
        hasPaths:
          prose.textContent?.includes('~/alpha/config') &&
          prose.textContent?.includes('~/beta/config'),
      }
    })
    expect(proseChecks).toEqual({
      dels: ['removed'],
      h2s: [],
      hrs: 1,
      hasPaths: true,
    })

    // 2. GFM Table hover Copy Markdown + Download CSV.
    const tableWrap = page.locator('.vela-table-wrap').first()
    await tableWrap.hover()
    await tableWrap.locator('[data-table-action="copy-markdown"]').click()
    await tableWrap.locator('[data-table-action="download-csv"]').click()
    const tableExport = await page.evaluate(() => ({
      copied: window.__a3E2e?.copied ?? [],
      savedCsvs: window.__a3E2e?.savedCsvs ?? [],
    }))
    expect(tableExport.copied).toHaveLength(1)
    expect(tableExport.copied[0]).toContain(
      '| Vela, Desktop | Quoted "cell" | $5 |',
    )
    expect(tableExport.savedCsvs).toHaveLength(1)
    expect(tableExport.savedCsvs[0]!.suggestedName).toBe('table.csv')
    expect(tableExport.savedCsvs[0]!.csv).toBe(
      'Item,Notes,Price\r\n"Vela, Desktop","Quoted ""cell""",$5\r\nMath,E = mc^2,$10\r\n',
    )

    // 3. All 5 GitHub Alerts across Light, Dark, and High-Contrast themes.
    for (const theme of ['light', 'dark', 'high-contrast'] as const) {
      await page.evaluate((t) => {
        document.documentElement.dataset.theme = t
      }, theme)
      const alertStyles = await page.evaluate(() =>
        ['note', 'tip', 'important', 'warning', 'caution'].map((kind) => {
          const el = document.querySelector<HTMLElement>(
            `[data-alert="${kind}"]`,
          )!
          const header = el.querySelector<HTMLElement>('.vela-alert-header')!
          const cs = getComputedStyle(el)
          const hcs = getComputedStyle(header)
          return {
            kind,
            text: header.textContent?.trim(),
            borderWidth: parseFloat(cs.borderLeftWidth),
            borderColor: cs.borderLeftColor,
            headerColor: hcs.color,
          }
        }),
      )
      expect(alertStyles.map((a) => a.text)).toEqual([
        'Note',
        'Tip',
        'Important',
        'Warning',
        'Caution',
      ])
      for (const a of alertStyles) {
        expect(a.borderWidth, `${theme}:${a.kind}`).toBeGreaterThanOrEqual(2.5)
        expect(a.borderColor, `${theme}:${a.kind}`).toBe(a.headerColor)
      }
    }

    // 4. CodeLink clickable inline-code URL preserves monospace & code ink color.
    const codeLink = page.locator('a[data-code-link="true"]').first()
    const codeLinkStyle = await codeLink.evaluate((el) => {
      const code = el.querySelector('code')!
      const prose = document.querySelector('.vela-prose')!
      return {
        href: el.getAttribute('href'),
        fontFamily: getComputedStyle(code).fontFamily,
        codeColor: getComputedStyle(code).color,
        proseColor: getComputedStyle(prose).color,
      }
    })
    expect(codeLinkStyle.href).toBe('http://localhost:3000/')
    expect(codeLinkStyle.fontFamily).toMatch(/mono|Menlo|Consolas/i)
    expect(codeLinkStyle.codeColor).toBe(codeLinkStyle.proseColor)
    await codeLink.click()
    expect(
      await page.evaluate(() => window.__a3E2e?.openedLinks ?? []),
    ).toEqual(['http://localhost:3000/'])

    // 5. Safe <details>/<summary> toggles cleanly and strips hostile HTML/handlers.
    const details = page.locator('details.vela-details').first()
    expect(await details.evaluate((el: HTMLDetailsElement) => el.open)).toBe(
      false,
    )
    await details.locator('summary').click()
    expect(await details.evaluate((el: HTMLDetailsElement) => el.open)).toBe(
      true,
    )
    const detailsSafety = await details.evaluate((el) => ({
      text: el.textContent ?? '',
      hasScript: el.querySelector('script') !== null,
      hasIframe: el.querySelector('iframe') !== null,
      hasOnAttr: [...el.attributes].some((a) => a.name.startsWith('on')),
      summaryOnAttr: [...el.querySelector('summary')!.attributes].some((a) =>
        a.name.startsWith('on'),
      ),
    }))
    expect(detailsSafety.text).toContain('Inspect trace')
    expect(detailsSafety.text).toContain('Safe disclosed body')
    expect(detailsSafety.hasScript).toBe(false)
    expect(detailsSafety.hasIframe).toBe(false)
    expect(detailsSafety.hasOnAttr).toBe(false)
    expect(detailsSafety.summaryOnAttr).toBe(false)
    await details.locator('summary').click()
    expect(await details.evaluate((el: HTMLDetailsElement) => el.open)).toBe(
      false,
    )
  } finally {
    page.off('pageerror', onPageError)
    await script.dispose()
  }
}, 40_000)

test('regression #1272: settled Collapsible, ThinkingBlock, rise-slot, and iui-slot keep wide unwrapped code constrained within chat column', async () => {
  const wideLine = `export const CASE_PROCESSING_VERY_LONG_ENDPOINT_PATH = "/api/${'segment-'.repeat(30)}end";`
  const longShellCmd = `cat extensions/cmb/package.json && cat extensions/cmb/tsconfig.json && rg -n "export function getOptionalText" ${'extensions/cmb/src/shared/'.repeat(6)}runtime.ts`
  const wideThinking = [
    'Weighing shared portal client contracts before writing the file.',
    '',
    '```ts',
    wideLine,
    '```',
  ].join('\n')

  const messages: Message[] = [
    {
      id: 'u-1272-1',
      sessionId: 'sess-1272',
      role: 'user',
      text: 'Inspect standalone thinking block',
      createdAt: '2026-12-28T03:00:00.000Z',
    },
    {
      id: 'a-1272-1',
      sessionId: 'sess-1272',
      role: 'assistant',
      text: 'Standalone thinking complete.',
      thinking: wideThinking,
      blocks: [
        { type: 'thinking', text: wideThinking },
        { type: 'text', text: 'Standalone thinking complete.' },
      ],
      createdAt: '2026-12-28T03:00:02.000Z',
    },
    {
      id: 'u-1272-2',
      sessionId: 'sess-1272',
      role: 'user',
      text: 'Run shell and draft client in step block',
      createdAt: '2026-12-28T03:00:10.000Z',
    },
    {
      id: 'a-1272-2',
      sessionId: 'sess-1272',
      role: 'assistant',
      text: '',
      thinking: wideThinking,
      tools: [
        {
          id: 'tool-shell-1272',
          name: 'Bash',
          input: { command: longShellCmd },
          output: '{"name":"cmb"}',
          status: 'done',
        },
      ],
      blocks: [
        { type: 'tool', id: 'tool-shell-1272' },
        { type: 'thinking', text: wideThinking },
      ],
      createdAt: '2026-12-28T03:00:12.000Z',
    },
  ]
  const herdrSnapshot = makeSnapshot(
    [
      makeTerminal('t-1272', {
        title: 'Overflow Guard',
        labels: { 'herdr.space': 'sp-1272', 'vela.title': 'Overflow Guard' },
        cwd: '/fixture/1272',
        pid: 1010,
        rows: 36,
        keep: false,
        turn: 2,
        status: { state: 'idle', app: 'claude' },
        foreground: {
          pid: 1011,
          name: 'claude',
          argv: ['claude'],
          cwd: '/fixture/1272',
        },
        identity: 't-1272',
      }),
    ],
    {
      socketPath: '/tmp/herdr.sock',
      version: '0.1.23',
      coreName: 'herdr-core',
      features: ['v1'],
      herdrAppAvailable: true,
      docs: makeLocalSpaceDocs(['t-1272'], {
        spaceId: 'sp-1272',
        spaceName: 'Overflow Guard',
        folder: '/fixture/1272',
        tabId: 'tab-1272',
        tabName: '1',
      }),
    },
  )

  const script = await installHerdrUiBridge(page, {
    settings: initialSettings,
    snapshot: herdrSnapshot,
    transcripts: {
      't-1272': makeTranscriptState('t-1272', {
        binding: {
          kind: 'file',
          engine: 'claude',
          sessionId: 'sess-1272',
          source: 'label',
        },
        messages,
      }),
    },
  })

  const pageErrors: string[] = []
  const onPageError = (err: Error) => pageErrors.push(err.message)
  page.on('pageerror', onPageError)
  try {
    await openRenderer()
    await page
      .locator(
        'aside[aria-label="Sidebar"] button[title="Overflow Guard (t-1272)"]',
      )
      .click()

    // 1. Settled ActivityStepBlock containing Bash ToolCard + thinking wide code block.
    await page
      .locator(
        '[data-step-block="true"] .vela-collapsible[data-open="true"][data-settled="true"]',
      )
      .waitFor()
    await page
      .locator('[data-step-block="true"] .vela-code-block pre')
      .waitFor()

    // 2. Expand standalone ThinkingBlock and wait for its Collapsible to settle.
    await page.locator('.vela-thinking-wrap > button').click()
    await page
      .locator(
        '.vela-thinking-wrap .vela-collapsible[data-open="true"][data-settled="true"]',
      )
      .waitFor()

    const audit = await page.evaluate((sampleWideLine) => {
      const conv = document.querySelector<HTMLElement>(
        'section[data-conversation-scroll="true"]',
      )!
      const convRect = conv.getBoundingClientRect()

      const stepBlock = document.querySelector<HTMLElement>(
        '[data-step-block="true"]',
      )!
      const stepCollapsible =
        stepBlock.querySelector<HTMLElement>('.vela-collapsible')!
      const stepCode = stepBlock.querySelector<HTMLElement>('.vela-code-block')!
      const stepWrapBtn = stepBlock.querySelector<HTMLElement>(
        '.vela-code-wrap-btn',
      )!
      const stepPre = stepCode.querySelector<HTMLElement>('pre')!
      const toolRow = stepBlock.querySelector<HTMLElement>(
        '[data-tool-name="Bash"] button',
      )!

      const thinkingWrap = document.querySelector<HTMLElement>(
        '.vela-thinking-wrap',
      )!
      const thinkingCollapsible =
        thinkingWrap.querySelector<HTMLElement>('.vela-collapsible')!
      const thinkingPre = thinkingWrap.querySelector<HTMLElement>(
        '.vela-code-block pre',
      )!

      // Probe sibling grid reveal wrappers (`.vela-iui-slot` & `.vela-rise-slot`)
      // inside the same transcript column without extra utility overrides.
      const article = stepBlock.closest<HTMLElement>('article')!
      const probeHost = document.createElement('div')
      probeHost.innerHTML = [
        '<div class="vela-iui-slot" data-settled="true"><div class="vela-iui-slot-inner"><pre style="white-space:pre;overflow-x:auto"></pre></div></div>',
        '<div class="vela-rise-slot"><div class="vela-rise-slot-inner"><pre style="white-space:pre;overflow-x:auto"></pre></div></div>',
      ].join('')
      const [iuiPre, risePre] = [
        ...probeHost.querySelectorAll<HTMLElement>('pre'),
      ]
      iuiPre!.textContent = sampleWideLine
      risePre!.textContent = sampleWideLine
      article.appendChild(probeHost)
      const iuiSlot = probeHost.querySelector<HTMLElement>('.vela-iui-slot')!
      const iuiInner = probeHost.querySelector<HTMLElement>(
        '.vela-iui-slot-inner',
      )!
      const riseSlot = probeHost.querySelector<HTMLElement>('.vela-rise-slot')!
      const riseInner = probeHost.querySelector<HTMLElement>(
        '.vela-rise-slot-inner',
      )!
      const slotProbe = {
        iuiOverflowPx: iuiSlot.scrollWidth - iuiSlot.clientWidth,
        iuiInnerMinWidth: getComputedStyle(iuiInner).minWidth,
        iuiPreScrollsInternally:
          iuiPre!.scrollWidth > iuiPre!.clientWidth + 200,
        riseOverflowPx: riseSlot.scrollWidth - riseSlot.clientWidth,
        riseInnerMinWidth: getComputedStyle(riseInner).minWidth,
        risePreScrollsInternally:
          risePre!.scrollWidth > risePre!.clientWidth + 200,
      }
      probeHost.remove()

      return {
        convClientWidth: conv.clientWidth,
        convScrollWidth: conv.scrollWidth,
        stepCollapsibleOverflowPx:
          stepCollapsible.scrollWidth - stepCollapsible.clientWidth,
        stepCodeFitsColumn:
          stepCode.getBoundingClientRect().right <= convRect.right + 1,
        stepWrapBtnVisibleInViewport:
          stepWrapBtn.getBoundingClientRect().right <= convRect.right + 1,
        stepPreScrollsInternally:
          stepPre.scrollWidth > stepPre.clientWidth + 200,
        toolRowFitsColumn:
          toolRow.getBoundingClientRect().right <= convRect.right + 1,
        thinkingCollapsibleOverflowPx:
          thinkingCollapsible.scrollWidth - thinkingCollapsible.clientWidth,
        thinkingPreScrollsInternally:
          thinkingPre.scrollWidth > thinkingPre.clientWidth + 200,
        slotProbe,
      }
    }, wideLine)

    expect(pageErrors).toEqual([])
    expect(audit.convScrollWidth).toBe(audit.convClientWidth)
    expect(audit.stepCollapsibleOverflowPx).toBeLessThanOrEqual(1)
    expect(audit.stepCodeFitsColumn).toBe(true)
    expect(audit.stepWrapBtnVisibleInViewport).toBe(true)
    expect(audit.stepPreScrollsInternally).toBe(true)
    expect(audit.toolRowFitsColumn).toBe(true)
    expect(audit.thinkingCollapsibleOverflowPx).toBeLessThanOrEqual(1)
    expect(audit.thinkingPreScrollsInternally).toBe(true)
    expect(audit.slotProbe).toEqual({
      iuiOverflowPx: 0,
      iuiInnerMinWidth: '0px',
      iuiPreScrollsInternally: true,
      riseOverflowPx: 0,
      riseInnerMinWidth: '0px',
      risePreScrollsInternally: true,
    })
  } finally {
    page.off('pageerror', onPageError)
    await script.dispose()
  }
}, 40_000)
