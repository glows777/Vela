import { afterEach, describe, expect, test } from 'bun:test'
import {
  buildAppInfo,
  buildApplicationMenuDescriptors,
  formatAboutCredits,
} from '../src/main/app-identity-model.ts'
import {
  buildDefaultContextMenuDescriptors,
  buildOpenDialogOptions,
  sanitizeContextMenuItems,
} from '../src/main/context-menu-items.ts'
import {
  isGenericApprovalTitle,
  parseApprovalScreen,
} from '../src/main/herdr/approval-parser.ts'
import {
  assembleHerdrModelState,
  checkIdleStatus,
  classifySendError,
} from '../src/main/herdr/model-match.ts'
import {
  HerdrNotificationController,
  type HerdrNotificationPayload,
} from '../src/main/herdr/notifications.ts'
import { parseClaudeOutput } from '../src/main/herdr/side-chat-engines.ts'
import { getMainLocale, setMainLocale } from '../src/main/i18n.ts'
import { inspectTailscaleServe } from '../src/main/mobile-bridge/tailscale.ts'
import { buildNotificationHudHtml } from '../src/main/notification-hud-html.ts'
import {
  defaultHudStateLabel,
  hudEngineDisplayName,
  NotificationHudStore,
} from '../src/main/notification-hud-model.ts'
import {
  createNotificationLifecycleController,
  resolveNotificationPayload,
} from '../src/main/notifications-model.ts'
import {
  buildActiveWorkConfirmation,
  buildUnknownStateConfirmation,
  confirmAndStopBeforeQuit,
  type QuitConfirmation,
} from '../src/main/quit-decision.ts'
import {
  buildTrayMenuEntries,
  buildTraySnapshot,
  formatTrayStatusText,
} from '../src/main/tray-model.ts'
import type { Session } from '../src/shared/bridge.ts'
import type { HerdrSnapshot, HerdrTerminal } from '../src/shared/herdr.ts'
import type { SupportedLocale } from '../src/shared/i18n/index.ts'

afterEach(() => {
  setMainLocale('en')
})

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    channel: 'local',
    sessionId: 'sess-1',
    chatId: 'proj-1',
    chatKind: 'direct',
    projectId: 'proj-1',
    task: 'Fix auth redirect',
    state: 'done',
    requester: { id: 'local-user', name: 'You' },
    updatedAt: '2026-12-22T10:00:00.000Z',
    ...overrides,
  }
}

function makeTerminal(overrides: Partial<HerdrTerminal> = {}): HerdrTerminal {
  return {
    address: 't1',
    machine: null,
    engine: 'claude',
    name: null,
    title: 'Refactor i18n',
    labels: {},
    argv: ['claude'],
    cwd: '/workspace/vela',
    state: 'live',
    created_ms: 1,
    finished_ms: null,
    pid: 100,
    parent: null,
    cols: 80,
    rows: 24,
    keep: false,
    reason: null,
    exit_code: null,
    signal: null,
    turn: 1,
    reported: true,
    status: { state: 'working', app: 'claude-code' },
    status_ms: 100,
    records: {},
    foreground: {
      pid: 200,
      name: 'claude',
      argv: ['claude'],
      cwd: '/workspace/vela',
    },
    first_message: null,
    template: null,
    identity: '',
    ...overrides,
  }
}

function makeSnapshot(terminals: HerdrTerminal[]): HerdrSnapshot {
  return {
    connection: 'connected',
    socketPath: '/tmp/fake.sock',
    version: '0.1.23',
    coreName: 'local',
    features: [],
    terminals,
    machines: [],
    docs: {},
    templates: [],
    herdrAppAvailable: true,
    sessionTitles: {},
  }
}

