/**
 * Live inline settings items for Command Palette (`Cmd+K`) that toggle/cycle
 * preferences immediately without closing the palette or opening Settings.
 */

import type {
  DesktopPreferences,
  NotificationStyle,
  SettingsState,
  ThemePreference,
} from '../../shared/bridge.ts'
import type { HerdrSettings } from '../../shared/herdr.ts'
import {
  createTranslator,
  type SupportedLocale,
} from '../../shared/i18n/index.ts'
import {
  DEFAULT_THEME_PRESET,
  THEME_PRESET_LIST,
} from '../../shared/theme-palettes.ts'
import { herdrEngineDisplayName } from '../herdr/new-agent-dialog.tsx'
import { resolveRenderedThemeMode } from '../theme.ts'
import type { CommandPaletteItem } from './command-palette-model.ts'

const PRESET_DESC_KEYS = {
  mono: 'nav.theme.presetDesc.mono',
  vela: 'nav.theme.presetDesc.vela',
  'soft-dark': 'nav.theme.presetDesc.softDark',
  linen: 'nav.theme.presetDesc.linen',
  pacific: 'nav.theme.presetDesc.pacific',
  dusk: 'nav.theme.presetDesc.dusk',
} as const

export function buildThemePresetPaletteItems({
  locale,
  appearance,
  updateAppearance,
}: {
  locale: SupportedLocale
  appearance?: import('../../shared/bridge.ts').ThemeAppearance
  updateAppearance?: (
    patch: Partial<import('../../shared/bridge.ts').ThemeAppearance>,
  ) => void
}): CommandPaletteItem[] {
  if (!updateAppearance) return []
  const t = createTranslator(locale)
  const tEn = createTranslator('en')
  const bi = (labelEn: string, kwEn: string, kwLoc: string) =>
    locale === 'en' ? kwEn : [labelEn, kwEn, kwLoc].filter(Boolean).join(' ')
  return [
    ...THEME_PRESET_LIST.map((preset) => {
      const descKey = PRESET_DESC_KEYS[preset.id]
      const localizedDesc = descKey ? t(descKey) : preset.description
      return {
        id: `cmd:theme-preset-${preset.id}`,
        group: 'Commands' as const,
        label: t('nav.palette.cmd.themePreset', { label: preset.label }),
        detail: localizedDesc,
        iconKind: 'theme' as const,
        keywords: `${bi(
          tEn('nav.palette.cmd.themePreset', { label: preset.label }),
          `${tEn('nav.palette.cmd.themePresetKeywords')} ${preset.id} ${preset.label} ${preset.description}`,
          t('nav.palette.cmd.themePresetKeywords'),
        )}`,
        onSelect: () =>
          updateAppearance({
            ...(preset.preferredMode
              ? { theme: preset.preferredMode }
              : resolveRenderedThemeMode(appearance?.theme ?? 'system') ===
                  'high-contrast'
                ? { theme: 'light' }
                : {}),
            themePreset: preset.id,
            themeAccent: '',
          }),
      }
    }),
    ...(appearance?.themeAccent
      ? [
          {
            id: 'cmd:theme-reset-accent',
            group: 'Commands' as const,
            label: t('nav.palette.cmd.themeResetAccent'),
            iconKind: 'theme' as const,
            keywords: bi(
              tEn('nav.palette.cmd.themeResetAccent'),
              tEn('nav.palette.cmd.themeResetAccentKeywords'),
              t('nav.palette.cmd.themeResetAccentKeywords'),
            ),
            onSelect: () => updateAppearance({ themeAccent: '' }),
          },
        ]
      : []),
  ]
}

const THEME_MODE_CYCLE: readonly ThemePreference[] = [
  'system',
  'light',
  'dark',
  'high-contrast',
]

const NOTIFICATION_STYLE_CYCLE: readonly NotificationStyle[] = [
  'hud',
  'native',
  'off',
]

const DEFAULT_HERDR_ENGINE_CYCLE: ReadonlyArray<string | null> = [
  null,
  'claude',
  'agy',
  'codex',
  'pi',
  'vela',
  'zsh',
]

function nextInCycle<T>(list: readonly T[], current: T): T {
  const idx = list.indexOf(current)
  return list[(idx + 1) % list.length]!
}

export function createPaletteTranslators(locale: SupportedLocale) {
  const t = createTranslator(locale)
  const tEn = createTranslator('en')
  const bi = (labelEn: string, kwEn: string, kwLoc: string) =>
    locale === 'en' ? kwEn : [labelEn, kwEn, kwLoc].filter(Boolean).join(' ')
  return { t, tEn, bi }
}

