import { afterEach, describe, expect, test } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { ArtifactCard } from '../src/renderer/artifacts/artifact-card.tsx'
import { localizeArtifactKindLabel } from '../src/renderer/artifacts/artifact-types.ts'
import { HerdrBindBanner } from '../src/renderer/herdr/herdr-bind-banner.tsx'
import { formatContextTooltip } from '../src/renderer/herdr/herdr-context-ring.tsx'
import {
  formatFinishedSummary,
  HerdrFinishedBar,
} from '../src/renderer/herdr/herdr-finished-bar.tsx'
import { formatHerdrDrawerMeta } from '../src/renderer/herdr/herdr-inspector-state.ts'
import { localizeHerdrEffort } from '../src/renderer/herdr/herdr-model-list.tsx'
import { HerdrQueueDock } from '../src/renderer/herdr/herdr-queue-dock.tsx'
import { localizedHerdrSideChatSlashCommands } from '../src/renderer/herdr/herdr-side-chat.tsx'
import { buildHerdrSidebarModel } from '../src/renderer/herdr/herdr-sidebar-model.ts'
import {
  buildHerdrStatusSidebarView,
  buildHerdrTimeSidebarView,
  formatHerdrRelativeTime,
} from '../src/renderer/herdr/herdr-sidebar-sort.ts'
import {
  deriveHerdrStartupState,
  formatStartupElapsed,
} from '../src/renderer/herdr/herdr-startup-card.tsx'
import { HerdrTopbar } from '../src/renderer/herdr/herdr-topbar.tsx'
import { formatCloseReason } from '../src/renderer/herdr/terminal-viewport-helpers.ts'
import { toHerdrSlashMenuItems } from '../src/renderer/herdr/use-herdr-commands.ts'
import {
  formatHerdrElapsed,
  formatHerdrEngineLabel,
} from '../src/renderer/herdr/view-helpers.ts'
import { applyLocalePreference } from '../src/renderer/i18n.tsx'
import { InspectorDiffViewer } from '../src/renderer/inspector/inspector-diff-viewer.tsx'
import { VelaChart } from '../src/renderer/intelligent-ui/primitive-chart.tsx'
import {
  VelaDiff,
  VelaTable,
} from '../src/renderer/intelligent-ui/primitives-data.tsx'
import {
  localizedUiSlashCommand,
  resolveUiSlashSubmission,
} from '../src/renderer/intelligent-ui/ui-command.ts'
import type { ArtifactKind } from '../src/shared/artifacts.ts'
import type {
  HerdrSnapshot,
  HerdrTerminal,
  HerdrTerminalQueueState,
} from '../src/shared/herdr.ts'
import { createTranslator } from '../src/shared/i18n/index.ts'
import enArtifacts from '../src/shared/i18n/locales/en/artifacts.json'
import enHerdr from '../src/shared/i18n/locales/en/herdr.json'
import enInspector from '../src/shared/i18n/locales/en/inspector.json'
import zhArtifacts from '../src/shared/i18n/locales/zh-Hans/artifacts.json'
import zhHerdr from '../src/shared/i18n/locales/zh-Hans/herdr.json'
import zhInspector from '../src/shared/i18n/locales/zh-Hans/inspector.json'

afterEach(() => {
  applyLocalePreference('en', 'en', false)
})

function makeTerminal(overrides: Partial<HerdrTerminal> = {}): HerdrTerminal {
  return {
    address: 'claude-1',
    machine: null,
    engine: 'claude',
    name: 'claude-1',
    title: 'Build',
    labels: {},
    argv: ['claude'],
    cwd: '/tmp/vela',
    state: 'live',
    created_ms: Date.UTC(2026, 11, 21, 10, 0, 0),
    finished_ms: null,
    pid: 1234,
    parent: null,
    cols: 120,
    rows: 40,
    keep: false,
    reason: null,
    exit_code: null,
    signal: null,
    turn: 1,
    reported: false,
    status: {
      app: 'claude',
      state: 'idle',
      message: '',
    },
    status_ms: Date.UTC(2026, 11, 21, 11, 55, 0),
    records: {},
    foreground: null,
    first_message: null,
    template: null,
    identity: 'claude-1',
    ...overrides,
  }
}

