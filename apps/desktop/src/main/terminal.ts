import {
  accessSync,
  type BigIntStats,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { delimiter, dirname, join, resolve } from 'node:path'
import type { TerminalAction, TerminalStatus } from '../shared/terminal.ts'

function quote(path: string) {
  return `'${path.replaceAll("'", "'\\''")}'`
}

function executable(path: string) {
  try {
    accessSync(path, constants.X_OK)
    return statSync(path).isFile()
  } catch (error) {
    if (
      ['ENOENT', 'EACCES', 'ENOTDIR', 'ELOOP'].includes(
        (error as NodeJS.ErrnoException).code ?? '',
      )
    )
      return false
    throw error
  }
}

// Bind the launcher to this file as well as this app. Even a byte-for-byte copy
// at the same path is a different file and must survive removal.
function launcher(command: string, file: BigIntStats) {
  return `#!/bin/sh
# Vela Desktop ${file.dev}:${file.ino}:${file.birthtimeNs}
export ELECTRON_RUN_AS_NODE=1
exec ${command} "$@"
`
}

export function terminalLauncher(
  action: TerminalAction,
  app: { executable: string; cli: string },
  home: string,
  path: string,
): TerminalStatus {
  const target = join(home, '.local/bin/vela')
  const command = `${quote(app.executable)} ${quote(app.cli)}`
  const inspect = (): TerminalStatus => {
    const active = path
      .split(delimiter)
      .map((dir) => resolve(dir, 'vela'))
      .find(executable)
    const file = lstatSync(target, { bigint: true, throwIfNoEntry: false })
    const owned =
      file?.isFile() &&
      file.nlink === 1n &&
      file.uid === BigInt(process.getuid!()) &&
      (file.mode & 0o7777n) === 0o700n &&
      file.size === BigInt(Buffer.byteLength(launcher(command, file))) &&
      readFileSync(target, 'utf8') === launcher(command, file)
    let conflict: string | undefined
    if (file && !owned)
      conflict =
        'An existing or modified launcher occupies this path. Inspect it before moving it yourself.'
    else if (!owned && active)
      conflict =
        'Another vela is on PATH. Keep it and use the bundled command directly, or remove it from PATH before installing.'
    return {
      target,
      active,
      installed: Boolean(owned),
      conflict,
      command: `ELECTRON_RUN_AS_NODE=1 ${command}`,
    }
  }
  const state = inspect()
  if (action === 'status') return state
  if (action === 'install') {
    if (state.installed) return state
    if (state.conflict) throw new Error(state.conflict)
    mkdirSync(dirname(target), { recursive: true })
    const fd = openSync(target, 'wx', 0o700)
    try {
      writeFileSync(fd, launcher(command, fstatSync(fd, { bigint: true })))
    } finally {
      closeSync(fd)
    }
  } else if (action === 'remove') {
    if (!state.installed)
      throw new Error(
        `Refusing to remove an unrecognized launcher at ${target}.`,
      )
    unlinkSync(target)
  } else throw new Error('Unknown terminal action')
  return inspect()
}
