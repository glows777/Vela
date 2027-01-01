/**
 * Core Herdr RPC contract subdomain: terminal lifecycle, IO, images, screen,
 * local-only Herdr.app focus, spaces/machines, attach/detach, presence, and settings.
 */

import { z } from 'zod'
import { isPlainRecord } from './common.ts'
import type { RoutedRpcMethodMap } from './contract.ts'
import {
  boundedString,
  HerdrAttachOptionsSchema,
  HerdrLaunchAgentIntentSchema,
  HerdrMachineAddInputSchema,
  HerdrMachineRenameInputSchema,
  HerdrRunInputSchema,
  HerdrSendOptionsSchema,
  HerdrSettingsPatchSchema,
  HerdrSpaceRenameInputSchema,
  identifierString,
  MAX_FRAME_PAYLOAD_BYTES,
  MAX_KEY_LENGTH,
  MAX_KEYS_COUNT,
  MAX_LABEL_COUNT,
  MAX_LABEL_KEY_LENGTH,
  MAX_LABEL_VALUE_LENGTH,
  MAX_PUT_BASE64_LENGTH,
  MAX_STREAM_ID_LENGTH,
  MAX_TEXT_LENGTH,
  machineNameSchema,
  optionalTimeoutSchema,
  putNameSchema,
  stringRecordSchema,
  terminalSchema,
  validatedAddressSchema,
} from './herdr-input-schemas.ts'
import {
  HerdrAttachInfoSchema,
  HerdrInterruptResultSchema,
  HerdrKeysResultSchema,
  HerdrMachineSchema,
  HerdrPtyHeadroomSchema,
  HerdrPutResultSchema,
  HerdrReadResultSchema,
  HerdrSendResultSchema,
  HerdrSettingsSchema,
  HerdrSnapshotSchema,
  HerdrTerminalSchema,
  HerdrTransportRetryStateSchema,
} from './herdr-wire-schemas.ts'
import {
  type HerdrRoutingPolicy,
  routeByTerminal,
  routeCustom,
  routeLocalOnly,
} from './routing.ts'

const UTF8_ENCODER = new TextEncoder()

function assertAttachWritePayload(value: unknown): string | Uint8Array {
  if (typeof value === 'string') {
    if (
      value.length > MAX_FRAME_PAYLOAD_BYTES ||
      (value.length * 3 > MAX_FRAME_PAYLOAD_BYTES &&
        UTF8_ENCODER.encode(value).byteLength > MAX_FRAME_PAYLOAD_BYTES)
    ) {
      throw new RangeError('attach write payload exceeds frame limit')
    }
    return value
  }
  if (value instanceof Uint8Array) {
    if (value.byteLength > MAX_FRAME_PAYLOAD_BYTES) {
      throw new RangeError('attach write payload exceeds frame limit')
    }
    return value
  }
  throw new TypeError('attach write payload must be a string or Uint8Array')
}

function assertAttachControlIntRange(
  value: unknown,
  name: string,
  min: number,
  max: number,
): number {
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < min ||
    value > max
  ) {
    throw new RangeError(`${name} must be an integer in [${min}, ${max}]`)
  }
  return value
}

export function validateAttachControlPayload(payload: unknown):
  | {
      type: 'write'
      streamId: string
      data: string | Uint8Array
      automatic: boolean
    }
  | { type: 'resize'; streamId: string; cols: number; rows: number }
  | { type: 'focus'; streamId: string; focused: boolean }
  | { type: 'ack'; streamId: string; bytes: number }
  | null {
  if (!isPlainRecord(payload)) return null
  const streamId = typeof payload.streamId === 'string' ? payload.streamId : ''
  if (!streamId) return null
  switch (payload.type) {
    case 'write':
      return {
        type: 'write',
        streamId,
        data: assertAttachWritePayload(payload.data),
        automatic: payload.automatic === true,
      }
    case 'resize': {
      const cols = assertAttachControlIntRange(payload.cols, 'cols', 0, 65_535)
      const rows = assertAttachControlIntRange(payload.rows, 'rows', 0, 65_535)
      if ((cols === 0) !== (rows === 0)) {
        throw new RangeError(
          'cols and rows must both be 0 (release size) or each must be an integer in [1, 65535]',
        )
      }
      return { type: 'resize', streamId, cols, rows }
    }
    case 'focus':
      if (typeof payload.focused !== 'boolean') return null
      return { type: 'focus', streamId, focused: payload.focused }
    case 'ack':
      return {
        type: 'ack',
        streamId,
        bytes: assertAttachControlIntRange(
          payload.bytes,
          'bytes',
          0,
          0xffff_ffff,
        ),
      }
    default:
      return null
  }
}

