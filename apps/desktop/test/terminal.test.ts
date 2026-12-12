import { afterEach, beforeEach, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { terminalLauncher } from '../src/main/terminal.ts'

let home: string
let bin: string
let target: string
const app = { executable: "/My Vela's app/Vela", cli: "/My Vela's app/cli.mjs" }
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'vela terminal '))
  bin = join(home, '.local/bin')
  target = join(bin, 'vela')
})
afterEach(() => rmSync(home, { recursive: true, force: true }))

test('preserves PATH precedence, existing package links and broken symlinks', () => {
  const npm = join(home, 'npm/bin')
  const bun = join(home, '.bun/bin')
  for (const dir of [npm, bun, bin]) mkdirSync(dir, { recursive: true })
  const foreign = join(home, 'independent')
  writeFileSync(foreign, '#!/bin/sh\necho independent\n', { mode: 0o755 })
  for (const dir of [npm, bun]) symlinkSync(foreign, join(dir, 'vela'))
  const path = [bin, bun, npm].join(':')
  expect(terminalLauncher('status', app, home, path).active).toBe(
    join(bun, 'vela'),
  )
  expect(() => terminalLauncher('install', app, home, path)).toThrow('PATH')
  expect(existsSync(target)).toBe(false)
  expect(execFileSync('vela', { env: { PATH: path }, encoding: 'utf8' })).toBe(
    'independent\n',
  )
  symlinkSync(join(home, 'removed'), target)
  expect(() => terminalLauncher('install', app, home, bin)).toThrow('existing')
  expect(() => terminalLauncher('remove', app, home, bin)).toThrow(
    'unrecognized',
  )
  expect(readlinkSync(target)).toBe(join(home, 'removed'))
})

test('only removes the original, unchanged file from this app, including after an in-place reinstall', () => {
  expect(terminalLauncher('install', app, home, bin).installed).toBe(true)
  expect(terminalLauncher('install', { ...app }, home, bin).active).toBe(target)
  const moved = { ...app, executable: '/moved/Vela' }
  expect(() => terminalLauncher('remove', moved, home, bin)).toThrow(
    'unrecognized',
  )
  const original = join(home, 'original')
  renameSync(target, original)
  copyFileSync(original, target)
  expect(() => terminalLauncher('remove', app, home, bin)).toThrow(
    'unrecognized',
  )
  unlinkSync(target)
  renameSync(original, target)
  expect(terminalLauncher('remove', app, home, bin).installed).toBe(false)
  terminalLauncher('install', moved, home, bin)
  appendFileSync(target, '# edited')
  expect(() => terminalLauncher('remove', moved, home, bin)).toThrow(
    'unrecognized',
  )
  expect(readFileSync(target, 'utf8')).toEndWith('# edited')
})
