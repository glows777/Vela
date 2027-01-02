import {
  createTranslator,
  type MessageKey,
  type TranslateFn,
} from '../../shared/i18n/index.ts'
import {
  type CanonicalSettingsSection,
  SETTINGS_CLUSTERS,
} from './settings-section.ts'

interface SettingsSearchEntry {
  readonly rowId: string
  readonly section: CanonicalSettingsSection
  readonly titleKey: MessageKey
  readonly descKey?: MessageKey
  readonly keywords: string
}

export interface SettingsSearchHit {
  readonly entry: SettingsSearchEntry
  readonly sectionLabel: string
  readonly title: string
  readonly description?: string
}

const SETTINGS_SEARCH_ENTRIES: readonly SettingsSearchEntry[] = [
  // General
  {
    rowId: 'row-language',
    section: 'general',
    titleKey: 'settings.general.language.label',
    descKey: 'settings.general.language.description',
    keywords: 'language locale display system english chinese 中文 英文 语言',
  },
  {
    rowId: 'row-awake-agents',
    section: 'general',
    titleKey: 'settings.general.power.keepAwakeWhileAgentsWork',
    descKey: 'settings.general.power.keepAwakeWhileAgentsWorkSub',
    keywords: 'power wake sleep awake mac caffeinate agents 电源 唤醒 防休眠',
  },
  {
    rowId: 'row-awake-mobile',
    section: 'general',
    titleKey: 'settings.mobile.keepAwakeForMobile',
    descKey: 'settings.mobile.keepAwakeForMobileSub',
    keywords: 'power wake sleep awake mobile bridge iphone 移动端 电源 防休眠',
  },
  {
    rowId: 'row-reduced-motion',
    section: 'general',
    titleKey: 'settings.general.appearance.reducedMotion',
    descKey: 'settings.general.appearance.reducedMotionSub',
    keywords:
      'reduce motion animation accessibility 减少动效 动画 辅助功能 无障碍',
  },
  {
    rowId: 'row-high-contrast',
    section: 'general',
    titleKey: 'settings.general.a11y.highContrast',
    descKey: 'settings.general.a11y.highContrastSub',
    keywords: 'high contrast 7:1 accessibility hc 高对比度 辅助功能 无障碍',
  },

  // Appearance
  {
    rowId: 'row-theme-mode',
    section: 'appearance',
    titleKey: 'settings.general.appearance.theme',
    descKey: 'settings.general.appearance.themeSub',
    keywords:
      'theme mode auto light dark system appearance 主题 外观 浅色 深色 自动',
  },
  {
    rowId: 'row-palette',
    section: 'appearance',
    titleKey: 'settings.general.appearance.palette',
    descKey: 'settings.general.appearance.paletteSub',
    keywords:
      'palette preset mono vela soft dark linen pacific dusk 配色 预设 色板',
  },
  {
    rowId: 'row-custom-accent',
    section: 'appearance',
    titleKey: 'settings.general.appearance.customColor',
    descKey: 'settings.general.appearance.customColorSub',
    keywords:
      'custom accent color oklch hue hex tinted surfaces 自定义 强调色 色相',
  },
  {
    rowId: 'row-chat-size',
    section: 'appearance',
    titleKey: 'settings.general.appearance.chatTextSize',
    descKey: 'settings.general.appearance.chatTextSizeSub',
    keywords: 'chat text font size small default large xl 对话 字号 字体大小',
  },
  {
    rowId: 'row-terminal-app',
    section: 'appearance',
    titleKey: 'settings.terminal.defaultApp',
    descKey: 'settings.terminal.defaultAppSub',
    keywords: 'default external terminal ghostty iterm2 warp kitty 外部 终端',
  },
  {
    rowId: 'row-terminal-style',
    section: 'appearance',
    titleKey: 'settings.terminal.appearance',
    descKey: 'settings.terminal.appearanceSub',
    keywords:
      'built-in embedded terminal appearance theme style 内嵌 终端 风格 外观',
  },
  {
    rowId: 'row-terminal-font',
    section: 'appearance',
    titleKey: 'settings.terminal.fontSize',
    descKey: 'settings.terminal.fontSizeSub',
    keywords: 'terminal font size px 终端 字号 字体',
  },
  {
    rowId: 'row-terminal-width',
    section: 'appearance',
    titleKey: 'settings.terminal.widthMode',
    descKey: 'settings.terminal.widthModeSub',
    keywords: 'terminal width shrink original wrap pty 终端 宽度 换行 缩放',
  },

  // Notifications
  {
    rowId: 'row-notif-style',
    section: 'notifications',
    titleKey: 'settings.general.notifications.style',
    descKey: 'settings.general.notifications.styleSub',
    keywords:
      'notification alert style hud floating card native os off 通知 提醒 悬浮 系统',
  },
  {
    rowId: 'row-notif-sound',
    section: 'notifications',
    titleKey: 'settings.notifications.sounds',
    descKey: 'settings.notifications.soundsSub',
    keywords: 'notification sound audio chime mute quiet 提示音 声音 静音',
  },
  {
    rowId: 'row-notif-turn',
    section: 'notifications',
    titleKey: 'settings.herdr.notifyTurnLabel',
    descKey: 'settings.herdr.notifyTurnSub',
    keywords: 'agent turn complete notify alert 代理 回合 完成 提醒',
  },
  {
    rowId: 'row-suppress-herdr',
    section: 'notifications',
    titleKey: 'settings.herdr.suppressHerdrLabel',
    descKey: 'settings.herdr.suppressHerdrSub',
    keywords: 'suppress herdr frontmost muted spaces agents 抑制 静音',
  },
  {
    rowId: 'row-bark',
    section: 'notifications',
    titleKey: 'settings.mobile.barkTitle',
    keywords: 'bark ios push webhook iphone lock screen deep link 推送 锁屏',
  },
  {
    rowId: 'row-lark',
    section: 'notifications',
    titleKey: 'settings.mobile.larkTitle',
    descKey: 'settings.mobile.larkDesc',
    keywords:
      'lark feishu bot webhook signing secret hmac 飞书 群机器人 签名密钥',
  },

  // Agents & Models
  {
    rowId: 'row-default-agent',
    section: 'agents',
    titleKey: 'settings.herdr.defaultAgentLabel',
    descKey: 'settings.herdr.defaultAgentSub',
    keywords:
      'default engine agent cmd+n claude codex antigravity agy pi vela zsh 默认 引擎 启动',
  },
  {
    rowId: 'row-bypass',
    section: 'agents',
    titleKey: 'settings.herdr.bypassLabel',
    keywords: 'bypass permissions yolo dangerously skip ask 跳过权限 权限确认',
  },
  {
    rowId: 'row-auto-sleep',
    section: 'agents',
    titleKey: 'settings.herdr.autoSleepLabel',
    descKey: 'settings.herdr.autoSleepSub',
    keywords: 'auto sleep idle agents pty minutes hours 自动休眠 空闲',
  },
  {
    rowId: 'row-vela-model',
    section: 'agents',
    titleKey: 'settings.agents.velaModelLabel',
    descKey: 'settings.agents.velaModelDesc',
    keywords:
      'vela cli active model provider api key thinking custom 模型 密钥 思考',
  },
  {
    rowId: 'row-utility-model',
    section: 'agents',
    titleKey: 'settings.models.utilityLabel',
    descKey: 'settings.models.utilitySub',
    keywords:
      'background utility model deepseek flash reply chips summaries 后台 辅助模型',
  },
  {
    rowId: 'row-skill-extraction',
    section: 'agents',
    titleKey: 'settings.skillExtraction.enabledLabel',
    descKey: 'settings.skillExtraction.enabledSub',
    keywords:
      'skill auto extraction afterturn extract skills SKILL.md ~/.agents/skills utility model 技能 自动提炼 自动提取 技能建议',
  },
  {
    rowId: 'row-skill-extraction-min-tools',
    section: 'agents',
    titleKey: 'settings.skillExtraction.minToolCallsLabel',
    descKey: 'settings.skillExtraction.minToolCallsSub',
    keywords:
      'skill extraction minimum tool calls threshold 3 5 15 技能 提炼 最少 工具调用 阈值',
  },
  {
    rowId: 'row-skill-extraction-auto-save',
    section: 'agents',
    titleKey: 'settings.skillExtraction.autoSaveLabel',
    descKey: 'settings.skillExtraction.autoSaveSub',
    keywords:
      'skill extraction auto save review first install ~/.agents/skills 技能 自动保存 跳过审查 审查优先',
  },
  {
    rowId: 'row-herdr-runtime',
    section: 'agents',
    titleKey: 'settings.agents.runtimeLabel',
    keywords:
      'herdr core runtime connection unix socket reconnect 本地 运行时 重连',
  },

  // Devices & Mobile
  {
    rowId: 'row-machines',
    section: 'devices',
    titleKey: 'settings.devices.machinesGroup',
    keywords:
      'remote machines ssh via host server add login linger 远程 主机 服务器',
  },
  {
    rowId: 'row-mobile-bridge',
    section: 'devices',
    titleKey: 'settings.devices.mobileGroup',
    descKey: 'settings.mobile.note',
    keywords:
      'mobile bridge host bridge iphone tailscale https qr pair token rotate 移动端 宿主桥接 桥接 二维码 配对 令牌',
  },
  {
    rowId: 'row-remote-hosts',
    section: 'devices',
    titleKey: 'settings.remoteHosts.group',
    descKey: 'settings.remoteHosts.searchDesc',
    keywords:
      'remote hosts remote projects host bridge cross-machine pair uri vela://pair hc import token reconnect 远程主机 远程项目 远端主机 跨机 配对 桥接',
  },
  {
    rowId: 'row-remote-screen-host',
    section: 'devices',
    titleKey: 'settings.remoteScreenHost.group',
    descKey: 'settings.remoteScreenHost.autoRelockSub',
    keywords:
      'remote screen host permissions screen recording accessibility auto relock disconnect macos tcc 远程屏幕 控屏 权限 屏幕录制 辅助功能 自动锁屏 离席重锁',
  },

  // Integrations
  {
    rowId: 'row-skill-iui',
    section: 'integrations',
    titleKey: 'settings.integrations.skill.group',
    descKey: 'settings.integrations.skill.desc',
    keywords:
      'intelligent-ui skill symlink agents claude codex agy pi vela 软链 技能',
  },
  {
    rowId: 'row-artifacts-svc',
    section: 'integrations',
    titleKey: 'settings.artifacts.serviceGroup',
    descKey: 'settings.artifacts.note',
    keywords:
      'shared artifacts service open artifacts reconnect start 共享 服务 重连',
  },
  {
    rowId: 'row-oa-plugins',
    section: 'integrations',
    titleKey: 'settings.integrations.mcp.oaTitle',
    descKey: 'settings.integrations.mcp.oaDesc',
    keywords: 'open artifacts mcp agent plugins install update 插件',
  },
  {
    rowId: 'row-project-mcp',
    section: 'integrations',
    titleKey: 'settings.integrations.mcp.projectMcpTitle',
    keywords:
      'vela-project-mcp project mcp session isolation zero pollution 0700 隔离 会话',
  },
  {
    rowId: 'row-host-context',
    section: 'integrations',
    titleKey: 'settings.herdr.hostContextLabel',
    descKey: 'settings.integrations.prompt.desc',
    keywords:
      'inject host context prompt append_system developer_instructions agy antigravity 宿主上下文 注入 提示词',
  },
  {
    rowId: 'row-safety-guards',
    section: 'integrations',
    titleKey: 'settings.integrations.safetyGuards.title',
    descKey: 'settings.integrations.safetyGuards.desc',
    keywords:
      'safety guard guards pre-execution bash git trusted repos .vela/guards claude codex agy pi vela 安全守卫 守卫 信任仓库 保护',
  },
  {
    rowId: 'row-hooks',
    section: 'integrations',
    titleKey: 'settings.integrations.hooks.extTitle',
    descKey: 'settings.integrations.hooks.extDesc',
    keywords: 'hooks external terminal claude codex diff 钩子 外部终端',
  },
  {
    rowId: 'row-cli-launcher',
    section: 'integrations',
    titleKey: 'settings.terminal.launcher',
    keywords: 'vela cli launcher local bin path terminal command 命令行 启动器',
  },
  {
    rowId: 'row-harness-diagnostics',
    section: 'integrations',
    titleKey: 'settings.integrations.diagnostics.title',
    descKey: 'settings.integrations.diagnostics.desc',
    keywords:
      'diagnostics doctor harness read-only symlink broken drift skills health 诊断 体检 只读 软链 漂移 健康检查',
  },

  // About & Data
  {
    rowId: 'row-updates',
    section: 'about',
    titleKey: 'settings.updates.group',
    descKey: 'settings.updates.autoCheckSub',
    keywords: 'software updates check version automatic 更新 检查更新 版本',
  },
  {
    rowId: 'row-storage',
    section: 'about',
    titleKey: 'settings.about.storageGroup',
    keywords:
      'local data storage folder vela_dir config.json auth.json vela.db database logs 数据 存储 目录 数据库',
  },
  {
    rowId: 'row-open-source',
    section: 'about',
    titleKey: 'settings.about.openSourceRowTitle',
    descKey: 'settings.licenses.description',
    keywords:
      'open source licenses acknowledgements third party mit apache bsd ofl spdx credits special thanks pi herdr alma 开源 许可 协议 致谢 第三方 版权 字体',
  },
  {
    rowId: 'row-runtime',
    section: 'about',
    titleKey: 'settings.about.diagGroup',
    keywords:
      'runtime diagnostics electron chromium node sdk platform copy 诊断 运行时 版本',
  },
] as const