describe('main i18n: application menu & about panel', () => {
  test('renders localized macOS and Linux menus for en and zh-Hans while preserving macOS roles', () => {
    const macEn = buildApplicationMenuDescriptors('darwin', {
      isDev: false,
      locale: 'en',
    })
    const macZh = buildApplicationMenuDescriptors('darwin', {
      isDev: true,
      locale: 'zh-Hans',
    })

    expect(macEn.map((item) => ('label' in item ? item.label : ''))).toEqual([
      'Vela',
      'File',
      'Edit',
      'View',
      'Window',
      'Help',
    ])
    expect(macZh.map((item) => ('label' in item ? item.label : ''))).toEqual([
      'Vela',
      '文件',
      '编辑',
      '视图',
      '窗口',
      '帮助',
    ])

    const appSubZh =
      macZh[0] && 'submenu' in macZh[0] ? (macZh[0].submenu ?? []) : []
    expect(appSubZh).toContainEqual({ label: '关于 Vela', role: 'about' })
    expect(appSubZh).toContainEqual({
      label: '检查更新…',
      action: 'check_updates',
    })
    expect(appSubZh).toContainEqual({
      label: '设置…',
      accelerator: 'CommandOrControl+,',
      action: 'open_settings',
    })
    expect(appSubZh).toContainEqual({ label: '服务', role: 'services' })
    expect(appSubZh).toContainEqual({ label: '隐藏 Vela', role: 'hide' })
    expect(appSubZh).toContainEqual({ label: '隐藏其他', role: 'hideOthers' })
    expect(appSubZh).toContainEqual({ label: '全部显示', role: 'unhide' })
    expect(appSubZh).toContainEqual({ label: '退出 Vela', role: 'quit' })

    const viewSubZh =
      macZh[3] && 'submenu' in macZh[3] ? (macZh[3].submenu ?? []) : []
    expect(viewSubZh).toContainEqual({
      label: '切换开发者工具',
      role: 'toggleDevTools',
    })
    expect(viewSubZh).toContainEqual({
      label: '实际大小',
      accelerator: 'CommandOrControl+0',
      action: 'zoom_reset',
    })

    const helpSubZh =
      macZh[5] && 'submenu' in macZh[5] ? (macZh[5].submenu ?? []) : []
    expect(helpSubZh).toContainEqual({
      label: 'Vela 官网',
      action: 'open_website',
    })
    expect(helpSubZh).toContainEqual({
      label: 'GitHub 仓库',
      action: 'open_repository',
    })

    const linuxZh = buildApplicationMenuDescriptors('linux', {
      isDev: false,
      locale: 'zh-Hans',
    })
    const linuxFileSub =
      linuxZh[0] && 'submenu' in linuxZh[0] ? (linuxZh[0].submenu ?? []) : []
    expect(linuxFileSub).toContainEqual({ label: '退出', role: 'quit' })
    const linuxHelpSub =
      linuxZh[4] && 'submenu' in linuxZh[4] ? (linuxZh[4].submenu ?? []) : []
    expect(linuxHelpSub).toContainEqual({
      label: '关于 Vela',
      action: 'open_about',
    })

    const info = buildAppInfo({
      version: '0.12.0',
      sdkVersion: '0.12.0',
      versions: { electron: '45.3.2', chrome: '136.0.0', node: '22.18.0' },
      platform: 'darwin',
      arch: 'arm64',
    })
    expect(formatAboutCredits(info, 'en')).toContain(
      'An AI coworker for your group chat.',
    )
    expect(formatAboutCredits(info, 'zh-Hans')).toContain(
      '群聊里的 AI 协作伙伴。',
    )
    expect(formatAboutCredits(info, 'zh-Hans')).toContain(
      'MIT 许可证 · https://velab.si',
    )
  })
})

