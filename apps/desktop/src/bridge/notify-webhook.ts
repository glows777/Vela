/**
 * Optional Bark and Lark Webhook push notifications for the Vela Host Bridge.
 * Integrates with `HerdrNotificationController` for state-transition dedup,
 * per-terminal/per-space mute, multi-client active-terminal suppression, and
 * macOS `Herdr.app` frontmost suppression.
 */

import { createHmac } from 'node:crypto'
import {
  HerdrNotificationController,
  type HerdrNotificationControllerOptions,
  type HerdrNotificationPayload,
  isHerdrAppFrontmost,
} from '../main/herdr/notifications.ts'
import type { HerdrSettings, HerdrSnapshot } from '../shared/herdr.ts'
import {
  type BridgeNotificationChannel,
  type BridgeNotificationSettings,
  BridgeRpcError,
  type BridgeTestNotificationResult,
  type BridgeTestNotificationTarget,
} from './protocol.ts'

const WEBHOOK_TIMEOUT_MS = 8_000
const MAX_RESPONSE_BYTES = 64 * 1024
const MAX_DIAGNOSTIC_CHARS = 240

type WebhookDispatchMessage = {
  title: string
  body: string
  address?: string
}

/** Builds the canonical iOS deep link for a local or remote Herdr terminal. */
export function buildTerminalDeepLink(address: string): string {
  return `vela://terminal/${encodeURIComponent(address)}`
}

/** Builds a Bark push endpoint URL carrying `url` (deep link) and `group` query parameters. */
export function buildBarkRequestUrl(
  baseUrl: string,
  options: { deepLink?: string; group?: string | null },
): string {
  const parsed = new URL(baseUrl)
  if (parsed.pathname.length > 1) {
    parsed.pathname = parsed.pathname.replace(/\/+$/, '')
  }
  if (options.deepLink && !parsed.searchParams.has('url')) {
    parsed.searchParams.set('url', options.deepLink)
  }
  if (options.group && !parsed.searchParams.has('group')) {
    parsed.searchParams.set('group', options.group)
  }
  return parsed.toString()
}

function truncateDiagnostic(text: string): string {
  const trimmed = text.trim()
  return trimmed.length > MAX_DIAGNOSTIC_CHARS
    ? `${trimmed.slice(0, MAX_DIAGNOSTIC_CHARS - 3)}...`
    : trimmed
}

/** Reads up to `MAX_RESPONSE_BYTES` of UTF-8 response body so JSON is parsed before truncation. */
async function readResponseBody(response: Response): Promise<string> {
  try {
    if (!response.body) return (await response.text()).trim()
    const reader = response.body.getReader()
    const chunks: Uint8Array[] = []
    let total = 0
    while (total < MAX_RESPONSE_BYTES) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value || value.byteLength === 0) continue
      const remaining = MAX_RESPONSE_BYTES - total
      if (value.byteLength > remaining) {
        chunks.push(value.subarray(0, remaining))
        total += remaining
        await reader.cancel().catch(() => {})
        break
      }
      chunks.push(value)
      total += value.byteLength
    }
    const merged = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) {
      merged.set(chunk, offset)
      offset += chunk.byteLength
    }
    return new TextDecoder('utf-8').decode(merged).trim()
  } catch {
    return ''
  }
}

async function postWebhookJson(
  label: string,
  url: string,
  payload: Record<string, unknown>,
  options: { fetchFn?: typeof fetch; timeoutMs?: number },
): Promise<string> {
  const fetchFn = options.fetchFn ?? fetch
  const response = await fetchFn(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      Accept: 'application/json',
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(options.timeoutMs ?? WEBHOOK_TIMEOUT_MS),
  })
  const bodyText = await readResponseBody(response)
  if (!response.ok) {
    const snippet = truncateDiagnostic(bodyText)
    throw new Error(
      `${label} webhook returned HTTP ${response.status}${snippet ? `: ${snippet}` : ''}`,
    )
  }
  return bodyText
}

