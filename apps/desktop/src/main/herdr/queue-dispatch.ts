/**
 * Wire payload assembly, attachment upload, and engine-native mid-turn steer
 * execution for `HerdrQueueService` (`agy`, `claude`, `codex`, `pi`, `vela`).
 * Kept free of `electron` imports so unit tests can exercise it directly under Bun.
 */

import {
  type HerdrEnqueueMessageInput,
  type HerdrQueueAttachmentInput,
  type HerdrQueuedItemSummary,
  type HerdrSendResult,
  type HerdrSteerMessageInput,
  type HerdrTerminal,
  normalizeHerdrEngine,
} from '../../shared/herdr.ts'
import type { HerdrClient } from './client.ts'
import { deliverTerminalPrompt, validatePutPayload } from './commands.ts'
import { detectTerminalEngine } from './parsers/normalize.ts'
import { closeMention, shouldCloseMentionForAddress } from './slash-commands.ts'
import {
  buildNonResizingAttachOptions,
  type HerdrMainSendDecorator,
  isSlashCommand,
} from './submit-guard.ts'
import { toBindingTerminal } from './transcript-watch.ts'

/** Kitty CSI `ctrl+enter` sequence verified on Claude Code to submit a queued turn immediately. */
export const CLAUDE_STEER_CSI = '\x1b[13;5u'

export type StoredQueueItem = {
  id: string
  text: string
  wireText?: string
  contextPrefix?: string
  attachments: HerdrQueueAttachmentInput[]
  createdAt: number
}

export function queueErrorText(cause: unknown): string {
  if (cause instanceof Error && cause.message) return cause.message
  return String(cause)
}

export function summarizeQueueItem(
  item: StoredQueueItem,
): HerdrQueuedItemSummary {
  return {
    id: item.id,
    text: item.text,
    createdAt: item.createdAt,
    attachments: item.attachments.map(({ name, isImage, size }) => ({
      name,
      isImage,
      size,
    })),
  }
}

export function isReadyForAutoDrain(
  terminal: HerdrTerminal | undefined,
): boolean {
  if (terminal?.state !== 'live') return false
  const state = terminal.status?.state
  return state === 'idle' || state === 'done'
}

function copyQueueAttachments(
  raw: readonly HerdrQueueAttachmentInput[] | undefined,
  maxAttachments: number,
): HerdrQueueAttachmentInput[] {
  if (!raw || raw.length === 0) return []
  if (raw.length > maxAttachments) {
    throw new RangeError(
      `At most ${maxAttachments} attachments per queued message are allowed`,
    )
  }
  return raw.map((att) => {
    const bytes = validatePutPayload(att.dataBase64)
    return {
      name: att.name,
      ...(att.mimeType ? { mimeType: att.mimeType } : {}),
      isImage: Boolean(att.isImage),
      size:
        typeof att.size === 'number' && Number.isFinite(att.size)
          ? att.size
          : bytes,
      dataBase64: att.dataBase64,
    }
  })
}

export function prepareQueueMessageInput(
  input: HerdrEnqueueMessageInput | HerdrSteerMessageInput,
  maxAttachments: number,
): {
  address: string
  text: string
  wireText?: string
  contextPrefix?: string
  attachments: HerdrQueueAttachmentInput[]
} {
  const attachments = copyQueueAttachments(input.attachments, maxAttachments)
  const text = input.text.trim()
  if (!text && attachments.length === 0) {
    throw new TypeError('Message requires text or at least one file')
  }
  const wireText = input.wireText?.trim() || undefined
  const contextPrefix = input.contextPrefix?.trim() || undefined
  return {
    address: input.terminal,
    text,
    ...(wireText && wireText !== text ? { wireText } : {}),
    ...(contextPrefix ? { contextPrefix } : {}),
    attachments,
  }
}

export type HerdrQueueDispatchClient = Pick<
  HerdrClient,
  'getSnapshot' | 'get' | 'send' | 'keys' | 'put' | 'attach'
> & {
  readScreen?: HerdrClient['readScreen']
}

export type HerdrDispatchPayloadOutcome = {
  dispatched: boolean
  steered: boolean
  engine: string | null
  uploadedPaths: string[]
  sendResult?: HerdrSendResult
  beforeTerminal?: HerdrTerminal
  wasWorking?: boolean
}

function resolveSteerEngine(
  terminal: HerdrTerminal | undefined,
): string | null {
  if (!terminal) return null
  const detected = detectTerminalEngine(toBindingTerminal(terminal))
  if (detected !== 'unknown' && detected !== 'shell') return detected
  return (
    normalizeHerdrEngine(terminal.status?.app) ??
    normalizeHerdrEngine(terminal.engine) ??
    null
  )
}

export async function readLiveHerdrTerminal(
  client: Pick<HerdrClient, 'getSnapshot' | 'get'>,
  address: string,
): Promise<HerdrTerminal | undefined> {
  try {
    return await client.get(address)
  } catch {
    return client
      .getSnapshot()
      .terminals.find((item) => item.address === address)
  }
}

