import { describe, expect, test } from 'bun:test'
import {
  APP_IDENTITY,
  buildAppInfo,
  buildApplicationMenuDescriptors,
  formatAboutCredits,
} from '../src/main/app-identity-model.ts'
import {
  MAX_ZOOM_LEVEL,
  MIN_ZOOM_LEVEL,
  normalizeZoomLevel,
  resolveSecondaryZoomShortcut,
  stepZoomLevel,
  zoomLevelToFactor,
} from '../src/main/window-zoom.ts'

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
      description: 'Multi-engine workspace for Projects and coding agents',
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
    expect(formatAboutCredits(info)).toContain(
      'Multi-engine workspace for Projects and coding agents',
    )
    expect(formatAboutCredits(info, 'zh-Hans')).toContain(
      '多引擎协作项目与编程代理工作台',
    )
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
      fileSub.some(
        (item) =>
          'action' in item &&
          item.action === 'close_layer_or_window' &&
          item.accelerator === 'CommandOrControl+W',
      ),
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
    expect(
      viewProdSub.some(
        (item) =>
          'action' in item &&
          item.action === 'zoom_in' &&
          item.accelerator === 'CommandOrControl+=',
      ),
    ).toBe(true)
    expect(
      viewProdSub.some(
        (item) =>
          'action' in item &&
          item.action === 'zoom_out' &&
          item.accelerator === 'CommandOrControl+-',
      ),
    ).toBe(true)
    expect(
      viewProdSub.some(
        (item) =>
          'action' in item &&
          item.action === 'zoom_reset' &&
          item.accelerator === 'CommandOrControl+0',
      ),
    ).toBe(true)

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

  test('window zoom helpers clamp, step, convert factor, and match secondary zoom shortcuts without double-firing menu accelerators', () => {
    expect(normalizeZoomLevel(0)).toBeUndefined()
    expect(normalizeZoomLevel(-0)).toBeUndefined()
    expect(normalizeZoomLevel(Number.NaN)).toBeUndefined()
    expect(normalizeZoomLevel('1.5')).toBeUndefined()
    expect(normalizeZoomLevel(1.26)).toBe(1.5)
    expect(normalizeZoomLevel(99)).toBe(MAX_ZOOM_LEVEL)
    expect(normalizeZoomLevel(-99)).toBe(MIN_ZOOM_LEVEL)

    expect(stepZoomLevel(0, 'in')).toBe(0.5)
    expect(stepZoomLevel(0.5, 'out')).toBe(0)
    expect(stepZoomLevel(MAX_ZOOM_LEVEL, 'in')).toBe(MAX_ZOOM_LEVEL)
    expect(stepZoomLevel(MIN_ZOOM_LEVEL, 'out')).toBe(MIN_ZOOM_LEVEL)
    expect(stepZoomLevel(2, 'reset')).toBe(0)
    expect(zoomLevelToFactor(0)).toBe(1)
    expect(zoomLevelToFactor(1)).toBeCloseTo(1.2, 6)

    const base = {
      type: 'keyDown',
      key: '',
      code: '',
      meta: false,
      control: false,
      shift: false,
      alt: false,
    }
    // Primary menu accelerators (Cmd+=, Cmd+-, Cmd+0) are not intercepted in before-input-event
    expect(
      resolveSecondaryZoomShortcut(
        { ...base, key: '=', code: 'Equal', meta: true },
        'darwin',
      ),
    ).toBeNull()
    expect(
      resolveSecondaryZoomShortcut(
        { ...base, key: '-', code: 'Minus', meta: true },
        'darwin',
      ),
    ).toBeNull()
    expect(
      resolveSecondaryZoomShortcut(
        { ...base, key: '0', code: 'Digit0', meta: true },
        'darwin',
      ),
    ).toBeNull()

    // Secondary shortcuts (Cmd+Shift+= / '+', Numpad +/-/0, and Ctrl+Shift+= on Linux/Win)
    expect(
      resolveSecondaryZoomShortcut(
        { ...base, key: '+', code: 'Equal', meta: true, shift: true },
        'darwin',
      ),
    ).toBe('in')
    expect(
      resolveSecondaryZoomShortcut(
        { ...base, key: '+', code: 'BracketRight', meta: true },
        'darwin',
      ),
    ).toBe('in')
    expect(
      resolveSecondaryZoomShortcut(
        { ...base, key: '+', code: 'NumpadAdd', meta: true },
        'darwin',
      ),
    ).toBe('in')
    expect(
      resolveSecondaryZoomShortcut(
        { ...base, key: '-', code: 'NumpadSubtract', meta: true },
        'darwin',
      ),
    ).toBe('out')
    expect(
      resolveSecondaryZoomShortcut(
        { ...base, key: '0', code: 'Numpad0', meta: true },
        'darwin',
      ),
    ).toBe('reset')
    expect(
      resolveSecondaryZoomShortcut(
        { ...base, key: '+', code: 'Equal', control: true, shift: true },
        'linux',
      ),
    ).toBe('in')
    expect(
      resolveSecondaryZoomShortcut(
        {
          ...base,
          type: 'keyUp',
          key: '+',
          code: 'Equal',
          meta: true,
          shift: true,
        },
        'darwin',
      ),
    ).toBeNull()
  })
})
