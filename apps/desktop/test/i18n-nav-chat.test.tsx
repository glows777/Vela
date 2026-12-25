import { afterEach, describe, expect, test } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { PageError } from '../src/renderer/components/page-error.tsx'
import {
  buildDesktopSlashCommands,
  filterSlashCommands,
} from '../src/renderer/components/slash-commands.ts'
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
import { executeDesktopSlashCommand } from '../src/renderer/components/use-slash-executor.ts'
import {
  formatApprovalAge,
  formatClock,
  formatFullTime,
  formatShortTime,
  formatStateWord,
  groupThreads,
  larkStartHint,
  projectName,
  projectTag,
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
import { BranchTree } from '../src/renderer/session/branch-tree.tsx'
import { currentStage } from '../src/renderer/session/progress.ts'
import { SessionErrorCard } from '../src/renderer/session/session-error-card.tsx'
import { initialSnapshot } from '../src/renderer/store-state.ts'
import type { MessageToolCall, Project, Session } from '../src/shared/bridge.ts'
import { createTranslator } from '../src/shared/i18n/index.ts'

afterEach(() => {
  applyLocalePreference('en', 'en', false)
})

function makeSession(
  overrides: Partial<Session> & { sessionId: string },
): Session {
  return {
    channel: 'local',
    chatId: 'proj-1',
    chatKind: 'direct',
    projectId: 'proj-1',
    task: 'Sample thread',
    state: 'done',
    requester: { id: 'local-user', name: 'You' },
    updatedAt: '2026-12-22T09:30:00.000Z',
    ...overrides,
  }
}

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

  test('localizes state words, project labels, lark start hints, and thread groups', () => {
    const localProj: Project = {
      id: 'p1',
      channel: 'local',
      name: 'Vela',
      cwd: '/tmp/vela',
    }
    const unnamedLark: Project = {
      id: 'oc_1234567890',
      channel: 'lark',
      sessionId: 's-lark',
    }
    expect(projectTag(localProj, 'zh-Hans')).toBe('本地')
    expect(projectTag(unnamedLark, 'zh-Hans')).toBe('Lark')
    expect(projectName(unnamedLark, 'zh-Hans')).toBe('Lark 群组 567890')
    expect(larkStartHint('研发群', 'zh-Hans')).toBe(
      'Vela 将在 研发群 中为你开启新话题。',
    )

    expect(formatStateWord('running', 'zh-Hans')).toBe('运行中')
    expect(formatStateWord('waiting', 'zh-Hans')).toBe('待你确认')
    expect(formatStateWord('done', 'zh-Hans')).toBe('已完成')
    expect(formatStateWord('stopped', 'zh-Hans')).toBe('已停止')
    expect(formatStateWord('unstarted', 'zh-Hans')).toBe('未开始')

    const grouped = groupThreads(
      [
        makeSession({ sessionId: 'w', state: 'waiting' }),
        makeSession({ sessionId: 'r', state: 'running' }),
        makeSession({ sessionId: 'd', state: 'done', blank: false }),
        makeSession({ sessionId: 'b', state: 'done', blank: true }),
      ],
      'zh-Hans',
    )
    expect(grouped.activeGroups.map((g) => g.label)).toEqual([
      '待你确认',
      '运行中',
      '待审阅',
      '未开始',
    ])
  })
})

describe('Slice 3 i18n: bilingual ⌘K command palette search', () => {
  const noop = () => {}
  const buildZhPalette = () =>
    buildAppPaletteItems({
      locale: 'zh-Hans',
      projects: [
        { id: 'p1', channel: 'local', name: 'Vela', cwd: '/tmp/vela' },
      ],
      sessions: {
        hub: makeSession({ sessionId: 'hub', projectId: 'p1', isHub: true }),
      },
      herdrSnapshot: {
        connection: 'connected',
        terminals: [],
        machines: [],
        herdrAppAvailable: true,
      },
      activeProject: {
        id: 'p1',
        channel: 'local',
        name: 'Vela',
        cwd: '/tmp/vela',
      },
      hasSessionsRail: true,
      panelOpen: false,
      sidebarCollapsed: false,
      canInspect: true,
      inspectorOpen: false,
      mod: '⌘',
      shiftMod: '⇧⌘',
      openProjectPage: noop,
      openSession: noop,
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
      togglePanel: noop,
      toggleInspector: noop,
      openProjectSettings: noop,
      openNewMainSession: noop,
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

    expect(
      filterPaletteItems(items, 'inspector').some(
        (item) => item.id === 'cmd:toggle-inspector',
      ),
    ).toBe(true)
    expect(
      filterPaletteItems(items, '检查器').some(
        (item) => item.id === 'cmd:toggle-inspector',
      ),
    ).toBe(true)
  })
})