async function triggerNativeMidTurnSteer(
  client: HerdrQueueDispatchClient,
  address: string,
  engine: string | null,
  beforeTurn: number,
): Promise<boolean> {
  if (engine === 'codex' || engine === 'pi' || engine === 'vela') {
    return true
  }
  if (engine !== 'agy' && engine !== 'claude') {
    return false
  }

  const live = await readLiveHerdrTerminal(client, address)
  if (
    live?.state !== 'live' ||
    live.status?.state !== 'working' ||
    live.turn !== beforeTurn
  ) {
    return false
  }

  if (engine === 'agy') {
    await client.keys(address, ['alt+m'])
    return true
  }

  // `herdr-core` viewers drop all input when `observe: true`; attach non-observing
  // with `resumed: true` and matching `cols`/`rows` so input lands without resizing.
  const handle = await client.attach(
    buildNonResizingAttachOptions(address, live),
    { onData: () => {} },
  )
  try {
    if (
      handle.terminal.state === 'live' &&
      handle.terminal.status?.state === 'working' &&
      handle.terminal.turn === beforeTurn
    ) {
      handle.write(CLAUDE_STEER_CSI, handle.automaticInput)
      return true
    }
    return false
  } finally {
    await handle.close()
  }
}

/** Uploads attachments, applies context prefix + `@mention` guard, sends to PTY, and runs native steer if requested. */
export async function dispatchHerdrQueuePayload(
  client: HerdrQueueDispatchClient,
  address: string,
  payload: {
    text: string
    wireText?: string
    contextPrefix?: string
    attachments: readonly HerdrQueueAttachmentInput[]
  },
  options: {
    steerIfWorking: boolean
    beforeTerminal?: HerdrTerminal
    notifySent?: (address: string) => void
    onBeforeSend?: () => boolean
    onSentToPty?: () => void
    prepareProjectMainSend?: HerdrMainSendDecorator
  },
): Promise<HerdrDispatchPayloadOutcome> {
  const uploadedPaths: string[] = []
  for (const attachment of payload.attachments) {
    const uploaded = await client.put(
      address,
      attachment.name,
      attachment.dataBase64,
    )
    uploadedPaths.push(uploaded.path)
  }

  if (options.onBeforeSend && !options.onBeforeSend()) {
    return {
      dispatched: false,
      steered: false,
      engine: null,
      uploadedPaths,
    }
  }

  const trimmed = (payload.wireText ?? payload.text).trim()
  const bodyWithPaths =
    uploadedPaths.length === 0
      ? trimmed
      : trimmed
        ? `${trimmed}\n${uploadedPaths.join('\n')}`
        : uploadedPaths.join('\n')
  if (!bodyWithPaths) {
    return {
      dispatched: false,
      steered: false,
      engine: null,
      uploadedPaths,
    }
  }

  const prefix = payload.contextPrefix?.trim()
  const withContext = prefix ? `${prefix}\n\n${bodyWithPaths}` : bodyWithPaths

  const before =
    options.beforeTerminal ?? (await readLiveHerdrTerminal(client, address))
  if (options.onBeforeSend && !options.onBeforeSend()) {
    return {
      dispatched: false,
      steered: false,
      engine: null,
      uploadedPaths,
    }
  }
  if (before && before.state !== 'live') {
    throw new Error('Terminal is not live')
  }
  const piggyback =
    !isSlashCommand(trimmed) && !isSlashCommand(withContext)
      ? options.prepareProjectMainSend?.(address, withContext)
      : null
  const withUpdates = piggyback ? piggyback.wireText : withContext
  const wire = shouldCloseMentionForAddress(client, address)
    ? closeMention(withUpdates)
    : withUpdates
  const wasWorking =
    before?.state === 'live' && before.status?.state === 'working'
  const engine = resolveSteerEngine(before)

  const sendResult = await deliverTerminalPrompt(client, address, wire, {
    terminal: before,
    skipEnsureSubmitted: wasWorking,
  })
  piggyback?.onDelivered()
  options.onSentToPty?.()
  options.notifySent?.(address)

  const canSteerAfterSend =
    options.steerIfWorking &&
    wasWorking &&
    before !== undefined &&
    (sendResult.status === null || sendResult.status === 'working')

  if (!canSteerAfterSend) {
    return {
      dispatched: true,
      steered: false,
      engine,
      uploadedPaths,
      sendResult,
      beforeTerminal: before,
      wasWorking,
    }
  }

  // Message is already delivered to the PTY; never throw on follow-up steer key errors
  // so callers do not roll back or duplicate an already-sent message.
  let steered = false
  try {
    steered = await triggerNativeMidTurnSteer(
      client,
      address,
      engine,
      before.turn,
    )
  } catch {
    steered = false
  }
  return {
    dispatched: true,
    steered,
    engine,
    uploadedPaths,
    sendResult,
    beforeTerminal: before,
    wasWorking,
  }
}