describe('Slice 4 i18n — herdr domain', () => {
  test('formatContextTooltip formats numbers locale-aware without hardcoded en-US', () => {
    expect(
      formatContextTooltip(
        { usedTokens: 12345, maxTokens: 200000, percent: 6.2 },
        'en',
      ),
    ).toBe('Context: 12,345 / 200,000 (6%)')
    expect(
      formatContextTooltip(
        { usedTokens: 12345, maxTokens: 200000, percent: 6.2 },
        'zh-Hans',
      ),
    ).toBe('上下文：12,345 / 200,000（6%）')
    expect(
      formatContextTooltip(
        { usedTokens: 4200, maxTokens: null, percent: null },
        'zh-Hans',
      ),
    ).toBe('上下文：4,200 Token')
  })

  test('pure herdr helpers localize cleanly in en and zh-Hans', () => {
    const tEn = createTranslator('en')
    const tZh = createTranslator('zh-Hans')
    const terminal = makeTerminal()

    expect(formatHerdrEngineLabel(terminal, tEn)).toBe(
      'claude · via herdr-core',
    )
    expect(formatHerdrEngineLabel(terminal, tZh)).toBe(
      'claude · 通过 herdr-core',
    )
    expect(formatHerdrElapsed(65_000, tEn)).toBe('1m 5s')
    expect(formatHerdrElapsed(65_000, tZh)).toBe('1 分 5 秒')
    expect(formatStartupElapsed(12_000, tZh)).toBe('12 秒')

    expect(
      formatFinishedSummary(
        makeTerminal({ state: 'finished', exit_code: 0 }),
        tZh,
      ),
    ).toEqual({ label: '已完成 · 退出码 0', failed: false })
    expect(
      formatFinishedSummary(
        makeTerminal({ state: 'finished', exit_code: 2 }),
        tZh,
      ),
    ).toEqual({ label: '已退出 · 退出码 2', failed: true })

    expect(formatCloseReason(null, tZh)).toBe('已断开连接')
    expect(formatCloseReason({ reason: 'network lost' }, tZh)).toBe(
      '已断开连接：network lost',
    )

    expect(
      formatHerdrDrawerMeta(
        'commit',
        {
          isRepo: true,
          branch: 'main',
          ahead: 3,
          behind: 0,
          staged: [],
          unstaged: [],
          untracked: [],
          totalAdditions: 0,
          totalDeletions: 0,
        },
        '/tmp/vela',
        undefined,
        tZh,
      ),
    ).toBe('main · ↑领先 3')

    expect(localizeHerdrEffort('xhigh', tEn)).toBe('Extra high')
    expect(localizeHerdrEffort('xhigh', tZh)).toBe('极高')

    const startupZh = deriveHerdrStartupState({
      phase: 'opening',
      engineLabel: 'Claude Code',
      hasFirstMessage: true,
      terminal: undefined,
      bindingKind: undefined,
      transcriptMessages: [],
      t: tZh,
    })
    expect(startupZh?.headline).toBe('正在打开标签页…')
    expect(startupZh?.steps.map((s) => s.label)).toEqual([
      '正在打开标签页',
      '正在启动 Claude Code',
      '正在发送消息',
    ])

    const now = Date.UTC(2026, 11, 21, 12, 0, 0)
    expect(formatHerdrRelativeTime(now - 5 * 60_000, now, tEn)).toBe('5m')
    expect(formatHerdrRelativeTime(now - 5 * 60_000, now, tZh)).toBe('5分')

    const snapshot: HerdrSnapshot = {
      connection: 'connected',
      socketPath: '/tmp/hc.sock',
      version: '1.0.0',
      coreName: 'local',
      features: [],
      terminals: [terminal],
      machines: [],
      docs: {},
      templates: [],
      herdrAppAvailable: true,
      sessionTitles: {},
    }
    const model = buildHerdrSidebarModel(snapshot)
    const timeView = buildHerdrTimeSidebarView(model, now, tZh)
    expect(timeView.sections[0]?.label).toBe('今天')
    const statusView = buildHerdrStatusSidebarView(model, tZh)
    expect(statusView.sections[0]?.label).toBe('空闲')

    const slashItems = toHerdrSlashMenuItems([], true, tZh)
    expect(slashItems.map((i) => i.name)).toEqual(['btw', 'side', 'ui'])
    expect(slashItems[0]?.description).toContain('旁白追问')
    expect(localizedHerdrSideChatSlashCommands(tEn)[0]?.description).toContain(
      'read-only side question',
    )
  })

  test('HerdrTopbar, HerdrQueueDock, HerdrFinishedBar, and HerdrBindBanner render zh-Hans with Glossary 4A intact', () => {
    applyLocalePreference('zh-Hans', 'zh-Hans', false)
    const terminal = makeTerminal()
    const noop = () => {}

    const topbarHtml = renderToStaticMarkup(
      createElement(HerdrTopbar, {
        terminal,
        engine: 'claude',
        title: 'Build',
        subtitle: '…/vela',
        cwd: '/tmp/vela',
        isGuiChat: true,
        viewMode: 'chat',
        effectiveDrawer: null,
        artifactCount: 2,
        changedCount: 3,
        herdrAppAvailable: true,
        sidebarCollapsed: false,
        isMac: true,
        onChangeViewMode: noop,
        onToggleViewMode: noop,
        onToggleDrawer: noop,
        onOpenInHerdr: noop,
        onCopyAddress: noop,
        onRename: noop,
      }),
    )
    expect(topbarHtml).toContain('对话')
    expect(topbarHtml).toContain('终端')
    expect(topbarHtml).toContain('文件')
    expect(topbarHtml).toContain('变更')
    expect(topbarHtml).toContain('提交')
    expect(topbarHtml).toContain('Artifacts')

    const queue: HerdrTerminalQueueState = {
      paused: true,
      pausedReason: 'blocked',
      items: [
        {
          id: 'q1',
          text: 'Check logs',
          createdAt: Date.now(),
          attachments: [
            { name: 'shot.png', isImage: true, size: 1200 },
            { name: 'a.ts', isImage: false, size: 400 },
            { name: 'b.ts', isImage: false, size: 500 },
          ],
        },
        {
          id: 'q2',
          text: 'Inspect screenshot',
          createdAt: Date.now(),
          attachments: [{ name: 'ui.png', isImage: true, size: 800 }],
        },
      ],
    }
    const queueHtml = renderToStaticMarkup(
      createElement(HerdrQueueDock, {
        queue,
        isWorking: true,
        isBlocked: true,
        onSendNow: noop,
        onEdit: noop,
        onRemove: noop,
        onClear: noop,
      }),
    )
    expect(queueHtml).toContain('已暂停（需要审批）· 2 条排队')
    expect(queueHtml).toContain('3 个文件')
    expect(queueHtml).toContain('1 张图片')
    expect(queueHtml).toContain('清空')

    const finishedHtml = renderToStaticMarkup(
      createElement(HerdrFinishedBar, {
        terminal: makeTerminal({ state: 'finished', exit_code: 0 }),
        onNewAgent: noop,
      }),
    )
    expect(finishedHtml).toContain('已完成 · 退出码 0')
    expect(finishedHtml).toContain('在此新建 Agent')

    const bindHtml = renderToStaticMarkup(
      createElement(HerdrBindBanner, {
        engine: 'claude',
        listCandidates: async () => [],
        onBind: async () => {},
      }),
    )
    expect(bindHtml).toContain('绑定对话记录')
    expect(bindHtml).toContain('claude')
  })
})

