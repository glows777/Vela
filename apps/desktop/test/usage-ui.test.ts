import { afterEach, describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { pageHeadingFor } from '../src/renderer/frame/app-navigation.ts'
import { buildAppPaletteItems } from '../src/renderer/frame/app-palette.ts'
import { filterPaletteItems } from '../src/renderer/frame/command-palette-model.ts'
import { parsePersistedView } from '../src/renderer/frame/ui-persistence.ts'
import { applyLocalePreference, I18nProvider } from '../src/renderer/i18n.tsx'
import { sidebarCurrentForView } from '../src/renderer/projects/use-app-projects-v2.tsx'
import { UsageBreakdowns } from '../src/renderer/usage/usage-breakdowns.tsx'
import {
  buildChartSeries,
  computeStackedSegments,
  computeVisibleLabelIndices,
  resolveDrillSummary,
} from '../src/renderer/usage/usage-chart-model.ts'
import { UsageDailyChart } from '../src/renderer/usage/usage-daily-chart.tsx'
import {
  computePreviousPeriodDelta,
  formatCompactTokens,
  formatCostByStatus,
  formatCostUsd,
  formatPercent,
  formatPeriodDelta,
  formatQuotaReset,
  formatRelativeSync,
  sortModelRows,
  summarizeRemoteHosts,
} from '../src/renderer/usage/usage-format.ts'
import { UsageHeatmap } from '../src/renderer/usage/usage-heatmap.tsx'
import { UsageHostsStatus } from '../src/renderer/usage/usage-hosts-popover.tsx'
import { UsageKpiRibbon } from '../src/renderer/usage/usage-kpi-ribbon.tsx'
import { UsageModelTable } from '../src/renderer/usage/usage-model-table.tsx'
import { UsagePlanPopover } from '../src/renderer/usage/usage-plan-popover.tsx'
import { UsageQuotasStrip } from '../src/renderer/usage/usage-quotas-strip.tsx'
import {
  publishUsageTodayTokens,
  resetUsageTodayStoreForTest,
} from '../src/renderer/usage/usage-today-store.ts'
import { isTextEditableTarget } from '../src/renderer/usage/use-usage-shortcuts.ts'
import { createTranslator } from '../src/shared/i18n/index.ts'
import type {
  UsageActivityDay,
  UsageDailyBucket,
  UsageEngineBreakdown,
  UsageMachineBreakdown,
  UsageModelBreakdown,
  UsageProjectBreakdown,
  UsageQuotaCard,
  UsageSummary,
} from '../src/shared/usage.ts'

afterEach(() => {
  applyLocalePreference('en', 'en', false)
  resetUsageTodayStoreForTest()
})

const SAMPLE_SUMMARY: UsageSummary = {
  inputTokens: 1_250_000,
  outputTokens: 320_000,
  cacheReadTokens: 11_400_000,
  cacheWriteTokens: 430_000,
  reasoningTokens: 0,
  totalTokens: 13_400_000,
  cacheHitRate: 0.8716,
  turns: 412,
  costUsd: 24.68,
  pricedTurns: 250,
  includedTurns: 140,
  unknownTurns: 22,
  costStatus: 'priced',
  unpricedModelCount: 1,
  activeDays: 14,
  engineCount: 5,
  hostCount: 2,
}

const SAMPLE_MODELS: UsageModelBreakdown[] = [
  {
    model: 'claude-opus-5-5',
    engine: 'claude',
    provider: 'anthropic',
    share: 0.45,
    inputTokens: 600_000,
    outputTokens: 150_000,
    cacheReadTokens: 5_000_000,
    cacheWriteTokens: 280_000,
    reasoningTokens: 0,
    totalTokens: 6_030_000,
    cacheHitRate: 0.8503,
    turns: 160,
    costUsd: 22.15,
    pricedTurns: 160,
    includedTurns: 0,
    unknownTurns: 0,
    costStatus: 'priced',
  },
  {
    model: 'gpt-6.3-astra',
    engine: 'codex',
    provider: 'openai',
    share: 0.35,
    inputTokens: 400_000,
    outputTokens: 90_000,
    cacheReadTokens: 4_200_000,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    totalTokens: 4_690_000,
    cacheHitRate: 0.913,
    turns: 140,
    costUsd: 0,
    pricedTurns: 0,
    includedTurns: 140,
    unknownTurns: 0,
    costStatus: 'included',
  },
  {
    model: 'qwen-3.5-coder-local',
    engine: 'pi',
    provider: 'local',
    share: 0.12,
    inputTokens: 150_000,
    outputTokens: 50_000,
    cacheReadTokens: 1_400_000,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    totalTokens: 1_600_000,
    cacheHitRate: 0.9032,
    turns: 22,
    costUsd: 0,
    pricedTurns: 0,
    includedTurns: 0,
    unknownTurns: 22,
    costStatus: 'unknown',
  },
  {
    model: 'deepseek-flash',
    engine: 'aux',
    provider: 'deepseek',
    share: 0.08,
    inputTokens: 100_000,
    outputTokens: 30_000,
    cacheReadTokens: 800_000,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    totalTokens: 930_000,
    cacheHitRate: 0.8889,
    turns: 90,
    costUsd: 0.25,
    pricedTurns: 90,
    includedTurns: 0,
    unknownTurns: 0,
    costStatus: 'priced',
  },
]

const SAMPLE_QUOTAS: UsageQuotaCard[] = [
  {
    engine: 'agy',
    label: 'Antigravity',
    source: 'cli',
    fetchedAtMs: Date.UTC(2026, 11, 28, 12, 0),
    windows: [
      {
        id: 'agy-5h',
        label: 'Gemini · 5h',
        remainingPercent: 85,
        usedPercent: 15,
        resetsAt: new Date(Date.UTC(2026, 11, 28, 14, 15)).toISOString(),
      },
      {
        id: 'agy-crit',
        label: 'Claude · Weekly',
        remainingPercent: 8,
        usedPercent: 92,
      },
    ],
  },
  {
    engine: 'codex',
    label: 'Codex',
    planLabel: 'Plus',
    source: 'transcript',
    fetchedAtMs: Date.UTC(2026, 11, 28, 12, 0),
    windows: [
      {
        id: 'codex-5h',
        label: '5-hour window',
        remainingPercent: 28,
        usedPercent: 72,
      },
    ],
  },
]

describe('Usage formatters, bucketing, and delta calculations', () => {
  test('formats compact tokens, USD cost, percent, sync age, and quota resets', () => {
    const tEn = createTranslator('en')
    const tZh = createTranslator('zh-Hans')

    expect(formatCompactTokens(940)).toBe('940')
    expect(formatCompactTokens(14_200)).toBe('14.2K')
    expect(formatCompactTokens(12_450_000)).toBe('12.45M')
    expect(formatCompactTokens(2_340_000_000)).toBe('2.34B')

    expect(formatCostUsd(0)).toBe('$0.00')
    expect(formatCostUsd(0.0042)).toBe('$0.0042')
    expect(formatCostUsd(0.425)).toBe('$0.425')
    expect(formatCostUsd(24.68)).toBe('$24.68')
    expect(formatCostUsd(1477.19)).toBe('$1,477.19')

    expect(formatPercent(0.8716)).toBe('87.2%')
    expect(formatPercent(1.5)).toBe('100.0%')

    const nowMs = Date.UTC(2026, 11, 28, 12, 0, 0)
    expect(formatRelativeSync(null, nowMs, tEn)).toBe('Syncing…')
    expect(formatRelativeSync(nowMs - 2_000, nowMs, tEn)).toBe(
      'Synced just now',
    )
    expect(formatRelativeSync(nowMs - 15_000, nowMs, tEn)).toBe(
      'Synced 15s ago',
    )
    expect(formatRelativeSync(nowMs - 15_000, nowMs, tZh)).toBe('15 秒前已同步')
    expect(formatRelativeSync(nowMs - 180_000, nowMs, tZh)).toBe(
      '3 分钟前已同步',
    )
    expect(formatRelativeSync(nowMs - 7_200_000, nowMs, tZh)).toBe(
      '2 小时前已同步',
    )

    expect(formatCostByStatus(0, 'included', 10, tEn)).toBe('Included')
    expect(formatCostByStatus(0, 'included', 10, tZh)).toBe('订阅包含')
    expect(formatCostByStatus(0, 'unknown', 5, tEn)).toBe('—')
    expect(formatCostByStatus(12.5, 'priced', 5, tEn)).toBe('$12.50')

    const in45m = new Date(nowMs + 45 * 60_000).toISOString()
    expect(formatQuotaReset(in45m, nowMs, 'en', tEn)).toBe('in 45m')
    expect(formatQuotaReset(in45m, nowMs, 'zh-Hans', tZh)).toBe('45 分钟后重置')
  })

  test('computes previous-window token delta from 365-day activityData', () => {
    const activity: UsageActivityDay[] = [
      {
        date: '2026-12-20',
        totalTokens: 1000,
        turns: 2,
        costUsd: 0.1,
        level: 2,
      },
      {
        date: '2026-12-21',
        totalTokens: 1000,
        turns: 2,
        costUsd: 0.1,
        level: 2,
      },
      {
        date: '2026-12-22',
        totalTokens: 2500,
        turns: 5,
        costUsd: 0.2,
        level: 3,
      },
    ]
    // 7-day window starting 2026-12-22 compares against 2026-12-15..2026-12-21 (= 2000).
    const delta = computePreviousPeriodDelta(
      'week',
      '2026-12-22',
      3000,
      activity,
    )
    expect(delta).toBeCloseTo(0.5, 5)
    expect(computePreviousPeriodDelta('all', null, 3000, activity)).toBeNull()
  })

  test('groups >45-day year series into monthly buckets while keeping 30D daily', () => {
    const mkBucket = (date: string, tokens: number): UsageDailyBucket => ({
      date,
      inputTokens: tokens,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      totalTokens: tokens,
      cacheHitRate: 0,
      turns: 1,
      costUsd: 0.1,
      pricedTurns: 1,
      includedTurns: 0,
      unknownTurns: 0,
      costStatus: 'priced',
      byEngine: {
        claude: {
          inputTokens: tokens,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          tokens,
          turns: 1,
          costUsd: 0.1,
        },
      },
    })

    const manyDays: UsageDailyBucket[] = []
    for (let i = 1; i <= 50; i++) {
      const m = i <= 25 ? '01' : '02'
      const d = String(i <= 25 ? i : i - 25).padStart(2, '0')
      manyDays.push(mkBucket(`2026-${m}-${d}`, 100))
    }

    const monthly = buildChartSeries(manyDays, 'year', 'en')
    expect(monthly).toHaveLength(2)
    expect(monthly[0]?.isMonth).toBe(true)
    expect(monthly[0]?.key).toBe('2026-01')
    expect(monthly[0]?.totalTokens).toBe(2500)

    const daily = buildChartSeries(manyDays.slice(0, 7), 'week', 'en')
    expect(daily).toHaveLength(7)
    expect(daily[0]?.isMonth).toBe(false)
    expect(daily[0]?.key).toBe('2026-01-01')
  })

  test('sorts model rows cleanly by cost, tokens, model name, and cache rate', () => {
    const byCostDesc = sortModelRows(SAMPLE_MODELS, 'costUsd', 'desc')
    expect(byCostDesc[0]?.model).toBe('claude-opus-5-5')
    expect(byCostDesc[1]?.model).toBe('deepseek-flash')

    const byModelAsc = sortModelRows(SAMPLE_MODELS, 'model', 'asc')
    expect(byModelAsc[0]?.model).toBe('claude-opus-5-5')
    expect(byModelAsc[3]?.model).toBe('qwen-3.5-coder-local')

    const byCacheDesc = sortModelRows(SAMPLE_MODELS, 'cacheHitRate', 'desc')
    expect(byCacheDesc[0]?.model).toBe('gpt-6.3-astra')
  })

  test('clamps stacked bar segments within plot height and prevents trailing X-axis label collision', () => {
    const tinySlicesBucket = {
      key: '2026-12-28',
      label: '12/28',
      isMonth: false,
      totalTokens: 60,
      costUsd: 0.06,
      turns: 6,
      cacheHitRate: 0,
      byEngine: Object.fromEntries(
        (['claude', 'codex', 'agy', 'vela', 'pi', 'aux'] as const).map(
          (eng) => [
            eng,
            {
              inputTokens: 10,
              outputTokens: 0,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              tokens: 10,
              turns: 1,
              costUsd: 0.01,
            },
          ],
        ),
      ),
    }
    const segs = computeStackedSegments(
      tinySlicesBucket,
      'tokens',
      60,
      8,
      12,
      null,
    )
    const totalHeight = segs.reduce((s, seg) => s + seg.height, 0)
    expect(totalHeight).toBeLessThanOrEqual(8.01)
    for (const seg of segs) {
      expect(seg.y).toBeGreaterThanOrEqual(12)
    }

    const labels27 = computeVisibleLabelIndices(27)
    expect(labels27.has(25)).toBe(true)
    expect(labels27.has(26)).toBe(false)
    const labels30 = computeVisibleLabelIndices(30)
    expect(labels30.has(25)).toBe(true)
    expect(labels30.has(29)).toBe(true)

    // Issue #1315: Today hourly series produces 24 local hour buckets & non-zero negative delta clamps at -99%.
    const byHour = Array.from({ length: 24 }, (_, hour) => ({
      ...SAMPLE_SUMMARY,
      hour,
      totalTokens: hour === 9 ? 301_000 : 0,
      turns: hour === 9 ? 2 : 0,
      costUsd: hour === 9 ? 0.512 : 0,
      byEngine: {},
    }))
    const hourlySeries = buildChartSeries([], 'day', 'en', byHour)
    expect(hourlySeries).toHaveLength(24)
    expect(hourlySeries[9]?.isHour).toBe(true)
    expect(hourlySeries[9]?.label).toBe('09:00')
    expect(hourlySeries[9]?.tooltipHeading).toBe('09:00–09:59')
    expect(computeVisibleLabelIndices(24, true)).toEqual(
      new Set([0, 4, 8, 12, 16, 20, 23]),
    )
    expect(formatPeriodDelta(-0.996, 301_000)).toBe('-99%')
    expect(formatPeriodDelta(-1, 0)).toBe('-100%')
    expect(formatPeriodDelta(0.184, 500)).toBe('+18%')
    expect(
      summarizeRemoteHosts([
        { host: 'a', status: 'syncing', syncedAtMs: 1 },
        { host: 'b', status: 'timeout', syncedAtMs: null },
        { host: 'c', status: 'offline', syncedAtMs: null },
        { host: 'd', status: 'no_python', syncedAtMs: null },
      ]),
    ).toEqual({
      syncingCount: 1,
      offlineCount: 1,
      timeoutCount: 1,
      issueCount: 1,
    })
  })
})

describe('Usage navigation, persistence, and bilingual Command Palette', () => {
  test('recognizes usage view in headings, persistence, sidebar state, and bilingual ⌘K palette', () => {
    expect(pageHeadingFor({ name: 'usage' }, 'en').title).toBe('Usage')
    expect(pageHeadingFor({ name: 'usage' }, 'zh-Hans').title).toBe('用量')
    expect(parsePersistedView({ name: 'usage' })).toEqual({ name: 'usage' })
    expect(sidebarCurrentForView({ name: 'usage' })).toBe('usage')

    publishUsageTodayTokens(1_500_000)

    let openedUsage = false
    const noop = () => {}
    const items = buildAppPaletteItems({
      locale: 'zh-Hans',
      sidebarCollapsed: false,
      mod: '⌘',
      shiftMod: '⇧⌘',
      newSession: noop,
      openNewProject: noop,
      goHome: noop,
      goUsage: () => {
        openedUsage = true
      },
      goRoutines: noop,
      goMemory: noop,
      toggleSidebar: noop,
      openGeneralSettings: noop,
      openSettingsSection: noop,
      setTheme: noop,
    })

    const byEn = filterPaletteItems(items, 'usage')
    const byZh = filterPaletteItems(items, '用量')
    expect(byEn.some((i) => i.id === 'cmd:usage')).toBe(true)
    expect(byZh.some((i) => i.id === 'cmd:usage')).toBe(true)
    const cmd = items.find((i) => i.id === 'cmd:usage')
    expect(cmd?.label).toBe('打开用量统计')
    cmd?.onSelect()
    expect(openedUsage).toBe(true)
  })
})

describe('Usage UI components markup & localization', () => {
  test('renders Live Quotas (and hides completely when empty), KPI Ribbon, 3-state Model Table, Breakdowns, Chart, Heatmap, and Plan Popover', () => {
    const emptyQuotasHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(UsageQuotasStrip, { cards: [], nowMs: Date.now() }),
      ),
    )
    expect(emptyQuotasHtml).toBe('')

    const quotasHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(UsageQuotasStrip, {
          cards: SAMPLE_QUOTAS,
          nowMs: Date.UTC(2026, 11, 28, 12, 0),
        }),
      ),
    )
    expect(quotasHtml).toContain('Antigravity')
    expect(quotasHtml).toContain('data-quota-severity="crit"')
    expect(quotasHtml).toContain('data-quota-severity="warn"')
    expect(quotasHtml).toContain('data-quota-severity="healthy"')

    const kpiHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(UsageKpiRibbon, {
          summary: SAMPLE_SUMMARY,
          tokenDelta: 0.18,
          includedModelCount: 1,
          onOpenPlanPricing: () => {},
        }),
      ),
    )
    expect(kpiHtml).toContain('13.40M')
    expect(kpiHtml).toContain('87.2%')
    expect(kpiHtml).toContain('OK')
    expect(kpiHtml).toContain('$24.68')
    expect(kpiHtml).toContain('+18%')
    expect(kpiHtml).toContain('1 in plan')
    expect(kpiHtml).toContain('1 unpriced')

    const tableHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(UsageModelTable, { rows: SAMPLE_MODELS }),
      ),
    )
    expect(tableHtml).toContain('$22.15')
    expect(tableHtml).toContain('data-cost-status="included"')
    expect(tableHtml).toContain('Included')
    expect(tableHtml).toContain('data-cost-status="unknown"')
    expect(tableHtml).toContain('data-aux-pill="true"')

    const breakdownsHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(UsageBreakdowns, {
          byEngine: [
            {
              ...SAMPLE_SUMMARY,
              engine: 'codex',
              included: true,
              share: 0.5,
            } as UsageEngineBreakdown,
          ],
          byProject: [
            {
              ...SAMPLE_SUMMARY,
              projectSlug: 'vela-desktop',
              share: 0.7,
            } as UsageProjectBreakdown,
          ],
          byMachine: [
            {
              ...SAMPLE_SUMMARY,
              host: 'local',
              share: 0.8,
            } as UsageMachineBreakdown,
          ],
          onHoverEngine: () => {},
        }),
      ),
    )
    expect(breakdownsHtml).toContain('Codex')
    expect(breakdownsHtml).toContain('Included')
    expect(breakdownsHtml).toContain('vela-desktop')

    const chartHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(UsageDailyChart, {
          series: [
            {
              key: '2026-12-28',
              label: '12/28',
              isMonth: false,
              totalTokens: 1_000_000,
              costUsd: 1.5,
              turns: 20,
              cacheHitRate: 0.9,
              byEngine: {
                claude: {
                  inputTokens: 100_000,
                  outputTokens: 20_000,
                  cacheReadTokens: 880_000,
                  cacheWriteTokens: 0,
                  tokens: 1_000_000,
                  turns: 20,
                  costUsd: 1.5,
                },
              },
            },
          ],
          metric: 'tokens',
          onMetricChange: () => {},
          highlightEngine: null,
          onToggleLockEngine: () => {},
          onHoverEngine: () => {},
          selectedDate: '2026-12-28',
          drillDate: '2026-12-28',
          drillSummary: SAMPLE_SUMMARY,
          onSelectDate: () => {},
          onClearDate: () => {},
        }),
      ),
    )
    expect(chartHtml).toContain('vela-iui-chart-bar')
    expect(chartHtml).toContain('data-usage-day-inspector="true"')
    expect(chartHtml).toContain('Inspecting 2026-12-28')

    const heatHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(UsageHeatmap, {
          activityData: [
            {
              date: '2026-12-28',
              totalTokens: 500_000,
              turns: 12,
              costUsd: 0.8,
              level: 3,
            },
          ],
          selectedDate: '2026-12-28',
          onSelectDate: () => {},
        }),
      ),
    )
    expect(heatHtml).toContain('data-heat-date="2026-12-28"')
    expect(heatHtml).toContain('500K tokens in the past year')

    const popoverHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(UsagePlanPopover, {
          open: true,
          onOpenChange: () => {},
          includedEngines: { codex: true, agy: true },
          saving: false,
          onToggleEngine: () => {},
        }),
      ),
    )
    expect(popoverHtml).toContain('data-usage-plan-popover="true"')
    expect(popoverHtml).toContain('data-plan-switch="codex"')

    // Verify negative delta uses neutral styling (never vermilion) and 3-state KPI cost displays Included/—.
    const negIncludedKpiHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(UsageKpiRibbon, {
          summary: { ...SAMPLE_SUMMARY, costUsd: 0, costStatus: 'included' },
          tokenDelta: -0.25,
          includedModelCount: 2,
          onOpenPlanPricing: () => {},
        }),
      ),
    )
    expect(negIncludedKpiHtml).toContain('-25%')
    expect(negIncludedKpiHtml).toContain('bg-fill-quiet text-muted')
    expect(negIncludedKpiHtml).toContain('Included')

    const unknownKpiHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(UsageKpiRibbon, {
          summary: { ...SAMPLE_SUMMARY, costUsd: 0, costStatus: 'unknown' },
          tokenDelta: null,
          includedModelCount: 0,
          onOpenPlanPricing: () => {},
        }),
      ),
    )
    expect(unknownKpiHtml).toContain('data-cost-status="unknown"')
    expect(unknownKpiHtml).toContain('>—<')

    const monthlyChartHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(UsageDailyChart, {
          series: [
            {
              key: '2026-12',
              label: 'Dec',
              isMonth: true,
              totalTokens: 5_000_000,
              costUsd: 10,
              turns: 50,
              cacheHitRate: 0.9,
              byEngine: {},
            },
          ],
          metric: 'tokens',
          onMetricChange: () => {},
          highlightEngine: null,
          onToggleLockEngine: () => {},
          onHoverEngine: () => {},
          selectedDate: null,
          drillDate: null,
          drillSummary: null,
          onSelectDate: () => {},
          onClearDate: () => {},
        }),
      ),
    )
    expect(monthlyChartHtml).toContain('Monthly totals across engines')
    expect(monthlyChartHtml).not.toContain('data-interactive="true"')

    const emptyBreakdownsHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(UsageBreakdowns, {
          byEngine: [],
          byProject: [],
          byMachine: [],
          onHoverEngine: () => {},
        }),
      ),
    )
    expect(emptyBreakdownsHtml).toContain('No activity')

    const emptyTableHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(UsageModelTable, { rows: [] }),
      ),
    )
    expect(emptyTableHtml).toContain('No activity')

    expect(isTextEditableTarget(null)).toBe(false)

    // Codex P1: Plan popover loading & error states lock switches and surface inline Retry.
    const planLoadingHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(UsagePlanPopover, {
          open: true,
          onOpenChange: () => {},
          includedEngines: {},
          preferencesStatus: 'loading',
          saving: false,
          onToggleEngine: () => {},
        }),
      ),
    )
    expect(planLoadingHtml).toContain('data-usage-plan-loading="true"')
    expect(planLoadingHtml).toContain('disabled=""')
    expect(planLoadingHtml).not.toContain('(0)')

    const planErrorHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(UsagePlanPopover, {
          open: true,
          onOpenChange: () => {},
          includedEngines: {},
          preferencesStatus: 'error',
          preferencesError: 'EACCES preferences.json',
          saving: false,
          onToggleEngine: () => {},
          onRetryPreferences: () => {},
        }),
      ),
    )
    expect(planErrorHtml).toContain('data-usage-plan-error="true"')
    expect(planErrorHtml).toContain('EACCES preferences.json')
    expect(planErrorHtml).toContain('data-usage-plan-retry="true"')

    // Codex P1: Quotas strip surfaces error + Retry when getQuotas fails instead of hiding silently.
    const quotasErrorHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(UsageQuotasStrip, {
          cards: [],
          nowMs: Date.now(),
          error: 'OAuth refresh failed',
          onRetry: () => {},
        }),
      ),
    )
    expect(quotasErrorHtml).toContain('data-usage-quotas-error="true"')
    expect(quotasErrorHtml).toContain('OAuth refresh failed')
    expect(quotasErrorHtml).toContain('data-usage-quotas-retry="true"')

    // Codex P2: resolveDrillSummary falls back to activityData when byDate is empty (empty period + annual history).
    const fallbackSummary = resolveDrillSummary(
      '2026-12-20',
      '__all__\0__all__\0__all__',
      null,
      {
        period: 'day',
        startDate: '2026-12-28',
        endDate: '2026-12-28',
        selectedDate: null,
        summary: { ...SAMPLE_SUMMARY, totalTokens: 0, turns: 0 },
        byDate: [],
        activityData: [
          {
            date: '2026-12-20',
            totalTokens: 1_250_000,
            turns: 32,
            costUsd: 2.4,
            level: 3,
          },
        ],
        byEngine: [],
        byProject: [],
        byMachine: [],
        byModel: [],
        filters: { engines: [], hosts: ['local'], models: [] },
        syncMeta: {
          lastSyncMs: null,
          scanning: false,
          scannedFiles: 0,
          totalEvents: 0,
          remoteHosts: [],
        },
      },
    )
    expect(fallbackSummary?.totalTokens).toBe(1_250_000)
    expect(fallbackSummary?.turns).toBe(32)

    // Issue #1315: UsageHostsStatus honestly distinguishes syncing/timeout/offline and UsageHeatmap preserves Jan after late-Dec week 0.
    const hostsStatusHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(UsageHostsStatus, {
          lastSyncMs: Date.UTC(2026, 11, 29, 1, 0),
          nowMs: Date.UTC(2026, 11, 29, 1, 0, 12),
          scanning: false,
          remoteHosts: [
            {
              host: 'mac-a',
              status: 'syncing',
              syncedAtMs: Date.UTC(2026, 11, 29, 1, 0),
            },
            {
              host: 'mac-b',
              status: 'timeout',
              syncedAtMs: null,
              error: 'Timed out after 15s',
            },
          ],
          totalHosts: 3,
          onRetrySync: () => {},
        }),
      ),
    )
    expect(hostsStatusHtml).toContain('1 syncing')
    expect(hostsStatusHtml).toContain('1 timed out')
    expect(hostsStatusHtml).not.toContain('offline')

    const multiIssueHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(UsageHostsStatus, {
          lastSyncMs: 1_798_448_400_000,
          nowMs: 1_798_448_410_000,
          scanning: false,
          remoteHosts: [
            { host: 'b1', status: 'error', syncedAtMs: null, error: 'e1' },
            { host: 'b2', status: 'no_python', syncedAtMs: null, error: 'e2' },
          ],
          totalHosts: 3,
          onRetrySync: () => {},
        }),
      ),
    )
    expect(multiIssueHtml).toContain('2 sync issues')

    // Verify both 1-week (Dec 30) and 2-week (Dec 21) leading stubs never drop Jan.
    for (const startDay of [21, 30]) {
      const decStartActivity: UsageActivityDay[] = Array.from(
        { length: 365 },
        (_, i) => {
          const d = new Date(Date.UTC(2025, 11, startDay + i))
          return {
            date: d.toISOString().slice(0, 10),
            totalTokens: i === 364 ? 301_000 : 0,
            turns: i === 364 ? 2 : 0,
            costUsd: 0,
            level: i === 364 ? 4 : 0,
          }
        },
      )
      const decHeatHtml = renderToStaticMarkup(
        createElement(
          I18nProvider,
          null,
          createElement(UsageHeatmap, {
            activityData: decStartActivity,
            selectedDate: null,
            onSelectDate: () => {},
          }),
        ),
      )
      expect(decHeatHtml).toContain('>Jan<')
      expect(decHeatHtml).toContain('>Feb<')
    }

    // Verify zh-Hans localization renders cleanly.
    applyLocalePreference('zh-Hans', 'zh-Hans', false)
    const zhTableHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(UsageModelTable, { rows: SAMPLE_MODELS }),
      ),
    )
    expect(zhTableHtml).toContain('模型明细统计')
    expect(zhTableHtml).toContain('订阅包含')
  })
})

describe('Usage Slice 2 static guardrails', () => {
  test('keeps app.tsx < 550L, every usage file < 450L, and zero hardcoded hex in renderer/usage', () => {
    const desktopRoot = resolve(import.meta.dir, '..')
    const appSrc = readFileSync(
      join(desktopRoot, 'src/renderer/app.tsx'),
      'utf8',
    )
    expect(appSrc.split('\n').length).toBeLessThan(550)

    const usageDir = join(desktopRoot, 'src/renderer/usage')
    for (const file of readdirSync(usageDir)) {
      if (!file.endsWith('.ts') && !file.endsWith('.tsx')) continue
      const src = readFileSync(join(usageDir, file), 'utf8')
      expect(src.split('\n').length).toBeLessThan(450)
      expect(src).not.toMatch(/#[0-9a-fA-F]{3,8}\b/)
      expect(src).not.toMatch(/from\s+['"](?:bun:|node:|electron['"/])/)
    }

    const usageCss = readFileSync(
      join(desktopRoot, 'src/styles/usage.css'),
      'utf8',
    )
    expect(usageCss).toContain(':root:where(')
    expect(usageCss).toContain('--vela-usage-warning: #9a580b;')
  })
})
