/**
 * Bounded transient retry helper for `herdrClient.send` when a freshly spawned
 * or handed-off terminal has not finished settling (`HcReplyError` with
 * `kind: "unavailable"` / `"busy"` / `"blocked"`).
 *
 * Only retries pre-delivery rejections where `hc` guarantees nothing was typed,
 * avoiding duplicate input on ambiguous RPC timeouts or unknown errors.
 */

import type { HerdrSendOptions, HerdrSendResult } from '../../shared/herdr.ts'

export const DEFAULT_HERDR_SEND_RETRY_DELAYS_MS: readonly number[] = [
  400, 800, 1_200, 2_000, 3_000, 4_000,
]

export function isTerminalNotFoundError(cause: unknown): boolean {
  const rawKind =
    typeof (cause as { kind?: unknown })?.kind === 'string'
      ? (cause as { kind: string }).kind.trim().toLowerCase()
      : ''
  if (rawKind === 'not_found') return true
  const msg = (
    cause instanceof Error ? cause.message : String(cause)
  ).toLowerCase()
  return (
    msg.includes('not found') ||
    msg.includes('terminal_not_found') ||
    msg.includes('no such terminal') ||
    msg.includes('missing terminal')
  )
}

type HerdrSendFailureKind =
  | 'unavailable'
  | 'blocked'
  | 'not_found'
  | 'disconnected'
  | 'failed'

type ClassifiedHerdrSendError = {
  kind: HerdrSendFailureKind
  retryable: boolean
  error: Error
}

function classifyHerdrSendError(cause: unknown): ClassifiedHerdrSendError {
  const error = cause instanceof Error ? cause : new Error(String(cause))
  const rawKind =
    typeof (cause as { kind?: unknown })?.kind === 'string'
      ? (cause as { kind: string }).kind.trim().toLowerCase()
      : ''
  const hint =
    typeof (cause as { hint?: unknown })?.hint === 'string'
      ? (cause as { hint: string }).hint
      : ''
  const combined = `${error.message} ${hint}`

  if (
    rawKind === 'not_found' ||
    /terminal .* not found|terminal_not_found|no such terminal|has exited|has finished|not live/i.test(
      error.message,
    )
  ) {
    return { kind: 'not_found', retryable: false, error }
  }
  if (
    rawKind === 'disconnected' ||
    /not connected|disconnected|socket closed/i.test(error.message)
  ) {
    return { kind: 'disconnected', retryable: false, error }
  }
  if (
    rawKind === 'blocked' ||
    (/\bblocked\b/i.test(error.message) &&
      /nothing was typed|retry/i.test(combined))
  ) {
    return { kind: 'blocked', retryable: true, error }
  }
  if (
    rawKind === 'unavailable' ||
    rawKind === 'busy' ||
    /still starting|output has not settled|not settled|unfinished draft/i.test(
      combined,
    )
  ) {
    return { kind: 'unavailable', retryable: true, error }
  }
  return { kind: 'failed', retryable: false, error }
}

function defaultWait(ms: number): Promise<boolean> {
  if (ms <= 0) return Promise.resolve(true)
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(true), ms)
    timer.unref?.()
  })
}

type SendWithSettlingRetryResult =
  | { ok: true; attempts: number; result: HerdrSendResult }
  | {
      ok: false
      attempts: number
      kind: HerdrSendFailureKind
      retryable: boolean
      error: Error
      aborted?: boolean
    }

export async function sendWithSettlingRetry(input: {
  send: (
    address: string,
    text: string,
    opts?: HerdrSendOptions,
  ) => Promise<HerdrSendResult>
  address: string
  text: string
  opts?: HerdrSendOptions
  retryDelaysMs?: readonly number[]
  isAborted?: () => boolean
  beforeAttempt?: (
    attempt: number,
  ) =>
    | Promise<
        | { ok: true; address?: string }
        | { ok: false; kind: HerdrSendFailureKind }
      >
    | { ok: true; address?: string }
    | { ok: false; kind: HerdrSendFailureKind }
  wait?: (ms: number) => Promise<boolean>
}): Promise<SendWithSettlingRetryResult> {
  const delays = input.retryDelaysMs ?? DEFAULT_HERDR_SEND_RETRY_DELAYS_MS
  let targetAddress = input.address

  for (let attempt = 0; attempt <= delays.length; attempt++) {
    if (input.isAborted?.()) {
      return {
        ok: false,
        attempts: attempt,
        kind: 'failed',
        retryable: false,
        aborted: true,
        error: new Error('Send aborted'),
      }
    }
    if (input.beforeAttempt) {
      const check = await input.beforeAttempt(attempt)
      if (input.isAborted?.()) {
        return {
          ok: false,
          attempts: attempt,
          kind: 'failed',
          retryable: false,
          aborted: true,
          error: new Error('Send aborted'),
        }
      }
      if (!check.ok) {
        return {
          ok: false,
          attempts: attempt,
          kind: check.kind,
          retryable: false,
          error: new Error(`Terminal send precheck failed: ${check.kind}`),
        }
      }
      if (check.address) targetAddress = check.address
    }

    try {
      const result = await input.send(targetAddress, input.text, input.opts)
      return { ok: true, attempts: attempt + 1, result }
    } catch (cause) {
      const classified = classifyHerdrSendError(cause)
      if (!classified.retryable || attempt >= delays.length) {
        return {
          ok: false,
          attempts: attempt + 1,
          ...classified,
        }
      }
      const delayMs = Math.max(0, delays[attempt]!)
      const keepGoing = input.wait
        ? await input.wait(delayMs)
        : await defaultWait(delayMs)
      if (!keepGoing || input.isAborted?.()) {
        return {
          ok: false,
          attempts: attempt + 1,
          ...classified,
          aborted: true,
        }
      }
    }
  }

  return {
    ok: false,
    attempts: delays.length + 1,
    kind: 'unavailable',
    retryable: true,
    error: new Error('Terminal send retries exhausted'),
  }
}