describe('Slice 4 i18n — inspector domain', () => {
  test('InspectorDiffViewer renders localized empty/loading/binary states while preserving Diff', () => {
    applyLocalePreference('zh-Hans', 'zh-Hans', false)

    const selectHtml = renderToStaticMarkup(
      createElement(InspectorDiffViewer, { patch: null }),
    )
    expect(selectHtml).toContain('暂无 Diff 可显示。')

    const loadingHtml = renderToStaticMarkup(
      createElement(InspectorDiffViewer, { patch: null, loading: true }),
    )
    expect(loadingHtml).toContain('正在加载 Diff…')

    const binaryHtml = renderToStaticMarkup(
      createElement(InspectorDiffViewer, {
        patch: {
          path: 'logo.png',
          patch: '',
          binary: true,
          truncated: false,
          additions: 0,
          deletions: 0,
        },
      }),
    )
    expect(binaryHtml).toContain('二进制文件，无法预览 Diff。')

    const tEn = createTranslator('en')
    const tZh = createTranslator('zh-Hans')
    expect(tEn('inspector.change.hintAllChanges', { count: 1 })).toBe(
      'All 1 change',
    )
    expect(tEn('inspector.change.hintAllChanges', { count: 4 })).toBe(
      'All 4 changes',
    )
    expect(tZh('inspector.change.hintAllChanges', { count: 4 })).toBe(
      '全部 4 项变更',
    )
    expect(tEn('inspector.commit.aheadTitle', { count: 1 })).toBe(
      '1 commit ahead',
    )
    expect(tZh('inspector.commit.aheadTitle', { count: 2 })).toBe(
      '领先远端 2 个提交',
    )
  })
})