export function buildInlineSettingPaletteItems({
  locale,
  shiftMod,
  settings,
  herdrConnected,
  herdrSettings,
  markDoneAndJumpNext,
  updatePreferences,
  updateHerdrSettings,
}: {
  locale: SupportedLocale
  shiftMod: string
  settings?: SettingsState
  herdrConnected: boolean
  herdrSettings?: HerdrSettings
  markDoneAndJumpNext?: () => void
  updatePreferences?: (patch: Partial<DesktopPreferences>) => void
  updateHerdrSettings?: (patch: Partial<HerdrSettings>) => void
}): CommandPaletteItem[] {
  const { t, tEn, bi } = createPaletteTranslators(locale)

  const markDoneItems: CommandPaletteItem[] = markDoneAndJumpNext
    ? [
        {
          id: 'cmd:mark-done-jump-next',
          group: 'Commands',
          label: t('nav.palette.cmd.markDoneJumpNext'),
          shortcut: `${shiftMod}S`,
          iconKind: 'agent',
          keywords: bi(
            tEn('nav.palette.cmd.markDoneJumpNext'),
            'mark done read settle next unread attention jump',
            '标记 已读 完成 下一条 未读 跳转',
          ),
          onSelect: markDoneAndJumpNext,
        },
      ]
    : []

  if (!settings || !updatePreferences) return markDoneItems

  const currentTheme: ThemePreference = settings.theme ?? 'system'
  const themeModeLabel =
    currentTheme === 'light'
      ? t('settings.general.appearance.themeOption.light')
      : currentTheme === 'dark'
        ? t('settings.general.appearance.themeOption.dark')
        : currentTheme === 'high-contrast'
          ? t('settings.general.appearance.themeOption.highContrast')
          : t('settings.general.appearance.themeOption.system')

  const currentPresetId = settings.themePreset ?? DEFAULT_THEME_PRESET
  const currentPreset =
    THEME_PRESET_LIST.find((p) => p.id === currentPresetId) ??
    THEME_PRESET_LIST[0]!
  const nextPreset = nextInCycle(THEME_PRESET_LIST, currentPreset)

  const reducedMotion = settings.reducedMotion === true
  const notificationStyle: NotificationStyle =
    settings.notificationStyle ?? 'hud'
  const notificationStyleLabel =
    notificationStyle === 'native'
      ? t('settings.general.notifications.styleOption.native')
      : notificationStyle === 'off'
        ? t('settings.general.notifications.styleOption.off')
        : t('settings.general.notifications.styleOption.hud')
  const soundsEnabled = settings.notificationsMuted !== true

  const items: CommandPaletteItem[] = [
    ...markDoneItems,
    {
      id: 'setting:theme-mode',
      group: 'Commands',
      label: t('nav.palette.setting.themeMode'),
      detail: t('nav.palette.setting.inlineHint'),
      iconKind: 'theme',
      keepOpen: true,
      inlineControl: { kind: 'cycle', valueLabel: themeModeLabel },
      keywords: bi(
        tEn('nav.palette.setting.themeMode'),
        'theme mode appearance light dark system high contrast toggle inline setting',
        '主题 模式 浅色 深色 跟随系统 高对比度 开关 设置',
      ),
      onSelect: () => {
        updatePreferences({
          theme: nextInCycle(THEME_MODE_CYCLE, currentTheme),
        })
      },
    },
    {
      id: 'setting:theme-preset',
      group: 'Commands',
      label: t('nav.palette.setting.themePreset'),
      detail: t('nav.palette.setting.inlineHint'),
      iconKind: 'theme',
      keepOpen: true,
      inlineControl: { kind: 'cycle', valueLabel: currentPreset.label },
      keywords: bi(
        tEn('nav.palette.setting.themePreset'),
        'theme preset palette mono vela soft dark linen pacific dusk cycle inline setting',
        '主题 配色 预设 柔和深色 切换 设置',
      ),
      onSelect: () => {
        updatePreferences({
          ...(nextPreset.preferredMode
            ? { theme: nextPreset.preferredMode }
            : resolveRenderedThemeMode(currentTheme) === 'high-contrast'
              ? { theme: 'light' }
              : {}),
          themePreset: nextPreset.id,
          themeAccent: '',
        })
      },
    },
    {
      id: 'setting:reduced-motion',
      group: 'Commands',
      label: t('nav.palette.setting.reducedMotion'),
      detail: t('nav.palette.setting.inlineHint'),
      iconKind: 'settings',
      keepOpen: true,
      inlineControl: {
        kind: 'toggle',
        checked: reducedMotion,
        valueLabel: reducedMotion
          ? t('nav.palette.setting.on')
          : t('nav.palette.setting.off'),
      },
      keywords: bi(
        tEn('nav.palette.setting.reducedMotion'),
        'reduced motion animations accessibility disable animation toggle inline setting',
        '减少动效 动画 无障碍 关闭动画 开关 设置',
      ),
      onSelect: () => {
        updatePreferences({ reducedMotion: !reducedMotion })
      },
    },
    {
      id: 'setting:notification-style',
      group: 'Commands',
      label: t('nav.palette.setting.notificationStyle'),
      detail: t('nav.palette.setting.inlineHint'),
      iconKind: 'settings',
      keepOpen: true,
      inlineControl: { kind: 'cycle', valueLabel: notificationStyleLabel },
      keywords: bi(
        tEn('nav.palette.setting.notificationStyle'),
        'notifications hud native off style alert banner inline setting',
        '通知 样式 悬浮 提醒 系统通知 关闭 设置',
      ),
      onSelect: () => {
        updatePreferences({
          notificationStyle: nextInCycle(
            NOTIFICATION_STYLE_CYCLE,
            notificationStyle,
          ),
        })
      },
    },
    {
      id: 'setting:notification-sounds',
      group: 'Commands',
      label: t('nav.palette.setting.notificationSounds'),
      detail: t('nav.palette.setting.inlineHint'),
      iconKind: 'settings',
      keepOpen: true,
      inlineControl: {
        kind: 'toggle',
        checked: soundsEnabled,
        valueLabel: soundsEnabled
          ? t('nav.palette.setting.on')
          : t('nav.palette.setting.muted'),
      },
      keywords: bi(
        tEn('nav.palette.setting.notificationSounds'),
        'notification sound mute audio quiet toggle inline setting',
        '通知 声音 静音 提示音 开关 设置',
      ),
      onSelect: () => {
        updatePreferences({ notificationsMuted: soundsEnabled })
      },
    },
  ]

  if (herdrConnected && herdrSettings && updateHerdrSettings) {
    const currentDefaultAgent = herdrSettings.defaultAgent ?? null
    const defaultAgentLabel = currentDefaultAgent
      ? herdrEngineDisplayName(currentDefaultAgent)
      : t('settings.herdr.defaultAgentAsk')

    items.push(
      {
        id: 'setting:herdr-default-agent',
        group: 'Commands',
        label: t('nav.palette.setting.herdrDefaultAgent'),
        detail: t('nav.palette.setting.inlineHint'),
        iconKind: 'agent',
        keepOpen: true,
        inlineControl: { kind: 'cycle', valueLabel: defaultAgentLabel },
        keywords: bi(
          tEn('nav.palette.setting.herdrDefaultAgent'),
          'default herdr engine agent cmd+n launcher claude codex agy pi vela terminal inline setting',
          '默认 引擎 智能体 启动器 快捷新建 设置',
        ),
        onSelect: () => {
          const next = nextInCycle(
            DEFAULT_HERDR_ENGINE_CYCLE,
            DEFAULT_HERDR_ENGINE_CYCLE.includes(currentDefaultAgent)
              ? currentDefaultAgent
              : null,
          )
          updateHerdrSettings({ defaultAgent: next })
        },
      },
      {
        id: 'setting:herdr-turn-alerts',
        group: 'Commands',
        label: t('nav.palette.setting.herdrTurnAlerts'),
        detail: t('nav.palette.setting.inlineHint'),
        iconKind: 'agent',
        keepOpen: true,
        inlineControl: {
          kind: 'toggle',
          checked: herdrSettings.notifyOnTurnComplete,
          valueLabel: herdrSettings.notifyOnTurnComplete
            ? t('nav.palette.setting.on')
            : t('nav.palette.setting.off'),
        },
        keywords: bi(
          tEn('nav.palette.setting.herdrTurnAlerts'),
          'herdr turn complete notification alert toggle inline setting',
          'herdr 回合完成 通知 提醒 开关 设置',
        ),
        onSelect: () => {
          updateHerdrSettings({
            notifyOnTurnComplete: !herdrSettings.notifyOnTurnComplete,
          })
        },
      },
      {
        id: 'setting:herdr-bypass-permissions',
        group: 'Commands',
        label: t('nav.palette.setting.herdrBypassPermissions'),
        detail: t('nav.palette.setting.inlineHint'),
        iconKind: 'agent',
        keepOpen: true,
        inlineControl: {
          kind: 'toggle',
          checked: herdrSettings.bypassPermissionsByDefault,
          valueLabel: herdrSettings.bypassPermissionsByDefault
            ? t('nav.palette.setting.on')
            : t('nav.palette.setting.off'),
        },
        keywords: bi(
          tEn('nav.palette.setting.herdrBypassPermissions'),
          'herdr bypass permissions yolo dangerously skip default toggle inline setting',
          'herdr 跳过权限 默认权限 开关 设置',
        ),
        onSelect: () => {
          updateHerdrSettings({
            bypassPermissionsByDefault:
              !herdrSettings.bypassPermissionsByDefault,
          })
        },
      },
    )
  }

  return items
}
