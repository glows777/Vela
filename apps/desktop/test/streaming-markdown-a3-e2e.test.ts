import { expect, test } from 'bun:test'
import type { Page } from 'playwright'
import type {
  DesktopBridge,
  Event,
  Message,
  SettingsState,
} from '../src/shared/bridge.ts'
import {
  initialSettings,
  setupRendererHarness,
} from './renderer-test-harness.ts'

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
  const script = await page.addInitScript(
    ({ settings, markdown }: { settings: SettingsState; markdown: string }) => {
      const listeners = new Set<(event: Event) => void>()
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
          text: markdown,
          createdAt: '2026-12-25T04:00:01.000Z',
        },
      ]
      const herdrSnapshot = {
        connection: 'connected' as const,
        socketPath: '/tmp/herdr.sock',
        version: '0.1.23',
        coreName: 'herdr-core',
        features: ['v1'],
        herdrAppAvailable: true,
        machines: [],
        templates: [],
        docs: {
          '': {
            machine: null,
            spaces: [
              {
                id: 'sp-a3',
                name: 'Slice A3 E2E',
                folder: '/fixture/a3',
                tabs: [{ id: 'tab-a3', name: '1', terminals: ['t-a3'] }],
              },
            ],
          },
        },
        terminals: [
          {
            address: 't-a3',
            machine: null,
            engine: 'claude' as const,
            name: null,
            title: 'Slice A3 E2E',
            labels: { 'herdr.space': 'sp-a3', 'vela.title': 'Slice A3 E2E' },
            argv: ['claude'],
            cwd: '/fixture/a3',
            state: 'live' as const,
            created_ms: 1_700_000_000_000,
            finished_ms: null,
            pid: 1001,
            parent: null,
            cols: 120,
            rows: 36,
            keep: false,
            reason: null,
            exit_code: null,
            signal: null,
            turn: 2,
            reported: true,
            status: { state: 'idle', app: 'claude' },
            status_ms: 1_700_000_010_000,
            records: {},
            foreground: {
              pid: 1002,
              name: 'claude',
              argv: ['claude'],
              cwd: '/fixture/a3',
            },
            first_message: null,
            template: null,
            identity: 't-a3',
          },
        ],
        sessionTitles: {},
      }
      const noopAsync = async () => {}
      const noopSub = () => () => {}
      let currentSettings = { ...settings }
      const copied: string[] = []
      const openedLinks: string[] = []
      const savedCsvs: Array<{ csv: string; suggestedName?: string }> = []
      const emit = (event: Event) => {
        for (const listener of listeners) listener(event)
      }
      window.__a3E2e = { copied, openedLinks, savedCsvs, emit }

      const bridge: Partial<DesktopBridge> = {
        settings: async () => currentSettings,
        savePreferences: async (patch) => {
          currentSettings = {
            ...currentSettings,
            ...patch,
            resolvedLocale:
              patch.locale === 'zh-Hans'
                ? 'zh-Hans'
                : patch.locale === 'en'
                  ? 'en'
                  : currentSettings.resolvedLocale,
          }
          emit({ type: 'settings', value: currentSettings })
          if (patch.locale) {
            emit({
              type: 'locale_changed',
              locale: patch.locale,
              resolvedLocale: currentSettings.resolvedLocale,
            })
          }
          return currentSettings
        },
        openMessageLink: async (url) => {
          openedLinks.push(url)
        },
        copyMessageCode: async (text) => {
          copied.push(text)
        },
        saveMessageTableCsv: async (input) => {
          savedCsvs.push(input)
          return { saved: true, path: '/tmp/table.csv' }
        },
        onEvent: (listener) => {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
        herdr: {
          getSnapshot: async () => herdrSnapshot,
          onSnapshot: noopSub,
          reconnect: noopAsync,
          get: async () => herdrSnapshot.terminals[0]!,
          markSeen: noopAsync,
          setActiveTerminal: noopAsync,
          onNavigateTerminal: noopSub,
          getTranscript: async () => ({
            terminal: 't-a3',
            binding: {
              kind: 'file',
              engine: 'claude',
              sessionId: 'sess-a3-1',
              source: 'label',
            },
            messages,
            hasEarlier: false,
            totalLines: messages.length,
          }),
          unwatchTranscript: noopAsync,
          loadEarlierTranscript: async () => ({
            terminal: 't-a3',
            binding: {
              kind: 'file',
              engine: 'claude',
              sessionId: 'sess-a3-1',
              source: 'label',
            },
            messages,
            hasEarlier: false,
            totalLines: messages.length,
          }),
          listTranscriptCandidates: async () => [],
          onTranscriptUpdate: noopSub,
          onLivePreview: noopSub,
          getApproval: async () => null,
          getSettings: async () => ({
            notificationsEnabled: true,
            suppressWhenHerdrFrontmost: true,
            defaultBypassPermissions: false,
            mutedTerminals: [],
          }),
          saveSettings: async () => ({
            notificationsEnabled: true,
            suppressWhenHerdrFrontmost: true,
            defaultBypassPermissions: false,
            mutedTerminals: [],
          }),
          getModelControl: async () => null,
          listCommands: async () => [],
        } as DesktopBridge['herdr'],
      }
      window.vela = {
        ...window.vela,
        ...bridge,
      } as DesktopBridge
    },
    { settings: initialSettings, markdown: A3_SHOWCASE_MARKDOWN },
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