const HerdrRestartTerminalErrorCodeSchema = z
  .enum(['unsupported', 'not_found', 'no_session', 'failed'])
  .meta({ id: 'HerdrRestartTerminalErrorCode' })

const HerdrRestartTerminalResultSchema = z
  .discriminatedUnion('ok', [
    z.object({
      ok: z.literal(true),
      terminal: HerdrTerminalSchema,
      sessionId: z.string().optional(),
    }),
    z.object({
      ok: z.literal(false),
      code: HerdrRestartTerminalErrorCodeSchema,
      message: z.string(),
    }),
  ])
  .meta({ id: 'HerdrRestartTerminalResult' })

const SWIFT_ADDRESS_FIRST = {
  unlabeledFirstParam: true,
  paramRenames: { terminal: 'address' },
} as const
const SWIFT_VOID_30 = {
  returnType: 'Void',
  timeoutSeconds: 30,
  unlabeledFirstParam: true,
} as const
const SWIFT_VOID = { returnType: 'Void', unlabeledFirstParam: true } as const

export const HERDR_CORE_METHODS = {
  getSnapshot: {
    exposure: 'bridge' as const,
    routing: routeCustom(
      'overlays vela.project remote terminals onto snapshot',
    ),
    preload: 'custom' as const,
    swift: 'scope-only' as const,
    params: z.object({ method: z.literal('getSnapshot') }),
    result: HerdrSnapshotSchema,
  },
  reconnect: {
    exposure: 'bridge' as const,
    routing: routeLocalOnly(),
    swift: 'scope-only' as const,
    params: z.object({ method: z.literal('reconnect') }),
    result: z.void(),
  },
  run: {
    exposure: 'bridge' as const,
    routing: routeLocalOnly(),
    swift: 'scope-only' as const,
    params: z.object({
      method: z.literal('run'),
      input: HerdrRunInputSchema,
    }),
    result: HerdrTerminalSchema,
  },
  launchAgent: {
    exposure: 'bridge' as const,
    routing: routeLocalOnly(),
    swift: 'scope-only' as const,
    params: z.object({
      method: z.literal('launchAgent'),
      intent: HerdrLaunchAgentIntentSchema,
    }),
    result: HerdrTerminalSchema,
  },
  get: {
    exposure: 'bridge' as const,
    routing: routeByTerminal('terminal', 'terminal'),
    swift: 'scope-only' as const,
    params: z.object({ method: z.literal('get'), terminal: terminalSchema }),
    result: HerdrTerminalSchema,
  },
  kill: {
    exposure: 'bridge' as const,
    routing: routeByTerminal('terminal', 'terminal'),
    swift: 'scope-only' as const,
    params: z.object({ method: z.literal('kill'), terminal: terminalSchema }),
    result: HerdrTerminalSchema,
  },
  rm: {
    exposure: 'bridge' as const,
    routing: routeByTerminal('terminal'),
    swift: 'scope-only' as const,
    params: z.object({ method: z.literal('rm'), terminal: terminalSchema }),
    result: z.void(),
  },
  restartTerminal: {
    exposure: 'bridge' as const,
    routing: routeByTerminal('terminal', 'nested-terminal'),
    swift: 'scope-only' as const,
    params: z.object({
      method: z.literal('restartTerminal'),
      terminal: terminalSchema,
    }),
    result: HerdrRestartTerminalResultSchema,
  },
  label: {
    exposure: 'bridge' as const,
    routing: routeByTerminal('terminal', 'terminal'),
    swift: 'scope-only' as const,
    params: z.object({
      method: z.literal('label'),
      terminal: terminalSchema,
      labels: stringRecordSchema(
        'labels',
        MAX_LABEL_COUNT,
        MAX_LABEL_KEY_LENGTH,
        MAX_LABEL_VALUE_LENGTH,
      ).meta({ 'x-swift-type': '[String: String]', 'x-swift-optional': false }),
    }),
    result: HerdrTerminalSchema,
  },
  rename: {
    exposure: 'bridge' as const,
    routing: routeByTerminal('terminal', 'terminal'),
    swift: { ...SWIFT_ADDRESS_FIRST, name: 'renameTerminal' },
    params: z.object({
      method: z.literal('rename'),
      terminal: terminalSchema,
      title: boundedString('title', 1024),
    }),
    result: HerdrTerminalSchema,
  },
  markSeen: {
    exposure: 'bridge' as const,
    routing: routeByTerminal('terminal'),
    swift: SWIFT_ADDRESS_FIRST,
    params: z.object({
      method: z.literal('markSeen'),
      terminal: terminalSchema,
      again: z.boolean({ error: 'again must be a boolean' }).optional(),
    }),
    result: z.void(),
  },
  markUnread: {
    exposure: 'bridge' as const,
    routing: routeByTerminal('terminal'),
    swift: SWIFT_ADDRESS_FIRST,
    params: z.object({
      method: z.literal('markUnread'),
      terminal: terminalSchema,
    }),
    result: z.void(),
  },
  setPinned: {
    exposure: 'bridge' as const,
    routing: routeByTerminal('terminal', 'terminal'),
    swift: SWIFT_ADDRESS_FIRST,
    params: z.object({
      method: z.literal('setPinned'),
      terminal: terminalSchema,
      pinned: z.boolean({ error: 'pinned must be a boolean' }),
    }),
    result: HerdrTerminalSchema,
  },
  send: {
    exposure: 'bridge' as const,
    routing: routeByTerminal('terminal'),
    swift: { name: 'sendMessage', waitForReconnect: true },
    params: z.object({
      method: z.literal('send'),
      terminal: terminalSchema,
      text: boundedString('text', MAX_TEXT_LENGTH),
      opts: HerdrSendOptionsSchema.optional(),
    }),
    result: HerdrSendResultSchema,
  },
  keys: {
    exposure: 'bridge' as const,
    routing: routeByTerminal('terminal'),
    swift: 'scope-only' as const,
    params: z.object({
      method: z.literal('keys'),
      terminal: terminalSchema,
      keys: z
        .array(identifierString('keys', MAX_KEY_LENGTH), {
          error: 'keys must be a non-empty array of key names',
        })
        .min(1, { error: 'keys must be a non-empty array of key names' })
        .max(MAX_KEYS_COUNT, {
          error: 'keys must be a non-empty array of key names',
        }),
    }),
    result: HerdrKeysResultSchema,
  },
  interrupt: {
    exposure: 'bridge' as const,
    routing: routeByTerminal('terminal'),
    swift: { ...SWIFT_ADDRESS_FIRST, name: 'interruptTerminal' },
    params: z.object({
      method: z.literal('interrupt'),
      terminal: terminalSchema,
      timeout: optionalTimeoutSchema(),
    }),
    result: HerdrInterruptResultSchema,
  },
  put: {
    exposure: 'bridge' as const,
    routing: routeByTerminal('terminal'),
    swift: 'scope-only' as const,
    params: z.object({
      method: z.literal('put'),
      terminal: terminalSchema,
      name: putNameSchema,
      dataBase64: boundedString('dataBase64', MAX_PUT_BASE64_LENGTH),
    }),
    result: HerdrPutResultSchema,
  },
  readAttachmentImage: {
    exposure: 'bridge' as const,
    routing: routeByTerminal('terminal'),
    preload: { pickFromLast: ['thumbnail'] },
    swift: {
      paramTypes: { thumbnail: 'Bool' },
      paramDefaults: { thumbnail: 'false' },
      paramForwards: { thumbnail: 'thumbnail ? true : nil' },
    },
    params: z.object({
      method: z.literal('readAttachmentImage'),
      terminal: validatedAddressSchema,
      path: identifierString('path', 4096),
      thumbnail: z.boolean({ error: 'thumbnail must be a boolean' }).optional(),
    }),
    result: z.string().optional(),
  },
  readAssistantImage: {
    exposure: 'bridge' as const,
    routing: routeByTerminal('terminal'),
    preload: { pickFromLast: ['thumbnail'] },
    swift: false as const,
    params: z.object({
      method: z.literal('readAssistantImage'),
      terminal: validatedAddressSchema,
      path: identifierString('path', 4096),
      thumbnail: z.boolean({ error: 'thumbnail must be a boolean' }).optional(),
    }),
    result: z.string().optional(),
  },
  readScreen: {
    exposure: 'bridge' as const,
    routing: routeByTerminal('terminal'),
    preload: { pickFromLast: ['styled'] },
    params: z.object({
      method: z.literal('readScreen'),
      terminal: terminalSchema,
      styled: z.boolean({ error: 'styled must be a boolean' }).optional(),
    }),
    result: HerdrReadResultSchema,
  },
  openInHerdr: {
    exposure: 'local-electron-only' as const,
    routing: routeLocalOnly({
      rejectBridgeField: 'terminal',
      rejectMessage:
        'Cannot open a remote host bridge terminal in local Herdr.app',
    }),
    params: z.object({
      method: z.literal('openInHerdr'),
      terminal: terminalSchema,
    }),
    result: z.void(),
  },
  renameSpace: {
    exposure: 'local-electron-only' as const,
    routing: routeLocalOnly(),
    params: z.object({
      method: z.literal('renameSpace'),
      input: HerdrSpaceRenameInputSchema,
    }),
    result: z.void(),
  },
  machineConnect: {
    exposure: 'bridge' as const,
    routing: routeLocalOnly(),
    swift: SWIFT_VOID_30,
    params: z.object({
      method: z.literal('machineConnect'),
      machine: identifierString('machine', 256),
    }),
    result: HerdrMachineSchema,
  },
  machineAdd: {
    exposure: 'bridge' as const,
    routing: routeLocalOnly(),
    swift: SWIFT_VOID_30,
    params: z.object({
      method: z.literal('machineAdd'),
      input: HerdrMachineAddInputSchema,
    }),
    result: HerdrMachineSchema,
  },
  machineRename: {
    exposure: 'bridge' as const,
    routing: routeLocalOnly(),
    swift: SWIFT_VOID,
    params: z.object({
      method: z.literal('machineRename'),
      input: HerdrMachineRenameInputSchema,
    }),
    result: HerdrMachineSchema,
  },
  machineRm: {
    exposure: 'bridge' as const,
    routing: routeLocalOnly(),
    swift: SWIFT_VOID,
    params: z.object({
      method: z.literal('machineRm'),
      machine: machineNameSchema('machine'),
    }),
    result: z.void(),
  },
  attach: {
    exposure: 'bridge' as const,
    routing: routeCustom('allocates remote attach stream and binary PTY relay'),
    preload: 'custom' as const,
    swift: { name: 'attachTerminal', paramRenames: { opts: 'options' } },
    params: z.object({
      method: z.literal('attach'),
      streamId: identifierString('streamId', MAX_STREAM_ID_LENGTH),
      opts: HerdrAttachOptionsSchema,
    }),
    result: HerdrAttachInfoSchema,
  },
  detach: {
    exposure: 'bridge' as const,
    routing: routeCustom('closes remote attach stream if owned remotely'),
    preload: 'custom' as const,
    swift: 'scope-only' as const,
    params: z.object({
      method: z.literal('detach'),
      streamId: identifierString('streamId', MAX_STREAM_ID_LENGTH),
    }),
    result: z.void(),
  },
  setActiveTerminal: {
    exposure: 'bridge' as const,
    routing: routeCustom('tracks per-sender remote active terminal presence'),
    swift: 'scope-only' as const,
    params: z.object({
      method: z.literal('setActiveTerminal'),
      terminal: terminalSchema.nullable(),
    }),
    result: z.void(),
  },
  setDraftTerminals: {
    exposure: 'bridge' as const,
    routing: routeCustom('partitions local and remote draft terminals'),
    swift: false as const,
    params: z.object({
      method: z.literal('setDraftTerminals'),
      terminals: z
        .array(terminalSchema, {
          error: 'terminals must be an array of terminal addresses',
        })
        .max(500, { error: 'terminals exceeds maximum count' }),
    }),
    result: z.void(),
  },
  getSettings: {
    exposure: 'bridge' as const,
    routing: routeLocalOnly(),
    swift: { name: 'getHerdrSettings' },
    params: z.object({ method: z.literal('getSettings') }),
    result: HerdrSettingsSchema,
  },
  saveSettings: {
    exposure: 'bridge' as const,
    routing: routeLocalOnly(),
    swift: { name: 'saveHerdrSettings', unlabeledFirstParam: true },
    params: z.object({
      method: z.literal('saveSettings'),
      patch: HerdrSettingsPatchSchema,
    }),
    result: HerdrSettingsSchema,
  },
} satisfies RoutedRpcMethodMap<HerdrRoutingPolicy>

