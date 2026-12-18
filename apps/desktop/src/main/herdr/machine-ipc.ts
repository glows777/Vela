/**
 * Validation & IPC dispatch helpers for Herdr remote machine management
 * (`machine.add`, `machine.rename`, `machine.rm`), space rename (`herdr-app do space.rename`),
 * and Herdr notification/mute settings patches.
 * Kept free of `electron` imports so unit tests can exercise it directly under Bun.
 */

import type {
  HerdrMachineAddInput,
  HerdrMachineRenameInput,
  HerdrSpaceRenameInput,
} from '../../shared/herdr.ts'
import type { HerdrClient } from './client.ts'
import {
  type HerdrLaunchOptions,
  isConnectedToDefaultHerdrSocket,
} from './launch.ts'
import { isRecord } from './model.ts'
import { renameHerdrSpace, validateHerdrSpaceId } from './open-herdr.ts'

const MAX_MACHINE_NAME_LENGTH = 64
const MAX_TARGET_LENGTH = 256
const MAX_VIA_LENGTH = 1024
const MAX_SESSION_LENGTH = 128
const MAX_SPACE_NAME_LENGTH = 1024
// biome-ignore lint/suspicious/noControlCharactersInRegex: reject NUL and C0/DEL controls
const CONTROL_CHARS = /[\x00-\x1f\x7f]/
const MACHINE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

function assertNonEmptyString(
  value: unknown,
  name: string,
  maxLen: number,
): string {
  if (typeof value !== 'string') throw new TypeError(`${name} must be a string`)
  const trimmed = value.trim()
  if (trimmed.length === 0) throw new TypeError(`${name} must not be empty`)
  if (trimmed.length > maxLen) {
    throw new RangeError(`${name} exceeds ${maxLen} characters`)
  }
  if (CONTROL_CHARS.test(trimmed)) {
    throw new TypeError(`${name} contains invalid control characters`)
  }
  return trimmed
}

function assertMachineName(value: unknown, field = 'machine'): string {
  const name = assertNonEmptyString(value, field, MAX_MACHINE_NAME_LENGTH)
  if (!MACHINE_NAME_RE.test(name)) {
    throw new TypeError(
      `${field} must start with a letter or digit and use only letters, digits, '.', '-', or '_'`,
    )
  }
  return name
}

function assertOptionalString(
  value: unknown,
  name: string,
  maxLen: number,
): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string') throw new TypeError(`${name} must be a string`)
  const trimmed = value.trim()
  if (!trimmed) return undefined
  if (trimmed.length > maxLen) {
    throw new RangeError(`${name} exceeds ${maxLen} characters`)
  }
  if (CONTROL_CHARS.test(trimmed)) {
    throw new TypeError(`${name} contains invalid control characters`)
  }
  return trimmed
}

function assertMachineAddInput(value: unknown): HerdrMachineAddInput {
  if (!isRecord(value)) {
    throw new TypeError('machineAdd input must be an object')
  }
  const target = assertOptionalString(value.target, 'target', MAX_TARGET_LENGTH)
  const via = assertOptionalString(value.via, 'via', MAX_VIA_LENGTH)
  if (!target && !via) {
    throw new TypeError('Provide either an SSH target or a --via command')
  }
  if (target && via) {
    throw new TypeError('Provide either target or via, not both')
  }
  if (target?.startsWith('-')) {
    throw new TypeError('SSH target must not start with "-"')
  }
  const rawName = assertOptionalString(
    value.name,
    'name',
    MAX_MACHINE_NAME_LENGTH,
  )
  const name =
    rawName !== undefined ? assertMachineName(rawName, 'name') : undefined
  if (via && !name) {
    throw new TypeError('A machine name is required when using a --via command')
  }
  const session = assertOptionalString(
    value.session,
    'session',
    MAX_SESSION_LENGTH,
  )
  if (session?.startsWith('-')) {
    throw new TypeError('session must not start with "-"')
  }
  if (value.temporary !== undefined && typeof value.temporary !== 'boolean') {
    throw new TypeError('temporary must be a boolean')
  }
  return {
    ...(target !== undefined ? { target } : {}),
    ...(via !== undefined ? { via } : {}),
    ...(name !== undefined ? { name } : {}),
    ...(session !== undefined ? { session } : {}),
    ...(value.temporary !== undefined ? { temporary: value.temporary } : {}),
  }
}

function assertMachineRenameInput(value: unknown): HerdrMachineRenameInput {
  if (!isRecord(value)) {
    throw new TypeError('machineRename input must be an object')
  }
  const machine = assertMachineName(value.machine, 'machine')
  const newName = assertMachineName(value.newName, 'newName')
  if (machine === newName) {
    throw new TypeError('New machine name must differ from the current name')
  }
  return { machine, newName }
}

function assertSpaceRenameInput(value: unknown): HerdrSpaceRenameInput {
  if (!isRecord(value)) {
    throw new TypeError('renameSpace input must be an object')
  }
  const spaceId = validateHerdrSpaceId(
    typeof value.spaceId === 'string' ? value.spaceId : '',
  )
  if (typeof value.name !== 'string') {
    throw new TypeError('name must be a string')
  }
  if (value.name.length > MAX_SPACE_NAME_LENGTH) {
    throw new RangeError(`name exceeds ${MAX_SPACE_NAME_LENGTH} characters`)
  }
  return { spaceId, name: value.name }
}

export async function dispatchHerdrMachineOrSpaceRequest(
  client: Pick<
    HerdrClient,
    'getSnapshot' | 'machineAdd' | 'machineRename' | 'machineRm'
  >,
  method: 'renameSpace' | 'machineAdd' | 'machineRename' | 'machineRm',
  request: Record<string, unknown>,
  launchOptions?: HerdrLaunchOptions,
): Promise<unknown> {
  if (method === 'machineAdd') {
    return client.machineAdd(assertMachineAddInput(request.input))
  }
  if (method === 'machineRename') {
    const { machine, newName } = assertMachineRenameInput(request.input)
    return client.machineRename(machine, newName)
  }
  if (method === 'machineRm') {
    return client.machineRm(assertMachineName(request.machine, 'machine'))
  }
  const { spaceId, name } = assertSpaceRenameInput(request.input)
  const snapshot = client.getSnapshot()
  if (!isConnectedToDefaultHerdrSocket(snapshot.socketPath, launchOptions)) {
    throw new Error(
      'Space rename requires Herdr.app connected to the default herdr-core socket.',
    )
  }
  await renameHerdrSpace(spaceId, name, launchOptions)
}