describe('Slice 4 i18n — artifacts & intelligent-ui domains', () => {
  test('ArtifactCard and artifact kind helpers localize cleanly', () => {
    const tZh = createTranslator('zh-Hans')
    const kinds: Record<ArtifactKind, string> = {
      mermaid: '图表',
      html: '交互',
      'open-artifacts': '交互',
      jsx: '组件',
      markdown: '文档',
      svg: '矢量图',
      image: '图片',
      pdf: 'PDF 文档',
      'mcp-app': '应用',
    }
    for (const [kind, expected] of Object.entries(kinds)) {
      expect(localizeArtifactKindLabel(kind as ArtifactKind, tZh)).toBe(
        expected,
      )
    }

    applyLocalePreference('zh-Hans', 'zh-Hans', false)
    const cardHtml = renderToStaticMarkup(
      createElement(ArtifactCard, {
        artifact: {
          id: 'a1',
          groupKey: 'a1',
          version: 1,
          versionCount: 1,
          kind: 'mermaid',
          kindLabel: 'Diagram',
          title: 'Architecture',
          codeLanguage: 'mermaid',
          messageId: 'm1',
          inlineBlockCard: true,
          source: {
            kind: 'inline',
            messageId: 'm1',
            blockIndex: 0,
            language: 'mermaid',
            content: 'graph TD; A-->B',
          },
        },
        isOpen: false,
        onOpen: () => {},
      }),
    )
    expect(cardHtml).toContain('图表')
    expect(cardHtml).toContain('点击查看')
  })

  test('Intelligent UI primitives localize copy and keep chart numbers locale-aware', () => {
    const tZh = createTranslator('zh-Hans')
    expect(localizedUiSlashCommand(tZh).description).toContain('Intelligent UI')
    const emptySubmit = resolveUiSlashSubmission('/ui   ', tZh)
    expect(emptySubmit).toEqual({
      kind: 'empty',
      hint: '请在 /ui 后描述你想生成的交互视图（例如：/ui 带滑块的延迟与成本估算器）。',
    })

    applyLocalePreference('zh-Hans', 'zh-Hans', false)

    const emptyChartHtml = renderToStaticMarkup(
      createElement(VelaChart, {
        props: { type: 'line', data: [] },
      }),
    )
    expect(emptyChartHtml).toContain('暂无数据')

    const lineChartHtml = renderToStaticMarkup(
      createElement(VelaChart, {
        props: {
          type: 'line',
          xKey: 'day',
          yKey: 'tokens',
          data: [
            { day: 'Mon', tokens: 1200 },
            { day: 'Tue', tokens: 2450 },
            { day: 'Wed', tokens: 3800 },
          ],
        },
      }),
    )
    expect(lineChartHtml).toContain('aria-label="含 3 个数据点的折线图"')

    const tableHtml = renderToStaticMarkup(
      createElement(VelaTable, {
        props: {
          searchable: true,
          columns: [{ key: 'name', label: 'Name' }],
          rows: [],
        },
      }),
    )
    expect(tableHtml).toContain('没有匹配的行')
    expect(tableHtml).toContain('筛选行…')
    expect(tableHtml).toContain('0 行')

    const diffHtml = renderToStaticMarkup(
      createElement(VelaDiff, {
        props: { before: 'alpha', after: 'beta' },
        onDispatch: () => {},
      }),
    )
    expect(diffHtml).toContain('Diff 查看模式')
    expect(diffHtml).toContain('原文')
    expect(diffHtml).toContain('修订后')
  })
})

describe('Slice 4 catalog invariants (Glossary 4A & typography)', () => {
  test('all herdr, inspector, and artifacts entries use single ellipsis and no ASCII triple dots', () => {
    const catalogs = [
      enHerdr,
      zhHerdr,
      enInspector,
      zhInspector,
      enArtifacts,
      zhArtifacts,
    ]
    for (const catalog of catalogs) {
      for (const [key, value] of Object.entries(catalog)) {
        const texts =
          typeof value === 'string'
            ? [value]
            : Object.values(value as Record<string, string>)
        for (const text of texts) {
          expect(text, `${key} must not use "..."`).not.toContain('...')
          expect(text, `${key} must not use "……"`).not.toContain('……')
        }
      }
    }
  })
})