const SECTION_LABEL_KEYS = new Map<
  CanonicalSettingsSection,
  Extract<MessageKey, `settings.sections.${string}`>
>(
  SETTINGS_CLUSTERS.flatMap((cluster) =>
    cluster.items.map((item) => [item.id, item.labelKey] as const),
  ),
)

const tEn = createTranslator('en')
const tZh = createTranslator('zh-Hans')

function safeText(
  translator: TranslateFn,
  key: MessageKey | undefined,
): string {
  if (!key) return ''
  try {
    return translator(key as never)
  } catch {
    return ''
  }
}

/** Filters all Settings entries bilingually (en + zh-Hans) using multi-token AND matching. */
export function filterSettingsSearchEntries(
  rawQuery: string,
  t: TranslateFn,
): SettingsSearchHit[] {
  const query = rawQuery.trim().toLowerCase()
  if (!query) return []
  const tokens = query.split(/\s+/).filter(Boolean)
  if (tokens.length === 0) return []

  const scored: Array<{ hit: SettingsSearchHit; rank: number; index: number }> =
    []

  for (let index = 0; index < SETTINGS_SEARCH_ENTRIES.length; index += 1) {
    const entry = SETTINGS_SEARCH_ENTRIES[index]!
    const sectionKey = SECTION_LABEL_KEYS.get(entry.section)
    const sectionLabel = sectionKey ? t(sectionKey) : entry.section
    const title = safeText(t, entry.titleKey)
    const description = entry.descKey ? safeText(t, entry.descKey) : undefined
    const titleLower = title.toLowerCase()
    const haystack = [
      title,
      description ?? '',
      sectionLabel,
      safeText(tEn, entry.titleKey),
      safeText(tEn, entry.descKey),
      safeText(tEn, sectionKey),
      safeText(tZh, entry.titleKey),
      safeText(tZh, entry.descKey),
      safeText(tZh, sectionKey),
      entry.keywords,
    ]
      .join(' ')
      .toLowerCase()

    if (!tokens.every((token) => haystack.includes(token))) continue

    const rank = titleLower.startsWith(query)
      ? 0
      : titleLower.includes(query)
        ? 1
        : 2
    scored.push({
      hit: { entry, sectionLabel, title, description },
      rank,
      index,
    })
  }

  scored.sort((a, b) => a.rank - b.rank || a.index - b.index)
  return scored.map((entry) => entry.hit)
}
