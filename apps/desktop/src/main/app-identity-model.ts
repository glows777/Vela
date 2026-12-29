import type { AppInfo } from '../shared/bridge.ts'
import {
  createTranslator,
  DEFAULT_LOCALE,
  type SupportedLocale,
} from '../shared/i18n/index.ts'

export const APP_IDENTITY = {
  name: 'Vela',
  description: 'Multi-engine workspace for Projects and coding agents',
  copyright: 'Copyright © 2026 glows777',
  license: 'MIT',
  homepage: 'https://velab.si',
  repository: 'https://github.com/glows777/Vela',
} as const

export type AppMenuAction =
  | 'open_settings'
  | 'open_about'
  | 'check_updates'
  | 'open_website'
  | 'open_repository'
  | 'zoom_in'
  | 'zoom_out'
  | 'zoom_reset'
  | 'close_layer_or_window'

type AppMenuRole =
  | 'about'
  | 'services'
  | 'hide'
  | 'hideOthers'
  | 'unhide'
  | 'quit'
  | 'undo'
  | 'redo'
  | 'cut'
  | 'copy'
  | 'paste'
  | 'selectAll'
  | 'reload'
  | 'forceReload'
  | 'toggleDevTools'
  | 'togglefullscreen'
  | 'minimize'
  | 'zoom'
  | 'close'
  | 'front'

export type AppMenuDescriptor =
  | { type: 'separator' }
  | {
      type?: 'normal'
      label?: string
      role?: AppMenuRole
      accelerator?: string
      action?: AppMenuAction
      submenu?: AppMenuDescriptor[]
    }

function normalizeVersion(value: string | undefined, fallback: string): string {
  const trimmed = value?.trim()
  return trimmed && trimmed.length > 0 ? trimmed : fallback
}

/** Builds serializable app version, brand, and runtime metadata. */
export function buildAppInfo(input: {
  name?: string
  version?: string
  sdkVersion?: string
  versions: {
    electron?: string
    chrome?: string
    node?: string
  }
  platform: string
  arch: string
}): AppInfo {
  const version = normalizeVersion(input.version, '0.0.0')
  const sdkVersion = normalizeVersion(input.sdkVersion, version)
  return {
    name: input.name ?? APP_IDENTITY.name,
    version,
    sdkVersion,
    description: APP_IDENTITY.description,
    copyright: APP_IDENTITY.copyright,
    license: APP_IDENTITY.license,
    homepage: APP_IDENTITY.homepage,
    repository: APP_IDENTITY.repository,
    electron: normalizeVersion(input.versions.electron, 'unknown'),
    chrome: normalizeVersion(input.versions.chrome, 'unknown'),
    node: normalizeVersion(input.versions.node, 'unknown'),
    platform: input.platform,
    arch: input.arch,
  }
}

/** Formats concise credits text for the native OS About dialog. */
export function formatAboutCredits(
  info: AppInfo,
  locale: SupportedLocale = DEFAULT_LOCALE,
): string {
  const t = createTranslator(locale)
  const description =
    info.description === APP_IDENTITY.description
      ? t('main.about.description')
      : info.description
  return [
    description,
    t('main.about.licenseLine', {
      license: info.license,
      homepage: info.homepage,
    }),
    `Electron ${info.electron} · Node ${info.node}`,
  ].join('\n')
}