export const HERDR_CORE_MODELS = {
  HerdrRunInput: HerdrRunInputSchema,
  HerdrLaunchAgentIntent: HerdrLaunchAgentIntentSchema,
  HerdrSendOptions: HerdrSendOptionsSchema,
  HerdrAttachOptions: HerdrAttachOptionsSchema,
  HerdrAttachInfo: HerdrAttachInfoSchema,
  HerdrSnapshot: HerdrSnapshotSchema,
  HerdrSettings: HerdrSettingsSchema,
  HerdrSettingsPatch: HerdrSettingsPatchSchema,
  HerdrMachineAddInput: HerdrMachineAddInputSchema,
  HerdrMachineRenameInput: HerdrMachineRenameInputSchema,
  HerdrSpaceRenameInput: HerdrSpaceRenameInputSchema,
  HerdrSendResult: HerdrSendResultSchema,
  HerdrKeysResult: HerdrKeysResultSchema,
  HerdrInterruptResult: HerdrInterruptResultSchema,
  HerdrPutResult: HerdrPutResultSchema,
  HerdrReadResult: HerdrReadResultSchema,
  HerdrPtyHeadroom: HerdrPtyHeadroomSchema,
  HerdrTransportRetryState: HerdrTransportRetryStateSchema,
  HerdrRestartTerminalErrorCode: HerdrRestartTerminalErrorCodeSchema,
  HerdrRestartTerminalResult: HerdrRestartTerminalResultSchema,
}
