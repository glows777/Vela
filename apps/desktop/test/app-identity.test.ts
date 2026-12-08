import { describe, expect, test } from 'bun:test'
import {
  APP_IDENTITY,
  buildAppInfo,
  buildApplicationMenuDescriptors,
  formatAboutCredits,
} from '../src/main/app-identity-model.ts'

describe('app identity metadata and menu model', () => {
  test('buildAppInfo populates canonical Vela identity and normalizes blanks', () => {
    const info = buildAppInfo({
      version: ' 0.9.4 ',
      sdkVersion: '',
      versions: { electron: '45.3.2', chrome: '136.0.0', node: '22.18.0' },
      platform: 'darwin',
      arch: 'arm64',
    })
    expect(info).toEqual({
      name: APP_IDENTITY.name,
      version: '0.9.4',
      sdkVersion: '0.9.4',
      description: 'An AI coworker for your group chat.',
      copyright: 'Copyright © 2026 glows777',
      license: 'MIT',
      homepage: 'https://velab.si',
      repository: 'https://github.com/glows777/Vela',
      electron: '45.3.2',
      chrome: '136.0.0',
      node: '22.18.0',
      platform: 'darwin',
      arch: 'arm64',
    })
    expect(formatAboutCredits(info)).toContain('MIT License · https://velab.si')
    expect(formatAboutCredits(info)).toContain('Electron 45.3.2 · Node 22.18.0')
  })

  test('buildApplicationMenuDescriptors exposes macOS Vela menu with About and Settings shortcut', () => {
    const prod = buildApplicationMenuDescriptors('darwin', { isDev: false })
    const appMenu = prod[0]
    expect(appMenu && 'label' in appMenu ? appMenu.label : undefined).toBe(
      'Vela',
    )
    const appSub =
      appMenu && 'submenu' in appMenu ? (appMenu.submenu ?? []) : []
    expect(appSub.some((item) => 'role' in item && item.role === 'about')).toBe(
      true,
    )
    expect(
      appSub.some(
        (item) =>
          'action' in item &&
          item.action === 'open_settings' &&
          item.accelerator === 'CommandOrControl+,',
      ),
    ).toBe(true)

    const editMenu = prod.find(
      (item) => 'label' in item && item.label === 'Edit',
    )
    const editSub =
      editMenu && 'submenu' in editMenu ? (editMenu.submenu ?? []) : []
    expect(editSub.some((item) => 'role' in item && item.role === 'copy')).toBe(
      true,
    )

    const fileMenu = prod.find(
      (item) => 'label' in item && item.label === 'File',
    )
    const fileSub =
      fileMenu && 'submenu' in fileMenu ? (fileMenu.submenu ?? []) : []
    expect(
      fileSub.some((item) => 'role' in item && item.role === 'close'),
    ).toBe(true)

    const viewProd = prod.find(
      (item) => 'label' in item && item.label === 'View',
    )
    const viewProdSub =
      viewProd && 'submenu' in viewProd ? (viewProd.submenu ?? []) : []
    expect(
      viewProdSub.some(
        (item) => 'role' in item && item.role === 'toggleDevTools',
      ),
    ).toBe(false)

    const dev = buildApplicationMenuDescriptors('darwin', { isDev: true })
    const viewDev = dev.find((item) => 'label' in item && item.label === 'View')
    const viewDevSub =
      viewDev && 'submenu' in viewDev ? (viewDev.submenu ?? []) : []
    expect(
      viewDevSub.some(
        (item) => 'role' in item && item.role === 'toggleDevTools',
      ),
    ).toBe(true)
  })

  test('buildApplicationMenuDescriptors exposes File Settings and Help About on Linux/Windows', () => {
    const linuxMenu = buildApplicationMenuDescriptors('linux', { isDev: false })
    const fileMenu = linuxMenu[0]
    expect(fileMenu && 'label' in fileMenu ? fileMenu.label : undefined).toBe(
      'File',
    )
    const fileSub =
      fileMenu && 'submenu' in fileMenu ? (fileMenu.submenu ?? []) : []
    expect(
      fileSub.some(
        (item) =>
          'action' in item &&
          item.action === 'open_settings' &&
          item.accelerator === 'CommandOrControl+,',
      ),
    ).toBe(true)

    const helpMenu = linuxMenu.find(
      (item) => 'label' in item && item.label === 'Help',
    )
    const helpSub =
      helpMenu && 'submenu' in helpMenu ? (helpMenu.submenu ?? []) : []
    expect(
      helpSub.some((item) => 'action' in item && item.action === 'open_about'),
    ).toBe(true)
    expect(
      helpSub.some(
        (item) => 'action' in item && item.action === 'open_website',
      ),
    ).toBe(true)
    expect(
      helpSub.some(
        (item) => 'action' in item && item.action === 'open_repository',
      ),
    ).toBe(true)
  })
})
