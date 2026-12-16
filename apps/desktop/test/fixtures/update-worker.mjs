// Run the actual updater in Electron's Node runtime. Substitute only discovery,
// installation identity and service coordination for this offline fixture.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync, statSync, writeFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { dirname, join } from 'node:path'

import {
  createDesktopFeed,
  verifyDesktopFeed as defaultVerifyDesktopFeed,
  verifyDesktopArtifact,
} from '../../src/main/updates/feed.ts'

export { verifyDesktopArtifact }

const { exe, build, pin, disallowNetwork, verifyPlatform, verifyArch } =
  JSON.parse(readFileSync(process.argv[4], 'utf8'))
if (disallowNetwork) {
  globalThis.fetch = async () => {
    throw Error('Unexpected direct fetch from staged updater worker')
  }
}
export function verifyDesktopFeed(envelope, request) {
  const verify = pin
    ? createDesktopFeed(pin, globalThis.fetch).verifyDesktopFeed
    : defaultVerifyDesktopFeed
  return verify(envelope, {
    ...request,
    ...(verifyPlatform ? { platform: verifyPlatform } : {}),
    ...(verifyArch ? { arch: verifyArch } : {}),
  })
}
// This fixture emulates an installed release. No network, real package or user profile is used.
export const selectEnvironment = () => ({ name: 'Vela' })
export const checkDesktopFeed = async () => {
  if (disallowNetwork) {
    throw Error('Unexpected checkDesktopFeed call in staged updater worker')
  }
  return build
}
export const currentDesktopInstallation = () => resolveDesktopInstallation(exe)
let staged
export function resolveDesktopInstallation(executable) {
  if (executable !== exe)
    staged = join(dirname(executable), 'resources/app.asar')
  const root = dirname(executable)
  return {
    root,
    executable,
    resources: join(root, 'resources'),
    version: readFileSync(executable).subarray(20).toString(),
    coreVersion: build.coreVersion,
  }
}
export function requireWritableDesktop(app) {
  assert.equal(app.executable, exe)
}
export function installationUpdateHooks() {
  return {}
}
export function readUpdate() {
  return undefined
}
export function cancelUpdate() {
  assert.fail('Unexpected cancellation')
}
export async function runUpdate(plan) {
  await plan.verify()
  assert.equal(plan.targetProtocolVersion, build.protocolVersion)
  assert.ok(statSync(staged).isFile())
  // A fresh Electron runtime inheriting this environment must still mount it.
  const entry = execFileSync(
    process.execPath,
    [
      '-p',
      "require('node:fs').readFileSync(process.argv[1], 'utf8')",
      join(staged, 'main.js'),
    ],
    { encoding: 'utf8', timeout: 5000 },
  )
  assert.equal(entry.trim(), 'export default 42')
  const archive = readFileSync(staged)
  archive[archive.length - 1] ^= 1
  writeFileSync(staged, archive)
  await assert.rejects(plan.verify(), /staged files changed/)
  // Never stop a daemon or relaunch a GUI in this test.
  return { phase: 'cancelled', message: 'Verified staged archive' }
}

const worker = new URL('../../src/main/updates/worker.ts', import.meta.url)
registerHooks({
  resolve(specifier, context, next) {
    if (
      context.parentURL === worker.href &&
      (specifier.startsWith('@glows777/vela/internal/') ||
        specifier === './feed.ts')
    ) {
      return { url: import.meta.url, shortCircuit: true }
    }
    return next(specifier, context)
  },
})
void import(worker)