describe('main i18n: tray menu, tooltips, and context menus', () => {
  test('formats tray status text and menu entries in en and zh-Hans across states', () => {
    const waitingSessions = Array.from({ length: 7 }, (_, i) =>
      makeSession({
        sessionId: `w-${i + 1}`,
        task: i === 6 ? '' : `Task ${i + 1}`,
        state: 'waiting',
        updatedAt: `2026-12-22T10:0${i}:00.000Z`,
      }),
    )

    const zhSnap = buildTraySnapshot({
      sessions: waitingSessions,
      larkEnabled: true,
      larkConnected: true,
      locale: 'zh-Hans',
    })
    expect(zhSnap.waitingItems[0]).toMatchObject({
      title: '未命名会话',
      subtitle: '等待你的回复',
    })
    expect(formatTrayStatusText(zhSnap, 'zh-Hans')).toBe('Vela · 7 项待你确认')

    const zhEntries = buildTrayMenuEntries(zhSnap, true, 'zh-Hans')
    expect(zhEntries[0]).toEqual({
      type: 'header',
      label: 'Vela · 7 项待你确认',
    })
    expect(zhEntries).toContainEqual({ type: 'header', label: '待你确认' })
    expect(zhEntries).toContainEqual({
      type: 'header',
      label: '还有 1 项待你确认…',
    })
    expect(zhEntries).toContainEqual({
      type: 'toggle_lark',
      label: 'Lark · 已开启',
      checked: true,
      enabled: true,
    })
    expect(zhEntries).toContainEqual({
      type: 'toggle_window',
      label: '隐藏 Vela',
    })
    expect(zhEntries).toContainEqual({ type: 'quit', label: '退出 Vela' })

    const zhOffline = buildTraySnapshot({
      sessions: [],
      larkEnabled: false,
      larkConnected: false,
      disconnected: true,
      locale: 'zh-Hans',
    })
    expect(zhOffline.errorSummary).toBe('后台服务已断开（重连中…）')
    expect(formatTrayStatusText(zhOffline, 'zh-Hans')).toBe(
      'Vela · 已离线（重连中…）',
    )
    expect(buildTrayMenuEntries(zhOffline, false, 'zh-Hans')).toContainEqual({
      type: 'toggle_window',
      label: '显示 Vela',
    })

    const errSnap = buildTraySnapshot({
      sessions: [
        makeSession({
          state: 'stopped',
          lastFailure: { runId: 'r1', message: 'boom' },
        }),
      ],
      larkEnabled: false,
      larkConnected: false,
      locale: 'zh-Hans',
    })
    expect(formatTrayStatusText(errSnap, 'en')).toBe(
      'Vela · 1 session stopped with error',
    )
    expect(formatTrayStatusText(errSnap, 'zh-Hans')).toBe(
      'Vela · 1 个会话异常停止',
    )
  })

  test('localizes default context menus and open-dialog options while preserving renderer labels', () => {
    const editableZh = buildDefaultContextMenuDescriptors(
      {
        isEditable: true,
        selectionText: '',
        editFlags: {
          canUndo: true,
          canRedo: false,
          canCut: true,
          canCopy: true,
          canPaste: true,
          canSelectAll: true,
        },
      },
      'zh-Hans',
    )
    expect(editableZh).toContainEqual({
      label: '撤销',
      role: 'undo',
      enabled: true,
    })
    expect(editableZh).toContainEqual({
      label: '粘贴',
      role: 'paste',
      enabled: true,
    })
    expect(editableZh).toContainEqual({
      label: '全选',
      role: 'selectAll',
      enabled: true,
    })

    const selectionEn = buildDefaultContextMenuDescriptors(
      {
        isEditable: false,
        selectionText: 'hello',
        editFlags: {
          canUndo: false,
          canRedo: false,
          canCut: false,
          canCopy: true,
          canPaste: false,
          canSelectAll: false,
        },
      },
      'en',
    )
    expect(selectionEn).toEqual([{ label: 'Copy', role: 'copy' }])

    expect(buildOpenDialogOptions(['openDirectory'], 'zh-Hans')).toEqual({
      properties: ['openDirectory'],
      title: '选择文件夹',
      buttonLabel: '打开',
    })
    expect(
      buildOpenDialogOptions(['openFile', 'multiSelections'], 'en'),
    ).toEqual({
      properties: ['openFile', 'multiSelections'],
      title: 'Choose Files',
      buttonLabel: 'Open',
    })

    // Renderer-supplied labels pass through untouched.
    expect(
      sanitizeContextMenuItems([
        { id: 'rename', label: '重命名项目' },
        { id: 'delete', label: 'Delete session' },
      ]),
    ).toEqual([
      { id: 'rename', label: '重命名项目' },
      { id: 'delete', label: 'Delete session' },
    ])
  })
})

