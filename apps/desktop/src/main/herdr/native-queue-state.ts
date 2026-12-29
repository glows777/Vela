/**
 * Shared primitives for `HerdrNativeQueueController` (`claude` and `agy`):
 * - `PromptGate`: per-terminal mutual exclusion between prompt sends and `↑` queue take-back.
 * - `AskedRingBuffer`: bounded per-terminal ring buffer (`max 16`, `2h TTL`, `<= 64 KiB`).
 * - `restoreUploadedAttachmentsFromMessages`: containment-validated attachment byte reader
 *   for `herdr-core/(<session>/)?files/<tid>/<name>` paths across local and remote hosts.
 */

import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  openSync,
  readSync,
} from 'node:fs'
import { attachmentMimeType } from '../../shared/attachment-mime.ts'
import {
  HERDR_MAX_PUT_BYTES,
  type HerdrExecOptions,
  type HerdrExecResult,
  type HerdrFileReadOptions,
  type HerdrFileReadResult,
  type HerdrQueueAttachmentInput,
  type HerdrQueuedItemSummary,
  type HerdrTerminal,
  normalizeHerdrEngine,
} from '../../shared/herdr.ts'
import {
  parseHerdrAttachmentPath,
  parseHerdrMessageAttachments,
} from '../../shared/herdr-attachments.ts'
import { getMainTranslator } from '../i18n.ts'
import { REMOTE_READ_IMAGE_SCRIPT } from './attachment-images.ts'
import type { HerdrClient } from './client.ts'
import { resolveLocalHerdrAttachmentTarget } from './image-cache.ts'
import {
  DEFAULT_NATIVE_QUEUE_MESSAGES,
  HerdrNativeQueueError,
  type HerdrNativeQueueErrorCode,
  NATIVE_QUEUE_TAKE_STEP_MS,
  NATIVE_QUEUE_TAKE_WAIT_MS,
  type NativeQueuedMessage,
  stripLeadingPlainMark,
} from './native-queue-agy.ts'
import { detectTerminalEngine } from './parsers/normalize.ts'
import { buildNonResizingAttachOptions } from './submit-guard.ts'
import { toBindingTerminal } from './transcript-watch.ts'

const ASKED_MAX_ITEMS = 16
const ASKED_TTL_MS = 2 * 60 * 60_000
const ASKED_MAX_TEXT_LENGTH = 64 * 1024

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms))

export type HerdrNativeQueueClient = Pick<
  HerdrClient,
  'getSnapshot' | 'get' | 'send' | 'keys' | 'attach'
> & {
  readScreen?: HerdrClient['readScreen']
  fileRead?: (opts: HerdrFileReadOptions) => Promise<HerdrFileReadResult>
  machineExec?: (opts: HerdrExecOptions) => Promise<HerdrExecResult>
}

export function isNativeQueueItemId(id: string | undefined): boolean {
  return Boolean(
    id && (id.startsWith('agy-queued-') || id.startsWith('claude-queued-')),
  )
}

export function localizedNativeQueueMessages(): Record<
  HerdrNativeQueueErrorCode,
  string
> {
  try {
    const t = getMainTranslator()
    return {
      queue_empty: t('main.herdr.queue.alreadyTaken'),
      queue_kept: t('main.herdr.queue.notReturned'),
      queue_cut: t('main.herdr.queue.cannotReadWhole'),
      queue_image: t('main.herdr.queue.terminalImageWouldBeLost'),
      agent_blocked: t('main.herdr.queue.agentBlocked'),
      agent_busy: t('main.herdr.queue.agentBusy'),
      cli_draft: t('main.herdr.queue.cliDraftBlocksSendNow'),
      not_supported: t('main.herdr.queue.takeUnsupported'),
    }
  } catch {
    return { ...DEFAULT_NATIVE_QUEUE_MESSAGES }
  }
}

export function localizedNoteRedeliveryWarning(): string {
  try {
    return getMainTranslator()('main.herdr.queue.noteRedeliveryPending')
  } catch {
    return 'A background note withdrawn with your message could not be re-sent yet; Vela will retry it automatically.'
  }
}

export function resolveNativeEngine(
  terminal: HerdrTerminal | undefined,
): 'agy' | 'claude' | null {
  if (!terminal) return null
  const detected = detectTerminalEngine(toBindingTerminal(terminal))
  if (detected === 'agy' || detected === 'claude') return detected
  const fallback =
    normalizeHerdrEngine(terminal.status?.app) ??
    normalizeHerdrEngine(terminal.engine)
  return fallback === 'agy' || fallback === 'claude' ? fallback : null
}

