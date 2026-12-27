import { afterEach, describe, expect, test } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { PageError } from '../src/renderer/components/page-error.tsx'
import { ThinkingBlock } from '../src/renderer/components/thinking-block.tsx'
import { levelName } from '../src/renderer/components/thinking-slider.tsx'
import { TodoCard } from '../src/renderer/components/todo-card.tsx'
import {
  formatCompactStepTools,
  formatRollupLabel,
  formatStepBlockLabel,
  normalizeToolDisplay,
  summarizeToolGroup,
} from '../src/renderer/components/tool-summary.ts'
import {
  formatApprovalAge,
  formatClock,
  formatFullTime,
  formatShortTime,
} from '../src/renderer/format.ts'
import { pageHeadingFor } from '../src/renderer/frame/app-navigation.ts'
import { buildAppPaletteItems } from '../src/renderer/frame/app-palette.ts'
import { BootScreen } from '../src/renderer/frame/boot-screen.tsx'
import { filterPaletteItems } from '../src/renderer/frame/command-palette-model.ts'
import { HeaderBar } from '../src/renderer/frame/header-bar.tsx'
import {
  herdrTargetPlaceholder,
  homeHeadline,
  homeSummary,
} from '../src/renderer/home/home-helpers.ts'
import { applyLocalePreference, I18nProvider } from '../src/renderer/i18n.tsx'
import type { MessageToolCall } from '../src/shared/bridge.ts'
import { createTranslator } from '../src/shared/i18n/index.ts'

afterEach(() => {
  applyLocalePreference('en', 'en', false)
})

describe('Slice 3 i18n: format.ts locale-aware formatting', () => {
  test('formats clock, short dates, approval age, and full time in zh-Hans without en-US hardcoding', () => {
    const now = new Date(2026, 11, 12, 15, 0, 0).getTime()
    const today = new Date(2026, 11, 12, 9, 5, 0).toISOString()
    const yesterday = new Date(2026, 11, 11, 9, 0, 0).toISOString()
    const fiveDaysAgo = new Date(2026, 11, 7, 10, 0, 0).toISOString()

    expect(formatClock(today, 'zh-Hans')).toBe('09:05')
    expect(formatShortTime(today, now, 'zh-Hans')).toBe('09:05')
    expect(formatShortTime(fiveDaysAgo, now, 'zh-Hans')).toBe('12月7日')
    expect(formatApprovalAge(yesterday, now, 'zh-Hans')).toBe('昨天')
    expect(formatApprovalAge(fiveDaysAgo, now, 'zh-Hans')).toBe(
      '12月7日 · 5天前',
    )
    expect(formatFullTime(fiveDaysAgo, 'zh-Hans')).toContain('2026年12月7日')

    // Reactive default picks up active locale state.
    applyLocalePreference('zh-Hans', 'zh-Hans', false)
    expect(formatApprovalAge(yesterday, now)).toBe('昨天')
    expect(formatShortTime(fiveDaysAgo, now)).toBe('12月7日')
  })
})

describe('Slice 3 i18n: bilingual ⌘K command palette search', () => {
  const noop = () => {}
  const buildZhPalette = () =>
    buildAppPaletteItems({
      locale: 'zh-Hans',
      herdrSnapshot: {
        connection: 'connected',
        terminals: [],
        machines: [],
        herdrAppAvailable: true,
      },
      sidebarCollapsed: false,
      mod: '⌘',
      shiftMod: '⇧⌘',
      openAgent: noop,
      openNewAgent: noop,
      openAgentInHerdr: noop,
      jumpNextAttentionAgent: noop,
      jumpNextAgent: noop,
      jumpPrevAgent: noop,
      newSession: noop,
      openNewProject: noop,
      goHome: noop,
      goRoutines: noop,
      goMemory: noop,
      toggleSidebar: noop,
      openGeneralSettings: noop,
      openSettingsSection: noop,
      setTheme: noop,
      appearance: { theme: 'system' },
      updateAppearance: noop,
    })

  test('matches commands in zh-Hans mode with English, Chinese, and mixed bilingual keywords', () => {
    const items = buildZhPalette()

    const byEnSettings = filterPaletteItems(items, 'settings')
    const byZhSettings = filterPaletteItems(items, '设置')
    expect(byEnSettings.some((item) => item.id === 'cmd:settings')).toBe(true)
    expect(byZhSettings.some((item) => item.id === 'cmd:settings')).toBe(true)
    expect(items.find((item) => item.id === 'cmd:settings')?.label).toBe(
      '打开设置',
    )

    expect(
      filterPaletteItems(items, 'dark').some(
        (item) => item.id === 'cmd:theme-dark',
      ),
    ).toBe(true)
    expect(
      filterPaletteItems(items, '深色').some(
        (item) => item.id === 'cmd:theme-dark',
      ),
    ).toBe(true)
    expect(
      filterPaletteItems(items, '主题 dark').some(
        (item) => item.id === 'cmd:theme-dark',
      ),
    ).toBe(true)

    expect(
      filterPaletteItems(items, 'routines').some(
        (item) => item.id === 'cmd:routines',
      ),
    ).toBe(true)
    expect(
      filterPaletteItems(items, '定时唤醒').some(
        (item) => item.id === 'cmd:routines',
      ),
    ).toBe(true)

    expect(
      filterPaletteItems(items, 'terminal').some(
        (item) => item.id === 'cmd:new-agent',
      ),
    ).toBe(true)
    expect(
      filterPaletteItems(items, '终端').some(
        (item) => item.id === 'cmd:new-agent',
      ),
    ).toBe(true)
  })
})

