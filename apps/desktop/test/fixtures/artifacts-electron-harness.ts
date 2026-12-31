/**
 * Shared Electron launch & polling harness for Artifacts real-Electron E2E suites
 * (`artifacts-final-e2e`, `artifacts-stage-ui`, `artifacts-pan-zoom-ui`, `artifacts-enhancements-ui`).
 */

import { expect } from 'bun:test'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { _electron, type ElectronApplication, type Page } from 'playwright'
import { installUpdates } from '../renderer-updates.ts'
import { installBaseHerdrBridge } from '../support/herdr-ui-bridge.ts'
import {
  type FinalInitArgs,
  installFinalRendererBridge,
  makeFinalBaseSeed,
} from './artifacts-final-bridge.ts'
import {
  installSlice2RendererBridge,
  makeSlice2BaseSeed,
  type Slice2InitArgs,
} from './artifacts-slice2-bridge.ts'

export interface LaunchArtifactElectronOptions {
  deviceScaleFactor?: number
  viewport?: { width: number; height: number }
}

/** Launches Electron against `<scratch>/electron.cjs` with isolated profile/home dirs. */
export async function launchArtifactElectronApp(
  scratch: string,
  opts: LaunchArtifactElectronOptions = {},
): Promise<{ app: ElectronApplication; page: Page }> {
  const deviceScaleFactor = opts.deviceScaleFactor ?? 2
  const viewport = opts.viewport ?? { width: 1440, height: 900 }
  const app = await _electron.launch({
    executablePath: createRequire(import.meta.url)('electron'),
    env: {
      HOME: scratch,
      TMPDIR: scratch,
      VELA_DIR: join(scratch, 'data'),
      VELA_OFFLINE: '1',
      PATH: process.env.PATH,
    },
    args: [
      ...(process.platform === 'linux' ? ['--ozone-platform=headless'] : []),
      `--force-device-scale-factor=${deviceScaleFactor}`,
      `--user-data-dir=${join(scratch, 'profile')}`,
      join(scratch, 'electron.cjs'),
    ],
  })
  const page = await app.firstWindow()
  await page.addInitScript(installUpdates)
  await page.setViewportSize(viewport)
  page.setDefaultTimeout(process.env.CI ? 15_000 : 10_000)
  return { app, page }
}

/** Polls an async probe until it equals `expected`, failing with `expect(last).toBe(expected)`. */
export async function waitUntilEqual<T>(
  probe: () => Promise<T>,
  expected: T,
  timeoutMs = 6000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  let last!: T
  while (Date.now() < deadline) {
    last = await probe()
    if (last === expected) return last
    await Bun.sleep(40)
  }
  expect(last).toBe(expected)
  return last
}

/** Installs the shared base Herdr/Workspace bridge plus the Final Artifacts E2E overlay. */
export async function installFinalArtifactsBridge(
  page: Page,
  args: FinalInitArgs,
): Promise<void> {
  await page.addInitScript(installBaseHerdrBridge, makeFinalBaseSeed(args))
  await page.addInitScript(installFinalRendererBridge, args)
}

/** Installs the shared base Herdr/Workspace bridge plus the Slice 2 Artifacts E2E overlay. */
export async function installSlice2ArtifactsBridge(
  page: Page,
  args: Slice2InitArgs,
): Promise<void> {
  await page.addInitScript(installBaseHerdrBridge, makeSlice2BaseSeed(args))
  await page.addInitScript(installSlice2RendererBridge, args)
}

/** Asserts that Slice 2 opened exactly one pop-out window with preload completely isolated. */
export async function expectSingleIsolatedSlice2Popout(
  page: Page,
): Promise<void> {
  await waitUntilEqual(
    () =>
      page.evaluate(
        () =>
          (
            window as unknown as {
              __s2Api?: { getPopoutCount: () => Promise<number> }
            }
          ).__s2Api?.getPopoutCount() ?? 0,
      ),
    1,
  )
  expect(
    await page.evaluate(() =>
      (
        window as unknown as {
          __s2Api?: {
            getPopoutSecurityCheck: () => Promise<{
              count: number
              hasPreloadExposed: boolean
            }>
          }
        }
      ).__s2Api?.getPopoutSecurityCheck(),
    ),
  ).toEqual({ count: 1, hasPreloadExposed: false })
}