export function toNativeSummaryItems(
  rawItems: readonly NativeQueuedMessage[],
  batchCanSendNow: boolean,
  createdAt: number,
  prevSummaries?: readonly HerdrQueuedItemSummary[],
): HerdrQueuedItemSummary[] {
  const prevCreatedById = new Map<string, number>()
  for (const prev of prevSummaries ?? []) {
    prevCreatedById.set(prev.id, prev.createdAt)
  }
  return rawItems.map((item) => {
    const split = parseHerdrMessageAttachments(stripLeadingPlainMark(item.text))
    return {
      id: item.id,
      text: split.text,
      createdAt: prevCreatedById.get(item.id) ?? createdAt,
      attachments: split.attachments.map((att) => ({
        name: att.name,
        isImage: att.isImage,
        size: 0,
      })),
      native: true,
      editable: item.editable,
      canSendNow: batchCanSendNow,
    }
  })
}

export function sameNativeSummaries(
  a: readonly HerdrQueuedItemSummary[],
  b: readonly HerdrQueuedItemSummary[],
): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    const left = a[i]!
    const right = b[i]!
    if (
      left.id !== right.id ||
      left.text !== right.text ||
      left.native !== right.native ||
      left.editable !== right.editable ||
      left.canSendNow !== right.canSendNow ||
      left.attachments.length !== right.attachments.length
    ) {
      return false
    }
    for (let j = 0; j < left.attachments.length; j++) {
      const la = left.attachments[j]!
      const ra = right.attachments[j]!
      if (la.name !== ra.name || la.isImage !== ra.isImage) return false
    }
  }
  return true
}

export async function writeRawPtyText(
  client: HerdrNativeQueueClient,
  address: string,
  text: string,
): Promise<void> {
  const terminal = client
    .getSnapshot()
    .terminals.find((t) => t.address === address)
  const handle = await client.attach(
    buildNonResizingAttachOptions(address, terminal),
    { onData: () => {} },
  )
  try {
    handle.write(text, handle.automaticInput)
  } finally {
    await handle.close()
  }
}

type PromptGatePane = {
  sending: number
  taking: Promise<void> | null
}

/**
 * Per-terminal mutual-exclusion gate keeping prompt delivery and `↑` queue
 * take-back apart so neither collides in the CLI input box.
 */
export class PromptGate {
  private readonly panes = new Map<string, PromptGatePane>()

  get activePaneCount(): number {
    return this.panes.size
  }

  private getOrCreate(address: string): PromptGatePane {
    let pane = this.panes.get(address)
    if (!pane) {
      pane = { sending: 0, taking: null }
      this.panes.set(address, pane)
    }
    return pane
  }

  private maybeDrop(address: string, pane: PromptGatePane): void {
    if (
      pane.sending === 0 &&
      pane.taking === null &&
      this.panes.get(address) === pane
    ) {
      this.panes.delete(address)
    }
  }

  async acquireSend(address: string): Promise<() => void> {
    while (true) {
      const pane = this.getOrCreate(address)
      if (pane.taking === null) {
        pane.sending += 1
        let released = false
        return () => {
          if (released) return
          released = true
          pane.sending = Math.max(0, pane.sending - 1)
          this.maybeDrop(address, pane)
        }
      }
      await pane.taking
    }
  }

  tryTake(address: string): (() => void) | null {
    const pane = this.getOrCreate(address)
    if (pane.sending > 0 || pane.taking !== null) {
      this.maybeDrop(address, pane)
      return null
    }
    let releasePromise!: () => void
    pane.taking = new Promise<void>((resolve) => {
      releasePromise = resolve
    })
    let released = false
    return () => {
      if (released) return
      released = true
      pane.taking = null
      this.maybeDrop(address, pane)
      releasePromise()
    }
  }

  async acquireTake(
    address: string,
    options?: {
      waitMs?: number
      stepMs?: number
      sleep?: (ms: number) => Promise<void>
      busyMessage?: string
    },
  ): Promise<() => void> {
    const waitMs = options?.waitMs ?? NATIVE_QUEUE_TAKE_WAIT_MS
    const stepMs = options?.stepMs ?? NATIVE_QUEUE_TAKE_STEP_MS
    const sleep = options?.sleep ?? defaultSleep
    for (let waited = 0; ; waited += stepMs) {
      const done = this.tryTake(address)
      if (done) return done
      if (waited >= waitMs) {
        throw new HerdrNativeQueueError(
          'agent_busy',
          options?.busyMessage ?? DEFAULT_NATIVE_QUEUE_MESSAGES.agent_busy,
        )
      }
      await sleep(stepMs)
    }
  }

  clear(): void {
    this.panes.clear()
  }
}

export class AskedRingBuffer {
  private readonly asked = new Map<
    string,
    Array<{ at: number; text: string }>
  >()

