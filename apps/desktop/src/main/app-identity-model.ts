import type { AppInfo } from '../shared/bridge.ts'

export const APP_IDENTITY = {
  name: 'Vela',
  description: 'An AI coworker for your group chat.',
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
export function formatAboutCredits(info: AppInfo): string {
  return [
    info.description,
    `${info.license} License · ${info.homepage}`,
    `Electron ${info.electron} · Node ${info.node}`,
  ].join('\n')
}

/** Builds the platform-aware native application menu descriptor tree. */
export function buildApplicationMenuDescriptors(
  platform: NodeJS.Platform,
  options: { isDev: boolean; name?: string },
): AppMenuDescriptor[] {
  const name = options.name ?? APP_IDENTITY.name
  const isMac = platform === 'darwin'
  const leadingMenus: AppMenuDescriptor[] = isMac
    ? [
        {
          label: name,
          submenu: [
            { label: `About ${name}`, role: 'about' },
            { label: 'Check for Updates…', action: 'check_updates' },
            { type: 'separator' },
            {
              label: 'Settings…',
              accelerator: 'CommandOrControl+,',
              action: 'open_settings',
            },
            { type: 'separator' },
            { label: 'Services', role: 'services' },
            { type: 'separator' },
            { label: `Hide ${name}`, role: 'hide' },
            { label: 'Hide Others', role: 'hideOthers' },
            { label: 'Show All', role: 'unhide' },
            { type: 'separator' },
            { label: `Quit ${name}`, role: 'quit' },
          ],
        },
        {
          label: 'File',
          submenu: [{ role: 'close' }],
        },
      ]
    : [
        {
          label: 'File',
          submenu: [
            {
              label: 'Settings…',
              accelerator: 'CommandOrControl+,',
              action: 'open_settings',
            },
            { type: 'separator' },
            { label: 'Quit', role: 'quit' },
          ],
        },
      ]

  const editMenu: AppMenuDescriptor = {
    label: 'Edit',
    submenu: [
      { role: 'undo' },
      { role: 'redo' },
      { type: 'separator' },
      { role: 'cut' },
      { role: 'copy' },
      { role: 'paste' },
      { role: 'selectAll' },
    ],
  }

  const viewSubmenu: AppMenuDescriptor[] = [
    ...(options.isDev
      ? ([
          { role: 'reload' },
          { role: 'forceReload' },
          { role: 'toggleDevTools' },
          { type: 'separator' },
        ] satisfies AppMenuDescriptor[])
      : []),
    {
      label: 'Actual Size',
      accelerator: 'CommandOrControl+0',
      action: 'zoom_reset',
    },
    {
      label: 'Zoom In',
      accelerator: 'CommandOrControl+=',
      action: 'zoom_in',
    },
    {
      label: 'Zoom Out',
      accelerator: 'CommandOrControl+-',
      action: 'zoom_out',
    },
    { type: 'separator' },
    { role: 'togglefullscreen' },
  ]

  const windowSubmenu: AppMenuDescriptor[] = isMac
    ? [
        { role: 'minimize' },
        { role: 'zoom' },
        { type: 'separator' },
        { role: 'front' },
      ]
    : [{ role: 'minimize' }, { role: 'close' }]

  const helpSubmenu: AppMenuDescriptor[] = [
    { label: 'Vela Website', action: 'open_website' },
    { label: 'GitHub Repository', action: 'open_repository' },
    ...(isMac
      ? []
      : ([
          { type: 'separator' },
          { label: `About ${name}`, action: 'open_about' },
          { label: 'Check for Updates…', action: 'check_updates' },
        ] satisfies AppMenuDescriptor[])),
  ]

  return [
    ...leadingMenus,
    editMenu,
    { label: 'View', submenu: viewSubmenu },
    { label: 'Window', submenu: windowSubmenu },
    { label: 'Help', submenu: helpSubmenu },
  ]
}
