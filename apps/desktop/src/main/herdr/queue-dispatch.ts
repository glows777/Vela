/**
 * Wire payload assembly, attachment upload, and engine-native mid-turn steer
 * execution for `HerdrQueueService` (`agy`, `claude`, `codex`, `pi`, `vela`).
 * Kept free of `electron` imports so unit tests can exercise it directly under Bun.
 */

import {
  type HerdrQueueAttachmentInput,
  type HerdrSendResult,
  type HerdrTerminal,
  normalizeHerdrEngine,
} from '../../shared/herdr.ts'
import type { HerdrClient } from './client.ts'
import { detectTerminalEngine } from './parsers/normalize.ts'
import { closeMention, shouldCloseMentionForAddress } from './slash-commands.ts'
import { toBindingTerminal } from './transcript-watch.ts'

/** Kitty CSI `ctrl+enter` sequence verified on Claude Code to submit a queued turn immediately. */
export const CLAUDE_STEER_CSI = '\x1b[13;5u'

export type HerdrQueueDispatchClient = Pick<
  HerdrClient,
  'getSnapshot' | 'get' | 'send' | 'keys' | 'put' | 'attach'
>

export type HerdrDispatchPayloadOutcome = {
  dispatched: boolean
  steered: boolean
  engine: string | null
  uploadedPaths: string[]
  sendResult?: HerdrSendResult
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
): Promise<boolean> {
  if (engine === 'codex' || engine === 'pi' || engine === 'vela') {
    return true
  }
  if (engine !== 'agy' && engine !== 'claude') {
    return false
  }

  const live = await readLiveHerdrTerminal(client, address)
  if (live?.state !== 'live' || live.status?.state !== 'working') {
    return false
  }

  if (engine === 'agy') {
    await client.keys(address, ['alt+m'])
    return true
  }

  const cols = Math.max(1, live.cols || 80)
  const rows = Math.max(1, live.rows || 24)
  const handle = await client.attach(
    {
      terminal: address,
      cols,
      rows,
      observe: true,
      resizeNotifications: false,
      history: 0,
    },
    { onData: () => {} },
  )
  try {
    if (
      handle.terminal.state === 'live' &&
      handle.terminal.status?.state === 'working'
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
    contextPrefix?: string
    attachments: readonly HerdrQueueAttachmentInput[]
  },
  options: {
    steerIfWorking: boolean
    beforeTerminal?: HerdrTerminal
    notifySent?: (address: string) => void
    onBeforeSend?: () => boolean
    onSentToPty?: () => void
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

  const trimmed = payload.text.trim()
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
  const wire = shouldCloseMentionForAddress(client, address)
    ? closeMention(withContext)
    : withContext

  const before =
    options.beforeTerminal ?? (await readLiveHerdrTerminal(client, address))
  if (before && before.state !== 'live') {
    throw new Error('Terminal is not live')
  }
  const wasWorking =
    before?.state === 'live' && before.status?.state === 'working'
  const engine = resolveSteerEngine(before)

  const sendResult = await client.send(address, wire)
  options.onSentToPty?.()
  options.notifySent?.(address)

  if (!options.steerIfWorking || !wasWorking) {
    return {
      dispatched: true,
      steered: false,
      engine,
      uploadedPaths,
      sendResult,
    }
  }

  const steered = await triggerNativeMidTurnSteer(client, address, engine)
  return {
    dispatched: true,
    steered,
    engine,
    uploadedPaths,
    sendResult,
  }
}