/** Normalizes a test-notification execution into `{ ok, error? }` for bridge & Desktop IPC callers. */
export async function runBridgeTestNotificationCall(
  send: () => Promise<BridgeTestNotificationResult>,
): Promise<{ ok: boolean; error?: string }> {
  try {
    const result = await send()
    if (result.ok) return { ok: true }
    return {
      ok: false,
      error:
        result.errors.map((entry) => entry.message).join('; ') ||
        'Test notification failed.',
    }
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

async function sendBarkNotification(
  barkUrl: string,
  message: WebhookDispatchMessage,
  options: {
    group?: string | null
    fetchFn?: typeof fetch
    timeoutMs?: number
  } = {},
): Promise<void> {
  const deepLink = message.address
    ? buildTerminalDeepLink(message.address)
    : undefined
  const targetUrl = buildBarkRequestUrl(barkUrl, {
    deepLink,
    group: options.group,
  })
  const payload: Record<string, string> = {
    title: message.title,
    body: message.body,
  }
  if (deepLink) payload.url = deepLink
  if (options.group) payload.group = options.group

  const bodyText = await postWebhookJson('Bark', targetUrl, payload, options)
  if (bodyText.startsWith('{')) {
    try {
      const parsed = JSON.parse(bodyText) as {
        code?: unknown
        message?: unknown
      }
      if (typeof parsed.code === 'number' && parsed.code !== 200) {
        const msg =
          typeof parsed.message === 'string' && parsed.message
            ? truncateDiagnostic(parsed.message)
            : `code ${parsed.code}`
        throw new Error(`Bark webhook rejected payload: ${msg}`)
      }
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('Bark webhook')) {
        throw error
      }
    }
  }
}

/** Computes Feishu / Lark custom bot webhook HMAC-SHA256 signature (`key = "${timestamp}\n${secret}"`, empty message). */
export function buildLarkWebhookSignature(
  secret: string,
  timestampSec: string,
): string {
  return createHmac('sha256', `${timestampSec}\n${secret}`)
    .update('')
    .digest('base64')
}

async function sendLarkWebhookNotification(
  webhookUrl: string,
  message: WebhookDispatchMessage,
  options: {
    secret?: string | null
    fetchFn?: typeof fetch
    timeoutMs?: number
    nowMs?: () => number
  } = {},
): Promise<void> {
  const lines = [`[Vela] ${message.title}`, message.body]
  if (message.address) {
    lines.push(buildTerminalDeepLink(message.address))
  }
  const secret = options.secret?.trim()
  const payload: Record<string, unknown> = {
    msg_type: 'text',
    content: { text: lines.join('\n') },
  }
  if (secret) {
    const timestamp = String(
      Math.floor((options.nowMs?.() ?? Date.now()) / 1000),
    )
    payload.timestamp = timestamp
    payload.sign = buildLarkWebhookSignature(secret, timestamp)
  }
  const bodyText = await postWebhookJson('Lark', webhookUrl, payload, options)
  if (bodyText.startsWith('{')) {
    try {
      const parsed = JSON.parse(bodyText) as {
        code?: unknown
        StatusCode?: unknown
        msg?: unknown
        StatusMessage?: unknown
      }
      const errCode =
        typeof parsed.code === 'number'
          ? parsed.code
          : typeof parsed.StatusCode === 'number'
            ? parsed.StatusCode
            : 0
      if (errCode !== 0) {
        const rawMsg =
          (typeof parsed.msg === 'string' && parsed.msg) ||
          (typeof parsed.StatusMessage === 'string' && parsed.StatusMessage) ||
          `code ${errCode}`
        throw new Error(
          `Lark webhook rejected payload: ${truncateDiagnostic(rawMsg)}`,
        )
      }
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('Lark webhook')) {
        throw error
      }
    }
  }
}

export async function sendBridgeTestNotification(
  target: BridgeTestNotificationTarget,
  settings: BridgeNotificationSettings,
  serverName: string,
  options: { fetchFn?: typeof fetch; nowMs?: () => number } = {},
): Promise<BridgeTestNotificationResult> {
  const channels: BridgeNotificationChannel[] = []

  if (target === 'bark') {
    if (!settings.barkUrl) {
      throw new BridgeRpcError(
        'not_configured',
        'Bark webhook URL is not configured.',
      )
    }
    channels.push('bark')
  } else if (target === 'lark') {
    if (!settings.larkWebhookUrl) {
      throw new BridgeRpcError(
        'not_configured',
        'Lark webhook URL is not configured.',
      )
    }
    channels.push('lark')
  } else {
    if (settings.barkEnabled && settings.barkUrl) channels.push('bark')
    if (settings.larkEnabled && settings.larkWebhookUrl) {
      channels.push('lark')
    }
    if (channels.length === 0) {
      throw new BridgeRpcError(
        'not_configured',
        'No webhook notification channel is enabled and configured.',
      )
    }
  }

  const message: WebhookDispatchMessage = {
    title: `Vela Bridge · ${serverName}`,
    body: 'Test notification from your Vela Host Bridge.',
  }
  const delivered: BridgeNotificationChannel[] = []
  const errors: Array<{
    channel: BridgeNotificationChannel
    message: string
  }> = []

  await Promise.all(
    channels.map(async (channel) => {
      try {
        if (channel === 'bark' && settings.barkUrl) {
          await sendBarkNotification(settings.barkUrl, message, {
            group: settings.barkGroup,
            fetchFn: options.fetchFn,
          })
          delivered.push('bark')
        } else if (channel === 'lark' && settings.larkWebhookUrl) {
          await sendLarkWebhookNotification(settings.larkWebhookUrl, message, {
            secret: settings.larkWebhookSecret,
            fetchFn: options.fetchFn,
            nowMs: options.nowMs,
          })
          delivered.push('lark')
        }
      } catch (error) {
        errors.push({
          channel,
          message: error instanceof Error ? error.message : String(error),
        })
      }
    }),
  )

  return {
    ok: errors.length === 0 && delivered.length > 0,
    delivered,
    errors,
  }
}

