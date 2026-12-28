import { expect, test } from 'bun:test'
import type { Page } from 'playwright'
import type {
  DesktopBridge,
  Event,
  SettingsState,
} from '../src/shared/bridge.ts'
import type {
  UsagePreferences,
  UsageQuotasResponse,
  UsageStatsQuery,
  UsageStatsResponse,
} from '../src/shared/usage.ts'
import {
  initialSettings,
  setupRendererHarness,
} from './renderer-test-harness.ts'

declare global {
  interface Window {
    __usageE2e?: {
      statsCalls: UsageStatsQuery[]
      refreshCalls: Array<{ includeRemote?: boolean; forceRemote?: boolean }>
      quotaCalls: Array<{ force?: boolean }>
      includedUpdates: Array<Record<string, boolean>>
      setMode: (mode: 'normal' | 'empty' | 'error') => void
      setTheme: (theme: SettingsState['theme']) => void
      setLocale: (locale: 'en' | 'zh-Hans') => void
    }
  }
}

let page: Page
const { openRenderer } = setupRendererHarness((p) => {
  page = p
})

test('Usage Slice 2 real Electron 45 E2E: navigation, Light/Dark 1280x820 overflow, periods (⌘⇧1-5), metrics, Collapsible Day Inspector, Plan pricing Switch, sorting, Refresh, zh-Hans, empty & error states', async () => {
  const consoleErrors: string[] = []
  const pageErrors: string[] = []
  const onConsole = (msg: { type(): string; text(): string }) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text())
  }
  const onPageError = (err: Error) => {
    pageErrors.push(err.message)
  }
  page.on('console', onConsole)
  page.on('pageerror', onPageError)

  const script = await page.addInitScript(
    ({ settings }: { settings: SettingsState }) => {
      const listeners = new Set<(event: Event) => void>()
      let currentSettings: SettingsState = { ...settings }
      let mode: 'normal' | 'empty' | 'error' = 'normal'
      let includedEngines: Record<string, boolean> = {
        claude: false,
        codex: true,
        agy: true,
        vela: false,
        pi: false,
      }

      const statsCalls: UsageStatsQuery[] = []
      const refreshCalls: Array<{
        includeRemote?: boolean
        forceRemote?: boolean
      }> = []
      const quotaCalls: Array<{ force?: boolean }> = []
      const includedUpdates: Array<Record<string, boolean>> = []

      const emit = (event: Event) => {
        for (const listener of listeners) listener(event)
      }

      const makeStats = (query: UsageStatsQuery = {}): UsageStatsResponse => {
        const period = query.period ?? 'month'
        const selectedDate = query.date ?? null
        const nowMs = Date.now()

        if (mode === 'empty') {
          return {
            period,
            startDate: '2026-12-01',
            endDate: '2026-12-28',
            selectedDate,
            summary: {
              inputTokens: 0,
              outputTokens: 0,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              reasoningTokens: 0,
              totalTokens: 0,
              cacheHitRate: 0,
              turns: 0,
              costUsd: 0,
              pricedTurns: 0,
              includedTurns: 0,
              unknownTurns: 0,
              costStatus: 'priced',
              unpricedModelCount: 0,
              activeDays: 0,
              engineCount: 0,
              hostCount: 1,
            },
            byDate: [],
            activityData: [],
            byEngine: [],
            byProject: [],
            byMachine: [],
            byModel: [],
            filters: { engines: [], hosts: ['local'], models: [] },
            syncMeta: {
              lastSyncMs: nowMs - 4000,
              scanning: false,
              scannedFiles: 0,
              totalEvents: 0,
              remoteHosts: [],
            },
          }
        }

        const codexIncluded = includedEngines.codex === true
        const claudeIncluded = includedEngines.claude === true
        const claudeCost = claudeIncluded ? 0 : selectedDate ? 3.2 : 21.4
        const codexCost = codexIncluded ? 0 : selectedDate ? 2.1 : 14.8
        const auxCost = selectedDate ? 0.04 : 0.28
        const totalCost = claudeCost + codexCost + auxCost
        const scale = selectedDate ? 0.15 : period === 'day' ? 0.2 : 1
        const totalTokens = Math.round(14_200_000 * scale)

        const byDate = Array.from({ length: 14 }, (_, idx) => {
          const dayNum = String(15 + idx).padStart(2, '0')
          const date = `2026-12-${dayNum}`
          const dayTok = 800_000 + idx * 45_000
          return {
            date,
            inputTokens: 90_000,
            outputTokens: 25_000,
            cacheReadTokens: dayTok - 125_000,
            cacheWriteTokens: 10_000,
            reasoningTokens: 0,
            totalTokens: dayTok,
            cacheHitRate: 0.89,
            turns: 24 + idx,
            costUsd: claudeIncluded ? 0.02 : 1.5 + idx * 0.1,
            pricedTurns: 18,
            includedTurns: 6,
            unknownTurns: 0,
            costStatus: 'priced' as const,
            byEngine: {
              claude: {
                inputTokens: 50_000,
                outputTokens: 15_000,
                cacheReadTokens: Math.round(dayTok * 0.45),
                cacheWriteTokens: 10_000,
                tokens: Math.round(dayTok * 0.52),
                turns: 12,
                costUsd: claudeIncluded ? 0 : 1.5,
              },
              codex: {
                inputTokens: 40_000,
                outputTokens: 10_000,
                cacheReadTokens: Math.round(dayTok * 0.4),
                cacheWriteTokens: 0,
                tokens: Math.round(dayTok * 0.48),
                turns: 12 + idx,
                costUsd: codexIncluded ? 0 : 1.1,
              },
            },
          }
        })

        const activityData = Array.from({ length: 365 }, (_, idx) => {
          const d = new Date(Date.UTC(2026, 0, 1 + idx))
          const iso = d.toISOString().slice(0, 10)
          return {
            date: iso,
            totalTokens: (idx % 5) * 250_000,
            turns: (idx % 5) * 8,
            costUsd: (idx % 5) * 0.4,
            level: idx % 5,
          }
        })

        return {
          period,
          startDate: '2026-12-15',
          endDate: '2026-12-28',
          selectedDate,
          summary: {
            inputTokens: Math.round(1_200_000 * scale),
            outputTokens: Math.round(310_000 * scale),
            cacheReadTokens: Math.round(12_300_000 * scale),
            cacheWriteTokens: Math.round(390_000 * scale),
            reasoningTokens: 0,
            totalTokens,
            cacheHitRate: 0.885,
            turns: Math.round(380 * scale),
            costUsd: totalCost,
            pricedTurns: 200,
            includedTurns: codexIncluded ? 140 : 0,
            unknownTurns: 40,
            costStatus: 'priced',
            unpricedModelCount: 1,
            activeDays: selectedDate ? 1 : 14,
            engineCount: 4,
            hostCount: 2,
          },
          byDate,
          activityData,
          byEngine: [
            {
              engine: 'claude',
              included: claudeIncluded,
              share: 0.5,
              inputTokens: Math.round(600_000 * scale),
              outputTokens: Math.round(160_000 * scale),
              cacheReadTokens: Math.round(6_200_000 * scale),
              cacheWriteTokens: Math.round(390_000 * scale),
              reasoningTokens: 0,
              totalTokens: Math.round(7_100_000 * scale),
              cacheHitRate: 0.87,
              turns: Math.round(180 * scale),
              costUsd: claudeCost,
              pricedTurns: claudeIncluded ? 0 : 180,
              includedTurns: claudeIncluded ? 180 : 0,
              unknownTurns: 0,
              costStatus: claudeIncluded ? 'included' : 'priced',
            },
            {
              engine: 'codex',
              included: codexIncluded,
              share: 0.36,
              inputTokens: Math.round(420_000 * scale),
              outputTokens: Math.round(100_000 * scale),
              cacheReadTokens: Math.round(4_600_000 * scale),
              cacheWriteTokens: 0,
              reasoningTokens: 0,
              totalTokens: Math.round(5_120_000 * scale),
              cacheHitRate: 0.916,
              turns: Math.round(140 * scale),
              costUsd: codexCost,
              pricedTurns: codexIncluded ? 0 : 140,
              includedTurns: codexIncluded ? 140 : 0,
              unknownTurns: 0,
              costStatus: codexIncluded ? 'included' : 'priced',
            },
          ],
          byProject: [
            {
              projectSlug: 'vela-desktop',
              share: 0.65,
              inputTokens: 700_000,
              outputTokens: 200_000,
              cacheReadTokens: 8_000_000,
              cacheWriteTokens: 250_000,
              reasoningTokens: 0,
              totalTokens: Math.round(9_230_000 * scale),
              cacheHitRate: 0.89,
              turns: Math.round(240 * scale),
              costUsd: totalCost * 0.65,
              pricedTurns: 180,
              includedTurns: 60,
              unknownTurns: 0,
              costStatus: 'priced',
            },
            {
              projectSlug: 'standalone',
              share: 0.35,
              inputTokens: 500_000,
              outputTokens: 110_000,
              cacheReadTokens: 4_300_000,
              cacheWriteTokens: 140_000,
              reasoningTokens: 0,
              totalTokens: Math.round(4_970_000 * scale),
              cacheHitRate: 0.87,
              turns: Math.round(140 * scale),
              costUsd: totalCost * 0.35,
              pricedTurns: 60,
              includedTurns: 80,
              unknownTurns: 0,
              costStatus: 'priced',
            },
          ],
          byMachine: [
            {
              host: 'local',
              share: 0.72,
              inputTokens: 860_000,
              outputTokens: 220_000,
              cacheReadTokens: 8_900_000,
              cacheWriteTokens: 280_000,
              reasoningTokens: 0,
              totalTokens: Math.round(10_224_000 * scale),
              cacheHitRate: 0.89,
              turns: Math.round(280 * scale),
              costUsd: totalCost * 0.72,
              pricedTurns: 160,
              includedTurns: 100,
              unknownTurns: 20,
              costStatus: 'priced',
            },
            {
              host: 'dev-linux-01',
              share: 0.28,
              remoteStatus: 'ok',
              inputTokens: 340_000,
              outputTokens: 90_000,
              cacheReadTokens: 3_400_000,
              cacheWriteTokens: 110_000,
              reasoningTokens: 0,
              totalTokens: Math.round(3_976_000 * scale),
              cacheHitRate: 0.88,
              turns: Math.round(100 * scale),
              costUsd: totalCost * 0.28,
              pricedTurns: 40,
              includedTurns: 40,
              unknownTurns: 20,
              costStatus: 'priced',
            },
          ],
          byModel: [
            {
              model: 'claude-opus-5-5',
              engine: 'claude',
              provider: 'anthropic',
              share: 0.5,
              inputTokens: Math.round(600_000 * scale),
              outputTokens: Math.round(160_000 * scale),
              cacheReadTokens: Math.round(6_200_000 * scale),
              cacheWriteTokens: Math.round(390_000 * scale),
              reasoningTokens: 0,
              totalTokens: Math.round(7_100_000 * scale),
              cacheHitRate: 0.87,
              turns: Math.round(180 * scale),
              costUsd: claudeCost,
              pricedTurns: claudeIncluded ? 0 : 180,
              includedTurns: claudeIncluded ? 180 : 0,
              unknownTurns: 0,
              costStatus: claudeIncluded ? 'included' : 'priced',
            },
            {
              model: 'gpt-6.3-astra',
              engine: 'codex',
              provider: 'openai',
              share: 0.36,
              inputTokens: Math.round(420_000 * scale),
              outputTokens: Math.round(100_000 * scale),
              cacheReadTokens: Math.round(4_600_000 * scale),
              cacheWriteTokens: 0,
              reasoningTokens: 0,
              totalTokens: Math.round(5_120_000 * scale),
              cacheHitRate: 0.916,
              turns: Math.round(140 * scale),
              costUsd: codexCost,
              pricedTurns: codexIncluded ? 0 : 140,
              includedTurns: codexIncluded ? 140 : 0,
              unknownTurns: 0,
              costStatus: codexIncluded ? 'included' : 'priced',
            },
            {
              model: 'qwen-3.5-coder-local',
              engine: 'pi',
              provider: 'local',
              share: 0.09,
              inputTokens: Math.round(120_000 * scale),
              outputTokens: Math.round(30_000 * scale),
              cacheReadTokens: Math.round(1_000_000 * scale),
              cacheWriteTokens: 0,
              reasoningTokens: 0,
              totalTokens: Math.round(1_280_000 * scale),
              cacheHitRate: 0.892,
              turns: Math.round(20 * scale),
              costUsd: 0,
              pricedTurns: 0,
              includedTurns: 0,
              unknownTurns: 20,
              costStatus: 'unknown',
            },
            {
              model: 'deepseek-flash',
              engine: 'aux',
              provider: 'deepseek',
              share: 0.05,
              inputTokens: Math.round(60_000 * scale),
              outputTokens: Math.round(20_000 * scale),
              cacheReadTokens: Math.round(500_000 * scale),
              cacheWriteTokens: 0,
              reasoningTokens: 0,
              totalTokens: Math.round(700_000 * scale),
              cacheHitRate: 0.893,
              turns: Math.round(40 * scale),
              costUsd: auxCost,
              pricedTurns: 40,
              includedTurns: 0,
              unknownTurns: 0,
              costStatus: 'priced',
            },
          ],
          filters: {
            engines: ['claude', 'codex', 'pi', 'aux'],
            hosts: ['local', 'dev-linux-01'],
            models: [
              'claude-opus-5-5',
              'gpt-6.3-astra',
              'qwen-3.5-coder-local',
              'deepseek-flash',
            ],
          },
          syncMeta: {
            lastSyncMs: nowMs - 8_000,
            scanning: false,
            scannedFiles: 42,
            totalEvents: 380,
            remoteHosts: [
              { host: 'dev-linux-01', status: 'ok', syncedAtMs: nowMs - 8_000 },
            ],
          },
        }
      }

      const makeQuotas = (): UsageQuotasResponse => {
        if (mode === 'empty') {
          return { fetchedAtMs: Date.now(), cards: [] }
        }
        return {
          fetchedAtMs: Date.now(),
          cards: [
            {
              engine: 'agy',
              label: 'Antigravity',
              source: 'cli',
              fetchedAtMs: Date.now(),
              windows: [
                {
                  id: 'agy-5h',
                  label: 'Gemini · 5h',
                  remainingPercent: 85,
                  usedPercent: 15,
                  resetsAt: new Date(Date.now() + 90 * 60_000).toISOString(),
                },
                {
                  id: 'agy-weekly',
                  label: 'Claude & GPT · Weekly',
                  remainingPercent: 0,
                  usedPercent: 100,
                },
              ],
            },
            {
              engine: 'codex',
              label: 'Codex',
              planLabel: 'Plus',
              source: 'transcript',
              fetchedAtMs: Date.now(),
              windows: [
                {
                  id: 'codex-5h',
                  label: '5-hour window',
                  remainingPercent: 3,
                  usedPercent: 97,
                  resetsAt: new Date(Date.now() + 35 * 60_000).toISOString(),
                },
                {
                  id: 'codex-7d',
                  label: '7-day window',
                  remainingPercent: 77,
                  usedPercent: 23,
                },
              ],
            },
            {
              engine: 'claude',
              label: 'Claude Code',
              source: 'oauth',
              fetchedAtMs: Date.now(),
              windows: [
                {
                  id: 'claude-5h',
                  label: '5-hour window',
                  remainingPercent: 68,
                  usedPercent: 32,
                },
              ],
            },
          ],
        }
      }

      window.__usageE2e = {
        statsCalls,
        refreshCalls,
        quotaCalls,
        includedUpdates,
        setMode: (next) => {
          mode = next
        },
        setTheme: (theme) => {
          currentSettings = { ...currentSettings, theme }
          emit({ type: 'settings', value: currentSettings })
        },
        setLocale: (locale) => {
          currentSettings = {
            ...currentSettings,
            locale,
            resolvedLocale: locale,
          }
          emit({ type: 'settings', value: currentSettings })
          emit({ type: 'locale_changed', locale, resolvedLocale: locale })
        },
      }

      const noopAsync = async () => {}
      const noopSub = () => () => {}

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
        onEvent: (listener) => {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
        usage: {
          getStats: async (query = {}) => {
            statsCalls.push(query)
            if (mode === 'error') {
              throw new Error('Simulated usage store failure')
            }
            return makeStats(query)
          },
          getQuotas: async (input = {}) => {
            quotaCalls.push(input)
            return makeQuotas()
          },
          refresh: async (input = {}) => {
            refreshCalls.push(input)
            if (mode === 'error') {
              throw new Error('Simulated usage refresh failure')
            }
            return {
              syncedAtMs: Date.now(),
              scannedFiles: 42,
              addedEvents: 3,
              velaAddedEvents: 1,
              remoteHosts: [
                {
                  host: 'dev-linux-01',
                  status: 'ok',
                  syncedAtMs: Date.now(),
                },
              ],
              durationMs: 18,
            }
          },
          getPreferences: async (): Promise<UsagePreferences> => ({
            includedEngines: { ...includedEngines },
          }),
          setIncludedEngines: async (next): Promise<UsagePreferences> => {
            includedUpdates.push({ ...next })
            includedEngines = { ...next }
            return { includedEngines: { ...includedEngines } }
          },
        },
        herdr: {
          getSnapshot: async () => ({
            connection: 'disconnected' as const,
            socketPath: '/tmp/herdr.sock',
            version: '0.1.23',
            coreName: 'herdr-core',
            features: [],
            herdrAppAvailable: false,
            machines: [],
            templates: [],
            docs: {},
            terminals: [],
            sessionTitles: {},
          }),
          onSnapshot: noopSub,
          reconnect: noopAsync,
          markSeen: noopAsync,
          onNavigateTerminal: noopSub,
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
        } as unknown as DesktopBridge['herdr'],
        integrations: {
          getBadge: async () => ({
            outdatedCount: 0,
            repairCount: 0,
            checkedAtMs: Date.now(),
          }),
        } as unknown as DesktopBridge['integrations'],
      }

      window.vela = {
        ...window.vela,
        ...bridge,
      } as DesktopBridge
    },
    { settings: initialSettings },
  )

  try {
    await page.setViewportSize({ width: 1280, height: 820 })
    await openRenderer()

    // 1. Navigate to Usage via Sidebar & verify active NavPill.
    const sidebarUsageBtn = page
      .locator('aside[data-vela-sidebar="true"] button')
      .filter({ hasText: 'Usage' })
      .first()
    await sidebarUsageBtn.waitFor({ state: 'visible' })
    await sidebarUsageBtn.click()

    await page.locator('[data-usage-page="true"]').waitFor({ state: 'visible' })
    await page
      .locator('[data-usage-kpi-ribbon="true"]')
      .waitFor({ state: 'visible' })

    expect(await sidebarUsageBtn.getAttribute('aria-current')).toBe('page')
    expect(
      await sidebarUsageBtn.locator('[data-nav-pill="true"]').count(),
    ).toBe(1)

    // 2. Verify Live Quotas strip (3 cards + severity levels), KPI Ribbon, 3-state cost & aux pill.
    expect(await page.locator('[data-usage-quota-card]').count()).toBe(3)
    expect(
      await page.locator('[data-quota-severity="crit"]').count(),
    ).toBeGreaterThanOrEqual(2)
    expect(
      await page.locator('[data-kpi-value="tokens"]').textContent(),
    ).toContain('14.20M')
    expect(
      await page.locator('[data-kpi-cache-badge="true"]').textContent(),
    ).toBe('OK')
    expect(
      await page.locator('[data-kpi-value="cost"]').textContent(),
    ).toContain('$21.68')
    expect(
      await page
        .locator(
          '[data-usage-model-table="true"] [data-cost-status="included"]',
        )
        .count(),
    ).toBe(1)
    expect(
      await page
        .locator('[data-usage-model-table="true"] [data-cost-status="unknown"]')
        .count(),
    ).toBe(1)
    expect(
      await page
        .locator('[data-usage-model-table="true"] [data-aux-pill="true"]')
        .count(),
    ).toBe(1)

    // 3. Verify 0 horizontal overflow in Light theme at 1280x820.
    const measureOverflow = () =>
      page.evaluate(() => {
        const usage = document.querySelector('[data-usage-page="true"]')
        return {
          docOverflow: document.documentElement.scrollWidth - window.innerWidth,
          usageOverflow: usage ? usage.scrollWidth - usage.clientWidth : -1,
          winW: window.innerWidth,
          winH: window.innerHeight,
        }
      })

    const lightGeom = await measureOverflow()
    expect(lightGeom.docOverflow).toBeLessThanOrEqual(0)
    expect(lightGeom.usageOverflow).toBeLessThanOrEqual(0)

    // 4. Switch chart metric via MacSegmented (`Tokens` -> `Cost` -> `Turns`) & check persistent bars + legend dimming.
    const costMetricLabel = page
      .locator('[data-usage-daily-chart="true"] label')
      .filter({ hasText: 'Cost' })
      .first()
    await costMetricLabel.click()
    expect(
      await page.locator('[data-bar-engine="claude"]').count(),
    ).toBeGreaterThan(0)

    await page.locator('[data-legend-engine="claude"]').click()
    expect(
      await page.locator('[data-bar-engine="codex"][data-dim="true"]').count(),
    ).toBeGreaterThan(0)
    await page.locator('[data-legend-engine="claude"]').click()
    expect(
      await page.locator('[data-bar-engine="codex"][data-dim="true"]').count(),
    ).toBe(0)

    // 5. Click day bar to open <Collapsible> Day Inspector + verify 0 horizontal overflow while open!
    await page.locator('[data-usage-day-bar="2026-12-20"]').click()
    await page
      .locator('[data-usage-day-inspector="true"]')
      .waitFor({ state: 'visible' })
    expect(
      await page.locator('[data-usage-day-inspector="true"]').textContent(),
    ).toContain('2026-12-20')
    const drillGeom = await measureOverflow()
    expect(drillGeom.docOverflow).toBeLessThanOrEqual(0)
    expect(drillGeom.usageOverflow).toBeLessThanOrEqual(0)

    // Press Escape to dismiss Day Inspector cleanly, then verify heatmap click re-opens it.
    await page.keyboard.press('Escape')
    await page
      .locator('[data-usage-day-inspector="true"]')
      .waitFor({ state: 'detached' })

    await page.locator('[data-heat-date="2026-12-20"]').click()
    await page
      .locator('[data-usage-day-inspector="true"]')
      .waitFor({ state: 'visible' })
    await page.locator('[data-usage-clear-day="true"]').click()
    await page
      .locator('[data-usage-day-inspector="true"]')
      .waitFor({ state: 'detached' })

    // 6. Test Plan pricing popover open -> toggle Codex switch -> Est. Cost updates live -> close.
    await page.locator('[data-usage-plan-trigger="true"]').click()
    await page
      .locator('[data-usage-plan-popover="true"]')
      .waitFor({ state: 'visible' })
    await page.locator('[data-plan-switch="codex"]').click()

    await page.waitForFunction(() => {
      const updates = window.__usageE2e?.includedUpdates ?? []
      return updates.length >= 1 && updates[updates.length - 1]?.codex === false
    })
    await page.waitForFunction(() => {
      const costText =
        document.querySelector('[data-kpi-value="cost"]')?.textContent ?? ''
      return costText.includes('$36.48')
    })

    // Close Plan pricing popover with Escape.
    await page.keyboard.press('Escape')
    await page
      .locator('[data-usage-plan-popover="true"]')
      .waitFor({ state: 'detached' })

    // 7. Test scoped period keyboard shortcut (⌘⇧2 / Ctrl+Shift+2 -> 7D / week).
    const shortcut =
      process.platform === 'darwin'
        ? 'Meta+Shift+Digit2'
        : 'Control+Shift+Digit2'
    await page.keyboard.press(shortcut)
    await page.waitForFunction(() => {
      const calls = window.__usageE2e?.statsCalls ?? []
      return calls.some((c) => c.period === 'week')
    })

    // 8. Test sorting column header on Model Table (`Model`).
    await page.locator('[data-sort-col="model"]').click()
    const firstRowKey = await page
      .locator('[data-usage-model-row]')
      .first()
      .getAttribute('data-usage-model-row')
    expect(firstRowKey).toBe('claude:claude-opus-5-5')

    // 9. Test Refresh button invokes refresh({ includeRemote: true, forceRemote: true }) + getQuotas({ force: true }).
    await page.locator('[data-usage-refresh="true"]').click()
    await page.waitForFunction(
      () => (window.__usageE2e?.refreshCalls.length ?? 0) >= 1,
    )
    const refreshMeta = await page.evaluate(() => ({
      refresh: window.__usageE2e?.refreshCalls[0],
      forcedQuota: window.__usageE2e?.quotaCalls.some((q) => q.force === true),
    }))
    expect(refreshMeta.refresh).toEqual({
      includeRemote: true,
      forceRemote: true,
    })
    expect(refreshMeta.forcedQuota).toBe(true)

    // 10. Verify Home status-line quiet link navigates back to Usage with today token readout.
    const sidebarHomeBtn = page
      .locator('aside[data-vela-sidebar="true"] button')
      .filter({ hasText: 'Home' })
      .first()
    await sidebarHomeBtn.click()
    const homeUsageLink = page.locator('[data-home-usage-link="true"]')
    await homeUsageLink.waitFor({ state: 'visible' })
    expect(await homeUsageLink.textContent()).toContain('2.84M')
    await homeUsageLink.click()
    await page.locator('[data-usage-page="true"]').waitFor({ state: 'visible' })

    // 11. Switch to Dark theme & verify 0 horizontal overflow in Dark mode at 1280x820.
    await page.evaluate(() => window.__usageE2e?.setTheme('dark'))
    await page.waitForFunction(
      () => document.documentElement.dataset.theme === 'dark',
    )
    const darkGeom = await measureOverflow()
    expect(darkGeom.docOverflow).toBeLessThanOrEqual(0)
    expect(darkGeom.usageOverflow).toBeLessThanOrEqual(0)

    // 11. Switch locale to zh-Hans & verify localized UI.
    await page.evaluate(() => window.__usageE2e?.setLocale('zh-Hans'))
    await page.waitForFunction(() =>
      (
        document.querySelector('[data-usage-page="true"] h1')?.textContent ?? ''
      ).includes('用量统计'),
    )

    // 12. Verify empty state hides Live Quotas and renders empty card cleanly.
    await page.evaluate(() => window.__usageE2e?.setMode('empty'))
    await page.locator('[data-usage-refresh="true"]').click()
    await page
      .locator('[data-usage-empty="true"]')
      .waitFor({ state: 'visible' })
    expect(await page.locator('[data-usage-quotas="true"]').count()).toBe(0)

    // 13. Verify error state surfaces loud alert banner & recovers on Retry.
    await page.evaluate(() => window.__usageE2e?.setMode('error'))
    await page
      .locator('[data-usage-page="true"] [role="radiogroup"] label')
      .first()
      .click()
    await page
      .locator('[data-usage-page="true"] [role="alert"]')
      .waitFor({ state: 'visible' })
    expect(
      await page
        .locator('[data-usage-page="true"] [role="alert"]')
        .textContent(),
    ).toContain('Simulated usage store failure')

    await page.evaluate(() => window.__usageE2e?.setMode('normal'))
    await page.locator('[data-usage-page="true"] [role="alert"] button').click()
    await page
      .locator('[data-usage-kpi-ribbon="true"]')
      .waitFor({ state: 'visible' })

    expect(consoleErrors).toEqual([])
    expect(pageErrors).toEqual([])
  } finally {
    page.off('console', onConsole)
    page.off('pageerror', onPageError)
    await script.dispose()
  }
}, 45_000)