/** Builds the platform-aware native application menu descriptor tree. */
export function buildApplicationMenuDescriptors(
  platform: NodeJS.Platform,
  options: { isDev: boolean; name?: string; locale?: SupportedLocale },
): AppMenuDescriptor[] {
  const name = options.name ?? APP_IDENTITY.name
  const t = createTranslator(options.locale ?? DEFAULT_LOCALE)
  const isMac = platform === 'darwin'
  const leadingMenus: AppMenuDescriptor[] = isMac
    ? [
        {
          label: name,
          submenu: [
            { label: t('main.menu.about', { name }), role: 'about' },
            { label: t('main.menu.checkUpdates'), action: 'check_updates' },
            { type: 'separator' },
            {
              label: t('main.menu.settings'),
              accelerator: 'CommandOrControl+,',
              action: 'open_settings',
            },
            { type: 'separator' },
            { label: t('main.menu.services'), role: 'services' },
            { type: 'separator' },
            { label: t('main.menu.hide', { name }), role: 'hide' },
            { label: t('main.menu.hideOthers'), role: 'hideOthers' },
            { label: t('main.menu.showAll'), role: 'unhide' },
            { type: 'separator' },
            { label: t('main.menu.quitName', { name }), role: 'quit' },
          ],
        },
        {
          label: t('main.menu.file'),
          submenu: [
            {
              label: t('main.menu.closeWindow'),
              accelerator: 'CommandOrControl+W',
              action: 'close_layer_or_window',
            },
          ],
        },
      ]
    : [
        {
          label: t('main.menu.file'),
          submenu: [
            {
              label: t('main.menu.settings'),
              accelerator: 'CommandOrControl+,',
              action: 'open_settings',
            },
            { type: 'separator' },
            { label: t('main.menu.quit'), role: 'quit' },
          ],
        },
      ]

  const editMenu: AppMenuDescriptor = {
    label: t('main.menu.edit'),
    submenu: [
      { label: t('main.menu.undo'), role: 'undo' },
      { label: t('main.menu.redo'), role: 'redo' },
      { type: 'separator' },
      { label: t('main.menu.cut'), role: 'cut' },
      { label: t('main.menu.copy'), role: 'copy' },
      { label: t('main.menu.paste'), role: 'paste' },
      { label: t('main.menu.selectAll'), role: 'selectAll' },
    ],
  }

  const viewSubmenu: AppMenuDescriptor[] = [
    ...(options.isDev
      ? ([
          { label: t('main.menu.reload'), role: 'reload' },
          { label: t('main.menu.forceReload'), role: 'forceReload' },
          { label: t('main.menu.toggleDevTools'), role: 'toggleDevTools' },
          { type: 'separator' },
        ] satisfies AppMenuDescriptor[])
      : []),
    {
      label: t('main.menu.actualSize'),
      accelerator: 'CommandOrControl+0',
      action: 'zoom_reset',
    },
    {
      label: t('main.menu.zoomIn'),
      accelerator: 'CommandOrControl+=',
      action: 'zoom_in',
    },
    {
      label: t('main.menu.zoomOut'),
      accelerator: 'CommandOrControl+-',
      action: 'zoom_out',
    },
    { type: 'separator' },
    { label: t('main.menu.toggleFullScreen'), role: 'togglefullscreen' },
  ]

  const windowSubmenu: AppMenuDescriptor[] = isMac
    ? [
        { label: t('main.menu.minimize'), role: 'minimize' },
        { label: t('main.menu.zoom'), role: 'zoom' },
        { type: 'separator' },
        { label: t('main.menu.bringAllToFront'), role: 'front' },
      ]
    : [
        { label: t('main.menu.minimize'), role: 'minimize' },
        {
          label: t('main.menu.closeWindow'),
          accelerator: 'CommandOrControl+W',
          action: 'close_layer_or_window',
        },
      ]

  const helpSubmenu: AppMenuDescriptor[] = [
    { label: t('main.menu.velaWebsite'), action: 'open_website' },
    { label: t('main.menu.githubRepository'), action: 'open_repository' },
    ...(isMac
      ? []
      : ([
          { type: 'separator' },
          { label: t('main.menu.about', { name }), action: 'open_about' },
          { label: t('main.menu.checkUpdates'), action: 'check_updates' },
        ] satisfies AppMenuDescriptor[])),
  ]

  return [
    ...leadingMenus,
    editMenu,
    { label: t('main.menu.view'), submenu: viewSubmenu },
    { label: t('main.menu.window'), submenu: windowSubmenu },
    { label: t('main.menu.help'), submenu: helpSubmenu },
  ]
}