describe('main i18n: floating alert HUD HTML, state chips, and OS notifications', () => {
  test('generates localized HUD HTML with lang attribute, title, and dismiss labels while keeping CSP strict', () => {
    const enHtml = buildNotificationHudHtml('nonceA', 'en')
    expect(enHtml).toContain('<html lang="en" data-theme="light">')
    expect(enHtml).toContain('<title>Vela Alert HUD</title>')
    expect(enHtml).toContain('"Dismiss alert"')
    expect(enHtml).toContain('"Dismiss"')

    const zhHtml = buildNotificationHudHtml('nonceB', 'zh-Hans')
    expect(zhHtml).toContain('<html lang="zh-Hans" data-theme="light">')
    expect(zhHtml).toContain('<title>Vela 悬浮通知</title>')
    expect(zhHtml).toContain('"关闭通知"')
    expect(zhHtml).toContain('"关闭"')
    expect(zhHtml).not.toContain('innerHTML')
    expect(zhHtml).toContain("script-src 'nonce-nonceB'")
  })

  test('relabels active HUD cards and translates shell engine name on live locale switch', () => {
    expect(defaultHudStateLabel('done', 'en')).toBe('Finished')
    expect(defaultHudStateLabel('blocked', 'en')).toBe('Needs input')
    expect(defaultHudStateLabel('error', 'en')).toBe('Error')

    expect(defaultHudStateLabel('done', 'zh-Hans')).toBe('已完成')
    expect(defaultHudStateLabel('blocked', 'zh-Hans')).toBe('待你确认')
    expect(defaultHudStateLabel('error', 'zh-Hans')).toBe('错误')

    expect(hudEngineDisplayName('shell', 'zsh', 'en')).toBe('Terminal')
    expect(hudEngineDisplayName('shell', 'zsh', 'zh-Hans')).toBe('终端')
    expect(hudEngineDisplayName('claude', 'claude', 'zh-Hans')).toBe(
      'Claude Code',
    )

    let now = 1_000
    const store = new NotificationHudStore(() => now)
    const first = store.push({
      engine: 'vela',
      title: 'Build',
      body: 'Done',
      subtitle: 'Vela',
      state: 'done',
    })
    const second = store.push({
      engine: 'claude',
      title: 'Review',
      body: 'Approve?',
      subtitle: 'vela · Claude Code',
      state: 'blocked',
    })
    expect(store.snapshot(now).map((c) => c.stateLabel)).toEqual([
      'Needs input',
      'Finished',
    ])

    // Hover-pausing every card suspends expiry; reloading the HUD for a locale switch
    // clears hover pauses via resumeAll() so cards never stay stuck open indefinitely.
    expect(store.setHovered(first.card.id, true, now)).toBe(true)
    expect(store.setHovered(second.card.id, true, now)).toBe(true)
    expect(store.nextExpiryDelayMs(now)).toBeNull()

    now += 2_000
    store.relabelStates('zh-Hans')
    expect(store.resumeAll(now)).toBe(true)
    expect(store.resumeAll(now)).toBe(false)
    expect(store.snapshot(now).map((c) => c.stateLabel)).toEqual([
      '待你确认',
      '已完成',
    ])
    expect(store.snapshot(now).every((c) => !c.paused)).toBe(true)
    expect(store.nextExpiryDelayMs(now)).toBe(first.card.durationMs)
  })

  test('hot-switches OS notification payloads for Vela Project and Herdr controllers without restart', async () => {
    let activeLocale: SupportedLocale = 'en'
    const delivered: Array<{
      nativeTitle: string
      body: string
      subtitle: string
    }> = []

    const projectController = createNotificationLifecycleController({
      onNavigateSession: () => {},
      getLocale: () => activeLocale,
      present: (input) => {
        delivered.push({
          nativeTitle: input.nativeTitle,
          body: input.body,
          subtitle: input.subtitle,
        })
        return undefined
      },
      env: {},
    })

    const session = makeSession({ task: 'Deploy release' })
    projectController.notifyRuntimeEvent({
      event: {
        version: 1,
        seq: 1,
        sessionId: 'sess-1',
        runId: 'r-1',
        timestamp: '2026-12-22T10:00:00.000Z',
        type: 'run_finished',
        status: 'completed',
      },
      session,
      windowFocused: false,
    })

    activeLocale = 'zh-Hans'
    projectController.notifyRuntimeEvent({
      event: {
        version: 1,
        seq: 2,
        sessionId: 'sess-1',
        runId: 'r-2',
        timestamp: '2026-12-22T10:01:00.000Z',
        type: 'run_finished',
        status: 'completed',
      },
      session,
      windowFocused: false,
    })
    projectController.notifyRuntimeEvent({
      event: {
        version: 1,
        seq: 3,
        sessionId: 'sess-1',
        runId: 'r-3',
        timestamp: '2026-12-22T10:02:00.000Z',
        type: 'approval_requested',
        approvalId: 'apr-1',
        toolCallId: 'tc-1',
        toolName: 'wait_for_input',
        summary: '',
        input: {},
      },
      session,
      windowFocused: false,
    })
    projectController.dispose()

    expect(delivered).toEqual([
      {
        nativeTitle: 'Deploy release',
        body: 'Finished and ready to review.',
        subtitle: 'Vela Project · Local',
      },
      {
        nativeTitle: 'Deploy release',
        body: '已完成，可以查看结果。',
        subtitle: 'Vela 项目 · 本地',
      },
      {
        nativeTitle: '待你确认 · Deploy release',
        body: '需要你的确认才能继续',
        subtitle: 'Vela 项目 · 本地',
      },
    ])

    expect(
      resolveNotificationPayload({
        event: {
          version: 1,
          seq: 4,
          sessionId: 'sess-1',
          runId: 'r-4',
          timestamp: '2026-12-22T10:03:00.000Z',
          type: 'run_finished',
          status: 'failed',
          error: '',
        },
        session: makeSession({ channel: 'lark', task: '' }),
        windowFocused: false,
        locale: 'zh-Hans',
      }),
    ).toMatchObject({
      title: '异常停止 · Lark 会话',
      body: '运行异常停止，请查看。',
      subtitle: 'Vela 项目 · Lark',
    })

    // Herdr notifications also hot-switch via getLocale().
    const herdrPayloads: HerdrNotificationPayload[] = []
    let herdrLocale: SupportedLocale = 'zh-Hans'
    const herdrController = new HerdrNotificationController({
      present: (payload) => {
        herdrPayloads.push(payload)
        return undefined
      },
      onNavigateTerminal: () => {},
      isWindowFocused: () => false,
      isHerdrFrontmost: async () => false,
      getLocale: () => herdrLocale,
      env: {},
    })

    const shellWorking = makeTerminal({
      engine: null,
      status: { state: 'working', app: 'zsh' },
      foreground: { pid: 201, name: 'zsh', argv: ['zsh'], cwd: '/repo/app' },
      status_ms: 100,
    })
    herdrController.observeSnapshot(makeSnapshot([shellWorking]))
    herdrController.observeSnapshot(
      makeSnapshot([
        {
          ...shellWorking,
          status: { state: 'blocked', kind: 'permission' },
          status_ms: 200,
        },
      ]),
    )
    await Bun.sleep(20)
    expect(herdrPayloads[0]).toMatchObject({
      title: '待你确认 · Refactor i18n',
      body: '等待你的确认。',
      subtitle: 'app · 终端',
      stateLabel: '待你确认',
    })

    herdrLocale = 'en'
    herdrController.observeSnapshot(
      makeSnapshot([
        {
          ...shellWorking,
          status: { state: 'error' },
          status_ms: 300,
        },
      ]),
    )
    await Bun.sleep(20)
    expect(herdrPayloads[1]).toMatchObject({
      title: 'Agent error · Refactor i18n',
      body: 'Stopped with an error.',
      subtitle: 'app · Terminal',
      stateLabel: 'Error',
    })
    herdrController.dispose()
  })
})