describe('Slice 3 i18n: nav & chat helpers and SSR rendering in zh-Hans', () => {
  test('slash commands keep command names intact while localizing descriptions and execution notices', async () => {
    const cmds = buildDesktopSlashCommands(undefined, undefined, 'zh-Hans')
    expect(cmds.map((c) => c.name)).toContain('ui')
    expect(cmds.map((c) => c.name)).toContain('model')
    expect(cmds.map((c) => c.name)).toContain('compact')
    expect(cmds.find((c) => c.name === 'compact')?.description).toContain(
      '压缩',
    )
    expect(cmds.find((c) => c.name === 'ui')?.description).toContain(
      'Intelligent UI',
    )
    expect(filterSlashCommands(cmds, '压缩')[0]?.name).toBe('compact')

    const hotkeys = await executeDesktopSlashCommand({
      rawText: '/hotkeys',
      locale: 'zh-Hans',
    })
    expect(hotkeys.handled).toBe(true)
    expect(hotkeys.notice).toContain('命令面板')
    expect(hotkeys.notice).toContain('切换检查器')

    const uiEmpty = await executeDesktopSlashCommand({
      rawText: '/ui',
      locale: 'zh-Hans',
    })
    expect(uiEmpty.handled).toBe(true)
    expect(uiEmpty.notice).toContain('/ui')
    expect(uiEmpty.notice).toContain('交互视图')

    const badThinking = await executeDesktopSlashCommand({
      rawText: '/thinking ultra',
      locale: 'zh-Hans',
    })
    expect(badThinking.error).toContain('无效的思考强度')
  })

  test('tool-summary, progress, pageHeadingFor, and home helpers localize cleanly in zh-Hans', () => {
    const tZh = createTranslator('zh-Hans')
    expect(pageHeadingFor({ name: 'routines' }, {}, 'zh-Hans').title).toBe(
      '定时唤醒',
    )
    expect(pageHeadingFor({ name: 'memory' }, {}, 'zh-Hans').title).toBe('记忆')
    expect(pageHeadingFor({ name: 'settings' }, {}, 'zh-Hans').title).toBe(
      '设置',
    )
    expect(homeHeadline(0, 0, tZh, 'zh-Hans')).toBe('交给 Vela 一个任务')
    expect(homeHeadline(2, 0, tZh, 'zh-Hans')).toBe('一切就绪')
    expect(homeHeadline(2, 3, tZh, 'zh-Hans')).toBe('有 3 项待你确认')
    expect(homeSummary(initialSnapshot, tZh)).toBe('0 个项目')
    expect(herdrTargetPlaceholder('claude', tZh)).toBe(
      '开始一个 Claude Code 会话…',
    )
    expect(currentStage({ stage: 'retry', state: 'started' }, 'zh-Hans')).toBe(
      '重试中',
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
          project: {
            id: 'p1',
            channel: 'local',
            name: 'Vela',
            cwd: '/tmp/vela',
          },
          onNewMainSession: () => {},
          onOpenProjectSettings: () => {},
          onToggleInspector: () => {},
          onTogglePanel: () => {},
          panelKind: 'threads',
          panelOpen: false,
        }),
      ),
    )
    expect(headerHtml).toContain('主会话')
    expect(headerHtml).toContain('本地')
    expect(headerHtml).toContain('新建主会话…')
    expect(headerHtml).toContain('项目设置')
    expect(headerHtml).toContain('切换检查器')
    expect(headerHtml).toContain('显示子线程')

    const chatHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh-Hans' },
        createElement(
          'div',
          null,
          createElement(TodoCard, { items: [] }),
          createElement(SessionErrorCard, {
            message: 'HTTP 401 Unauthorized',
            onRetry: () => {},
            onDismiss: () => {},
            onUpdateKey: () => {},
          }),
          createElement(ThinkingBlock, {
            text: 'reasoning',
            active: true,
            sessionId: 's1',
            blockId: 'live',
          }),
          createElement(BranchTree, {
            sessionId: 's1',
            branches: {
              blocked: false,
              refresh: async () => {},
              info: {
                native: true,
                canClone: false,
                leafId: null,
                entries: [],
              },
              error: undefined,
            },
          }),
          createElement(PageError, { message: 'boom', onDismiss: () => {} }),
        ),
      ),
    )
    expect(chatHtml).toContain('任务列表已清空。')
    expect(chatHtml).toContain('Vela 因错误已停止。')
    expect(chatHtml).toContain('模型错误')
    expect(chatHtml).toContain('更新密钥')
    expect(chatHtml).toContain('重试')
    expect(chatHtml).toContain('思考中…')
    expect(chatHtml).toContain('此会话中暂无消息。')
    expect(chatHtml).toContain('关闭错误提示')
  })
})