describe('Slice 3 i18n: nav & chat helpers and SSR rendering in zh-Hans', () => {
  test('tool-summary, pageHeadingFor, and home helpers localize cleanly in zh-Hans', () => {
    const tZh = createTranslator('zh-Hans')
    expect(pageHeadingFor({ name: 'routines' }, 'zh-Hans').title).toBe(
      '定时唤醒',
    )
    expect(pageHeadingFor({ name: 'memory' }, 'zh-Hans').title).toBe('记忆')
    expect(pageHeadingFor({ name: 'settings' }, 'zh-Hans').title).toBe('设置')
    expect(homeHeadline(0, 0, tZh, 'zh-Hans')).toBe('交给 Vela 一个任务')
    expect(homeHeadline(2, 0, tZh, 'zh-Hans')).toBe('一切就绪')
    expect(homeHeadline(2, 3, tZh, 'zh-Hans')).toBe('有 3 项待你确认')
    expect(homeSummary(tZh, undefined, { projectCount: 0 })).toBe('0 个项目')
    expect(herdrTargetPlaceholder('claude', tZh)).toBe(
      '开始一个 Claude Code 会话…',
    )
    expect(levelName('high', 'zh-Hans')).toBe('高')
    expect(levelName('xhigh', 'zh-Hans')).toBe('极高')

    const tools: MessageToolCall[] = [
      { id: '1', name: 'bash', input: 'ls', status: 'done', durationMs: 10 },
      { id: '2', name: 'read', input: 'a.ts', status: 'done', durationMs: 20 },
    ]
    expect(normalizeToolDisplay(tools[0]!, 'zh-Hans').kind).toBe('命令')
    expect(summarizeToolGroup(tools, 'zh-Hans').label).toBe(
      '运行了 1 条命令、读取了 1 个文件',
    )
    expect(
      formatRollupLabel(
        { durationMs: 12_400, toolCount: 2, hasCommentary: false },
        'zh-Hans',
      ),
    ).toBe('已处理 12 秒')
    expect(formatCompactStepTools(tools, false, 'zh-Hans')).toBe(
      '运行了 1 条命令、读取了 1 个文件',
    )
    expect(
      formatStepBlockLabel(
        { tools, hasThinking: true, durationMs: 23_000 },
        'zh-Hans',
      ),
    ).toBe('已思考 23 秒 · 运行了 1 条命令、读取了 1 个文件')
    const mixedOtherTools: MessageToolCall[] = [
      { id: '1', name: 'bash', input: 'ls', status: 'done' },
      { id: '2', name: 'post_message', status: 'done' },
      { id: '3', name: 'swarm', status: 'done' },
    ]
    expect(formatCompactStepTools(mixedOtherTools, false, 'zh-Hans')).toBe(
      '执行了 1 条命令及 2 个其他步骤',
    )
  })

  test('renders key nav and chat components in zh-Hans with single ellipsis and Glossary 4A terms', () => {
    const bootHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh-Hans' },
        createElement(BootScreen, { onRetry: () => {} }),
      ),
    )
    expect(bootHtml).toContain('正在连接 Vela…')
    expect(bootHtml).not.toContain('……')

    const headerHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh-Hans' },
        createElement(HeaderBar, {
          title: '定时唤醒',
          sidebarCollapsed: true,
          onToggleSidebar: () => {},
        }),
      ),
    )
    expect(headerHtml).toContain('定时唤醒')
    expect(headerHtml).toContain('显示侧栏')

    const chatHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh-Hans' },
        createElement(
          'div',
          null,
          createElement(TodoCard, { items: [] }),
          createElement(ThinkingBlock, {
            text: 'reasoning',
            active: true,
            sessionId: 's1',
            blockId: 'live',
          }),
          createElement(PageError, { message: 'boom', onDismiss: () => {} }),
        ),
      ),
    )
    expect(chatHtml).toContain('任务列表已清空。')
    expect(chatHtml).toContain('思考中…')
    expect(chatHtml).toContain('关闭错误提示')
  })
})