describe('main i18n: native dialogs and main-process live locale services', () => {
  test('quit confirmations localize buttons, message, and detail for zh-Hans', async () => {
    const activeZh = buildActiveWorkConfirmation('zh-Hans')
    expect(activeZh).toEqual({
      type: 'question',
      buttons: ['停止并退出', '取消'],
      cancelId: 1,
      message: '仍有会话或定时唤醒正在运行。',
      detail: '停止后台服务将会中断正在进行的任务。',
    })

    const unknownZh = buildUnknownStateConfirmation('zh-Hans')
    expect(unknownZh.buttons).toEqual([
      '停止并退出',
      '保持后台运行并退出',
      '取消',
    ])

    const asked: QuitConfirmation[] = []
    const ok = await confirmAndStopBeforeQuit({
      stopDaemonOnQuit: true,
      locale: 'zh-Hans',
      inspectWork: async () => 'active-work',
      daemonRunning: async () => true,
      ask: async (confirmation) => {
        asked.push(confirmation)
        return { response: 1 }
      },
      stopDaemon: async () => {},
      dispose: async () => {},
      reconnectAfterFailedStop: () => {},
      reportStopFailure: async () => {},
    })
    expect(ok).toBe(false)
    expect(asked).toEqual([activeZh])
  })

  test('setMainLocale dynamically updates Herdr modes, approvals, side-chat errors, and Tailscale errors', async () => {
    expect(getMainLocale()).toBe('en')
    setMainLocale('zh-Hans')
    expect(getMainLocale()).toBe('zh-Hans')

    const terminal = makeTerminal({ status: { state: 'working' } })
    expect(checkIdleStatus(terminal)).toEqual({
      code: 'busy',
      message: 'Agent 正在忙碌，请等待本轮完成后重试。',
    })
    expect(classifySendError('', null)).toEqual({
      code: 'failed',
      message: '发送模型命令失败。',
    })

    const modelState = assembleHerdrModelState({
      terminal,
      via: 'claude',
      models: [],
      parsed: {
        model: null,
        modelLabel: null,
        effort: null,
        mode: null,
        setModelText: null,
        setEffortText: null,
      },
      meta: null,
    })
    expect(modelState.modes.map((m) => m.label)).toEqual([
      '默认',
      '自动接受编辑',
      '规划',
      '自动',
    ])

    const approval = parseApprovalScreen({
      engine: 'claude',
      kind: 'permission',
      screen: 'Apply changes? [Y/n]',
    })
    expect(approval.mode).toBe('confirm')
    if (approval.mode === 'confirm') {
      expect(approval.options.map((o) => o.label)).toEqual(['是', '否'])
    }
    expect(isGenericApprovalTitle('需要审批')).toBe(true)
    expect(isGenericApprovalTitle('Approval required')).toBe(true)
    expect(isGenericApprovalTitle('Run bun test?')).toBe(false)

    expect(parseClaudeOutput('not json')).toEqual({
      ok: false,
      message: 'Claude 返回了无法解析的 JSON 输出。',
    })

    const tailscaleMissing = await inspectTailscaleServe(8443, {
      exec: async () => {
        const err = new Error('not found') as NodeJS.ErrnoException
        err.code = 'ENOENT'
        throw err
      },
    })
    expect(tailscaleMissing.error).toBe(
      '未在本机找到 Tailscale CLI。请安装 Tailscale 并登录你的 Tailnet。',
    )
  })
})