export type BridgeWebhookNotifierOptions = {
  serverName: () => string
  getNotificationSettings: () => BridgeNotificationSettings
  getHerdrSettings: () => HerdrSettings
  fetchFn?: typeof fetch
  isHerdrFrontmost?: () => Promise<boolean>
  isTerminalSnoozed?: (address: string) => boolean
  awaitSnoozeCheck?: (address: string) => Promise<boolean>
  isTerminalActiveSubagents?: (address: string) => boolean
  awaitActiveSubagentsCheck?: (address: string) => Promise<boolean>
  resolvePreview?: HerdrNotificationControllerOptions['resolvePreview']
  env?: Record<string, string | undefined>
  onDeliveryError?: (channel: BridgeNotificationChannel, error: unknown) => void
}

export class BridgeWebhookNotifier {
  private readonly controller: HerdrNotificationController
  private disposed = false

  constructor(private readonly options: BridgeWebhookNotifierOptions) {
    const checkHerdrFrontmost =
      options.isHerdrFrontmost ?? (() => isHerdrAppFrontmost())
    this.controller = new HerdrNotificationController({
      present: (payload) => {
        void this.deliverHerdrEvent(payload)
        return undefined
      },
      onNavigateTerminal: () => {},
      // Active terminals are set strictly from currently connected iOS clients.
      isWindowFocused: () => true,
      getSettings: () => ({
        ...options.getHerdrSettings(),
        notifyOnTurnComplete:
          options.getNotificationSettings().notifyOnTurnComplete,
      }),
      isDedupEnabled: () =>
        options.getHerdrSettings().suppressWhenHerdrFrontmost,
      isHerdrFrontmost: async () => {
        if (!this.hasAnyWebhookConfigured()) return true
        return checkHerdrFrontmost()
      },
      isTerminalSnoozed: options.isTerminalSnoozed,
      awaitSnoozeCheck: options.awaitSnoozeCheck,
      isTerminalActiveSubagents: options.isTerminalActiveSubagents,
      awaitActiveSubagentsCheck: options.awaitActiveSubagentsCheck,
      resolvePreview: options.resolvePreview,
      env: options.env,
    })
  }

  observeSnapshot(snapshot: HerdrSnapshot): void {
    if (this.disposed) return
    this.controller.observeSnapshot(snapshot)
  }

  setActiveTerminals(addresses: Iterable<string>): void {
    if (this.disposed) return
    this.controller.setActiveTerminals(addresses)
  }

  async sendTest(
    target: BridgeTestNotificationTarget,
  ): Promise<BridgeTestNotificationResult> {
    return sendBridgeTestNotification(
      target,
      this.options.getNotificationSettings(),
      this.options.serverName(),
      { fetchFn: this.options.fetchFn },
    )
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.controller.dispose()
  }

  private hasAnyWebhookConfigured(): boolean {
    const settings = this.options.getNotificationSettings()
    return (
      (settings.barkEnabled && Boolean(settings.barkUrl)) ||
      (settings.larkEnabled && Boolean(settings.larkWebhookUrl))
    )
  }

  private async deliverHerdrEvent(
    payload: HerdrNotificationPayload,
  ): Promise<void> {
    if (this.disposed) return
    const settings = this.options.getNotificationSettings()
    if (
      (payload.state === 'blocked' || payload.state === 'error') &&
      !settings.notifyOnBlocked
    ) {
      return
    }
    if (payload.state === 'done' && !settings.notifyOnTurnComplete) {
      return
    }

    const message: WebhookDispatchMessage = {
      title: payload.title,
      body: payload.body,
      address: payload.address,
    }
    const tasks: Promise<void>[] = []

    if (settings.barkEnabled && settings.barkUrl) {
      const barkUrl = settings.barkUrl
      tasks.push(
        sendBarkNotification(barkUrl, message, {
          group: settings.barkGroup,
          fetchFn: this.options.fetchFn,
        }).catch((error) => {
          this.options.onDeliveryError?.('bark', error)
        }),
      )
    }
    if (settings.larkEnabled && settings.larkWebhookUrl) {
      const larkUrl = settings.larkWebhookUrl
      tasks.push(
        sendLarkWebhookNotification(larkUrl, message, {
          secret: settings.larkWebhookSecret,
          fetchFn: this.options.fetchFn,
        }).catch((error) => {
          this.options.onDeliveryError?.('lark', error)
        }),
      )
    }

    await Promise.all(tasks)
  }
}