  record(address: string, text: string, nowMs: number): void {
    if (!address || !text.trim() || text.length > ASKED_MAX_TEXT_LENGTH) return
    for (const [key, list] of this.asked) {
      const last = list[list.length - 1]
      if (!last || last.at < nowMs - ASKED_TTL_MS) {
        this.asked.delete(key)
      }
    }
    const list = this.asked.get(address) ?? []
    list.push({ at: nowMs, text })
    if (list.length > ASKED_MAX_ITEMS) {
      list.splice(0, list.length - ASKED_MAX_ITEMS)
    }
    this.asked.set(address, list)
  }

  list(address: string, nowMs?: number): string[] {
    const entries = this.asked.get(address)
    if (!entries || entries.length === 0) return []
    const cutoff = nowMs !== undefined ? nowMs - ASKED_TTL_MS : null
    const out: string[] = []
    for (const item of entries) {
      if (cutoff === null || item.at >= cutoff) out.push(item.text)
    }
    return out
  }

  forget(address: string): void {
    this.asked.delete(address)
  }

  clear(): void {
    this.asked.clear()
  }
}

function readLocalBinaryNoFollow(
  targetPath: string,
  maxBytes: number,
): Buffer | null {
  const flags =
    fsConstants.O_RDONLY |
    (fsConstants.O_NOFOLLOW ?? 0) |
    (fsConstants.O_NONBLOCK ?? 0)
  let fd: number | undefined
  try {
    fd = openSync(targetPath, flags)
    const st = fstatSync(fd)
    if (!st.isFile() || st.size <= 0 || st.size > maxBytes) return null
    const buf = Buffer.allocUnsafe(st.size)
    let offset = 0
    while (offset < st.size) {
      const n = readSync(fd, buf, offset, st.size - offset, offset)
      if (n <= 0) break
      offset += n
    }
    return offset > 0 ? buf.subarray(0, offset) : null
  } catch {
    return null
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

async function readUploadedAttachmentBytes(params: {
  client: HerdrNativeQueueClient
  terminal: HerdrTerminal | undefined
  socketPath: string | null
  rawPath: string
  homeDir: string
  env: Record<string, string | undefined>
}): Promise<Buffer | null> {
  const parsed = parseHerdrAttachmentPath(params.rawPath)
  if (!parsed) return null
  if (!params.terminal || params.terminal.machine === null) {
    const target = resolveLocalHerdrAttachmentTarget(
      params.socketPath,
      parsed,
      params.homeDir,
      params.env,
    )
    return target ? readLocalBinaryNoFollow(target, HERDR_MAX_PUT_BYTES) : null
  }
  if (!params.client.machineExec) return null
  const res = await params.client
    .machineExec({
      on: params.terminal.machine,
      argv: ['sh', '-c', REMOTE_READ_IMAGE_SCRIPT, '_', parsed.path],
      timeout: 10,
    })
    .catch(() => null)
  if (res?.code !== 0 || res.timed_out || res.truncated) return null
  const buf = Buffer.isBuffer(res.stdoutBytes)
    ? res.stdoutBytes
    : Buffer.from(
        res.stdoutBytes.buffer,
        res.stdoutBytes.byteOffset,
        res.stdoutBytes.byteLength,
      )
  return buf.byteLength > 0 && buf.byteLength <= HERDR_MAX_PUT_BYTES
    ? buf
    : null
}

export async function restoreUploadedAttachmentsFromMessages(params: {
  messages: readonly string[]
  client: HerdrNativeQueueClient
  terminal: HerdrTerminal | undefined
  socketPath: string | null
  homeDir: string
  env: Record<string, string | undefined>
}): Promise<{ text: string; attachments: HerdrQueueAttachmentInput[] }> {
  const textParts: string[] = []
  const attachments: HerdrQueueAttachmentInput[] = []
  for (const rawMsg of params.messages) {
    const cleaned = stripLeadingPlainMark(rawMsg)
    const split = parseHerdrMessageAttachments(cleaned)
    if (split.attachments.length === 0) {
      if (cleaned.trim()) textParts.push(cleaned.trim())
      continue
    }
    const fallbackLines: string[] = []
    for (const att of split.attachments) {
      if (!att.path) continue
      const bytes = await readUploadedAttachmentBytes({
        client: params.client,
        terminal: params.terminal,
        socketPath: params.socketPath,
        rawPath: att.path,
        homeDir: params.homeDir,
        env: params.env,
      })
      if (bytes) {
        const mimeType = attachmentMimeType(att.name)
        attachments.push({
          name: att.name,
          ...(mimeType ? { mimeType } : {}),
          isImage: att.isImage,
          size: bytes.byteLength,
          dataBase64: bytes.toString('base64'),
        })
      } else {
        fallbackLines.push(att.path)
      }
    }
    const combinedText = [split.text, ...fallbackLines]
      .filter(Boolean)
      .join('\n')
    if (combinedText) textParts.push(combinedText)
  }
  return {
    text: textParts.join('\n'),
    attachments,
  }
}
